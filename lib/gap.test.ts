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
          // 「明确没有」必须走 explicitlyMissingCoverage；existingCoverage 不承载否定语义（R1）
          explicitlyMissingCoverage: field<InsuranceType[]>(['医疗险'], {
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
        profile: {
          explicitlyMissingCoverage: field<InsuranceType[]>(['医疗险'], { evidence: '没有保险' }),
        },
      }),
    );
    // 前提自证：本用例确实产生了 confirmed（否则下一条不变量断言会空转）
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(true);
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
        profile: {
          explicitlyMissingCoverage: field<InsuranceType[]>(['医疗险'], { evidence: '没有保险' }),
        },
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
          explicitlyMissingCoverage: field<InsuranceType[]>(['重疾险'], {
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

// ═══════════════════════════════════════════════════════════════
// P2 修复回归：保障主体识别（家庭成员保障 ≠ 本人风险）
//
// 真实缺陷：用户说「父母目前都有基本医疗保险」，系统仅因信号含「医疗」
// 就生成 medical/potential，并把父母原话写成本人的风险证据。
// ═══════════════════════════════════════════════════════════════

describe('M3 —— 保障主体识别（P2 回归）', () => {
  it('P2-1. 本人医疗风险表达 → 正常识别为本人医疗方向', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '我很担心住院和手术的自费部分', evidence: '我很担心住院和手术的自费部分' },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    expect(g?.status).toBe('potential');
    expect(g?.evidence).toContain('我很担心住院和手术的自费部分');
  });

  it('P2-2. 只提到父母有医保 → 不生成用户本人的医疗风险信号', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          {
            content: '父母均有基本医疗保险',
            category: 'family_situation',
            evidence: '父母目前都有基本医疗保险',
          },
          {
            content: '父母是否配置商业保险情况不明',
            category: 'family_situation',
            evidence: '但没有详细了解他们是否配置了商业保险',
            tentative: true,
          },
        ],
      }),
    );
    expect(a.gaps).toEqual([]);
    expect(a.overallUncertainty).toBe('high');
  });

  it('P2-2b. 父母有医保 + 本人明确没有保障 → 仍不构成本人 confirmed 缺口', () => {
    const a = analyzeGaps(
      makeReq({
        profile: {
          existingCoverage: field([] as ExistingCoverage[], {
            source: 'user_statement',
            evidence: '父母都有医保',
          }),
        },
        extractedSignals: [
          { content: '父母都有基本医疗保险', category: 'family_situation', evidence: '父母目前都有基本医疗保险' },
        ],
      }),
    );
    expect(a.gaps).toEqual([]);
  });

  it('P2-3. 同时提到本人与父母 → 本人方向保留，父母信息不进入本人证据', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '我没有商业医疗险，担心住院花钱', evidence: '自己没有购买其他商业保险' },
          { content: '父母均有基本医疗保险', category: 'family_situation', evidence: '父母目前都有基本医疗保险' },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    const evidence = (g?.evidence ?? []).join('｜');
    expect(evidence).not.toContain('父母');
  });

  it('P2-3b. 同一句里既有本人又有父母 → 只用本人从句判断与取证据', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          {
            content: '我担心住院费用，父母都有基本医疗保险',
            evidence: '我担心住院费用，父母都有基本医疗保险',
          },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    expect((g?.evidence ?? []).join('｜')).not.toContain('父母');
  });

  it('P2-4. 模型显式标注 subject=family 时，即使文本含「医疗」也不参与本人判断', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          {
            content: '家里人都有医疗保障',
            subject: 'family',
            relatedPerson: '配偶',
            evidence: '我配偶有医保',
          },
        ],
      }),
    );
    expect(a.gaps).toEqual([]);
  });

  it('P2-5. 模型把父母保障错标为 subject=self → 文本证据优先，仍按家庭成员处理', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          {
            content: '父母都有基本医疗保险',
            subject: 'self',
            evidence: '父母目前都有基本医疗保险',
          },
        ],
      }),
    );
    expect(a.gaps).toEqual([]);
  });

  it('P2-6. 未提及的保障不得判定为明确缺失（只可 potential / uncertain）', () => {
    const a = analyzeGaps(
      makeReq({
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我担心得了大病没钱治' }),
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null },
          ]),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g).toBeTruthy();
    expect(g?.status).not.toBe('confirmed');
  });

  it('P2-7. 审计模式下同样不把家庭成员保障当作本人覆盖或风险', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        extractedSignals: [
          { content: '父母均有基本医疗保险', category: 'family_situation', evidence: '父母目前都有基本医疗保险' },
        ],
      }),
    );
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
    expect(a.gaps.some((g) => g.type === 'medical' && g.status !== 'uncertain')).toBe(false);
  });
});

