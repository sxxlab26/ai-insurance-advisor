import { describe, it, expect } from 'vitest';
import { buildAdvisorReport } from '@/lib/advisor-report';
import { SEMANTIC_MATCH_TIMEOUT_NOTE } from '@/lib/product-matching';
import type {
  Candidate,
  CoverageGap,
  ExistingCoverageAnalysis,
  GapAnalysis,
  GapStatus,
  GapType,
  InsuranceType,
  ProductMatchingResult,
  StructuredRequirement,
  Uncertainty,
} from '@/lib/types';

/**
 * M5 AdvisorReport 装配层测试（纯确定性，离线）。
 * 验证：只读组装 M1-M4 事实，不重判 gap、不编造、不做购买推荐。
 */

function gap(type: GapType, status: GapStatus, missingInformation: string[] = []): CoverageGap {
  return { type, status, reason: `reason-${type}`, evidence: [], missingInformation };
}

function gapAnalysis(gaps: CoverageGap[], overallUncertainty: GapAnalysis['overallUncertainty'] = 'medium'): GapAnalysis {
  return { gaps, overallUncertainty, notes: [] };
}

function uncertainty(subject: string, description: string, clarificationQuestion?: string): Uncertainty {
  return { subject, kind: 'missing', description, clarificationQuestion };
}

function requirement(uncertainties: Uncertainty[] = []): StructuredRequirement {
  return {
    intent: null,
    profile: {},
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties,
    providedEvidence: [],
    missingCritical: [],
  };
}

function existingAnalysis(
  insuranceType: InsuranceType | null,
  matchedNeeds: GapType[],
  evidence: string[] = [],
  unknownAreas: string[] = [],
): ExistingCoverageAnalysis {
  return {
    productIdentity: { company: null, productName: null, productVersion: null, insuranceType, evidence },
    productIdentityStatus: 'unknown',
    insuranceType,
    coverageNature: 'commercial',
    coverageDetails: null,
    matchedNeeds,
    unmatchedNeeds: [],
    unknownAreas,
    sources: [],
    researchStatus: 'completed',
    confidence: 'medium',
    needsUserClarification: false,
  };
}

function matching(unknownAreas: string[] = []): ProductMatchingResult {
  return {
    matches: [
      {
        productId: 'p1',
        matchStatus: 'partial',
        matchedNeeds: ['medical'],
        unmatchedNeeds: [],
        constraints: [],
        evidence: [],
        unknownAreas,
      },
    ],
    filteredOutProducts: [],
  };
}

