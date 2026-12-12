import { describe, it, expect } from 'vitest';
import { LlmError, WorkflowBudgetError, toApiError } from '@/lib/errors';

/**
 * 错误映射测试：确认「超时 / 限流 / 鉴权 / 上游错误 / 解析失败 / 预算耗尽」
 * 各自映射到稳定错误码与合适的 HTTP 状态码，且不会把失败伪装成 200。
 */
describe('toApiError —— 错误 → HTTP 状态码 + 稳定错误码', () => {
  it('模型超时 → 504 upstream_timeout', () => {
    const out = toApiError(new LlmError('timeout', 'LLM 请求超时（90000ms）'));
    expect(out.status).toBe(504);
    expect(out.code).toBe('upstream_timeout');
    expect(out.message).toContain('超时');
  });

  it('上游 401 → 502 upstream_auth', () => {
    const out = toApiError(new LlmError('http', 'LLM API 401: invalid token', { status: 401 }));
    expect(out.status).toBe(502);
    expect(out.code).toBe('upstream_auth');
  });

  it('上游 429 → 503 upstream_rate_limited', () => {
    const out = toApiError(new LlmError('http', 'LLM API 429: rate limit', { status: 429 }));
    expect(out.status).toBe(503);
    expect(out.code).toBe('upstream_rate_limited');
  });

  it('上游 500 → 502 upstream_error', () => {
    const out = toApiError(new LlmError('http', 'LLM API 500', { status: 500 }));
    expect(out.status).toBe(502);
    expect(out.code).toBe('upstream_error');
  });

  it('上游网关 504 → 504 upstream_timeout', () => {
    const out = toApiError(new LlmError('http', 'LLM API 504', { status: 504 }));
    expect(out.status).toBe(504);
    expect(out.code).toBe('upstream_timeout');
  });

  it('网络错误 → 502 upstream_network', () => {
    const out = toApiError(new LlmError('network', 'ECONNRESET'));
    expect(out.status).toBe(502);
    expect(out.code).toBe('upstream_network');
  });

  it('输出解析失败 → 502 upstream_invalid_output', () => {
    const out = toApiError(new LlmError('parse', 'LLM 返回内容无法解析为 JSON'));
    expect(out.status).toBe(502);
    expect(out.code).toBe('upstream_invalid_output');
  });

  it('缺少 API Key → 500 server_misconfigured', () => {
    const out = toApiError(new LlmError('config', 'XINYUN_API_KEY 未配置'));
    expect(out.status).toBe(500);
    expect(out.code).toBe('server_misconfigured');
  });

  it('整体预算耗尽 → 504 analysis_budget_exceeded', () => {
    const out = toApiError(new WorkflowBudgetError('m4', 210_123));
    expect(out.status).toBe(504);
    expect(out.code).toBe('analysis_budget_exceeded');
  });

  it('未知异常 → 500 internal_error，不猜测原因', () => {
    const out = toApiError(new Error('something odd'));
    expect(out.status).toBe(500);
    expect(out.code).toBe('internal_error');
  });

  it('所有映射的状态码都不是 200/2xx（失败不会被伪装成成功）', () => {
    const errs = [
      new LlmError('timeout', 't'),
      new LlmError('network', 'n'),
      new LlmError('parse', 'p'),
      new LlmError('config', 'c'),
      new LlmError('http', 'h', { status: 401 }),
      new LlmError('http', 'h', { status: 429 }),
      new LlmError('http', 'h', { status: 503 }),
      new WorkflowBudgetError('m1', 1),
      new Error('x'),
    ];
    for (const err of errs) {
      const out = toApiError(err);
      expect(out.status).toBeGreaterThanOrEqual(400);
      expect(out.message.length).toBeGreaterThan(0);
    }
  });
});