describe('M3 —— 真实模型输出回归（P2 线上缺陷复现）', () => {
  /**
   * 数据来自 2026-12-02 验收时 kimi-k3 对案例输入的真实返回（未做任何改写）：
   * 用户本人有社保 + 公司补充医疗，信号里只有「父母有基本医疗保险」。
   * 修复前：medical/potential，reason 说用户关注医疗，evidence 却是父母医保。
   */
  const realSignals = [
    {
      content: '除公司提供的保险外，自己没有购买其他商业保险（泛指，未指明具体险种）',
      category: 'coverage_status',
      evidence: '自己没有购买其他商业保险',
      confidence: 'high' as const,
    },
    {
      content: '父母均有基本医疗保险',
      category: 'family_situation',
      evidence: '父母目前都有基本医疗保险',
      confidence: 'high' as const,
    },
    {
      content: '父母是否配置商业保险情况不明，用户未详细了解',
      category: 'family_situation',
      evidence: '但没有详细了解他们是否配置了商业保险',
      confidence: 'high' as const,
      tentative: true,
    },
  ];

  const realProfile = {
    existingCoverage: field<ExistingCoverage[]>(
      [
        {
          insuranceType: '医疗险',
          coverageNature: 'social_security',
          coverageAmount: null,
          note: '公司基本医疗保险',
        },
        {
          insuranceType: '医疗险',
          coverageNature: 'commercial',
          coverageAmount: null,
          note: '公司补充医疗保险',
        },
      ],
      { source: 'user_statement', evidence: '目前公司提供了基本医疗保险和补充医疗保险' },
    ),
  };

  it('不再凭父母医保生成用户本人的医疗缺口', () => {
    const a = analyzeGaps(makeReq({ profile: realProfile, extractedSignals: realSignals }));
    expect(a.gaps).toEqual([]);
  });

  it('父母相关原话不会出现在任何 gap 证据中（审计模式同样成立）', () => {
    const a = analyzeGaps(
      makeReq({
        intent: { kind: 'coverage_gap_check' },
        profile: realProfile,
        extractedSignals: realSignals,
      }),
    );
    const evidence = a.gaps.flatMap((g) => g.evidence).join('｜');
    expect(evidence).not.toContain('父母');
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════
// P2.1 修复回归（M3）：亲属称谓与 family 标注不得污染本人缺口
// ═══════════════════════════════════════════════════════════════

describe('M3 —— 亲属称谓不进入本人缺口（P2.1 回归）', () => {
  it('G1. 「岳父有医保」不生成任何本人缺口', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '岳父有医保', evidence: '岳父有医保' }],
      }),
    );
    expect(a.gaps).toEqual([]);
  });

  it('G2. 「岳父有医保，但他医疗费压力大」不再生成本人医疗缺口（复测缺陷）', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '岳父有医保，但他医疗费压力大', evidence: '岳父有医保，但他医疗费压力大' },
        ],
      }),
    );
    expect(a.gaps.find((g) => g.type === 'medical')).toBeUndefined();
    expect(a.gaps.flatMap((g) => g.evidence).join('｜')).not.toContain('岳父');
  });

  it('G3. 继母 / 公婆 / 外婆 / 侄子的保障信息同样不产生本人缺口', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '继母购买了商业保险', evidence: '继母购买了商业保险' },
          { content: '公公婆婆都有医保', evidence: '公公婆婆都有医保' },
          { content: '外婆有基本医疗保险', evidence: '外婆有基本医疗保险' },
          { content: '侄子有医保', evidence: '侄子有医保' },
        ],
      }),
    );
    expect(a.gaps).toEqual([]);
  });

  it('G4. 「我担心住院费用，父母都有医保」只用本人从句参与判断', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '我担心住院费用，父母都有医保', evidence: '我担心住院费用，父母都有医保' },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    expect(g?.status).toBe('potential');
    expect((g?.evidence ?? []).join('｜')).not.toContain('父母');
  });

  it('G5. 「我没有商业保险，但担心住院费用，父母有医保」不丢失本人信息', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          {
            content: '我没有商业保险，但担心住院费用，父母有医保',
            evidence: '我没有商业保险，但担心住院费用，父母有医保',
          },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    const evidence = (g?.evidence ?? []).join('｜');
    expect(evidence).toContain('住院');
    expect(evidence).not.toContain('父母');
  });

  it('G6. 「我和岳父都有医保」本人部分仍参与判断，但不引入岳父证据', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '我和岳父都有住院经历', evidence: '我和岳父都有住院经历' }],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    expect((g?.evidence ?? []).join('｜')).not.toContain('岳父');
  });

  it('G7. 「我需要赡养岳父」仍识别为本人家庭经济责任', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [{ content: '我需要赡养岳父', evidence: '我需要赡养岳父' }],
      }),
    );
    expect(a.gaps.map((g) => g.type)).toContain('life_family_responsibility');
  });

  it('G8. 家庭成员保障不得成为本人 confirmed 缺口的依据', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '父母都有基本医疗保险', subject: 'family', evidence: '父母都有基本医疗保险' },
          { content: '岳父有医保', subject: 'family', evidence: '岳父有医保' },
        ],
      }),
    );
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
    expect(a.gaps).toEqual([]);
  });

  it('G9. 模型标 family 的混合信号，其本人从句仍可支撑缺口', () => {
    const a = analyzeGaps(
      makeReq({
        extractedSignals: [
          { content: '我担心住院费用，父母都有医保', subject: 'family', evidence: '我担心住院费用，父母都有医保' },
        ],
      }),
    );
    const g = findGap(a, 'medical');
    expect(g).toBeTruthy();
    expect((g?.evidence ?? []).join('｜')).not.toContain('父母');
  });
});

