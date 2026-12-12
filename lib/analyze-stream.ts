/**
 * `/api/analyze` 的可选 NDJSON 流式响应（第一阶段：仅服务端）。
 *
 * 为什么是 NDJSON 而不是 SSE：
 * - 本接口是 POST，且请求体携带需求快照（家庭 / 健康 / 收入），EventSource 只能 GET，
 *   无法承载——把快照塞进 URL 不可接受；
 * - EventSource 断线会自动重连，那等于重复触发一次完整分析（重复计费、重复 uncertain）；
 * - NDJSON 用 `fetch` + 流读取即可，无重连语义、无额外依赖、无新协议。
 *
 * 本模块只负责「协议 + 时序 + 清理」，不含任何业务判断：
 * - 业务执行通过 `run` 回调注入，由路由层负责 M1–M5 与结构化日志；
 * - 所有写入失败（流已取消 / 已关闭 / 客户端断开）都在内部吞掉，
 *   绝不让异常冒泡到 workflow 的 observer 回调——否则一次**成功**的分析会被误记成 `evt=fail`。
 *
 * 事件语义（刻意保守，不做超出事实的表述）：
 * - `stage`    = 某阶段**已完成**（workflow 的 onStage 在 await 之后才触发，不是阶段开始）；
 * - `progress` = 某次模型调用**已完成**（不是实时 token 进度）；
 * - `heartbeat`= 纯保活，不携带任何业务含义，用于避免「响应前长时间零字节」被中间层断开。
 */
import { toApiError, type ApiErrorCode } from '@/lib/errors';
import type { LlmCallRecord } from '@/lib/llm';
import type { WorkflowResult, WorkflowStageName } from '@/lib/workflow';

/** 请求协商用的媒体类型（只认精确值，`* / *` 一律走原 JSON，保证默认行为不变） */
export const NDJSON_MEDIA_TYPE = 'application/x-ndjson';

/** 响应头 Content-Type */
export const NDJSON_CONTENT_TYPE = `${NDJSON_MEDIA_TYPE}; charset=utf-8`;

/**
 * 心跳间隔。取值 5s：单次模型调用实测可达 86s（M4）、103s（M1），
 * 期间 onStage / onLlmCall 一次都不会触发，必须靠独立定时器产生字节。
 */
export const HEARTBEAT_INTERVAL_MS = 5_000;

export interface AnalyzeStartedEvent {
  type: 'started';
  requestId: string;
  /**
   * 按请求形态**预判**的轮次：带合法快照形状 = 2。
   * 快照字段级校验失败时 workflow 会回退 M1（真实轮次变为 1），
   * 此时以 `stage` 事件的 `round` 为准。
   */
  round: 1 | 2;
  budgetMs: number;
}

export interface AnalyzeHeartbeatEvent {
  type: 'heartbeat';
  /** 距请求开始已过毫秒（服务端时钟） */
  elapsedMs: number;
}

export interface AnalyzeStageEvent {
  type: 'stage';
  stage: WorkflowStageName;
  round: 1 | 2;
  ms: number;
  ok: boolean;
  llmCalls: number;
  productsPassed?: number;
  errorKind?: string | null;
}

export interface AnalyzeProgressEvent {
  type: 'progress';
  /** 调用点标签，如 m1.extract / m35.research / m4.match */
  label: string;
  ms: number;
  ok: boolean;
  kind?: string | null;
  status?: number | null;
}

export interface AnalyzeResultEvent {
  type: 'result';
  /** 原样承载 runWorkflow 的返回值，不裁剪、不重组、不改字段名 */
  data: WorkflowResult;
}

export interface AnalyzeErrorEvent {
  type: 'error';
  code: ApiErrorCode;
  message: string;
  status: number;
}

/** 事件负载（不含 seq；seq 由写入器统一分配，保证单调递增） */
export type AnalyzeEventPayload =
  | AnalyzeStartedEvent
  | AnalyzeHeartbeatEvent
  | AnalyzeStageEvent
  | AnalyzeProgressEvent
  | AnalyzeResultEvent
  | AnalyzeErrorEvent;

/** 带 seq 的完整事件（真正落到流里的形状） */
export type AnalyzeStreamEvent = AnalyzeEventPayload & { seq: number };

const encoder = new TextEncoder();

/**
 * 编码一条事件：一行一个合法 JSON 对象，以 `\n` 结尾。
 * 不用 `\r\n`——NDJSON 规范是 LF，且 `\r` 会给前端逐行解析增加无谓分支。
 */
export function encodeNdjsonEvent(payload: AnalyzeEventPayload, seq: number): string {
  return `${JSON.stringify({ ...payload, seq })}\n`;
}

/** 请求是否显式要求 NDJSON（解析 Accept，忽略 q 参数与大小写） */
export function acceptsNdjson(request: Request): boolean {
  const accept = request.headers.get('accept');
  if (!accept) return false;
  return accept
    .toLowerCase()
    .split(',')
    .some((part) => part.split(';')[0].trim() === NDJSON_MEDIA_TYPE);
}

/**
 * 安全写入器：把「可能失败的 enqueue」收敛到一处。
 *
 * 关键约束：`ReadableStream` 被取消后，`controller.enqueue` 会抛错。
 * 若直接让它冒泡，异常会穿过 route 的 catch，把一次已成功的分析写成 `evt=fail`，
 * 导致日志说谎、后续排查全部失真。因此这里一律吞掉，仅置内部关闭标记。
 */
