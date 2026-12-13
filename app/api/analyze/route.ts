import { runWorkflow, type WorkflowResult, type WorkflowStageTrace } from '@/lib/workflow';
import { toApiError, type ApiErrorPayload } from '@/lib/errors';
import type { LlmCallRecord } from '@/lib/llm';
import type { M4CallRecord } from '@/lib/llm-providers';
import { acceptsNdjson, createAnalyzeStreamResponse } from '@/lib/analyze-stream';

/** 服务端 Node.js 运行时（依赖 process.env.XINYUN_API_KEY，不暴露给客户端） */
export const runtime = 'nodejs';

/**
 * 函数最大执行时长（秒）。@see https://vercel.com/docs/functions/configuring-functions/duration
 * - Pro / Enterprise（含 Fluid Compute）：上限 300s；
 * - Hobby：上限 60s（若部署在 Hobby，需下调到 60，并接受完整分析无法一次跑完）。
 * 应用内部预算 REQUEST_BUDGET_MS 比该值小，保证「先由应用返回可读错误」，而不是被平台硬杀成 504 HTML。
 */
export const maxDuration = 300;

/**
 * 单次 HTTP 请求的总预算（ms），按轮次区分 —— 两轮的模型负载完全不同：
 *
 * - 第一轮：只有 M1 一个模型调用（M2 判定为纯确定性），M1 可独占预算，
 *   取值 190s = M1 单次上限 180s + 10s 余量（序列化 / 日志 / 网络抖动）。
 * - 第二轮：不跑 M1，但要塞下 M2 自由文本合并（≤90s）+ M3.5（~12s）+ M4（35–90s），
 *   取值 210s 与之相容。
 *
 * 两个值都小于前端超时（240s，lib/ui-feedback.ts）与 maxDuration（300s），
 * 保证「后端主动返回可读错误」先于「前端断开」发生。
 */
export const ROUND1_BUDGET_MS = 190_000;
export const REQUEST_BUDGET_MS = 210_000;

type LogPayload = Record<string, unknown>;

/** 单行 JSON 日志：可在 Vercel Logs 里按 tag/requestId 检索 */
function logLine(payload: LogPayload): void {
  console.log(JSON.stringify({ tag: 'analyze', ...payload }));
}

/** 观测钩子：JSON 路径不传（零开销），NDJSON 路径用于转成流事件 */
interface ExecutionHooks {
  stage?: (trace: WorkflowStageTrace) => void;
  llm?: (record: LlmCallRecord) => void;
}

/** 业务执行结果：两条路径共用同一份执行与日志实现，只是出口不同 */
type ExecutionOutcome =
  | { ok: true; result: WorkflowResult }
  | { ok: false; mapped: ApiErrorPayload };

/**
 * 执行一次分析，并写 `stage` / `llm` / `done` / `fail` 结构化日志。
 *
 * 这是**唯一**的执行入口：JSON 与 NDJSON 两条路径都经由它，
 * 保证业务结果、轮次判定、日志字段在两种传输下完全一致。
 * 业务异常在此统一映射为 ApiErrorPayload，不向调用方抛出。
 */
async function executeAnalyze(params: {
  requestId: string;
  startedAt: number;
  budgetMs: number;
  input: string;
  answer?: string;
  baseRequirement?: unknown;
  hooks?: ExecutionHooks;
}): Promise<ExecutionOutcome> {
  const { requestId, startedAt, budgetMs, input, answer, baseRequirement, hooks } = params;
  const stages: WorkflowStageTrace[] = [];
  let llmCalls = 0;

  try {
    const result = await runWorkflow(input, answer, {}, {
      baseRequirement,
      deadline: startedAt + budgetMs,
      onStage: (trace) => {
        stages.push(trace);
        logLine({
          evt: 'stage',
          requestId,
          round: trace.round,
          stage: trace.stage,
          ms: trace.durationMs,
          ok: trace.ok,
          calls: trace.llmCalls ?? 0,
          productsPassed: trace.productsPassed,
          // 仅 M4 会有这三个字段；其他阶段为 undefined，JSON 序列化时自动省略，
          // 因此 m1/m2/m35/m5 的日志行形状与改造前完全一致。
          // 口径：failedCalls = 传输层失败数（含超时）；timeoutCalls ⊂ failedCalls；
          // degradedCalls = 没拿到真实模型判断的结果数（可能大于 llmCalls - failedCalls，
          // 因为「200 + 非 JSON」在传输层算成功）。不要把 failedCalls=0 读成「全部拿到判断」。
          failedCalls: trace.failedCalls,
          timeoutCalls: trace.timeoutCalls,
          degradedCalls: trace.degradedCalls,
          errorKind: trace.errorKind,
        });
        // 写流失败绝不影响业务：NdjsonChannel 内部吞异常，这里再兜一层，
        // 避免 hook 异常穿过 workflow 的 emit 影响主流程。
        try {
          hooks?.stage?.(trace);
        } catch {
          /* 事件写入失败忽略，不改变分析结果 */
        }
      },
      onLlmCall: (record) => {
        llmCalls += 1;
        // M4 语义匹配调用会额外带上产品上下文（productId / poolIndex），
        // 用于把「哪一次调用失败/超时」定位到具体产品；其他阶段没有这两个字段。
        const m4 = record as M4CallRecord;
        logLine({
          evt: 'llm',
          requestId,
          label: record.label,
          productId: m4.productId,
          poolIndex: m4.poolIndex,
          ms: record.durationMs,
          ok: record.ok,
          kind: record.kind,
          status: record.status,
          promptTokens: record.usage?.promptTokens,
          completionTokens: record.usage?.completionTokens,
        });
        try {
          hooks?.llm?.(record);
        } catch {
          /* 同上 */
        }
      },
    });

    logLine({
      evt: 'done',
      requestId,
      round: stages[0]?.round ?? (baseRequirement ? 2 : 1),
      status: result.status,
      totalMs: Date.now() - startedAt,
      llmCalls,
    });

    return { ok: true, result };
  } catch (err) {
    const mapped = toApiError(err);
    const failedStage = stages[stages.length - 1];
    logLine({
      evt: 'fail',
      requestId,
      round: failedStage?.round ?? (baseRequirement ? 2 : 1),
      stage: failedStage?.stage,
      totalMs: Date.now() - startedAt,
      llmCalls,
      code: mapped.code,
      status: mapped.status,
      errorKind: failedStage?.errorKind ?? null,
      // 只记错误类型，不记消息正文：解析类异常的 message 可能带出模型输出片段
      errorName: err instanceof Error ? err.name : typeof err,
    });
    return { ok: false, mapped };
  }
}