// ═══════════════════════════════════════════════════════════════
// P1-1 修复回归：明确缺失可独立进入保障方向；「没有规划」≠ 缺口
//
// 真实缺陷（2026-12-03 K3 端到端）：M1 已抽出
// explicitlyMissingCoverage = ["重疾险", "意外险"]，M3 却只产出 retirement_long_term
// （来自信号「暂时没有养老方面的特殊规划」），重疾 / 意外方向根本没有出现。
// ═══════════════════════════════════════════════════════════════

/** 2026-12-03 真实响应中的本人画像：社保 + 公司补充医疗，明确没有商业重疾 / 意外 */
function realSnapshot(overrides: Partial<StructuredRequirement> = {}): StructuredRequirement {
  return makeReq({
    profile: {
      age: field(28),
      existingCoverage: field<ExistingCoverage[]>(
        [
          { insuranceType: '医疗险', coverageNature: 'social_security', coverageAmount: null, note: '社保' },
          {
            insuranceType: '医疗险',
            coverageNature: 'commercial',
            coverageAmount: null,
            note: '公司补充医疗保险',
          },
        ],
        { source: 'user_statement', evidence: '已经缴纳社保，公司也提供补充医疗保险' },
      ),
      explicitlyMissingCoverage: field<InsuranceType[]>(['重疾险', '意外险'], {
        source: 'user_statement',
        evidence: '目前没有单独购买商业重疾险和意外险',
      }),
    },
    extractedSignals: [
      { content: '有稳定的工资收入', category: 'income', evidence: '有稳定的工资收入' },
      {
        content: '暂时没有养老方面的特殊规划',
        category: 'retirement_planning',
        evidence: '暂时没有养老方面的特殊规划',
      },
      {
        content: '现阶段诉求是梳理现有保障覆盖、补充缺失信息、了解值得关注的保障方向',
        category: 'user_intent',
        evidence: '我想先了解自己现有保障的覆盖情况',
      },
    ],
    ...overrides,
  });
}

