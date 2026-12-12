import { describe, it, expect } from 'vitest';
import { parseExtractionResult } from '@/lib/extraction';
import { mergeAnswer } from '@/lib/clarification';
import type { ExistingCoverage, StructuredRequirement } from '@/lib/types';

/**
 * M1/M2 → M3.5 数据链路测试：existingCoverage 的提取归一化与澄清合并。
 * 只测确定性解析（parseExtractionResult / mergeAnswer），不调用真实 LLM。
 */

function json(obj: unknown): string {
  return JSON.stringify(obj);
}

function existingCoverageOf(raw: string): ExistingCoverage[] | undefined {
  const out = parseExtractionResult(raw);
  return out.profile.existingCoverage?.value as ExistingCoverage[] | undefined;
}

function emptyRequirement(): StructuredRequirement {
  return {
    intent: null,
    profile: {},
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

/** 构造一个 profile.existingCoverage 为给定值（undefined = 无该字段）的需求 */
function reqWithCoverage(value?: ExistingCoverage[]): StructuredRequirement {
  const profile: StructuredRequirement['profile'] = {};
  if (value !== undefined) profile.existingCoverage = { value };
  return {
    intent: null,
    profile,
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

describe('existingCoverage 提取归一化（parseExtractionResult）', () => {
  it('a. 社保 + 30万重疾险 → 两条已有保障，来源/保额正确保留', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: {
            value: [
              { insuranceType: '医疗险', coverageAmount: null, note: '社保' },
              { insuranceType: '重疾险', coverageAmount: '30万' },
            ],
            source: 'user_statement',
            evidence: '我有社保，还有一份30万重疾险',
          },
        },
      }),
    );
    expect(ec).toHaveLength(2);
    expect(ec![0]).toEqual({ insuranceType: '医疗险', coverageAmount: null, note: '社保', coverageNature: 'social_security' });
    expect(ec![1]).toEqual({ insuranceType: '重疾险', coverageAmount: '30万', coverageNature: 'commercial' });
  });

  /**
   * R1 语义修正（旧断言锁定的是被修复的缺陷本身）：
   * 空数组曾被保留为 `[]`，下游 gap.ts 把它读成「用户明确没有任何保障」，
   * 于是「M1 没提取到保障」会被判成明确缺失。现在 empty → 字段缺省（UNKNOWN），
   * 「明确没有」只能由 explicitlyMissingCoverage 表达。
   */
  it('b. 没有已有保障（空数组）→ existingCoverage 缺省（undefined），即 UNKNOWN', () => {
    const ec = existingCoverageOf(
      json({ profile: { existingCoverage: { value: [], source: 'user_statement', evidence: '我没有保险' } } }),
    );
    expect(ec).toBeUndefined();
  });

  it('b2. 空数组不会被改写成 explicitlyMissingCoverage（两种事实不可互相顶替）', () => {
    const out = parseExtractionResult(
      json({ profile: { existingCoverage: { value: [], source: 'user_statement', evidence: '我没有保险' } } }),
    );
    expect(out.profile.existingCoverage).toBeUndefined();
    expect(out.profile.explicitlyMissingCoverage).toBeUndefined();
  });

  it('c. 没有商业医疗险但有社保 → 社保条目保留，非空', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: {
            value: [{ insuranceType: '医疗险', coverageAmount: null, note: '社保' }],
            source: 'user_statement',
            evidence: '没有商业医疗险，但有社保',
          },
        },
      }),
    );
    expect(ec).toHaveLength(1);
    expect(ec![0].note).toBe('社保');
    expect(ec![0].insuranceType).toBe('医疗险');
  });

  it('d. 公司团险无法判领域 → insuranceType null + note；补充医疗 → 医疗险 + note', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: [
            { insuranceType: null, coverageAmount: null, note: '公司团险' },
            { insuranceType: '医疗险', coverageAmount: null, note: '公司补充医疗' },
          ],
        },
      }),
    );
    expect(ec).toHaveLength(2);
    expect(ec![0]).toEqual({ insuranceType: null, coverageAmount: null, note: '公司团险', coverageNature: 'unknown' });
    expect(ec![1].insuranceType).toBe('医疗险');
    expect(ec![1].note).toBe('公司补充医疗');
  });

  it('兜底容错：模型输出非法险种「社保」→ 归一化为医疗险 + note（不伪装商业医疗险）', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: [{ insuranceType: '社保', coverageAmount: null }],
        },
      }),
    );
    expect(ec).toHaveLength(1);
    expect(ec![0].insuranceType).toBe('医疗险');
    expect(ec![0].note).toBe('社保');
  });

  it('兜底容错：保额哨兵「待补充」→ 归一化为 null', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: [{ insuranceType: '重疾险', coverageAmount: '待补充' }],
        },
      }),
    );
    expect(ec![0].coverageAmount).toBeNull();
  });

  it('无信息项被丢弃；不编造 company/productName', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: [
            { insuranceType: '医疗险', coverageAmount: null },
            {}, // 完全无信息 → 丢弃
          ],
        },
      }),
    );
    expect(ec).toHaveLength(1);
    expect(ec![0].company).toBeUndefined();
    expect(ec![0].productName).toBeUndefined();
  });
});

