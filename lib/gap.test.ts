import { describe, it, expect } from 'vitest';
import { analyzeGaps } from '@/lib/gap';
import type {
  ExtractedField,
  ExistingCoverage,
  GapAnalysis,
  InsuranceType,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M3 —— Coverage Gap Engine 回归测试。
 * 覆盖需求说明「十二」列出的 A–I 场景（J 即 M1/M2 回归，见 extraction/clarification 测试）。
 */

function field<T>(value: T, overrides: Partial<ExtractedField<T>> = {}): ExtractedField<T> {
  return { value, ...overrides };
}

function makeReq(overrides: Partial<StructuredRequirement> = {}): StructuredRequirement {
  return {
    intent: null,
    profile: {},
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
    ...overrides,
  };
}

function typesOf(gaps: GapAnalysis['gaps']): string[] {
  return gaps.map((g) => g.type);
}

function findGap(a: GapAnalysis, type: string) {
  return a.gaps.find((g) => g.type === type);
}

describe('M3 —— 医疗风险（medical）', () => {
  it('A. 明确医疗风险 + 无任何已有保障信息 → medical/potential', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: '我很担心以后住院花很多钱' }),
      }),
    );
    const g = findGap(a, 'medical');
    expect(g?.status).toBe('potential');
    expect(g?.evidence).toContain('我很担心以后住院花很多钱');
    expect(g?.missingInformation).toContain('已有保障情况（是否已有医疗费用相关保障）');
  });

  it('B. 明确医疗风险 + 明确没有相关保障 → medical/confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: '我很担心以后住院花很多钱' }),
        profile: {
          existingCoverage: field([] as ExistingCoverage[], {
            source: 'user_statement',
            evidence: '我没有商业医疗保险',
          }),
        },
      }),
    );
    const g = findGap(a, 'medical');
    expect(g?.status).toBe('confirmed');
    expect(g?.evidence).toContain('我很担心以后住院花很多钱');
    expect(g?.evidence).toContain('我没有商业医疗保险');
    expect(g?.missingInformation).toEqual([]);
  });

  it('C. 明确医疗风险 + 已有医疗保障但不足以判断充分 → 不产生 confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: '我担心住院花钱' }),
        profile: {
          existingCoverage: field(
            [{ insuranceType: '医疗险', coverageAmount: '待补充', coverageNature: 'commercial' } as ExistingCoverage],
            { source: 'user_statement', evidence: '我有百万医疗险' },
          ),
        },
      }),
    );
    const g = findGap(a, 'medical');
    expect(g?.status).not.toBe('confirmed');
    expect(g?.status).toBe('potential');
  });
});

describe('M3 —— 泛化表达不应制造具体缺口', () => {
  it('D. “我觉得保险很重要” → 不生成具体险种缺口', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '我觉得保险很重要', category: 'general', evidence: '我觉得保险很重要' },
        ],
      }),
    );
    expect(a.gaps).toEqual([]);
    expect(a.overallUncertainty).toBe('high');
  });
});

describe('M3 —— 意外 / 家庭责任 / 养老', () => {
  it('E. 意外导致收入中断的担忧 → accident', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('意外风险保障' as const, {
          evidence: '我担心意外受伤导致收入中断',
        }),
      }),
    );
    expect(typesOf(a.gaps)).toContain('accident');
  });

  it('F. 承担家庭经济责任（父母依赖其收入）→ life_family_responsibility', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('家庭责任' as const, {
          evidence: '父母主要靠我赡养，我要是出事家里就没人扛了',
        }),
      }),
    );
    const g = findGap(a, 'life_family_responsibility');
    expect(g).toBeDefined();
    expect(g?.status).toBe('potential');
  });

  it('G. 养老 / 长期资金需求 → retirement_long_term', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('养老现金流' as const, { evidence: '我担心退休以后养老钱不够' }),
      }),
    );
    expect(typesOf(a.gaps)).toContain('retirement_long_term');
  });
});