/**
 * POST /api/analyze
 * body: { input: string, clarificationAnswer?: string, baseRequirement?: StructuredRequirement }
 *
 * - 第 1 轮：只传 input，正常执行 M1，响应里带完整 requirement（前端存为快照）。
 * - 第 2 轮：额外回传 baseRequirement。校验通过则跳过 M1，直接以快照为基线合并答案，
 *   避免重新抽取导致已确认事实漂移（P4）。
 * - baseRequirement 缺省 / 非法 / 非对象：一律忽略并回退 M1，**不因此返回 4xx/5xx**，
 *   保证旧客户端与刷新页面的场景仍然可用。
 *
 * 传输方式（按 `Accept` 协商，默认不变）：
 * - 不带 `Accept: application/x-ndjson`：沿用原有一次性 JSON 响应，
 *   状态码、错误结构、`x-request-id`、日志完全不变；
 * - 带该头：返回 NDJSON 流（started / heartbeat / stage / progress / result / error）。
 *   业务逻辑仍是同一份 executeAnalyze，`result` 事件里承载**原始** WorkflowResult。
 *
 * 请求体校验失败发生在流建立之前，因此仍返回 4xx JSON（不做「200 + error 事件」，
 * 避免把调用方参数错误降级成成功的 HTTP 语义）。
 *
 * 快照含健康 / 家庭 / 收入等敏感信息，本路由不打印请求体，也不做任何持久化；
 * 日志与流事件只记录阶段耗时、调用次数与错误分类，不记录用户输入内容。
 */
export async function POST(request: Request): Promise<Response> {
  const requestId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  const startedAt = Date.now();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { error: '请求体必须是合法 JSON', code: 'invalid_request' },
      { status: 400 },
    );
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const input = payload.input;
  const clarificationAnswer = payload.clarificationAnswer;

  if (typeof input !== 'string' || input.trim() === '') {
    return Response.json(
      { error: '缺少或非法 input 字段（需为非空字符串）', code: 'invalid_request' },
      { status: 400 },
    );
  }
  if (clarificationAnswer !== undefined && typeof clarificationAnswer !== 'string') {
    return Response.json(
      { error: 'clarificationAnswer 必须是字符串', code: 'invalid_request' },
      { status: 400 },
    );
  }

  const answer = typeof clarificationAnswer === 'string' ? clarificationAnswer : undefined;

  // 只做形状预筛（是否对象）；字段级校验与归一化在 workflow 层统一完成，
  // 避免校验逻辑出现两份。非对象直接丢弃 → 回退 M1。
  const rawSnapshot = payload.baseRequirement;
  const baseRequirement =
    typeof rawSnapshot === 'object' && rawSnapshot !== null && !Array.isArray(rawSnapshot)
      ? rawSnapshot
      : undefined;

  // 有快照 = 第二轮（服务端会跳过 M1）；快照非法时 workflow 会回退到 M1，
  // 此时用第二轮的 210s 预算仍然覆盖 M1 的 180s 上限，不会反而更紧。
  const budgetMs = baseRequirement ? REQUEST_BUDGET_MS : ROUND1_BUDGET_MS;
  const base = { requestId, startedAt, budgetMs, input, answer, baseRequirement };

  // ── NDJSON 流式路径（显式协商才走） ───────────────────────────────
  if (acceptsNdjson(request)) {
    return createAnalyzeStreamResponse({
      requestId,
      round: baseRequirement ? 2 : 1,
      budgetMs,
      startedAt,
      run: async (hooks) => {
        const outcome = await executeAnalyze({ ...base, hooks });
        return outcome.ok
          ? { ok: true, result: outcome.result }
          : {
              ok: false,
              code: outcome.mapped.code,
              message: outcome.mapped.message,
              status: outcome.mapped.status,
            };
      },
    });
  }

  // ── 原有 JSON 路径（默认，行为完全不变） ───────────────────────────
  const outcome = await executeAnalyze(base);
  if (outcome.ok) {
    return Response.json(outcome.result, { headers: { 'x-request-id': requestId } });
  }
  return Response.json(
    { error: outcome.mapped.message, code: outcome.mapped.code },
    { status: outcome.mapped.status, headers: { 'x-request-id': requestId } },
  );
}