describe('existingCoverage 兜底不扫描 note（P2-2）', () => {
  it('「自己的保险，来源未说明」→ insuranceType null + unknown', () => {
    const ec = existingCoverageOf(
      json({
        profile: {
          existingCoverage: [
            { insuranceType: null, coverageAmount: null, note: '「自己的保险」——具体险种、保额、保险来源（社保/团险/商业险）均未说明' },
          ],
        },
      }),
    );
    expect(ec).toHaveLength(1);
    expect(ec![0].insuranceType).toBeNull();
    expect(ec![0].coverageNature).toBe('unknown');
  });

  it('「有一份保险但不知道是什么」→ null + unknown', () => {
    const ec = existingCoverageOf(
      json({ profile: { existingCoverage: [{ insuranceType: null, coverageAmount: null, note: '有一份保险，但不知道是什么' }] } }),
    );
    expect(ec![0].insuranceType).toBeNull();
    expect(ec![0].coverageNature).toBe('unknown');
  });

  it('「我有一份医疗险」→ 医疗险（明确险种仍正常）', () => {
    const ec = existingCoverageOf(
      json({ profile: { existingCoverage: [{ insuranceType: '医疗险', coverageAmount: null, note: '医疗险' }] } }),
    );
    expect(ec![0].insuranceType).toBe('医疗险');
  });

  it('「我有50万重疾险」→ 重疾险', () => {
    const ec = existingCoverageOf(
      json({ profile: { existingCoverage: [{ insuranceType: '重疾险', coverageAmount: '50万' }] } }),
    );
    expect(ec![0].insuranceType).toBe('重疾险');
    expect(ec![0].coverageAmount).toBe('50万');
  });

  it('「我有社保」→ 医疗险 + social_security', () => {
    const ec = existingCoverageOf(
      json({ profile: { existingCoverage: [{ insuranceType: '医疗险', coverageAmount: null, note: '社保' }] } }),
    );
    expect(ec![0].insuranceType).toBe('医疗险');
    expect(ec![0].coverageNature).toBe('social_security');
  });
});

describe('M2 澄清合并 existingCoverage', () => {
  const socialSecurity: ExistingCoverage = { insuranceType: '医疗险', coverageAmount: null, note: '社保', coverageNature: 'social_security' };

  it('e. 澄清回答中的 existingCoverage 正确并入原需求', () => {
    const base = emptyRequirement();
    const answer = parseExtractionResult(
      json({
        profile: {
          existingCoverage: {
            value: [{ insuranceType: '重疾险', coverageAmount: '30万' }],
            source: 'user_confirmed',
            evidence: '我有一份30万重疾险',
          },
        },
      }),
    );
    const merged = mergeAnswer(base, answer);
    const ec = merged.profile.existingCoverage?.value as ExistingCoverage[] | undefined;
    expect(ec).toHaveLength(1);
    expect(ec![0]).toEqual({ insuranceType: '重疾险', coverageAmount: '30万', coverageNature: 'commercial' });
  });

  it('Case1：原非空 + 新答案空数组 → 保留原值', () => {
    const base = reqWithCoverage([socialSecurity]);
    const merged = mergeAnswer(base, reqWithCoverage([]));
    expect(merged.profile.existingCoverage?.value).toEqual([socialSecurity]);
  });

  it('Case2：原非空 + 新答案无 existingCoverage → 保留原值', () => {
    const base = reqWithCoverage([socialSecurity]);
    const merged = mergeAnswer(base, emptyRequirement());
    expect(merged.profile.existingCoverage?.value).toEqual([socialSecurity]);
  });

  /**
   * P4-S2 语义变更（旧断言锁定的是被修复的缺陷本身）：
   * 旧行为「原非空 + 新答案提供新的已有保障 → 整表覆盖为新值」会把社保记录直接删掉，
   * 正是本轮要修的「补充一条 → 其它记录丢失」。现在改为增量合并：
   * 性质/险种都不同的两条各自独立保留，顺序稳定（原记录在前）。
   */
  it('Case3：原非空 + 新答案提供另一类保障 → 两条都保留（不再整表替换）', () => {
    const base = reqWithCoverage([socialSecurity]);
    const newCoverage: ExistingCoverage = { insuranceType: '重疾险', coverageAmount: '50万', coverageNature: 'commercial' };
    const merged = mergeAnswer(base, reqWithCoverage([newCoverage]));
    expect(merged.profile.existingCoverage?.value).toEqual([socialSecurity, newCoverage]);
  });

  it('Case4：原为空数组 + 新答案空数组 → 仍为空', () => {
    const base = reqWithCoverage([]);
    const merged = mergeAnswer(base, reqWithCoverage([]));
    expect(merged.profile.existingCoverage?.value).toEqual([]);
  });
});
