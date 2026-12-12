/**
 * LLM 传输层（服务端专用）。
 *
 * 使用原生 fetch 直连芯云 AI 聚合平台（OpenAI-compatible Chat Completions API），不引入 SDK。
 * API Key 仅从 process.env.XINYUN_API_KEY 读取，绝不进入客户端 bundle 或源码常量。
 *
 * 本层负责三件事：
 * 1. 单次调用超时（AbortController，可被整体请求预算进一步收紧）；
 * 2. 错误分类（timeout / network / http / parse / config），交由上层映射成稳定错误码；
 * 3. 调用级观测（耗时 / 成功失败 / token 用量），供服务端结构化日志使用。
 * 不做自动重试：重试会把一次慢请求放大成多次慢请求，且会掩盖上游问题。
 */

import { LlmError, type LlmErrorKind } from '@/lib/errors';

const MODEL = 'kimi-k3';
const API_URL = 'https://xinyuntoken.com/v1/chat/completions';

/**
 * 单次调用默认超时：仅在调用方没有显式传 timeoutMs 时生效。
 * 生产路径的每个阶段都通过 LLM_TIMEOUT_MS 显式指定超时，不依赖本值。
 * 依据：真实模型单次耗时实测 15–90s 区间（含 38.4s / 54.3s / 峰值 ~90s），
 * 取 120s 作为「给正常响应留足余量」的兜底，而不是把超时当作提速手段。
 */
export const DEFAULT_LLM_TIMEOUT_MS = 120_000;

/** 默认输出上限：保持与原实现一致，本轮不做未经平台确认的收紧 */
const DEFAULT_MAX_TOKENS = 16_000;

/**
 * 上游标记「输出已达 max_tokens 上限、被截断」的 finish_reason 取值。
 * OpenAI 兼容网关对同一语义有多种写法（length / max_tokens / max_output_tokens），
 * 这里全部按截断处理：截断的 content 往往仍是一段「看起来像 JSON」的半截文本，
 * 若当成成功返回，上层会解析失败并静默降级成空结果。
 */
const TRUNCATED_FINISH_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens']);

/** 上游标记「内容被安全策略拦截、没有可用文本」的取值 */
const BLOCKED_FINISH_REASONS = new Set(['content_filter', 'safety']);

/**
 * 按任务类型区分的单次超时（ms）。输出越长、思考越多的阶段给得越宽。
 *
 * 关键约束：这两个阶段的预算处境相反，不能共用一个值 ——
 * - M1 只出现在第一轮，此时请求里没有其它模型调用，可独占预算 → 给足 180s；
 * - M2 出现在第二轮，必须与 M3.5 / M4 分享 210s 预算 → 收到 90s。
 */
export const LLM_TIMEOUT_MS = {
  /** M1 需求提取：输出结构最大（实测 1507–3937 completion tokens / 45.7–103.9s） */
  extract: 180_000,
  /** M2 澄清回答的自由文本合并：输出比 M1 小一个量级（实测 1174 tokens / 36.5s） */
  merge: 90_000,
  /** M3.5 已有保障分析：单条输出很小，但仍在同一模型上 */
  coverage: 90_000,
  /** M4 语义匹配：单条输出最小 */
  semantic: 90_000,
  /** M5 解释（当前 workflow 未启用） */
  explain: 90_000,
} as const;

/** 上游返回的 token 用量（OpenAI 兼容字段，缺失则为 undefined，不做推断） */
export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

/** 一次模型调用的观测记录（由 completeText 在结束/失败时上报） */
export interface LlmCallRecord {
  /** 调用点标签，如 m1.extract / m35.research / m4.match */
  label: string;
  durationMs: number;
  ok: boolean;
  kind?: LlmErrorKind;
  /** 上游 HTTP 状态码（kind === 'http' 时） */
  status?: number;
  usage?: LlmUsage;
}

export type LlmCallObserver = (record: LlmCallRecord) => void;

export interface LlmCallOptions {
  /** 调用点标签（用于日志归因） */
  label?: string;
  /** 单次超时；缺省用 DEFAULT_LLM_TIMEOUT_MS */
  timeoutMs?: number;
  /** 输出上限；缺省 16000 */
  maxTokens?: number;
  /** 本次 HTTP 请求的整体截止时间（epoch ms）；剩余时间不足时会收紧单次超时 */
  deadline?: number;
  /** 调用级观测回调 */
  observer?: LlmCallObserver;
}

/** 计算本次调用实际可用的超时：单次上限与请求剩余预算取小 */
function resolveTimeout(options: LlmCallOptions): { timeoutMs: number; exhausted: boolean } {
  const base = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const deadline = options.deadline;
  if (typeof deadline === 'number' && Number.isFinite(deadline)) {
    const remaining = deadline - Date.now();
    // 剩余预算不足以完成一次有意义的调用 → 直接判为预算耗尽
    if (remaining < 1000) return { timeoutMs: 0, exhausted: true };
    return { timeoutMs: Math.min(base, remaining), exhausted: false };
  }
  return { timeoutMs: base, exhausted: false };
}

