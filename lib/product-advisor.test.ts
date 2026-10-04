import { describe, it, expect } from 'vitest';
import { demoProducts } from '@/data/demo-products';
import { products } from '@/data/products';
import {
  buildCandidate,
  buildCandidateSummary,
  buildSelectionResult,
  compareProducts,
  createUserDecisionState,
  excludeCandidate,
  explainFilteredOutProduct,
  extractProductFacts,
  MAX_CANDIDATES,
  MockProductExplanationProvider,
  explainCandidate,
  getProductDetailUrl,
  selectCandidates,
  selectProduct,
} from '@/lib/product-advisor';
import type {
  Candidate,
  FilteredOutProduct,
  Product,
  ProductFilterReason,
  ProductMatch,
  ProductMatchingResult,
} from '@/lib/types';

/**
 * M5 —— Product Advisor 测试。
 * 覆盖需求「十五」列出的 21 个场景。
 */

function match(productId: string, overrides: Partial<ProductMatch> = {}): ProductMatch {
  return {
    productId,
    matchStatus: 'matched',
    matchedNeeds: ['medical'],
    unmatchedNeeds: [],
    constraints: [],
    evidence: ['产品覆盖对应保障责任'],
    unknownAreas: [],
    ...overrides,
  };
}

function filteredOut(productId: string, reason: ProductFilterReason): FilteredOutProduct {
  return { productId, reason, evidence: [] };
}

function matchingResult(
  matches: ProductMatch[],
  filtered: FilteredOutProduct[] = [],
): ProductMatchingResult {
  return { matches, filteredOutProducts: filtered };
}

const medicalA = demoProducts.find((p) => p.id === 'demo-medical-a')!;
const medicalB = demoProducts.find((p) => p.id === 'demo-medical-b')!;

describe('M5 —— Candidate Selection', () => {
  it('1. 超过 MAX_CANDIDATES 个 matches → 最多展示 MAX_CANDIDATES 个', () => {
    const result = matchingResult([
      match('demo-medical-a'),
      match('demo-medical-b'),
      match('demo-critical-a'),
      match('demo-accident-a'),
    ]);
    const candidates = selectCandidates(result, demoProducts);
    expect(candidates).toHaveLength(MAX_CANDIDATES);
    expect(candidates.map((c) => c.productId)).toEqual([
      'demo-medical-a',
      'demo-medical-b',
      'demo-critical-a',
    ]);
  });

  it('2. 2 个 matches → 展示 2 个', () => {
    const result = matchingResult([match('demo-medical-a'), match('demo-medical-b')]);
    expect(selectCandidates(result, demoProducts)).toHaveLength(2);
  });

  it('3. 1 个 match → 展示 1 个', () => {
    const result = matchingResult([match('demo-medical-a')]);
    expect(selectCandidates(result, demoProducts)).toHaveLength(1);
  });

  it('4. 0 个 match → 空候选', () => {
    expect(selectCandidates(matchingResult([]), demoProducts)).toEqual([]);
  });

  it('MAX_CANDIDATES 是可配置常量', () => {
    expect(MAX_CANDIDATES).toBe(3);
    const result = matchingResult([
      match('demo-medical-a'),
      match('demo-medical-b'),
      match('demo-critical-a'),
    ]);
    // 显式传入更小的上限，验证逻辑不写死默认值
    expect(selectCandidates(result, demoProducts, 2)).toHaveLength(2);
  });
});

describe('M5 —— CandidateSummary', () => {
  it('5. totalMatchedProducts 正确', () => {
    const result = matchingResult([match('a'), match('b'), match('c')]);
    const candidates = selectCandidates(result, demoProducts);
    const summary = buildCandidateSummary(result, candidates);
    expect(summary.totalMatchedProducts).toBe(3);
  });

  it('6. filteredOutProductCount 正确', () => {
    const result = matchingResult(
      [match('demo-medical-a')],
      [filteredOut('demo-annuity-a', 'insurance_type_mismatch'), filteredOut('demo-medical-offline', 'inactive')],
    );
    const summary = buildCandidateSummary(result, selectCandidates(result, demoProducts));
    expect(summary.filteredOutProductCount).toBe(2);
  });

  it('7/8/9. 摘要不产生 score / ranking / bestProduct', () => {
    const result = matchingResult([match('demo-medical-a')]);
    const summary = buildCandidateSummary(result, selectCandidates(result, demoProducts));
    const keys = Object.keys(summary).sort();
    expect(keys).toEqual([
      'candidateIds',
      'displayedCandidateCount',
      'filteredOutProductCount',
      'totalMatchedProducts',
    ]);
  });
});