describe('buildAdvisorReport（Deterministic）', () => {
  it('1. confirmed gap：计数正确 + label 正确 + relatedInsuranceTypes 正确', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'confirmed')]),
      [],
      matching(),
    );
    expect(report.overview.gapCount).toBe(1);
    expect(report.overview.confirmedGapCount).toBe(1);
    expect(report.overview.potentialGapCount).toBe(0);
    expect(report.gaps[0].label).toBe('医疗保障');
    expect(report.gaps[0].status).toBe('confirmed');
    expect(report.gaps[0].relatedInsuranceTypes).toEqual(['医疗险']);
  });

  it('2. potential / uncertain 不得升级为 confirmed', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential', ['已有保障情况']), gap('accident', 'uncertain')]),
      [],
      matching(),
    );
    expect(report.overview.confirmedGapCount).toBe(0);
    expect(report.overview.potentialGapCount).toBe(1);
    expect(report.overview.uncertainGapCount).toBe(1);
    expect(report.gaps.every((g) => g.status !== 'confirmed')).toBe(true);
  });

  it('3. existing coverage 正确保留，不凭空增加', () => {
    const ec = [existingAnalysis('医疗险', ['medical'], ['社保'])];
    const report = buildAdvisorReport(requirement(), gapAnalysis([]), ec, matching());
    expect(report.overview.hasExistingCoverage).toBe(true);
    expect(report.existingCoverage).toHaveLength(1);
    expect(report.existingCoverage[0].insuranceType).toBe('医疗险');
    expect(report.existingCoverage[0].note).toBe('社保');
    expect(report.existingCoverage[0].matchedNeeds).toEqual(['medical']);
  });

  it('4. unknowns：合并 M1/M3/M3.5/M4 且去重', () => {
    const report = buildAdvisorReport(
      requirement([uncertainty('年龄', '未说明')]),
      gapAnalysis([gap('medical', 'potential', ['已有医疗费用保障的保额与充分性'])]),
      [existingAnalysis('医疗险', [], [], ['产品身份未知'])],
      matching(['产品保额待补充']),
    );
    expect(report.unknowns).toContain('年龄：未说明'); // M1
    expect(report.unknowns).toContain('已有医疗费用保障的保额与充分性'); // M3
    expect(report.unknowns).toContain('产品身份未知'); // M3.5
    expect(report.unknowns).toContain('产品保额待补充'); // M4
  });

  it('4b. unknowns 去重（重复项只保留一次）', () => {
    const report = buildAdvisorReport(
      requirement([uncertainty('年龄', '未说明'), uncertainty('年龄', '未说明')]),
      gapAnalysis([]),
      [],
      matching(),
    );
    expect(report.unknowns.filter((x) => x === '年龄：未说明')).toHaveLength(1);
  });

  it('5. multiple gaps：每个都有正确 label + relatedInsuranceTypes 一一对应', () => {
    const types: GapType[] = ['medical', 'critical_illness', 'accident', 'life_family_responsibility', 'retirement_long_term'];
    const expected: Record<GapType, InsuranceType[]> = {
      medical: ['医疗险'],
      critical_illness: ['重疾险'],
      accident: ['意外险'],
      life_family_responsibility: ['寿险'],
      retirement_long_term: ['年金险'],
    };
    const expectedLabel: Record<GapType, string> = {
      medical: '医疗保障',
      critical_illness: '重大疾病保障',
      accident: '意外保障',
      life_family_responsibility: '身故/家庭责任保障',
      retirement_long_term: '养老/长期保障',
    };
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis(types.map((t) => gap(t, 'potential'))),
      [],
      matching(),
    );
    expect(report.gaps).toHaveLength(5);
    for (const g of report.gaps) {
      expect(g.label).toBe(expectedLabel[g.type]);
      expect(g.relatedInsuranceTypes).toEqual(expected[g.type]);
    }
  });

  it('6. no gap：gapCount = 0，不生成虚假缺口', () => {
    const report = buildAdvisorReport(requirement(), gapAnalysis([]), [], matching());
    expect(report.overview.gapCount).toBe(0);
    expect(report.gaps).toEqual([]);
    expect(report.summary).toContain('暂未发现值得进一步关注的保障方向');
  });

  it('7. 幻觉边界：无推荐/评分/购买导向，无编造', () => {
    const report = buildAdvisorReport(
      requirement([uncertainty('年龄', '未说明')]),
      gapAnalysis([gap('medical', 'confirmed')]),
      [existingAnalysis('医疗险', ['medical'], ['社保'])],
      matching(['产品保额待补充']),
    );
    const json = JSON.stringify(report);
    expect(json).not.toMatch(/推荐|购买|评分|matchScore|首选|最适合|应该买/);
    expect(report).not.toHaveProperty('recommendations');
    expect(report).not.toHaveProperty('matchScore');
    expect(report).not.toHaveProperty('purchaseRecommendation');
  });

  it('8. summary：只含 deterministic 事实，无购买导向', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'confirmed'), gap('accident', 'potential')]),
      [existingAnalysis('医疗险', ['medical'], ['社保'])],
      matching(),
    );
    expect(report.summary).toContain('1 项已有保障');
    expect(report.summary).toContain('2 个值得进一步关注的保障方向');
    expect(report.summary).not.toContain('推荐');
    expect(report.summary).not.toContain('购买');
  });
});

describe('buildAdvisorReport —— coverage_gap_check 审计模式（P3-T04 Step 4）', () => {
  function auditReq(): StructuredRequirement {
    return { ...requirement(), intent: { kind: 'coverage_gap_check' } };
  }

  it('audit mode → isCoverageAudit === true', () => {
    const report = buildAdvisorReport(auditReq(), gapAnalysis([gap('medical', 'uncertain')]), [], matching());
    expect(report.isCoverageAudit).toBe(true);
  });

  it('normal mode → isCoverageAudit === false', () => {
    const report = buildAdvisorReport(requirement(), gapAnalysis([]), [], matching());
    expect(report.isCoverageAudit).toBe(false);
  });

  it('audit summary 包含审计语义（已有保障 + 已确认缺口 + 信息不足）', () => {
    const report = buildAdvisorReport(
      auditReq(),
      gapAnalysis([gap('medical', 'confirmed'), gap('accident', 'uncertain')]),
      [existingAnalysis('医疗险', ['medical'], ['社保'])],
      matching(),
    );
    expect(report.summary).toContain('保障覆盖审计');
    expect(report.summary).toContain('已有保障');
    expect(report.summary).toContain('已确认的保障缺口');
    expect(report.summary).toContain('信息不足');
  });

  it('audit summary 不判断保额 / 不构成购买建议', () => {
    const report = buildAdvisorReport(
      auditReq(),
      gapAnalysis([gap('medical', 'confirmed')]),
      [],
      matching(),
    );
    expect(report.summary).not.toMatch(/保额是否足够|补多少|还差多少|应该买|推荐购买|最适合|首选/);
  });

  it('audit summary 不把 uncertain 表述为 confirmed gap', () => {
    const report = buildAdvisorReport(auditReq(), gapAnalysis([gap('accident', 'uncertain')]), [], matching());
    expect(report.summary).toContain('没有发现可确认的保障缺口');
    expect(report.summary).not.toContain('已确认的保障缺口');
  });
});

