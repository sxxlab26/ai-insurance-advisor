import { describe, it, expect } from 'vitest';
import { buildAnalyzeBody } from '@/lib/analyze-payload';
import type { StructuredRequirement } from '@/lib/types';

/**
 * P4-S1 请求体契约测试。
 *
 * 「reset() 后快照被清空」的可观测后果就是：请求体里不再出现 baseRequirement，
 * 服务端据此回退 M1。组件的 setSnapshot(null) 是这一契约的入口，这里锁定契约本身。
 */

const snapshot = {
  intent: null,
  profile: {},
  decisionConstraints: {},
  userPreferences: {},
  extractedSignals: [],
  uncertainties: [],
  providedEvidence: [],
  missingCritical: [],
} as StructuredRequirement;

describe('buildAnalyzeBody —— 快照传递契约', () => {
  it('P1. 第 1 轮（无澄清回答、无快照）→ 只有 input，请求形状与修复前一致', () => {
    const body = buildAnalyzeBody('我有社保');
    expect(body).toEqual({ input: '我有社保' });
    expect('baseRequirement' in body).toBe(false);
    expect('clarificationAnswer' in body).toBe(false);
  });

  it('P2. 澄清轮携带快照 → baseRequirement 原样传出（同一引用）', () => {
    const body = buildAnalyzeBody('我有社保', '收入区间：20–30万元', snapshot);
    expect(body.clarificationAnswer).toBe('收入区间：20–30万元');
    expect(body.baseRequirement).toBe(snapshot);
  });

  it('P3. 快照为 null（reset 之后 / 第 1 轮）→ 不发送该字段', () => {
    const body = buildAnalyzeBody('我有社保', '收入区间：20–30万元', null);
    expect('baseRequirement' in body).toBe(false);
  });

  it('P4. 快照为 undefined → 不发送该字段（旧客户端行为不变）', () => {
    const body = buildAnalyzeBody('我有社保', '收入区间：20–30万元', undefined);
    expect('baseRequirement' in body).toBe(false);
  });

  it('P5. 开始新一份需求 → 上一轮的快照不会带进新请求（reset 清空 + 第 1 轮分支不带快照）', () => {
    // reset() 的效果：快照引用被清空，新需求走 handleStart → analyze(text)（不传 baseRequirement）
    let currentSnapshot: StructuredRequirement | null = snapshot;
    expect(currentSnapshot).not.toBeNull();
    currentSnapshot = null; // reset()

    const body = buildAnalyzeBody('我今年 30 岁，想看看家庭保障', undefined, currentSnapshot);
    expect(body).toEqual({ input: '我今年 30 岁，想看看家庭保障' });
    expect('baseRequirement' in body).toBe(false);
  });
});
