import { describe, it, expect } from 'vitest';

/**
 * P1-1 A：M1 / M2 超时拆分与请求预算分层。
 *
 * 这里只锁定「常量之间的相对关系」这一不变量 —— 数值本身不是目的，
 * 目的是不让后续改动把某一层又压回互相冲突的状态：
 *   M1 单次 180 < 第一轮预算 190 < 前端 240 < 平台 maxDuration 300
 *   M2 单次 90 + M4 单次 90 ≤ 第二轮预算 210
 */

import { DEFAULT_LLM_TIMEOUT_MS, LLM_TIMEOUT_MS } from '@/lib/llm';
import { CLIENT_TIMEOUT_MS } from '@/lib/ui-feedback';
import { maxDuration, REQUEST_BUDGET_MS, ROUND1_BUDGET_MS } from '@/app/api/analyze/route';

describe('LLM_TIMEOUT_MS —— 阶段级超时（P1-1 A）', () => {
  it('M1 extract = 180s，且严格大于 M2 merge 的 90s', () => {
    expect(LLM_TIMEOUT_MS.extract).toBe(180_000);
    expect(LLM_TIMEOUT_MS.merge).toBe(90_000);
    expect(LLM_TIMEOUT_MS.extract).toBeGreaterThan(LLM_TIMEOUT_MS.merge);
  });

  it('M2 merge 与 M4 semantic 一致（第二轮同类单次调用）', () => {
    expect(LLM_TIMEOUT_MS.merge).toBe(LLM_TIMEOUT_MS.semantic);
  });

  it('coverage / semantic / explain 仍为 90s（本次未调整）', () => {
    expect(LLM_TIMEOUT_MS.coverage).toBe(90_000);
    expect(LLM_TIMEOUT_MS.semantic).toBe(90_000);
    expect(LLM_TIMEOUT_MS.explain).toBe(90_000);
  });

  it('未显式指定超时的兜底值仍为 120s', () => {
    expect(DEFAULT_LLM_TIMEOUT_MS).toBe(120_000);
  });
});

describe('请求预算 —— 轮次分层（P1-1 A）', () => {
  it('第一轮预算 190s，大于 M1 的单次上限 180s（留出序列化与日志余量）', () => {
    expect(ROUND1_BUDGET_MS).toBe(190_000);
    expect(ROUND1_BUDGET_MS).toBeGreaterThan(LLM_TIMEOUT_MS.extract);
  });

  it('第一轮预算小于前端超时（后端先返回可读错误，而不是被前端 abort）', () => {
    expect(ROUND1_BUDGET_MS).toBeLessThan(CLIENT_TIMEOUT_MS);
  });

  it('第二轮预算仍为 210s，且小于前端超时', () => {
    expect(REQUEST_BUDGET_MS).toBe(210_000);
    expect(REQUEST_BUDGET_MS).toBeLessThan(CLIENT_TIMEOUT_MS);
  });

  it('第二轮预算不低于「M2 + 一次 M4」的上限之和（失败降级后仍有预算跑完）', () => {
    expect(LLM_TIMEOUT_MS.merge + LLM_TIMEOUT_MS.semantic).toBeLessThanOrEqual(REQUEST_BUDGET_MS);
  });

  it('maxDuration 仍为 300s，且两层预算都在平台上限之内', () => {
    expect(maxDuration).toBe(300);
    expect(REQUEST_BUDGET_MS).toBeLessThan(maxDuration * 1000);
    expect(ROUND1_BUDGET_MS).toBeLessThan(maxDuration * 1000);
  });

  it('时限链单调：extract < 第一轮预算 < 前端 < 平台上限', () => {
    expect(LLM_TIMEOUT_MS.extract).toBeLessThan(ROUND1_BUDGET_MS);
    expect(ROUND1_BUDGET_MS).toBeLessThan(CLIENT_TIMEOUT_MS);
    expect(CLIENT_TIMEOUT_MS).toBeLessThan(maxDuration * 1000);
  });
});
