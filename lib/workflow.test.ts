import { describe, it, expect } from 'vitest';
import { runWorkflow } from '@/lib/workflow';
import { mergeAnswer } from '@/lib/clarification';
import { demoProducts } from '@/data/demo-products';
import { MockCoverageResearchProvider } from '@/lib/coverage-research';
import { MockProductSemanticMatchingProvider } from '@/lib/product-matching';
import type {
  ExistingCoverage,
  ExtractedField,
  InsuranceType,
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
        existingCoverage: ef<ExistingCoverage[]>([], { evidence: '我没有商业重疾险' }),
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
