import { describe, it, expect } from 'vitest';
import { CLIENT_TIMEOUT_MS, describeFailure, waitingHint } from '@/lib/ui-feedback';

/**
 * 前端提示文案测试（纯函数）。
 * 关注：错误码 → 文案不混用；等待提示随时间推进；超时上限与后端预算协调。
 */
describe('前端错误提示', () => {
  it('已知错误码使用专门文案（不统一说成「网络错误」）', () => {
    expect(describeFailure('upstream_timeout', 'x')).toContain('超时');
    expect(describeFailure('upstream_rate_limited', 'x')).toContain('请求较多');
    expect(describeFailure('upstream_invalid_output', 'x')).toContain('无法解析');
    expect(describeFailure('analysis_budget_exceeded', 'x')).toContain('上限');
    expect(describeFailure('server_misconfigured', 'x')).toContain('配置');
  });

  it('未知 / 缺失错误码回退到兜底文案', () => {
    expect(describeFailure(undefined, '兜底')).toBe('兜底');
    expect(describeFailure('something_new', '兜底')).toBe('兜底');
  });

  it('每种错误码都有非空文案，且互不相同（避免用户看不出差别）', () => {
    const codes = [
      'upstream_timeout',
      'upstream_rate_limited',
      'upstream_auth',
      'server_misconfigured',
      'upstream_network',
      'upstream_error',
      'upstream_invalid_output',
      'analysis_budget_exceeded',
      'internal_error',
      'invalid_request',
    ];
    const messages = codes.map((c) => describeFailure(c, ''));
    for (const m of messages) expect(m.length).toBeGreaterThan(0);
    expect(new Set(messages).size).toBe(codes.length);
  });
});

describe('等待提示', () => {
  it('按等待时长分三段，且文案不重复', () => {
    const a = waitingHint(0);
    const b = waitingHint(29);
    const c = waitingHint(30);
    const d = waitingHint(59);
    const e = waitingHint(60);
    const f = waitingHint(600);

    expect(a).toBe(b);
    expect(c).toBe(d);
    expect(e).toBe(f);
    expect(new Set([a, c, e]).size).toBe(3);
  });

  it('不声称是真实进度（分钟级等待时提示语只说明「仍在进行」）', () => {
    expect(waitingHint(300)).toContain('仍在进行');
  });
});

describe('前端超时与后端预算的协调', () => {
  it('前端超时（240s）长于后端预算（210s），保证后端错误先到', () => {
    expect(CLIENT_TIMEOUT_MS).toBeGreaterThan(210_000);
  });

  it('前端超时不至于无限等待', () => {
    expect(CLIENT_TIMEOUT_MS).toBeLessThanOrEqual(300_000);
  });
});
