/**
 * 错误模型与 HTTP 映射（服务端专用，无任何依赖）。
 *
 * 目的：让「模型超时 / 上游 HTTP 错误 / 网络错误 / 输出解析失败 / 预算耗尽」
 * 在传输层被明确区分，而不是被统一包成一句「内部处理失败」。
 * 路由层只做映射，不重新判断错误类型。
 */

/** LLM 调用失败的分类 */
export type LlmErrorKind = 'timeout' | 'network' | 'http' | 'parse' | 'config';

/** LLM 传输层错误：保留 kind / status，便于上层分级处理与日志归类 */
export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  /** 上游 HTTP 状态码（kind === 'http' 时有值） */
  readonly status?: number;
  /** 上游返回体摘要（已截断，仅用于日志，不回传给浏览器） */
  readonly detail?: string;

  constructor(
    kind: LlmErrorKind,
    message: string,
    extra: { status?: number; detail?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'LlmError';
    this.kind = kind;
    this.status = extra.status;
    this.detail = extra.detail;
    if (extra.cause !== undefined) this.cause = extra.cause;
  }
}

/** 整体请求预算耗尽（各阶段耗时之和超过本次请求允许的上限） */
export class WorkflowBudgetError extends Error {
  readonly stage: string;
  /** 触发时已用掉的请求时间（ms），仅用于日志 */
  readonly elapsedMs: number;

  constructor(stage: string, elapsedMs: number) {
    super(`分析用时超过本次请求预算，已在 ${stage} 阶段前停止（已用 ${elapsedMs}ms）`);
    this.name = 'WorkflowBudgetError';
    this.stage = stage;
    this.elapsedMs = elapsedMs;
  }
}

/** 对外的稳定错误码（前端据此区分提示文案） */
export type ApiErrorCode =
  | 'invalid_request'
  | 'upstream_timeout'
  | 'upstream_rate_limited'
  | 'upstream_auth'
  | 'upstream_network'
  | 'upstream_error'
  | 'upstream_invalid_output'
  | 'server_misconfigured'
  | 'analysis_budget_exceeded'
  | 'internal_error';

export interface ApiErrorPayload {
  status: number;
  code: ApiErrorCode;
  /** 可直接展示给用户的中文说明（不含内部细节 / 上游报文） */
  message: string;
}

/**
 * 把内部错误映射为「HTTP 状态码 + 稳定错误码 + 用户可读文案」。
 * 未识别的异常一律 internal_error（500），不猜测原因。
 */
export function toApiError(err: unknown): ApiErrorPayload {
  if (err instanceof WorkflowBudgetError) {
    return {
      status: 504,
      code: 'analysis_budget_exceeded',
      message: '本次分析用时超过了单次请求的上限，已经停止。可以稍后重试。',
    };
  }

  if (err instanceof LlmError) {
    switch (err.kind) {
      case 'timeout':
        return {
          status: 504,
          code: 'upstream_timeout',
          message: '模型响应超时，本次分析没有完成。可以稍后重试。',
        };
      case 'network':
        return {
          status: 502,
          code: 'upstream_network',
          message: '与模型服务的连接失败，本次分析没有完成。请稍后重试。',
        };
      case 'parse':
        return {
          status: 502,
          code: 'upstream_invalid_output',
          message: '模型返回的内容无法解析，本次分析没有完成。可以重试。',
        };
      case 'config':
        return {
          status: 500,
          code: 'server_misconfigured',
          message: '服务端的模型配置不完整，暂时无法分析。请联系维护者。',
        };
      case 'http':
        if (err.status === 401 || err.status === 403) {
          return {
            status: 502,
            code: 'upstream_auth',
            message: '模型服务的凭据无效或已过期，本次分析没有完成。请联系维护者。',
          };
        }
        if (err.status === 429) {
          return {
            status: 503,
            code: 'upstream_rate_limited',
            message: '模型服务当前请求过多，请等几十秒后再试。',
          };
        }
        if (err.status === 504) {
          return {
            status: 504,
            code: 'upstream_timeout',
            message: '模型服务响应超时，本次分析没有完成。可以稍后重试。',
          };
        }
        return {
          status: 502,
          code: 'upstream_error',
          message: '模型服务返回了错误，本次分析没有完成。可以稍后重试。',
        };
    }
  }

  return {
    status: 500,
    code: 'internal_error',
    message: '分析过程中出现内部错误，本次分析没有完成。可以重试。',
  };
}