describe('M3 —— 证据不足与去重', () => {
  it('H. 无足够证据 → gaps 为空（不强行造缺口）', () => {
    const a = analyzeGaps(makeReq());
    expect(a.gaps).toEqual([]);
    expect(a.overallUncertainty).toBe('high');
  });

  it('H2. 仅弱/不确定表达 → 只输出 uncertain，不输出 confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          {
            content: '以后可能想买点医疗方面的保险',
            evidence: '以后可能想买点医疗方面的保险',
            tentative: true,
          },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g?.status).toBe('uncertain');
    expect(a.gaps.some((x) => x.status === 'confirmed')).toBe(false);
  });

  it('I. 同一风险被多次表达 → 不生成重复 gap', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: '担心住院花钱' }),
        profile: {
          goals: field(['医疗', '住院费用'], { source: 'user_statement', evidence: '目标' }),
        },
        extractedSignals: [{ content: '怕以后生病住院开销大', evidence: '怕以后生病住院开销大' }],
      }),
    );
    expect(a.gaps.filter((g) => g.type === 'medical')).toHaveLength(1);
  });
});

describe('M3 —— 关键不变量与整体不确定性', () => {
  it('confirmed 一定携带 evidence', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: '担心住院' }),
        profile: { existingCoverage: field([] as ExistingCoverage[], { evidence: '没有保险' }) },
      }),
    );
    for (const g of a.gaps) {
      if (g.status === 'confirmed') expect(g.evidence.length).toBeGreaterThan(0);
    }
  });

  it('多个缺口按领域去重，类型唯一', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: 'e1' }),
        profile: { goals: field(['养老'], { evidence: 'e2' }) },
      }),
    );
    const seen = new Set(a.gaps.map((g) => g.type));
    expect(seen.size).toBe(a.gaps.length);
  });

  it('overallUncertainty：全 confirmed → low', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('医疗费用保障' as const, { evidence: '担心住院' }),
        profile: { existingCoverage: field([] as ExistingCoverage[], { evidence: '没有保险' }) },
      }),
    );
    expect(a.overallUncertainty).toBe('low');
  });

  it('overallUncertainty：含 potential → medium', () => {
    const a = analyzeGaps(
      makeReq({ purchaseGoal: field('医疗费用保障' as const, { evidence: '担心住院' }) }),
    );
    expect(a.overallUncertainty).toBe('medium');
  });

  it('overallUncertainty：含 uncertain → high', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '可能想买医疗险', tentative: true }],
      }),
    );
    expect(a.overallUncertainty).toBe('high');
  });

  it('critical_illness：重疾风险关注 → critical_illness', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('重疾风险保障' as const, { evidence: '怕得了大病没钱治' }),
      }),
    );
    expect(typesOf(a.gaps)).toContain('critical_illness');
  });

  it('储蓄 / 财富传承 不映射到 M3 核心缺口', () => {
    const a = analyzeGaps(
      makeReq({ purchaseGoal: field('储蓄' as const, { evidence: '想存点钱' }) }),
    );
    expect(a.gaps).toEqual([]);
  });
});

describe('M3 —— 「赡养老人」不应误触发退休缺口（P1 回归）', () => {
  it('“需要赡养老人” 不触发 retirement_long_term，但保留 life_family_responsibility', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '需要赡养老人', evidence: '需要赡养老人' }],
      }),
    );
    expect(typesOf(a.gaps)).toContain('life_family_responsibility');
    expect(typesOf(a.gaps)).not.toContain('retirement_long_term');
  });

  it('“关注退休后的养老收入” 触发 retirement_long_term', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '关注退休后的养老收入', evidence: '关注退休后的养老收入' }],
      }),
    );
    expect(typesOf(a.gaps)).toContain('retirement_long_term');
  });

  it('“想准备养老金” 触发 retirement_long_term', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '想准备养老金', evidence: '想准备养老金' }],
      }),
    );
    expect(typesOf(a.gaps)).toContain('retirement_long_term');
  });

  it('同时提到赡养老人与自身养老 → 两者都识别', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '既要赡养老人，也要考虑自己的养老', evidence: '既要赡养老人，也要考虑自己的养老' },
        ],
      }),
    );
    expect(typesOf(a.gaps)).toContain('life_family_responsibility');
    expect(typesOf(a.gaps)).toContain('retirement_long_term');
  });
});