export class NdjsonChannel {
  private seq = 0;
  private done = false;

  constructor(private readonly controller: ReadableStreamDefaultController<Uint8Array>) {}

  get isClosed(): boolean {
    return this.done;
  }

  /** 写入一条事件；流已关闭或写入失败返回 false（不抛异常） */
  write(payload: AnalyzeEventPayload): boolean {
    if (this.done) return false;
    try {
      this.controller.enqueue(encoder.encode(encodeNdjsonEvent(payload, this.seq)));
      this.seq += 1;
      return true;
    } catch {
      // 流已被取消 / 已关闭 / 客户端已断开：停止后续写入，但不影响业务执行
      this.done = true;
      return false;
    }
  }

  /** 正常结束流；已关闭或已被取消时静默忽略 */
  close(): void {
    if (this.done) return;
    this.done = true;
    try {
      this.controller.close();
    } catch {
      // 已被 cancel：无需处理
    }
  }

  /** 标记为已关闭（cancel 回调里调用，后续 write 直接短路） */
  markClosed(): void {
    this.done = true;
  }
}

/** 注入给业务执行层的观测钩子（只写事件，不参与业务判断） */
export interface AnalyzeStreamHooks {
  stage?: (trace: {
    stage: WorkflowStageName;
    round: 1 | 2;
    durationMs: number;
    ok: boolean;
    llmCalls?: number;
    productsPassed?: number;
    errorKind?: string;
  }) => void;
  llm?: (record: LlmCallRecord) => void;
}

/** 业务执行结果：成功带原始结果，失败带**已映射**的错误（不再二次判断） */
export type AnalyzeRunOutcome =
  | { ok: true; result: WorkflowResult }
  | { ok: false; code: ApiErrorCode; message: string; status: number };

export interface CreateAnalyzeStreamOptions {
  requestId: string;
  round: 1 | 2;
  budgetMs: number;
  /** 请求开始时间（epoch ms），心跳据此算 elapsedMs */
  startedAt: number;
  /** 执行业务；契约上**不抛异常**（路由层已 catch），抛了也按 internal_error 收尾 */
  run: (hooks: AnalyzeStreamHooks) => Promise<AnalyzeRunOutcome>;
  /** 仅测试注入；生产用 HEARTBEAT_INTERVAL_MS */
  heartbeatMs?: number;
}

/**
 * 构造 NDJSON 流式 Response。
 *
 * 时序要点：`start()` 是同步执行的，第一件事就是写出 `started`，
 * 此时**尚未 await 任何东西**。这是「首字节尽早到达浏览器」的唯一保证——
 * 如果先 await runWorkflow 再写，就退化成了原来的非流式行为。
 */
export function createAnalyzeStreamResponse(options: CreateAnalyzeStreamOptions): Response {
  const { requestId, round, budgetMs, startedAt, run } = options;
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;

  let timer: ReturnType<typeof setInterval> | null = null;
  let channel: NdjsonChannel | null = null;

  const stopHeartbeat = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const ch = new NdjsonChannel(controller);
      channel = ch;

      // ① 同步首字节：不 await 任何东西
      ch.write({ type: 'started', requestId, round, budgetMs });

      // ② 独立心跳：与模型调用无关，只保证连接持续有字节
      timer = setInterval(() => {
        ch.write({ type: 'heartbeat', elapsedMs: Date.now() - startedAt });
      }, heartbeatMs);

      // ③ 执行业务（不 await，避免 start 返回的 Promise 决定流生命周期）
      void (async () => {
        let outcome: AnalyzeRunOutcome;
        try {
          outcome = await run({
            stage: (trace) =>
              void ch.write({
                type: 'stage',
                stage: trace.stage,
                round: trace.round,
                ms: trace.durationMs,
                ok: trace.ok,
                llmCalls: trace.llmCalls ?? 0,
                productsPassed: trace.productsPassed,
                errorKind: trace.errorKind ?? null,
              }),
            llm: (record) =>
              void ch.write({
                type: 'progress',
                label: record.label,
                ms: record.durationMs,
                ok: record.ok,
                kind: record.kind ?? null,
                status: record.status ?? null,
              }),
          });
        } catch (err) {
          // run 不应抛；万一抛了，按 errors.ts 的统一映射收尾，绝不静默截断
          const mapped = toApiError(err);
          outcome = {
            ok: false,
            code: mapped.code,
            message: mapped.message,
            status: mapped.status,
          };
        }

        stopHeartbeat();

        if (outcome.ok) {
          ch.write({ type: 'result', data: outcome.result });
        } else {
          ch.write({
            type: 'error',
            code: outcome.code,
            message: outcome.message,
            status: outcome.status,
          });
        }
        ch.close();
      })();
    },
    cancel() {
      // 客户端断开：停止心跳、后续写入变 no-op。
      // 刻意**不**中断 run —— 传输层断开不改变业务执行结果，
      // 这与当前生产表现一致（客户端 60.6s 断开，函数仍跑到 98.9s 并写出 evt=done）。
      stopHeartbeat();
      channel?.markClosed();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': NDJSON_CONTENT_TYPE,
      // no-transform 明确禁止中间层压缩/改写（压缩器攒批是流式被"缓冲"的常见原因）
      'Cache-Control': 'no-store, no-transform',
      // 与 JSON 响应同名同值，保证两轮请求的诊断口径一致
      'x-request-id': requestId,
    },
  });
}