describe('M5 —— Candidate 保留 M4 信息', () => {
  it('10/11/12. candidate 保留 matchStatus / evidence / unknownAreas', () => {
    const m = match('demo-medical-a', {
      matchStatus: 'partial',
      evidence: ['证据A'],
      unknownAreas: ['未知B'],
    });
    const c = selectCandidates(matchingResult([m]), demoProducts)[0];
    expect(c.matchStatus).toBe('partial');
    expect(c.evidence).toEqual(['证据A']);
    expect(c.unknownAreas).toEqual(['未知B']);
  });

  it('candidate 不产生 score / ranking / bestProduct', () => {
    const c = selectCandidates(matchingResult([match('demo-medical-a')]), demoProducts)[0];
    expect(c).not.toHaveProperty('matchScore');
    expect(c).not.toHaveProperty('score');
    expect(c).not.toHaveProperty('ranking');
    expect(c).not.toHaveProperty('bestProduct');
    expect(c).not.toHaveProperty('recommendationLevel');
  });
});

describe('M5 —— Product Comparison', () => {
  const a: Candidate = buildCandidate(match('demo-medical-a'), medicalA);
  const b: Candidate = buildCandidate(match('demo-medical-b'), medicalB);
  const cmp = compareProducts(a, b);

  it('13. comparison 使用真实 Product Catalog 字段', () => {
    expect(cmp.comparisonItems.find((i) => i.label === 'premium')?.productA).toBe('3500');
    expect(cmp.comparisonItems.find((i) => i.label === 'premium')?.productB).toBe('2000');
    expect(cmp.comparisonItems.find((i) => i.label === 'insuranceType')?.productA).toBe('医疗险');
    expect(cmp.comparisonItems.find((i) => i.label === 'coreCoverage')?.productA).toContain('住院医疗费用');
  });

  it('14. comparison 缺失字段返回 null（unknown）', () => {
    // demo-medical-a / demo-medical-b 均无 availableRegion
    const region = cmp.comparisonItems.find((i) => i.label === 'availableRegion')!;
    expect(region.productA).toBeNull();
    expect(region.productB).toBeNull();
  });
});

describe('M5 —— 用户决策状态', () => {
  it('15. 用户排除候选 → excludedProductIds + 从 active candidates 移除', () => {
    const state = createUserDecisionState(['a', 'b']);
    const next = excludeCandidate(state, 'a');
    expect(next.excludedProductIds).toEqual(['a']);
    expect(next.candidateIds).toEqual(['b']);
  });

  it('16/17. 用户排除不修改 M4 matches / filteredOutProducts', () => {
    const result = matchingResult(
      [match('a'), match('b')],
      [filteredOut('c', 'inactive')],
    );
    const snapshot = structuredClone(result);
    excludeCandidate(createUserDecisionState(['a', 'b']), 'a');
    expect(result).toEqual(snapshot);
  });

  it('18. 用户可以选择最终产品', () => {
    const state = createUserDecisionState(['a', 'b']);
    expect(selectProduct(state, 'a').selectedProductId).toBe('a');
  });

  it('19. final selection 标记为 user selection', () => {
    expect(buildSelectionResult('a')).toEqual({ selectedProductId: 'a', selectionSource: 'user' });
  });
});

describe('M5 —— 被过滤原因解释', () => {
  it('20. filteredOutProducts 的原因可以被解释', () => {
    const reasons: ProductFilterReason[] = [
      'inactive',
      'insurance_type_mismatch',
      'age_not_eligible',
      'occupation_excluded',
      'region_not_available',
    ];
    for (const r of reasons) {
      expect(explainFilteredOutProduct(filteredOut('x', r)).length).toBeGreaterThan(0);
    }
    expect(explainFilteredOutProduct(filteredOut('x', 'inactive'))).toContain('下架');
    expect(explainFilteredOutProduct(filteredOut('x', 'age_not_eligible'))).toContain('年龄');
  });
});