function readUsage(raw: unknown): LlmUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as Record<string, unknown>;
  const pick = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  const usage: LlmUsage = {
    promptTokens: pick(u.prompt_tokens),
    completionTokens: pick(u.completion_tokens),
    totalTokens: pick(u.total_tokens),
  };
  if (usage.promptTokens === undefined && usage.completionTokens === undefined && usage.totalTokens === undefined) {
    return undefined;
  }
  return usage;
}

/**
 * 调一次 LLM，返回其文本输出。
 * 超时 / 网络 / 鉴权 / 非 2xx / 响应非 JSON 一律抛 LlmError（带 kind），不再统一成模糊错误。
 */
export async function completeText(
  system: string,
  user: string,
  options: LlmCallOptions = {},
): Promise<string> {
  const label = options.label ?? 'llm';
  const startedAt = Date.now();

  const report = (record: Omit<LlmCallRecord, 'label' | 'durationMs'>): void => {
    if (!options.observer) return;
    try {
      options.observer({ label, durationMs: Date.now() - startedAt, ...record });
    } catch {
      // 观测回调自身的异常绝不影响主流程
    }
  };

  const apiKey = process.env.XINYUN_API_KEY;
  if (!apiKey) {
    report({ ok: false, kind: 'config' });
    throw new LlmError('config', 'XINYUN_API_KEY 未配置');
  }

  const { timeoutMs, exhausted } = resolveTimeout(options);
  if (exhausted) {
    // 请求预算已耗尽：立刻失败，不再发起必然超时的上游请求
    report({ ok: false, kind: 'timeout' });
    throw new LlmError('timeout', '本次请求的剩余时间不足，已跳过模型调用');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: MODEL,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        report({ ok: false, kind: 'timeout' });
        throw new LlmError('timeout', `LLM 请求超时（${timeoutMs}ms）`, { cause: err });
      }
      report({ ok: false, kind: 'network' });
      throw new LlmError('network', `LLM 网络请求失败：${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      report({ ok: false, kind: 'http', status: res.status });
      throw new LlmError('http', `LLM API ${res.status}: ${detail.slice(0, 500)}`, {
        status: res.status,
        detail: detail.slice(0, 500),
      });
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch (err) {
      if (controller.signal.aborted) {
        report({ ok: false, kind: 'timeout' });
        throw new LlmError('timeout', `LLM 响应读取超时（${timeoutMs}ms）`, { cause: err });
      }
      report({ ok: false, kind: 'parse' });
      throw new LlmError('parse', 'LLM 响应不是合法 JSON', { cause: err });
    }

    const payload = data as {
      choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
      usage?: unknown;
    } | null;
    const usage = readUsage(payload?.usage);
    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;
    // 网关可能返回 null / 缺省 / 其它取值（stop / eos / end_turn / tool_calls ...）：
    // 只把「明确截断」与「明确拦截」当作失败，其余一律不误判。
    const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined;

    if (finishReason !== undefined && TRUNCATED_FINISH_REASONS.has(finishReason)) {
      // 输出被截断：content 可能是一段半截 JSON，绝不能当成成功结果往上传
      report({ ok: false, kind: 'parse', usage });
      throw new LlmError('parse', `LLM 输出被截断（finish_reason=${finishReason}）`, {
        detail: `finish_reason=${finishReason}`,
      });
    }

    if (finishReason !== undefined && BLOCKED_FINISH_REASONS.has(finishReason)) {
      report({ ok: false, kind: 'parse', usage });
      throw new LlmError('parse', `LLM 输出被拦截（finish_reason=${finishReason}）`, {
        detail: `finish_reason=${finishReason}`,
      });
    }

    if (typeof content !== 'string' || content.trim() === '') {
      // 上游报 200 但没有任何可用文本：不能让上层把空字符串当成正常结果
      report({ ok: false, kind: 'parse', usage });
      throw new LlmError('parse', 'LLM 返回内容为空', {
        detail: finishReason === undefined ? undefined : `finish_reason=${finishReason}`,
      });
    }

    report({ ok: true, usage });
    return content;
  } catch (err) {
    if (err instanceof LlmError) throw err;
    // 兜底：任何未分类异常都不伪装成上游错误
    report({ ok: false, kind: 'network' });
    throw new LlmError('network', err instanceof Error ? err.message : String(err), { cause: err });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调一次 LLM 并要求其输出 JSON，解析为 T。
 * 复用 completeText 的调用机制；解析失败抛 kind='parse' 的 LlmError，由调用方决定兜底。
 */
export async function completeJson<T>(
  system: string,
  user: string,
  options: LlmCallOptions = {},
): Promise<T> {
  const raw = await completeText(system, user, options);
  return parseJsonOutput<T>(raw);
}

/** 从 LLM 文本中提取并解析 JSON 对象（剥离代码块 / 前后缀，防御式） */
function parseJsonOutput<T>(raw: string): T {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

  if (text === '') {
    throw new LlmError('parse', 'LLM 返回内容为空');
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    // 尝试提取首个 {...} 子串
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as T;
      } catch {
        throw new LlmError('parse', 'LLM 返回内容无法解析为 JSON');
      }
    }
    throw new LlmError('parse', 'LLM 返回内容无法解析为 JSON');
  }
}