describe('M3 —— 否定表达不误触发家庭责任（P1-2）', () => {
  function gapsOf(content: string) {
    return analyzeGaps(makeReq({ extractedSignals: [{ content, evidence: content }] })).gaps;
  }

  it('「无子女」「暂无子女」→ 不触发 life_family_responsibility', () => {
    expect(typesOf(gapsOf('无子女'))).not.toContain('life_family_responsibility');
    expect(typesOf(gapsOf('暂无子女'))).not.toContain('life_family_responsibility');
  });

  it('「没有孩子」「不打算要孩子」→ 不触发（本身不含关键词）', () => {
    expect(typesOf(gapsOf('没有孩子'))).not.toContain('life_family_responsibility');
    expect(typesOf(gapsOf('不打算要孩子'))).not.toContain('life_family_responsibility');
  });

  it('「没有房贷」→ 不触发 life_family_responsibility', () => {
    expect(typesOf(gapsOf('没有房贷'))).not.toContain('life_family_responsibility');
  });

  it('「不需要赡养老人」→ 不触发 life_family_responsibility', () => {
    expect(typesOf(gapsOf('不需要赡养老人'))).not.toContain('life_family_responsibility');
  });

  it('「需要赡养老人」→ 仍触发 life_family_responsibility', () => {
    expect(typesOf(gapsOf('需要赡养老人'))).toContain('life_family_responsibility');
  });

  it('「有两个孩子，有房贷，需要承担家庭经济责任」→ 仍触发', () => {
    expect(typesOf(gapsOf('有两个孩子，有房贷，需要承担家庭经济责任'))).toContain('life_family_responsibility');
  });

  it('「家庭主要经济支柱」→ 仍触发', () => {
    expect(typesOf(gapsOf('家庭主要经济支柱'))).toContain('life_family_responsibility');
  });

  it('混合语义：既没有孩子，也没有房贷，但需要赡养老人 → 仍触发（赡养为正）', () => {
    expect(typesOf(gapsOf('既没有孩子，也没有房贷，但需要赡养老人'))).toContain('life_family_responsibility');
  });

  it('T07 场景：无子女 signal + 养老现金流 → 只触发 retirement，不触发 life_family_responsibility', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('养老现金流' as const, { evidence: '比较关注退休后的现金流' }),
        profile: { childrenCount: field(0, { evidence: '没有孩子' }) },
        extractedSignals: [{ content: '无子女', category: 'family_structure', evidence: '没有孩子' }],
      }),
    );
    expect(typesOf(a.gaps)).toContain('retirement_long_term');
    expect(typesOf(a.gaps)).not.toContain('life_family_responsibility');
  });
});