describe('M5 —— 不创造产品事实', () => {
  it('21. M5 不得自行创造产品目录不存在的事实', () => {
    const bare: Product = {
      ...medicalA,
      ageRange: undefined,
      premium: undefined,
      premiumType: undefined,
      availableRegion: undefined,
      occupationExclusions: undefined,
      productVersion: undefined,
      coverageHighlights: [],
      exclusions: [],
    };
    const facts = extractProductFacts(bare);
    expect(facts.premium).toBeNull();
    expect(facts.ageRange).toBeNull();
    expect(facts.availableRegion).toBeNull();
    expect(facts.occupationExclusions).toBeNull();
    expect(facts.coverage).toEqual([]);
  });
});

describe('M5 —— 解释 provider（mock）', () => {
  it('explainCandidate 委托 provider，返回结构化解释', async () => {
    const c = selectCandidates(matchingResult([match('demo-medical-a')]), demoProducts)[0];
    const m = match('demo-medical-a');
    const provider = new MockProductExplanationProvider({
      summary: '该方案主要对应医疗保障需求',
      whyConsider: '与用户关注的住院医疗保障相关',
      matchedNeedsExplanation: '覆盖 medical 需求',
      limitations: '免赔额未知',
      unknownAreasExplanation: '报销比例未知',
    });
    const explanation = await explainCandidate(
      {
        requirement: { intent: null, profile: {}, decisionConstraints: {}, userPreferences: {}, extractedSignals: [], uncertainties: [], providedEvidence: [], missingCritical: [] },
        gaps: { gaps: [], overallUncertainty: 'low', notes: [] },
        existingCoverage: [],
        candidate: c,
        match: m,
      },
      provider,
    );
    expect(explanation.summary).toContain('医疗保障');
    expect(explanation.limitations).toBe('免赔额未知');
  });
});

describe('M5 —— productUrl 详情链接透传', () => {
  it('A. Product.productUrl 透传到 Candidate.relevantProductFacts.productUrl', () => {
    const withUrl: Product = { ...medicalA, productUrl: 'https://example.com/product' };
    const c = buildCandidate(match('demo-medical-a'), withUrl);
    expect(c.relevantProductFacts.productUrl).toBe('https://example.com/product');
  });

  it('B. Product 无 productUrl → Candidate 中为 undefined', () => {
    const c = buildCandidate(match('demo-medical-a'), medicalA);
    expect(c.relevantProductFacts.productUrl).toBeUndefined();
  });

  it('C. 有 productUrl → getProductDetailUrl 返回 URL（渲染详情链接）', () => {
    const c = buildCandidate(match('demo-medical-a'), {
      ...medicalA,
      productUrl: 'https://example.com/product',
    });
    expect(getProductDetailUrl(c)).toBe('https://example.com/product');
  });

  it('D. 无 productUrl → getProductDetailUrl 返回 null（渲染占位，不产生空链接）', () => {
    const c = buildCandidate(match('demo-medical-a'), medicalA);
    expect(getProductDetailUrl(c)).toBeNull();
  });
});

describe('真实产品 productUrl 数据（Step 2b）', () => {
  it('平安e生保·长期医疗 已接入官方 productUrl，且可透传到 Candidate', () => {
    const p = products.find((x) => x.id === 'medical-pingan-eshengbao-longterm')!;
    expect(p.productUrl).toBe('https://health.pingan.com/health_new/insurance-mall/detail-AM100001056');
    const c = buildCandidate(match(p.id), p);
    expect(c.relevantProductFacts.productUrl).toBe(p.productUrl);
  });
});

describe('M5 —— 产品展示字段透传（T08 Step 2）', () => {
  it('insurer / targetProfile / differentiators / riskNotes 透传到 ProductFacts', () => {
    const product: Product = {
      ...medicalA,
      insurer: '示例保险公司',
      targetProfile: '偏好稳定续保者',
      differentiators: ['特点A', '特点B'],
      riskNotes: ['风险A'],
    };
    const facts = extractProductFacts(product);
    expect(facts.insurer).toBe('示例保险公司');
    expect(facts.targetProfile).toBe('偏好稳定续保者');
    expect(facts.differentiators).toEqual(['特点A', '特点B']);
    expect(facts.riskNotes).toEqual(['风险A']);
  });

  it('productUrl 独立透传：source 不会被当成 productUrl', () => {
    const product: Product = {
      ...medicalA,
      source: 'https://third-party.example/article',
      productUrl: undefined,
    };
    const facts = extractProductFacts(product);
    expect(facts.productUrl).toBeUndefined();
  });
});