describe('M3 —— 明确缺失独立触发保障方向（P1-1 回归）', () => {
  it('P1-1-a. 明确没有商业重疾险 → 重疾方向进入分析，且不升格为 confirmed', () => {
    const a = analyzeGaps(
      makeReq({
        profile: {
          explicitlyMissingCoverage: field<InsuranceType[]>(['重疾险'], {
            source: 'user_statement',
            evidence: '我没有单独购买商业重疾险',
          }),
        },
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g).toBeTruthy();
    // 缺失是明确的（coverage = absent），但用户没表达风险 → 不能报「已确认缺口」
    expect(g?.status).toBe('potential');
    expect(g?.status).not.toBe('confirmed');
    expect(g?.evidence).toContain('我没有单独购买商业重疾险');
    expect(g?.reason).toContain('没有重疾险');
    expect(g?.reason).not.toMatch(/确认存在该领域缺口/);
  });

  it('P1-1-b. 明确没有商业意外险 → 意外方向进入分析', () => {
    const a = analyzeGaps(
      makeReq({
        profile: {
          explicitlyMissingCoverage: field<InsuranceType[]>(['意外险'], {
            source: 'user_statement',
            evidence: '我没有意外险',
          }),
        },
      }),
    );
    const g = findGap(a, 'accident');
    expect(g).toBeTruthy();
    expect(g?.status).toBe('potential');
  });

  it('P1-1-c. 真实快照：重疾 / 意外两个方向都出现，养老方向不再凭空出现', () => {
    const a = analyzeGaps(realSnapshot());
    const types = typesOf(a.gaps);
    expect(types).toEqual(expect.arrayContaining(['critical_illness', 'accident']));
    // 「暂时没有养老方面的特殊规划」是「没有规划」，不是养老风险
    expect(types).not.toContain('retirement_long_term');
    // 医疗已有社保 + 公司补充医疗，不应被重新当成缺口
    expect(types).not.toContain('medical');
    // 没有明确的家庭责任表达 → 不造家庭责任缺口
    expect(types).not.toContain('life_family_responsibility');
  });

  it('P1-1-d. 没有养老方面的特殊规划 → 不产生养老缺口（关键词误触发回归）', () => {
    for (const content of [
      '暂时没有养老方面的特殊规划',
      '暂无退休安排',
      '还没有养老规划',
      '目前没有养老计划',
    ]) {
      const a = analyzeGaps(
        makeReq({ extractedSignals: [{ content, category: 'retirement_planning', evidence: content }] }),
      );
      expect(typesOf(a.gaps)).not.toContain('retirement_long_term');
    }
  });

  it('P1-1-e. 仅未提及重疾险（没有明确缺失）→ 不产生重疾方向，也不产生明确缺失', () => {
    const a = analyzeGaps(
      makeReq({
        profile: {
          existingCoverage: field<ExistingCoverage[]>([
            { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
          ]),
        },
        extractedSignals: [{ content: '有稳定的工资收入', category: 'income', evidence: '有稳定的工资收入' }],
      }),
    );
    expect(typesOf(a.gaps)).not.toContain('critical_illness');
    expect(a.gaps).toEqual([]);
  });

  it('P1-1-f. 已有风险 + 明确缺失 → 仍为 confirmed，且两段证据都在', () => {
    const a = analyzeGaps(
      realSnapshot({
        purchaseGoal: field('重疾风险保障' as const, { evidence: '我担心大病导致收入中断' }),
      }),
    );
    const g = findGap(a, 'critical_illness');
    expect(g?.status).toBe('confirmed');
    expect(g?.evidence).toContain('我担心大病导致收入中断');
    expect(g?.evidence).toContain('目前没有单独购买商业重疾险和意外险');
  });

  it('P1-1-g. 已有社保 + 公司补充医疗不会被删除或改写', () => {
    const req = realSnapshot();
    analyzeGaps(req);
    expect(req.profile.existingCoverage?.value).toHaveLength(2);
    expect(req.profile.existingCoverage?.value?.map((c) => c.coverageNature)).toEqual([
      'social_security',
      'commercial',
    ]);
  });

  it('P1-1-h. 审计模式不受影响：明确缺失但无风险表达仍为 uncertain', () => {
    const a = analyzeGaps(realSnapshot({ intent: { kind: 'coverage_gap_check' } }));
    const ci = findGap(a, 'critical_illness');
    expect(ci?.status).toBe('uncertain');
  });
});