describe('M3 —— Coverage Audit（coverage_gap_check，P3-T04 Step 3）', () => {
  it('T04-A. 已有覆盖（社保+医疗险+重疾险）→ medical/critical 为 covered，无 confirmed gap', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        profile: {
          existingCoverage: field<ExistingCoverage[]>(
            [
              { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
              { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
              { insuranceType: '重疾险', coverageNature: 'commercial', coverageAmount: null },
            ],
            { source: 'user_statement', evidence: '我有社保，也买了医疗险和重疾险' },
          ),
        },
      }),
    );
    // covered：不产生这两个领域的 gap
    expect(typesOf(a.gaps)).not.toContain('medical');
    expect(typesOf(a.gaps)).not.toContain('critical_illness');
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
  });

  it('T04-B. 模糊已有保障（险种未知）→ 不判 absent，全部 unknown/uncertain', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        profile: {
          existingCoverage: field<ExistingCoverage[]>(
            [{ insuranceType: null, coverageNature: 'unknown', coverageAmount: null, note: '我买过一些保险' }],
            { source: 'user_statement', evidence: '我买过一些保险' },
          ),
        },
      }),
    );
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
    expect(a.gaps.every((g) => g.status === 'uncertain')).toBe(true);
  });

  it('T04-C. 无 existingCoverage → 不判缺失，全部 unknown/uncertain', () => {
    const a = analyzeGaps(makeReq({ intent: { kind: 'coverage_gap_check' } }));
    expect(a.gaps).toHaveLength(5);
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
    expect(a.gaps.every((g) => g.status === 'uncertain')).toBe(true);
  });

  it('T04-D. 有孩子但无寿险 → 不凭 childrenCount 推断 life_family_responsibility confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        profile: {
          childrenCount: field(2, { evidence: '有两个孩子' }),
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '医疗险' },
          ]),
        },
      }),
    );
    const lf = findGap(a, 'life_family_responsibility');
    expect(lf?.status).not.toBe('confirmed');
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
  });

  it('T04-E. 明确风险 + 明确无保障 → confirmed gap（evidence 同时含风险证据与 absence 证据）', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我很担心得大病' }),
        profile: {
          existingCoverage: field<ExistingCoverage[]>([], {
            source: 'user_statement',
            evidence: '我没有商业重疾险',
          }),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g?.status).toBe('confirmed');
    expect(g?.evidence).toContain('我很担心得大病');
    expect(g?.evidence).toContain('我没有商业重疾险');
    // 其余领域：有缺失但无明确风险需求 → 不 confirmed
    expect(a.gaps.filter((x) => x.status === 'confirmed').map((x) => x.type)).toEqual(['critical_illness']);
  });

  it('T04-F. coverage_gap_check 只做覆盖审计，不出现充分性/金额/购买语言', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
          ]),
        },
      }),
    );
    const text = [
      ...a.gaps.map((g) => g.reason),
      ...a.gaps.flatMap((g) => g.missingInformation),
      ...a.notes,
    ].join('');
    expect(text).not.toMatch(/保额|金额|够不够|购买|推荐|差额/);
    expect(typesOf(a.gaps)).not.toContain('medical');
  });
});

describe('M3 —— explicitlyMissingCoverage（T07 Step 2）', () => {
  it('A. existingCoverage=[医疗险] + explicitlyMissingCoverage=[重疾险] + 明确重疾风险 → confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我担心重大疾病导致收入中断' }),
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
          ]),
          explicitlyMissingCoverage: field<InsuranceType[]>(['重疾险'], {
            source: 'user_statement',
            evidence: '我没有重疾险',
          }),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g?.status).toBe('confirmed');
    expect(g?.evidence).toContain('我担心重大疾病导致收入中断');
    expect(g?.evidence).toContain('我没有重疾险');
  });

  it('B. existingCoverage=[医疗险] + explicitlyMissingCoverage=[] + 明确重疾风险 → potential', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我担心重大疾病导致收入中断' }),
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
          ]),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g?.status).toBe('potential');
  });

  it('C. 审计模式：explicitlyMissingCoverage=[重疾险] + 明确风险 → confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我担心重大疾病' }),
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
          ]),
          explicitlyMissingCoverage: field<InsuranceType[]>(['重疾险'], {
            source: 'user_statement',
            evidence: '我没有重疾险',
          }),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g?.status).toBe('confirmed');
  });

  it('D. existingCoverage=[医疗险, 重疾险] + 无明确缺失 → 不形成 critical confirmed gap', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
            { insuranceType: '重疾险', coverageNature: 'commercial', coverageAmount: null },
          ]),
        },
      }),
    );
    expect(a.gaps.some((g) => g.type === 'critical_illness' && g.status === 'confirmed')).toBe(false);
  });

  it('E. existingCoverage=[医疗险] 不自动产生明确缺失（没提到 ≠ 没有）', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我担心重大疾病' }),
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null },
          ]),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g?.status).toBe('potential');
    expect(g?.status).not.toBe('confirmed');
  });
});