// ═══════════════════════════════════════════════════════════════
// P3 修复回归：下一步建议必须与实际候选产品一致
//
// 真实缺陷：报告写「查看医疗保障相关产品」，但候选产品为 0，
// 页面显示「暂无可展示的候选产品」，前后矛盾。
// ═══════════════════════════════════════════════════════════════

function candidate(insuranceType: InsuranceType, matchedNeeds: GapType[], productId = 'p1'): Candidate {
  return {
    productId,
    productName: `测试${insuranceType}`,
    insuranceType,
    matchedNeeds,
    unmatchedNeeds: [],
    matchStatus: 'matched',
    evidence: [],
    unknownAreas: [],
    relevantProductFacts: {
      coverage: [],
      exclusions: [],
      insurer: '测试保险公司',
      targetProfile: '',
      differentiators: [],
      riskNotes: [],
      ageRange: null,
      occupationExclusions: null,
      availableRegion: null,
      premium: null,
      premiumType: null,
      productVersion: null,
    },
  };
}

describe('buildAdvisorReport —— nextSteps 与候选产品一致（P3 回归）', () => {
  it('P3-1. 有候选产品 → 下一步提示查看产品，且与该候选方向对应', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential', ['已有医疗费用保障的保额与充分性'])]),
      [],
      matching(),
      [candidate('医疗险', ['medical'])],
    );
    expect(report.nextSteps.some((s) => s.includes('查看') && s.includes('医疗保障'))).toBe(true);
  });

  it('P3-2. 没有候选产品 → 不出现「查看…产品」', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential', ['已有医疗费用保障的保额与充分性'])]),
      [existingAnalysis('医疗险', ['medical'], ['公司补充医疗'])],
      matching(),
      [],
    );
    expect(report.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
    expect(report.nextSteps.some((s) => s.includes('核对'))).toBe(true);
  });

  it('P3-3. 已有保障信息不足 → 引导补充 M3 明确指出缺失的信息', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential', ['已有保障情况（是否已有医疗费用相关保障）'])]),
      [],
      matching(),
      [],
    );
    expect(report.nextSteps.some((s) => s.includes('已有保障情况（是否已有医疗费用相关保障）'))).toBe(true);
    expect(report.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
  });

  it('P3-4. 不为产生候选产品而绕过硬过滤：候选为空时即使 M4 有匹配记录也不提示查看产品', () => {
    const filtered: ProductMatchingResult = {
      matches: [
        {
          productId: 'p1',
          matchStatus: 'partial',
          matchedNeeds: ['medical'],
          unmatchedNeeds: [],
          constraints: [],
          evidence: [],
          unknownAreas: [],
        },
      ],
      filteredOutProducts: [{ productId: 'p2', reason: 'insurance_type_mismatch', evidence: ['需求已被已有保障满足'] }],
    };
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential')]),
      [],
      filtered,
      [], // 硬过滤后实际候选为 0
    );
    expect(report.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
  });

  it('P3-5. 下一步不改变 gap 状态（potential 不因无候选而升级为 confirmed，也不降级）', () => {
    const gaps = gapAnalysis([gap('medical', 'potential'), gap('accident', 'uncertain')]);
    const report = buildAdvisorReport(requirement(), gaps, [], matching(), []);
    expect(report.gaps.map((g) => `${g.type}:${g.status}`)).toEqual([
      'medical:potential',
      'accident:uncertain',
    ]);
    expect(report.overview.confirmedGapCount).toBe(0);
  });

  it('P3-6. 有候选的方向提示查看产品；无候选的方向不提示（混合场景）', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential'), gap('accident', 'potential')]),
      [existingAnalysis('医疗险', ['medical'], ['公司补充医疗'])],
      matching(),
      [candidate('意外险', ['accident'])],
    );
    const text = report.nextSteps.join('｜');
    expect(text).toContain('查看意外保障相关产品');
    expect(text).not.toMatch(/查看医疗保障相关产品/);
  });

  it('P3-7. 家庭成员保障信息进入报告，但不计入本人已有保障', () => {
    const req: StructuredRequirement = {
      ...requirement(),
      extractedSignals: [
        {
          content: '父母均有基本医疗保险',
          category: 'family_situation',
          subject: 'family',
          relatedPerson: '父母',
          evidence: '父母目前都有基本医疗保险',
        },
        { content: '我很担心住院费用', evidence: '我很担心住院费用' },
      ],
    };
    const report = buildAdvisorReport(req, gapAnalysis([]), [], matching(), []);
    expect(report.familyCoverageNotes).toContain('父母均有基本医疗保险');
    expect(report.existingCoverage).toHaveLength(0);
    expect(report.overview.hasExistingCoverage).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// P0-4：未完成匹配的产品不能仅凭险种触发「查看产品」建议
// ─────────────────────────────────────────────────────────────

/** 语义匹配超时 / 失败 → 未完成匹配（matchedNeeds 必为空 + 显式标记文案） */
function degradedCandidate(insuranceType: InsuranceType, productId = 'p9'): Candidate {
  return {
    ...candidate(insuranceType, [], productId),
    matchStatus: 'uncertain',
    unknownAreas: [SEMANTIC_MATCH_TIMEOUT_NOTE],
  };
}

/** 模型真实给出的「不确定」（已完成判断，只是结论不确定） */
function uncertainCandidate(insuranceType: InsuranceType, productId = 'p8'): Candidate {
  return {
    ...candidate(insuranceType, [], productId),
    matchStatus: 'uncertain',
    unknownAreas: ['产品条款未写明等待期'],
  };
}

describe('buildAdvisorReport —— 未完成匹配不产生「查看产品」建议（P0-4）', () => {
  it('P0-4-1. 唯一候选是降级的 → 不出现「查看…产品」，改为核对 / 补充信息', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential')]),
      [],
      matching(),
      [degradedCandidate('医疗险')],
    );

    expect(report.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
    expect(report.nextSteps.some((s) => s.includes('核对') || s.includes('补充'))).toBe(true);
  });

  it('P0-4-2. 不误伤「正常完成的 uncertain」：仍提示查看该方向产品', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential')]),
      [],
      matching(),
      [uncertainCandidate('医疗险')],
    );

    expect(report.nextSteps.some((s) => s.includes('查看') && s.includes('医疗保障'))).toBe(true);
  });

  it('P0-4-3. 不把真正匹配的产品排除：matched 候选仍提示查看', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential')]),
      [],
      matching(),
      [candidate('医疗险', ['medical'])],
    );

    expect(report.nextSteps.some((s) => s.includes('查看') && s.includes('医疗保障'))).toBe(true);
  });

  it('P0-4-4. 混合场景：降级方向不提示查看，其他真正匹配的方向照常提示', () => {
    const report = buildAdvisorReport(
      requirement(),
      gapAnalysis([gap('medical', 'potential'), gap('accident', 'potential')]),
      [],
      matching(),
      [degradedCandidate('医疗险'), candidate('意外险', ['accident'], 'p2')],
    );
    const text = report.nextSteps.join('｜');

    expect(text).toContain('查看意外保障相关产品');
    expect(text).not.toMatch(/查看医疗保障相关产品/);
  });

  it('P0-4-5. 超时原因对用户可见（进入 unknowns），但不改变 gap 状态', () => {
    const degradedMatch: ProductMatchingResult = {
      matches: [
        {
          productId: 'p9',
          matchStatus: 'uncertain',
          matchedNeeds: [],
          unmatchedNeeds: [],
          constraints: [],
          evidence: [],
          unknownAreas: [SEMANTIC_MATCH_TIMEOUT_NOTE],
        },
      ],
      filteredOutProducts: [],
    };
    const gaps = gapAnalysis([gap('medical', 'potential')]);
    const report = buildAdvisorReport(requirement(), gaps, [], degradedMatch, [
      degradedCandidate('医疗险'),
    ]);

    expect(report.unknowns).toContain(SEMANTIC_MATCH_TIMEOUT_NOTE);
    expect(report.gaps.map((g) => `${g.type}:${g.status}`)).toEqual(['medical:potential']);
    expect(report.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
  });

  it('P0-4-6. 防御分支：未传 candidates 时，带降级标记的 match 也不产生「查看产品」', () => {
    const degradedMatch: ProductMatchingResult = {
      matches: [
        {
          productId: 'p9',
          matchStatus: 'matched', // 异常形态（当前实现不会产生），验证防御分支
          matchedNeeds: [],
          unmatchedNeeds: [],
          constraints: [],
          evidence: [],
          unknownAreas: [SEMANTIC_MATCH_TIMEOUT_NOTE],
        },
      ],
      filteredOutProducts: [],
    };
    const report = buildAdvisorReport(requirement(), gapAnalysis([gap('medical', 'potential')]), [], degradedMatch);

    expect(report.nextSteps.some((s) => /查看.*产品/.test(s))).toBe(false);
  });
});
