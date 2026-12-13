import { describe, it, expect, vi } from 'vitest';
import { runWorkflow, type WorkflowStageTrace } from '@/lib/workflow';
import { WorkflowBudgetError } from '@/lib/errors';
import { analyzeGaps } from '@/lib/gap';
import { mergeAnswer } from '@/lib/clarification';
import { demoProducts } from '@/data/demo-products';
import { MockCoverageResearchProvider } from '@/lib/coverage-research';
import {
  MockProductSemanticMatchingProvider,
  SEMANTIC_MATCH_TIMEOUT_NOTE,
} from '@/lib/product-matching';
import type {
  ExistingCoverage,
  ExtractedField,
  InsuranceType,
  Product,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M1→M5 Workflow E2E 测试。
 * 所有 LLM 提取 / 澄清解析 / provider 全部注入 mock，验证数据流能否真正跑通。
 */

function ef<T>(value: T, overrides: Partial<ExtractedField<T>> = {}): ExtractedField<T> {
  return { value, ...overrides };
}

/** 完整关键字段（避免触发 M2 澄清） */
function completeProfile(): StructuredRequirement['profile'] {
  return {
    age: ef(24),
    incomeBand: ef('5000元/月'),
    existingCoverage: ef<ExistingCoverage[]>([]),
    annualPremiumBudget: ef('5000元/年'),
    maritalStatus: ef('未婚'),
    childrenCount: ef(0),
    hasDependents: ef(false),
    hasDebt: ef(false),
    occupation: ef('程序员'),
    city: ef('上海'),
  };
}

const noopResearch = new MockCoverageResearchProvider({
  status: 'unavailable',
  coverageDetails: null,
  sources: [],
});

const matchedSemantic = new MockProductSemanticMatchingProvider({
  matchStatus: 'matched',
  matchedNeeds: ['medical'],
  unmatchedNeeds: [],
  evidence: ['产品覆盖住院医疗保障'],
  unknownAreas: [],
});

describe('Workflow E2E', () => {
  it('Case 1：M1→M5 完整链路跑通', async () => {
    const req: StructuredRequirement = {
      intent: null,
      profile: completeProfile(),
      purchaseGoal: ef('医疗费用保障' as const, { evidence: '担心生病住院' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow(
      '我今年24岁，刚工作，预算一年5000左右，比较担心生病住院，目前没有商业医疗险。',
      undefined,
      {
        extractRequirement: async () => req,
        applyAnswer: async (r) => r,
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
    );

    expect(result.status).toBe('completed');
    expect(result.requirement).toBeDefined();
    expect(result.gaps).toBeDefined();
    expect(result.existingCoverage).toBeDefined();
    expect(result.matching).toBeDefined();
    expect(result.advisor).toBeDefined();
    expect(result.advisor!.candidates.length).toBeLessThanOrEqual(3);
    // 医疗保障需求没有中途丢失
    expect(result.gaps!.gaps.some((g) => g.type === 'medical')).toBe(true);
    expect(result.advisor!.candidates.length).toBeGreaterThan(0);
    expect(result.advisor!.candidates[0].matchedNeeds).toContain('medical');
  });

  it('无澄清回答时返回 needs_clarification，停止后续', async () => {
    const reqMissingAge: StructuredRequirement = {
      intent: null,
      profile: {
        incomeBand: ef('5000元/月'),
        existingCoverage: ef<ExistingCoverage[]>([]),
        annualPremiumBudget: ef('5000元/年'),
        maritalStatus: ef('未婚'),
        childrenCount: ef(0),
        hasDependents: ef(false),
        hasDebt: ef(false),
        // age 缺省 → 触发澄清
      },
      purchaseGoal: ef('医疗费用保障' as const),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow('我担心住院', undefined, {
      extractRequirement: async () => reqMissingAge,
      applyAnswer: async (r) => r,
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
    });

    expect(result.status).toBe('needs_clarification');
    expect(result.clarification!.questions.length).toBeGreaterThan(0);
    expect(result.gaps).toBeUndefined();
    expect(result.matching).toBeUndefined();
  });

  it('Case 2：M2 澄清后 purchaseGoal 仍存在，M3 可继续使用', async () => {
    const reqMissingAge: StructuredRequirement = {
      intent: null,
      profile: {
        incomeBand: ef('5000元/月'),
        existingCoverage: ef<ExistingCoverage[]>([]),
        annualPremiumBudget: ef('5000元/年'),
        maritalStatus: ef('未婚'),
        childrenCount: ef(0),
        hasDependents: ef(false),
        hasDebt: ef(false),
      },
      purchaseGoal: ef('医疗费用保障' as const, { evidence: '担心住院' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    // 澄清回答只提供 age，不重提 purchaseGoal（解析用 mock，合并用真实 mergeAnswer）
    const answerReq: StructuredRequirement = {
      intent: null,
      profile: { age: ef(24, { source: 'user_confirmed' }) },
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow('我担心住院', '我24岁', {
      extractRequirement: async () => reqMissingAge,
      applyAnswer: async (req) => mergeAnswer(req, answerReq),
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    expect(result.status).toBe('completed');
    expect(result.requirement.purchaseGoal?.value).toBe('医疗费用保障');
    expect(result.requirement.profile.age?.value).toBe(24);
    expect(result.gaps!.gaps.some((g) => g.type === 'medical')).toBe(true);
  });

  it('Case 3：已有保险 matched → M4 不重复推荐同类产品', async () => {
    const existingEntry: ExistingCoverage = {
      insuranceType: '医疗险',
      coverageNature: 'commercial',
      coverageAmount: '待补充',
      company: '平安健康',
      productName: '平安e生保·长期医疗',
      note: '我有百万医疗险',
    };

    const req: StructuredRequirement = {
      intent: null,
      profile: {
        ...completeProfile(),
        existingCoverage: ef<ExistingCoverage[]>([existingEntry]),
      },
      purchaseGoal: ef('医疗费用保障' as const, { evidence: '担心住院' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const researchProvider = new MockCoverageResearchProvider({
      status: 'completed',
      coverageDetails: { insuranceType: '医疗险', coverageAmount: '200万', deductible: '1万' },
      sources: [{ url: null, sourceType: 'official', title: null, retrievedAt: null, evidence: null }],
    });

    const result = await runWorkflow('我担心住院，已有百万医疗险', undefined, {
      extractRequirement: async () => req,
      applyAnswer: async (r) => r,
      coverageResearchProvider: researchProvider,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    // M3.5 明确 matched 了 medical
    expect(result.existingCoverage![0].matchedNeeds).toContain('medical');
    // M4 不再为已满足的 medical 推荐同类产品
    expect(result.matching!.matches).toHaveLength(0);
    expect(result.advisor!.candidates).toHaveLength(0);
  });

  it('Case 4：无需求时候选为空且不报错', async () => {
    const req: StructuredRequirement = {
      intent: null,
      profile: completeProfile(),
      // 无 purchaseGoal / goals / signals → 无需求
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow('我随便看看', undefined, {
      extractRequirement: async () => req,
      applyAnswer: async (r) => r,
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    expect(result.status).toBe('completed');
    expect(result.gaps!.gaps).toHaveLength(0);
    expect(result.matching!.matches).toHaveLength(0);
    expect(result.advisor!.candidates).toHaveLength(0);
  });

  it('Case 5：coverage_gap_check 全链路（仅 confirmed 进入 M4，M5 标记审计）', async () => {
    const req: StructuredRequirement = {
      intent: { kind: 'coverage_gap_check' },
      profile: {
        ...completeProfile(),
        // 「明确没有重疾险」由 explicitlyMissingCoverage 表达（R1：空数组不再等于明确没有）
        explicitlyMissingCoverage: ef<InsuranceType[]>(['重疾险'], { evidence: '我没有商业重疾险' }),
      },
      purchaseGoal: ef('重疾风险保障' as const, { evidence: '我比较担心重疾风险' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow('看看我的保障还缺什么', undefined, {
      extractRequirement: async () => req,
      applyAnswer: async (r) => r,
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    // intent 未丢失 → 走到 M3 audit，产生 1 confirmed + 4 uncertain
    expect(result.status).toBe('completed');
    expect(result.gaps!.gaps.find((g) => g.type === 'critical_illness')?.status).toBe('confirmed');
    expect(result.gaps!.gaps.filter((g) => g.status === 'uncertain')).toHaveLength(4);
    // M4 audit：仅 confirmed（critical）进入匹配，medical 等不确定领域不匹配
    const matchedIds = result.matching!.matches.map((m) => m.productId);
    expect(matchedIds).toContain('demo-critical-a');
    expect(matchedIds).not.toContain('demo-medical-a');
    // M5：审计标记 + 审计语义
    expect(result.report!.isCoverageAudit).toBe(true);
    expect(result.report!.summary).toContain('保障覆盖审计');
  });

  it('Case 6：coverage_gap_check + existingCoverage 未知 → M2 优先问 existingCoverage 并停止', async () => {
    const reqMissing: StructuredRequirement = {
      intent: { kind: 'coverage_gap_check' },
      profile: {}, // 全部未知
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow('看看我的保障还缺什么', undefined, {
      extractRequirement: async () => reqMissing,
      applyAnswer: async (r) => r,
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
    });

    expect(result.status).toBe('needs_clarification');
    expect(result.clarification!.questions[0].field).toBe('existingCoverage');
    expect(result.gaps).toBeUndefined();
    expect(result.matching).toBeUndefined();
    expect(result.report).toBeUndefined();
  });

  it('Scenario A：已有医疗险 + 家庭责任需求 → 寿险候选，医疗险不被当成医疗缺口', async () => {
    const existingEntry: ExistingCoverage = {
      insuranceType: '医疗险',
      coverageNature: 'commercial',
      coverageAmount: '200万',
      company: '平安健康',
      note: '百万医疗险',
    };
    const req: StructuredRequirement = {
      intent: null,
      profile: {
        ...completeProfile(),
        existingCoverage: ef<ExistingCoverage[]>([existingEntry]),
      },
      purchaseGoal: ef('家庭责任' as const, { evidence: '担心一方去世家庭经济压力大' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };
    const researchProvider = new MockCoverageResearchProvider({
      status: 'completed',
      coverageDetails: { insuranceType: '医疗险', coverageAmount: '200万' },
      sources: [],
    });
    const lifeSemantic = new MockProductSemanticMatchingProvider({
      matchStatus: 'matched',
      matchedNeeds: ['life_family_responsibility'],
      unmatchedNeeds: [],
      evidence: ['产品覆盖身故/家庭经济责任保障'],
      unknownAreas: [],
    });

    const result = await runWorkflow(
      '我和老公都有百万医疗险，但是没有寿险，担心一方去世家庭经济压力大',
      undefined,
      {
        extractRequirement: async () => req,
        applyAnswer: async (r) => r,
        coverageResearchProvider: researchProvider,
        semanticMatchingProvider: lifeSemantic,
        products: demoProducts,
      },
    );

    // 1. 识别到已有医疗险（commercial）
    expect(result.existingCoverage![0].insuranceType).toBe('医疗险');
    expect(result.existingCoverage![0].coverageNature).toBe('commercial');
    // 2. 形成家庭经济责任相关关注方向
    expect(result.gaps!.gaps.some((g) => g.type === 'life_family_responsibility')).toBe(true);
    // 3. 已有医疗险不被当成医疗缺口（用户未表达医疗关注）
    expect(result.gaps!.gaps.some((g) => g.type === 'medical')).toBe(false);
    // 4. 寿险候选出现，医疗险不重复推荐
    const candidateIds = result.advisor!.candidates.map((c) => c.productId);
    expect(candidateIds).toContain('demo-life-a');
    expect(candidateIds).not.toContain('demo-medical-a');
  });

  it('T07 E2E：明确没有重疾险 → M3 confirmed → M4 重疾险候选，医疗险不重复匹配', async () => {
    const req: StructuredRequirement = {
      intent: null,
      profile: {
        ...completeProfile(),
        existingCoverage: ef<ExistingCoverage[]>([
          {
            insuranceType: '医疗险',
            coverageNature: 'commercial',
            coverageAmount: '200万',
            company: '平安健康',
            note: '百万医疗险',
          },
        ]),
        explicitlyMissingCoverage: ef<InsuranceType[]>(['重疾险'], {
          source: 'user_statement',
          evidence: '我没有重疾险',
        }),
      },
      purchaseGoal: ef('重疾风险保障' as const, { evidence: '我比较担心重大疾病导致收入中断' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };
    const researchProvider = new MockCoverageResearchProvider({
      status: 'completed',
      coverageDetails: { insuranceType: '医疗险', coverageAmount: '200万' },
      sources: [],
    });
    const criticalSemantic = new MockProductSemanticMatchingProvider({
      matchStatus: 'matched',
      matchedNeeds: ['critical_illness'],
      unmatchedNeeds: [],
      evidence: ['产品覆盖重大疾病保障'],
      unknownAreas: [],
    });

    const result = await runWorkflow(
      '我有百万医疗险，但是没有重疾险，担心重大疾病导致收入中断',
      undefined,
      {
        extractRequirement: async () => req,
        applyAnswer: async (r) => r,
        coverageResearchProvider: researchProvider,
        semanticMatchingProvider: criticalSemantic,
        products: demoProducts,
      },
    );

    // M3：critical_illness 为 confirmed（不是 potential/uncertain）
    expect(result.gaps!.gaps.find((g) => g.type === 'critical_illness')?.status).toBe('confirmed');
    // M4：重疾险进入匹配，医疗险不重复匹配
    const matchedIds = result.matching!.matches.map((m) => m.productId);
    expect(matchedIds).toContain('demo-critical-a');
    expect(matchedIds).not.toContain('demo-medical-a');
    // M5：重疾险候选透出
    expect(result.advisor!.candidates.map((c) => c.productId)).toContain('demo-critical-a');
  });
});

// ═══════════════════════════════════════════════════════════════
// P3 修复回归（E2E）：下一步建议必须与页面实际候选一致
// ═══════════════════════════════════════════════════════════════

describe('Workflow E2E —— nextSteps 与候选产品一致（P3 回归）', () => {
  it('已有商业医疗满足该方向需求 → 0 候选时不提示「查看产品」', async () => {
    const req: StructuredRequirement = {
      intent: null,
      profile: {
        ...completeProfile(),
        existingCoverage: ef<ExistingCoverage[]>([
          {
            insuranceType: '医疗险',
            coverageNature: 'commercial',
            coverageAmount: '30万',
            company: '某保险公司',
            note: '公司补充医疗',
          },
        ]),
      },
      purchaseGoal: ef('医疗费用保障' as const, { evidence: '担心生病住院' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    // 已完成调研：明确覆盖医疗领域 → M4 判定该需求已被已有保障满足，医疗产品全部被硬过滤
    const medicalResearch = new MockCoverageResearchProvider({
      status: 'completed',
      coverageDetails: { insuranceType: '医疗险', coverageScope: '住院医疗' },
      sources: [],
    });

    const result = await runWorkflow('我担心生病住院', undefined, {
      extractRequirement: async () => req,
      applyAnswer: async (r) => r,
      coverageResearchProvider: medicalResearch,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    expect(result.status).toBe('completed');
    expect(result.advisor!.candidates).toHaveLength(0);
    // 关键：报告不再出现「查看医疗保障相关产品」
    expect(result.report!.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
    expect(result.report!.nextSteps.some((s) => s.includes('核对'))).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════
// P4-S1：需求快照链路（第 2 轮不再重新执行 M1）
//
// 真实缺陷：第 2 轮重新跑 M1，同一段输入的两次抽取结果不同，
// 「公司基本医疗 social_security + 公司补充医疗 commercial」被降级成
// 一条 insuranceType=null / coverageNature=unknown，进而让 M3 认为
// 已有保障信息不足、M4 不再判「该需求已被已有保障满足」。
// ═══════════════════════════════════════════════════════════════

/** 与 M1 真实输出同形的快照：信息不完整（会触发澄清），但已有保障已确认 */
function snapshotFixture(): Record<string, unknown> {
  return {
    intent: { kind: 'general_planning' },
    profile: {
      age: { value: 28, source: 'user_statement', confidence: 'high' },
      city: { value: '上海', source: 'user_statement', confidence: 'high' },
      existingCoverage: {
        value: [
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
        source: 'user_statement',
        evidence: '目前公司提供了基本医疗保险和补充医疗保险',
      },
    },
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: ['目前公司提供了基本医疗保险和补充医疗保险'],
    missingCritical: [],
  };
}

/** 仅缺收入等字段的需求（用于确认一定会触发澄清） */
function partialRequirement(): StructuredRequirement {
  return {
    intent: { kind: 'general_planning' },
    profile: {
      age: ef(28),
      city: ef('上海'),
    },
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

describe('Workflow —— 需求快照链路（P4-S1）', () => {
  it('W1. 第 1 轮没有快照 → M1 正常执行（且只执行一次）', async () => {
    const extract = vi.fn(async () => partialRequirement());

    const result = await runWorkflow('我 28 岁，在上海工作，有社保', undefined, {
      extractRequirement: extract,
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    expect(extract).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('needs_clarification');
    expect(result.requirement.profile.age?.value).toBe(28);
    // 澄清轮必须把 requirement 一起返回，否则前端无法保存快照
    expect(result.clarification?.questions.length).toBeGreaterThan(0);
  });

  it('W2. 第 2 轮传入有效快照 → M1 完全不执行，合并在快照上进行', async () => {
    const extract = vi.fn(async () => {
      throw new Error('M1 不应在快照路径上被执行');
    });
    const merge = vi.fn(async (r: StructuredRequirement) => ({
      ...r,
      profile: { ...r.profile, incomeBand: ef('20–30万元') },
    }));

    const result = await runWorkflow(
      '我 28 岁，在上海工作，有社保',
      '收入区间：20–30万元',
      {
        extractRequirement: extract,
        applyAnswer: merge,
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { baseRequirement: snapshotFixture() },
    );

    expect(extract).not.toHaveBeenCalled();
    expect(merge).toHaveBeenCalledTimes(1);
    // 合并的输入必须就是快照本身（而不是重新抽取的结果）：两条已有保障原样带过来
    const mergeInput = merge.mock.calls[0][0];
    expect(mergeInput.profile.existingCoverage?.value).toHaveLength(2);
    expect(result.requirement.profile.incomeBand?.value).toBe('20–30万元');
    expect(result.status).toBe('completed');
  });

  it('W3. 快照非法 → 回退 M1，不抛异常、不中断流程', async () => {
    const extract = vi.fn(async () => partialRequirement());

    const result = await runWorkflow(
      '我 28 岁，在上海工作',
      undefined,
      {
        extractRequirement: extract,
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { baseRequirement: { profile: {} } },
    );

    expect(extract).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('needs_clarification');
  });

  it('W4. M3 及下游读到的是同一份合并后的快照', async () => {
    const merged: StructuredRequirement = {
      ...partialRequirement(),
      profile: { ...partialRequirement().profile, incomeBand: ef('20–30万元') },
      purchaseGoal: ef('医疗费用保障' as const, { evidence: '担心住院' }),
    };

    const result = await runWorkflow(
      '我 28 岁，在上海工作，有社保',
      '收入区间：20–30万元',
      {
        extractRequirement: async () => {
          throw new Error('不应执行 M1');
        },
        applyAnswer: async () => merged,
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { baseRequirement: snapshotFixture() },
    );

    // M3 的输出必须能由「同一份 requirement」确定性复现
    expect(result.requirement).toBe(merged);
    expect(result.gaps).toEqual(analyzeGaps(merged));
    // M5 报告与 M4 候选都基于这份 requirement 产生（不是另一份数据）
    expect(result.report).toBeDefined();
    expect(result.advisor).toBeDefined();
  });

  it('W5. 真实 mergeAnswer 路径：快照中的两条已有保障不会被降级或合并成一条', async () => {
    const result = await runWorkflow(
      '我 28 岁，在上海工作，公司有基本医疗和补充医疗',
      '收入区间：20–30万元',
      {
        extractRequirement: async () => {
          throw new Error('不应执行 M1');
        },
        // 真实合并逻辑：回答只补收入字段，未提已有保障
        applyAnswer: async (r) =>
          mergeAnswer(r, {
            intent: null,
            profile: { incomeBand: ef('20–30万元') },
            decisionConstraints: {},
            userPreferences: {},
            extractedSignals: [],
            uncertainties: [],
            providedEvidence: [],
            missingCritical: [],
          }),
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { baseRequirement: snapshotFixture() },
    );

    const coverage = result.requirement.profile.existingCoverage?.value ?? [];
    expect(coverage).toHaveLength(2);
    expect(coverage.map((c) => c.coverageNature)).toEqual(['social_security', 'commercial']);
    expect(result.requirement.profile.incomeBand?.value).toBe('20–30万元');
  });

  it('W6. 缺少快照的旧请求行为不变（回退 M1）', async () => {
    const extract = vi.fn(async () => partialRequirement());

    await runWorkflow('我 28 岁，在上海工作', '收入区间：20–30万元', {
      extractRequirement: extract,
      applyAnswer: async (r) => r,
      coverageResearchProvider: noopResearch,
      semanticMatchingProvider: matchedSemantic,
      products: demoProducts,
    });

    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('W7. 快照 + 真实 mergeAnswer：第二轮只补充补充医疗的承保公司 → 两条记录都进 M3', async () => {
    // 模拟 M2 的真实输出：本次只提到「公司补充医疗的承保公司是 A 公司」这一条
    const answer: StructuredRequirement = {
      intent: null,
      profile: {
        existingCoverage: {
          value: [
            {
              insuranceType: '医疗险',
              coverageNature: 'commercial',
              coverageAmount: null,
              note: '公司补充医疗保险',
              company: 'A公司',
            },
          ],
          source: 'user_confirmed',
          evidence: '公司补充医疗保险的承保公司是A公司',
        },
      },
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };

    const result = await runWorkflow(
      '我 28 岁，在上海工作，公司有基本医疗和补充医疗',
      '公司补充医疗保险的承保公司是A公司',
      {
        extractRequirement: async () => {
          throw new Error('不应执行 M1');
        },
        // 真实合并逻辑（增量合并），只是跳过 LLM 解析这一步
        applyAnswer: async (r) => mergeAnswer(r, answer),
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { baseRequirement: snapshotFixture() },
    );

    const coverage = result.requirement.profile.existingCoverage?.value ?? [];
    // 补充一条信息没有删掉「公司基本医疗保险」
    expect(coverage).toHaveLength(2);
    expect(coverage[0].note).toBe('公司基本医疗保险');
    expect(coverage[0].coverageNature).toBe('social_security');
    expect(coverage[0].company).toBeUndefined();
    // 被补充的那条拿到了承保公司
    expect(coverage[1].note).toBe('公司补充医疗保险');
    expect(coverage[1].company).toBe('A公司');
    // M3.5 读到的是合并后的两条（不是残缺的一条）
    expect(result.existingCoverage).toHaveLength(2);
  });
});

/**
 * Workflow —— 阶段耗时追踪与整体预算（P0-4 日志基础 + 超时保护）。
 * 只用 mock 依赖，不真实调用模型；验证「阶段顺序 / 轮次 / 调用计数 / 预算中断」。
 */
describe('Workflow —— 阶段追踪与整体预算', () => {
  function requirementFixture(): StructuredRequirement {
    return {
      intent: null,
      profile: completeProfile(),
      purchaseGoal: ef('医疗费用保障' as const, { evidence: '担心生病住院' }),
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };
  }

  const deps = (extract: (input: string) => Promise<StructuredRequirement>) => ({
    extractRequirement: extract,
    applyAnswer: async (r: StructuredRequirement) => r,
    coverageResearchProvider: noopResearch,
    semanticMatchingProvider: matchedSemantic,
    products: demoProducts,
  });

  it('第 1 轮上报 m1→m5 六个阶段，round=1，未注入模型时 llmCalls=0', async () => {
    const traces: WorkflowStageTrace[] = [];
    let extractCalls = 0;

    const result = await runWorkflow(
      '我今年24岁，预算一年5000，担心生病住院',
      undefined,
      deps(async () => {
        extractCalls += 1;
        return requirementFixture();
      }),
      { onStage: (t) => traces.push(t) },
    );

    expect(result.status).toBe('completed');
    expect(extractCalls).toBe(1);
    expect(traces.map((t) => t.stage)).toEqual(['m1', 'm2', 'm3', 'm35', 'm4', 'm5']);
    expect(traces.every((t) => t.ok)).toBe(true);
    expect(traces.every((t) => t.round === 1)).toBe(true);
    // mock provider 不走 LLM，计数应为 0（说明计数只统计真实模型调用）
    expect(traces.every((t) => t.llmCalls === 0)).toBe(true);
    expect(traces.every((t) => t.durationMs >= 0)).toBe(true);
  });

  it('需要澄清时流程停在 m2，不进入 M3.5 / M4（不浪费模型调用）', async () => {
    const traces: WorkflowStageTrace[] = [];
    const result = await runWorkflow(
      '随便看看',
      undefined,
      {
        extractRequirement: async () => ({
          intent: null,
          profile: {},
          decisionConstraints: {},
          userPreferences: {},
          extractedSignals: [],
          uncertainties: [],
          providedEvidence: [],
          missingCritical: [],
        }),
        applyAnswer: async (r: StructuredRequirement) => r,
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { onStage: (t) => traces.push(t) },
    );

    expect(result.status).toBe('needs_clarification');
    expect(traces.map((t) => t.stage)).toEqual(['m1', 'm2']);
  });

  it('第 2 轮（有效快照）跳过 M1，round=2', async () => {
    const traces: WorkflowStageTrace[] = [];
    const result = await runWorkflow(
      '我 28 岁，在上海工作，公司有基本医疗和补充医疗',
      '补充医疗的保额是 30 万',
      {
        extractRequirement: async () => {
          throw new Error('第 2 轮不应执行 M1');
        },
        applyAnswer: async (r: StructuredRequirement) => r,
        coverageResearchProvider: noopResearch,
        semanticMatchingProvider: matchedSemantic,
        products: demoProducts,
      },
      { baseRequirement: snapshotFixture(), onStage: (t) => traces.push(t) },
    );

    expect(result.status).toBe('completed');
    expect(traces.map((t) => t.stage)).not.toContain('m1');
    expect(traces.every((t) => t.round === 2)).toBe(true);
  });

  it('M4 阶段上报通过硬过滤的产品数', async () => {
    const traces: WorkflowStageTrace[] = [];
    await runWorkflow(
      '我今年24岁，预算一年5000，担心生病住院',
      undefined,
      deps(async () => requirementFixture()),
      { onStage: (t) => traces.push(t) },
    );

    const m4 = traces.find((t) => t.stage === 'm4');
    expect(m4?.productsPassed).toBeGreaterThan(0);
  });

  it('整体预算耗尽 → 抛 WorkflowBudgetError，并上报 budget_exceeded', async () => {
    const traces: WorkflowStageTrace[] = [];
    let extractCalls = 0;

    await expect(
      runWorkflow(
        '我今年24岁，预算一年5000，担心生病住院',
        undefined,
        deps(async () => {
          extractCalls += 1;
          return requirementFixture();
        }),
        { deadline: Date.now() - 1, onStage: (t) => traces.push(t) },
      ),
    ).rejects.toBeInstanceOf(WorkflowBudgetError);

    // 预算已在入口耗尽：M1 不应被调用，直接失败而不是先跑一半再被平台杀掉
    expect(extractCalls).toBe(0);
    expect(traces[0]).toMatchObject({ stage: 'm1', ok: false, errorKind: 'budget_exceeded' });
  });

  it('观测回调抛错不影响分析结果', async () => {
    const result = await runWorkflow(
      '我今年24岁，预算一年5000，担心生病住院',
      undefined,
      deps(async () => requirementFixture()),
      {
        onStage: () => {
          throw new Error('log sink boom');
        },
        onLlmCall: () => {
          throw new Error('log sink boom');
        },
      },
    );
    expect(result.status).toBe('completed');
  });

  // ─────────────────────────────────────────────────────────────
  // P0-2：M4 阶段的可观测性（失败 / 超时 / 降级计数）
  // ─────────────────────────────────────────────────────────────

  /** 只让 M4 走真实 provider（其余层用 mock），这样 workflow 注入的观测器才会被触发 */
  const m4OnlyRealProviderDeps = () => ({
    extractRequirement: async () => requirementFixture(),
    applyAnswer: async (r: StructuredRequirement) => r,
    coverageResearchProvider: noopResearch,
    products: demoProducts,
  });

  it('P0-2-a. 全部调用失败 → failedCalls 计数、timeoutCalls=0、degradedCalls=通过数，阶段仍 ok', async () => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' }),
    );

    const traces: WorkflowStageTrace[] = [];
    try {
      await runWorkflow(
        '我今年24岁，预算一年5000，担心生病住院',
        undefined,
        m4OnlyRealProviderDeps(),
        { onStage: (t) => traces.push(t) },
      );
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }

    const m4 = traces.find((t) => t.stage === 'm4');
    expect(m4).toBeDefined();
    expect(m4!.ok).toBe(true); // 阶段正常结束
    expect(m4!.llmCalls).toBeGreaterThan(0);
    expect(m4!.failedCalls).toBe(m4!.llmCalls); // 传输层调用全部失败（并非「语义处理全部失败」）
    expect(m4!.timeoutCalls).toBe(0); // 非超时失败
    expect(m4!.degradedCalls).toBe(m4!.productsPassed); // 每个候选都用了降级，但记录仍在

    // 其他阶段日志形状不变：不出现这三个字段
    for (const t of traces.filter((x) => x.stage !== 'm4')) {
      expect('failedCalls' in t).toBe(false);
      expect('timeoutCalls' in t).toBe(false);
      expect('degradedCalls' in t).toBe(false);
    }
  });

  it('P0-2-b. 真实超时 → timeoutCalls 计数（与普通失败区分），阶段仍正常结束', async () => {
    vi.useFakeTimers();
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
    const hangOnAbort = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
    vi.stubGlobal('fetch', hangOnAbort);

    const traces: WorkflowStageTrace[] = [];
    try {
      const pending = runWorkflow(
        '我今年24岁，预算一年5000，担心生病住院',
        undefined,
        m4OnlyRealProviderDeps(),
        { onStage: (t) => traces.push(t) },
      );
      // 覆盖 M4 的两波（并发 4 + 2）：每波都会撞满单次超时
      await vi.advanceTimersByTimeAsync(400_000);
      const result = await pending;
      expect(result.status).toBe('completed');
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }

    const m4 = traces.find((t) => t.stage === 'm4');
    expect(m4).toBeDefined();
    expect(m4!.ok).toBe(true);
    expect(m4!.llmCalls).toBeGreaterThan(0);
    expect(m4!.failedCalls).toBe(m4!.llmCalls);
    expect(m4!.timeoutCalls).toBe(m4!.failedCalls); // 全部是超时
    expect(m4!.degradedCalls).toBe(m4!.productsPassed);
    // 超时不改变 matchStatus 之外的任何东西：记录数与通过数一致
    expect(m4!.productsPassed).toBe(m4!.llmCalls);
  });

  // ─────────────────────────────────────────────────────────────
  // P0-2-c：混合场景（线上真实故障形态）
  //
  // 前两条用例都是「全部失败」，无法区分「三个计数是否互相串写」——
  // 把 failedCalls / timeoutCalls / degradedCalls 写成同一个变量也能通过。
  // 本条固定 6 个候选、5 成功 + 1 真实超时（走 completeText 的 90s AbortController），
  // 计数必须由 workflow 的观测器实际累加，不接受 mock 出来的 trace。
  // ─────────────────────────────────────────────────────────────

  /** 6 个同险种候选：只改 id / 名称；年龄、职业、地区都不构成淘汰条件 */
  function sixMedicalProducts(): Product[] {
    const base = demoProducts.find((p) => p.insuranceType === '医疗险')!;
    return Array.from({ length: 6 }, (_, i) => ({
      ...base,
      id: `m4-mix-${i}`,
      name: `混合场景医疗险${i}`,
      ageRange: { min: 18, max: 60 },
      occupationExclusions: [],
      active: true,
    }));
  }

  it('P0-2-c. 混合场景：6 次调用中 1 次超时 → failed/timeout/degraded 各 1，其余 5 个结果不受影响', async () => {
    vi.useFakeTimers();
    vi.stubEnv('XINYUN_API_KEY', 'test-key');

    // 只让「混合场景医疗险0」这一次调用挂住不动，其余 5 次立即返回正常结果。
    // 请求体里带产品事实（含名称），因此可以精确选中要超时的产品。
    const TIMEOUT_PRODUCT_NAME = '混合场景医疗险0';
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      if (String(init.body).includes(TIMEOUT_PRODUCT_NAME)) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  matchStatus: 'matched',
                  matchedNeeds: ['medical'],
                  unmatchedNeeds: [],
                  evidence: ['覆盖住院医疗'],
                  unknownAreas: [],
                }),
              },
            },
          ],
        }),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const products = sixMedicalProducts();
    const traces: WorkflowStageTrace[] = [];
    let result: Awaited<ReturnType<typeof runWorkflow>> | undefined;

    try {
      const pending = runWorkflow(
        '我今年24岁，预算一年5000，担心生病住院',
        undefined,
        {
          extractRequirement: async () => requirementFixture(),
          applyAnswer: async (r: StructuredRequirement) => r,
          coverageResearchProvider: noopResearch,
          products,
        },
        { onStage: (t) => traces.push(t) },
      );
      // 5 个成功调用在微任务里就返回；只有那 1 个超时需要等满单次超时窗口
      await vi.advanceTimersByTimeAsync(120_000);
      result = await pending;
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }

    // ── 计数口径：全部来自 workflow 的真实观测器 ──
    const m4 = traces.find((t) => t.stage === 'm4')!;
    expect(m4.ok).toBe(true); // 阶段没抛错
    expect(m4.productsPassed).toBe(6); // 6 个都过了硬过滤
    expect(m4.llmCalls).toBe(6); // 6 次调用真的发出去了
    expect(fetchMock).toHaveBeenCalledTimes(6); // 与 llmCalls 对得上，非人为构造
    expect(m4.failedCalls).toBe(1); // 只有 1 次传输层失败
    expect(m4.timeoutCalls).toBe(1); // 且它就是超时
    expect(m4.degradedCalls).toBe(1); // 只有 1 个结果用了降级兜底

    // ── 结果完整性：6 条记录一条都不少，顺序与候选一致 ──
    const matches = result!.matching!.matches;
    expect(matches).toHaveLength(6);
    expect(matches.map((m) => m.productId)).toEqual(products.map((p) => p.id));

    // ── 超时产品：uncertain + 显式超时说明 + 绝不判 not_matched + 不伪造证据 ──
    const timedOut = matches.find((m) => m.productId === 'm4-mix-0')!;
    expect(timedOut.matchStatus).toBe('uncertain');
    expect(timedOut.matchStatus).not.toBe('not_matched');
    expect(timedOut.unknownAreas).toContain(SEMANTIC_MATCH_TIMEOUT_NOTE);
    expect(timedOut.matchedNeeds).toEqual([]);
    expect(timedOut.evidence).not.toContain('覆盖住院医疗');

    // ── 其余 5 个：结论与证据与「没有发生超时」时完全一致 ──
    for (const id of ['m4-mix-1', 'm4-mix-2', 'm4-mix-3', 'm4-mix-4', 'm4-mix-5']) {
      const m = matches.find((x) => x.productId === id)!;
      expect(m.matchStatus).toBe('matched');
      expect(m.matchedNeeds).toEqual(['medical']);
      expect(m.evidence).toContain('覆盖住院医疗');
      expect(m.unknownAreas).not.toContain(SEMANTIC_MATCH_TIMEOUT_NOTE);
    }
  });
});
