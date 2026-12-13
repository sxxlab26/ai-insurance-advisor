import { describe, it, expect } from 'vitest';
import { demoProducts } from '@/data/demo-products';
import {
  computeRemainingNeeds,
  degradedSemanticMatchResult,
  hardFilterProduct,
  isDegradedMatch,
  isDegradedMatchNote,
  matchProducts,
  M4_CONCURRENCY,
  MockProductSemanticMatchingProvider,
  SEMANTIC_MATCH_FAILURE_NOTE,
  SEMANTIC_MATCH_TIMEOUT_NOTE,
} from '@/lib/product-matching';
import type { ProductSemanticMatchingProvider } from '@/lib/product-matching';
import { LlmError } from '@/lib/errors';
import type {
  CoverageGap,
  ExistingCoverageAnalysis,
  ExtractedField,
  GapAnalysis,
  GapStatus,
  GapType,
  Product,
  ProductMatchStatus,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M4 —— Product Matching 测试。
 * 覆盖需求「十七」列出的 18 个场景 + filteredOutProducts 增强（第 18 项为全量回归）。
 */

function field<T>(value: T): ExtractedField<T> {
  return { value };
}

function makeRequirement(
  profile: StructuredRequirement['profile'] = {},
  decisionConstraints: StructuredRequirement['decisionConstraints'] = {},
  intent: StructuredRequirement['intent'] = null,
): StructuredRequirement {
  return {
    intent,
    profile,
    decisionConstraints,
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

function gap(type: GapType, status: GapStatus = 'confirmed'): CoverageGap {
  return { type, status, reason: '', evidence: [], missingInformation: [] };
}

function makeGaps(gaps: CoverageGap[]): GapAnalysis {
  return { gaps, overallUncertainty: 'low', notes: [] };
}

function coverageAnalysis(overrides: Partial<ExistingCoverageAnalysis> = {}): ExistingCoverageAnalysis {
  return {
    productIdentity: {
      company: null,
      productName: null,
      productVersion: null,
      insuranceType: null,
      evidence: [],
    },
    productIdentityStatus: 'unknown',
    insuranceType: null,
    coverageNature: 'commercial',
    coverageDetails: null,
    matchedNeeds: [],
    unmatchedNeeds: [],
    unknownAreas: [],
    sources: [],
    researchStatus: 'unavailable',
    confidence: 'uncertain',
    needsUserClarification: false,
    ...overrides,
  };
}

function provider(status: ProductMatchStatus, unknownAreas: string[] = []) {
  return new MockProductSemanticMatchingProvider({
    matchStatus: status,
    matchedNeeds: ['medical'],
    unmatchedNeeds: [],
    evidence: ['产品覆盖对应保障责任'],
    unknownAreas,
  });
}

const medicalA = demoProducts.find((p) => p.id === 'demo-medical-a')!;
const criticalA = demoProducts.find((p) => p.id === 'demo-critical-a')!;
const annuityA = demoProducts.find((p) => p.id === 'demo-annuity-a')!;
const offline = demoProducts.find((p) => p.id === 'demo-medical-offline')!;

describe('M4 —— 硬过滤：险种 / 剩余需求', () => {
  it('1. 医疗需求 → 医疗险进入候选', async () => {
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const ids = matches.map((m) => m.productId).sort();
    expect(ids).toContain('demo-medical-a');
    expect(ids).toContain('demo-medical-b');
  });

  it('2. 医疗需求 → 年金险不进入候选', () => {
    const hf = hardFilterProduct(
      annuityA,
      makeRequirement(),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(false);
    expect(hf.reasons.join()).toContain('需求不存在');
  });

  it('active=false 产品被硬过滤', () => {
    const hf = hardFilterProduct(
      offline,
      makeRequirement(),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(false);
    expect(hf.reasons.join()).toContain('下架');
  });
});

describe('M4 —— 硬过滤：年龄 / 职业', () => {
  it('3. 用户年龄符合产品限制 → 保留', () => {
    const hf = hardFilterProduct(
      medicalA,
      makeRequirement({ age: field(30) }),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(true);
    expect(hf.evidence.some((e) => e.includes('年龄'))).toBe(true);
  });

  it('4. 用户年龄明确不符合产品限制 → 淘汰', () => {
    const hf = hardFilterProduct(
      medicalA,
      makeRequirement({ age: field(75) }),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(false);
    expect(hf.reasons.some((r) => r.includes('年龄'))).toBe(true);
  });

  it('5. 职业明确不符合产品限制 → 淘汰', () => {
    const hf = hardFilterProduct(
      criticalA,
      makeRequirement({ occupation: field('高空作业工人') }),
      computeRemainingNeeds(makeGaps([gap('critical_illness')]), []),
    );
    expect(hf.passed).toBe(false);
    expect(hf.reasons.some((r) => r.includes('职业'))).toBe(true);
  });

  it('年龄未知 → 不淘汰，记录 unknown', () => {
    const hf = hardFilterProduct(
      medicalA,
      makeRequirement(),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(true);
    expect(hf.unknownAreas.some((a) => a.includes('年龄未知'))).toBe(true);
  });
});

describe('M4 —— 预算（软约束）', () => {
  it('6. 用户预算未知 → 不因未知直接淘汰', () => {
    const hf = hardFilterProduct(
      medicalA,
      makeRequirement(),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(true);
    expect(hf.constraints).toEqual([]);
  });

  it('预算超出 → 保留但标记软约束', () => {
    const hf = hardFilterProduct(
      medicalA,
      makeRequirement({}, { budget: '1000元/年' }),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    expect(hf.passed).toBe(true);
    expect(hf.constraints.some((c) => c.includes('超出'))).toBe(true);
  });
});

describe('M4 —— 只针对剩余需求', () => {
  it('7. 已有保险明确满足某需求 → 不重复推荐同类产品', async () => {
    const existing = [coverageAnalysis({ matchedNeeds: ['medical'] })];
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      existing,
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).not.toContain('demo-medical-a');
  });

  it('8. 已有保险信息不足 → 不能假设已完全满足', async () => {
    const existing = [coverageAnalysis({ matchedNeeds: [], unknownAreas: ['关键保障信息缺失'] })];
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical', 'potential')]),
      existing,
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-a');
    expect(matches.some((m) => m.unknownAreas.some((a) => a.includes('不确定性')))).toBe(true);
  });
});

describe('M4 —— coverageNature 过滤语义（P1-1）', () => {
  it('Case A：只有社保 → 商业医疗险不应被过滤', async () => {
    const existing = [
      coverageAnalysis({ insuranceType: '医疗险', coverageNature: 'social_security', matchedNeeds: ['medical'] }),
    ];
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      existing,
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-a');
  });

  it('Case B：已有商业医疗险 → 识别为同类已覆盖并过滤', async () => {
    const existing = [
      coverageAnalysis({ insuranceType: '医疗险', coverageNature: 'commercial', matchedNeeds: ['medical'] }),
    ];
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      existing,
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).not.toContain('demo-medical-a');
  });

  it('Case C：社保 + 商业医疗险 → 因已有 commercial 而过滤', async () => {
    const existing = [
      coverageAnalysis({ insuranceType: '医疗险', coverageNature: 'social_security', matchedNeeds: ['medical'] }),
      coverageAnalysis({ insuranceType: '医疗险', coverageNature: 'commercial', matchedNeeds: ['medical'] }),
    ];
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      existing,
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).not.toContain('demo-medical-a');
  });

  it('Case D：未知保险（type=null/unknown）→ 不应假设已覆盖 medical', async () => {
    const existing = [
      coverageAnalysis({ insuranceType: null, coverageNature: 'unknown', matchedNeeds: [] }),
    ];
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      existing,
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-a');
  });
});

describe('M4 —— uncertainty 透传', () => {
  it('9. Gap 为 uncertain → ProductMatch 保留 uncertainty', async () => {
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical', 'uncertain')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const m = matches.find((x) => x.productId === 'demo-medical-a')!;
    expect(m.unknownAreas.some((a) => a.includes('不确定性'))).toBe(true);
  });

  it('10. 产品覆盖信息不足 → unknownAreas', async () => {
    const { matches } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('uncertain', ['产品免赔额未知', '报销比例未知']),
    );
    expect(matches[0].unknownAreas).toContain('产品免赔额未知');
    expect(matches[0].unknownAreas).toContain('报销比例未知');
  });
});

describe('M4 —— 语义 provider 结果', () => {
  it('11. Provider 返回 matched → matched', async () => {
    const { matches } = await matchProducts(makeRequirement(), makeGaps([gap('medical')]), [], demoProducts, provider('matched'));
    expect(matches[0].matchStatus).toBe('matched');
  });

  it('12. Provider 返回 partial → partial', async () => {
    const { matches } = await matchProducts(makeRequirement(), makeGaps([gap('medical')]), [], demoProducts, provider('partial'));
    expect(matches[0].matchStatus).toBe('partial');
  });

  it('13. Provider 返回 uncertain → uncertain', async () => {
    const { matches } = await matchProducts(makeRequirement(), makeGaps([gap('medical')]), [], demoProducts, provider('uncertain'));
    expect(matches[0].matchStatus).toBe('uncertain');
  });
});

describe('M4 —— 边界（不修改入参、不越权）', () => {
  it('14. Provider / M4 不修改 Product Catalog', async () => {
    const snapshot = structuredClone(demoProducts);
    await matchProducts(makeRequirement(), makeGaps([gap('medical')]), [], demoProducts, provider('matched'));
    expect(demoProducts).toEqual(snapshot);
  });

  it('15. M4 不修改 GapAnalysis', async () => {
    const gaps = makeGaps([gap('medical', 'potential')]);
    const snapshot = structuredClone(gaps);
    await matchProducts(makeRequirement(), gaps, [], demoProducts, provider('matched'));
    expect(gaps).toEqual(snapshot);
  });

  it('16. 不生成 recommendation / best product / matchScore', async () => {
    const { matches } = await matchProducts(makeRequirement(), makeGaps([gap('medical')]), [], demoProducts, provider('matched'));
    const keys = Object.keys(matches[0]).sort();
    expect(keys).toEqual([
      'constraints',
      'evidence',
      'matchStatus',
      'matchedNeeds',
      'productId',
      'unknownAreas',
      'unmatchedNeeds',
    ]);
  });

  it('17. 产品信息缺失时不得自行补全', () => {
    const noPremium: Product = { ...medicalA, premium: undefined };
    const hf = hardFilterProduct(
      noPremium,
      makeRequirement({}, { budget: '1000元/年' }),
      computeRemainingNeeds(makeGaps([gap('medical')]), []),
    );
    // 保费缺失 → 不做预算判断，不编造保费
    expect(hf.constraints).toEqual([]);
    expect(hf.passed).toBe(true);
  });
});

describe('M4 —— filteredOutProducts（硬过滤可解释输出）', () => {
  it('inactive product → filteredOutProducts', async () => {
    const { filteredOutProducts } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const f = filteredOutProducts.find((x) => x.productId === 'demo-medical-offline')!;
    expect(f.reason).toBe('inactive');
    expect(f.evidence.length).toBeGreaterThan(0);
  });

  it('insurance type mismatch → filteredOutProducts', async () => {
    const { filteredOutProducts } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const f = filteredOutProducts.find((x) => x.productId === 'demo-annuity-a')!;
    expect(f.reason).toBe('insurance_type_mismatch');
  });

  it('age not eligible → filteredOutProducts', async () => {
    const { filteredOutProducts } = await matchProducts(
      makeRequirement({ age: field(75) }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const f = filteredOutProducts.find((x) => x.productId === 'demo-medical-a')!;
    expect(f.reason).toBe('age_not_eligible');
  });

  it('occupation excluded → filteredOutProducts', async () => {
    const { filteredOutProducts } = await matchProducts(
      makeRequirement({ occupation: field('高空作业工人') }),
      makeGaps([gap('critical_illness')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const f = filteredOutProducts.find((x) => x.productId === 'demo-critical-a')!;
    expect(f.reason).toBe('occupation_excluded');
  });

  it('region unavailable → filteredOutProducts', async () => {
    const regionProduct: Product = { ...medicalA, id: 'demo-medical-region', availableRegion: ['北京'] };
    const { filteredOutProducts } = await matchProducts(
      makeRequirement({ city: field('上海') }),
      makeGaps([gap('medical')]),
      [],
      [regionProduct],
      provider('matched'),
    );
    const f = filteredOutProducts.find((x) => x.productId === 'demo-medical-region')!;
    expect(f.reason).toBe('region_not_available');
  });

  it('unknown age → 不过滤，只进入 unknownAreas', async () => {
    const { matches, filteredOutProducts } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-a');
    expect(filteredOutProducts.some((f) => f.productId === 'demo-medical-a')).toBe(false);
    const m = matches.find((x) => x.productId === 'demo-medical-a')!;
    expect(m.unknownAreas.some((a) => a.includes('年龄未知'))).toBe(true);
  });

  it('unknown occupation → 不过滤', async () => {
    const { matches, filteredOutProducts } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('critical_illness')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-critical-a');
    expect(filteredOutProducts.some((f) => f.productId === 'demo-critical-a')).toBe(false);
  });

  it('unknown region → 不过滤', async () => {
    const regionProduct: Product = { ...medicalA, id: 'demo-medical-region', availableRegion: ['北京'] };
    const { matches, filteredOutProducts } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      [regionProduct],
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-region');
    expect(filteredOutProducts.some((f) => f.productId === 'demo-medical-region')).toBe(false);
  });

  it('budget exceeded → 不过滤（软约束）', async () => {
    const { matches, filteredOutProducts } = await matchProducts(
      makeRequirement({}, { budget: '1000元/年' }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-a');
    expect(filteredOutProducts.some((f) => f.productId === 'demo-medical-a')).toBe(false);
  });

  it('同一产品不重复出现在 matches 与 filteredOutProducts', async () => {
    const { matches, filteredOutProducts } = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('matched'),
    );
    const matchIds = new Set(matches.map((m) => m.productId));
    for (const f of filteredOutProducts) {
      expect(matchIds.has(f.productId)).toBe(false);
    }
  });
});

describe('M4 —— coverage_gap_check 审计模式（P3-T04 Step 4）', () => {
  function auditRequirement() {
    return makeRequirement({}, {}, { kind: 'coverage_gap_check' });
  }

  it('audit + confirmed gap → 匹配产品', async () => {
    const { matches } = await matchProducts(
      auditRequirement(),
      makeGaps([gap('medical', 'confirmed')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).toContain('demo-medical-a');
  });

  it('audit + uncertain gap → 不匹配产品', async () => {
    const { matches } = await matchProducts(
      auditRequirement(),
      makeGaps([gap('medical', 'uncertain')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).not.toContain('demo-medical-a');
  });

  it('audit + potential gap → 不匹配产品', async () => {
    const { matches } = await matchProducts(
      auditRequirement(),
      makeGaps([gap('medical', 'potential')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches.map((m) => m.productId)).not.toContain('demo-medical-a');
  });

  it('audit + 无 confirmed gap → matches 为空', async () => {
    const { matches } = await matchProducts(
      auditRequirement(),
      makeGaps([gap('medical', 'uncertain'), gap('accident', 'uncertain')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(matches).toHaveLength(0);
  });

  it('non-audit + uncertain/potential → 保持原有匹配行为', async () => {
    const uncertain = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical', 'uncertain')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(uncertain.matches.map((m) => m.productId)).toContain('demo-medical-a');

    const potential = await matchProducts(
      makeRequirement(),
      makeGaps([gap('medical', 'potential')]),
      [],
      demoProducts,
      provider('matched'),
    );
    expect(potential.matches.map((m) => m.productId)).toContain('demo-medical-a');
  });
});

/**
 * M4 —— 语义匹配并发化（P0-1）。
 * 验证：并发上限生效、结果顺序仍由产品目录决定、单项失败只降级不中断。
 */
describe('M4 —— 语义匹配并发（并发上限 / 顺序 / 失败隔离）', () => {
  /** 构造 n 个同险种、可通过硬过滤的产品（复制 demo 产品，仅换 id / name） */
  function manyMedicalProducts(n: number): Product[] {
    return Array.from({ length: n }, (_, i) => ({
      ...medicalA,
      id: `bulk-medical-${i}`,
      name: `批量医疗险${i}`,
    }));
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  it('同时在飞的模型调用数不超过上限，且确实并行', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: string[] = [];

    const slowProvider: ProductSemanticMatchingProvider = {
      async match(input) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        calls.push(input.product.id);
        await sleep(15);
        inFlight -= 1;
        return {
          matchStatus: 'matched',
          matchedNeeds: ['medical'],
          unmatchedNeeds: [],
          evidence: [input.product.id],
          unknownAreas: [],
        };
      },
    };

    const products = manyMedicalProducts(9);
    const started = Date.now();
    const result = await matchProducts(
      makeRequirement({ age: field(30) }),
      makeGaps([gap('medical')]),
      [],
      products,
      slowProvider,
    );
    const elapsed = Date.now() - started;

    expect(result.matches).toHaveLength(9);
    expect(calls).toHaveLength(9);
    // 上限 4：9 个各 15ms，串行至少 135ms，受控并发应显著更快
    expect(maxInFlight).toBeLessThanOrEqual(M4_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(elapsed).toBeLessThan(9 * 15);
  });

  it('结果顺序 = 产品目录顺序（首个产品最慢也不会被排到后面）', async () => {
    const products = manyMedicalProducts(5);
    const outOfOrderProvider: ProductSemanticMatchingProvider = {
      async match(input) {
        // 第 0 个最慢，最后完成
        await sleep(input.product.id === 'bulk-medical-0' ? 60 : 5);
        return {
          matchStatus: 'matched',
          matchedNeeds: ['medical'],
          unmatchedNeeds: [],
          evidence: [input.product.id],
          unknownAreas: [],
        };
      },
    };

    const result = await matchProducts(
      makeRequirement({ age: field(30) }),
      makeGaps([gap('medical')]),
      [],
      products,
      outOfOrderProvider,
    );

    expect(result.matches.map((m) => m.productId)).toEqual(products.map((p) => p.id));
    // 语义匹配的 evidence 也按同一顺序回填，没有错位（hardFilter evidence 在前，语义在后）
    expect(result.matches.map((m) => m.evidence[m.evidence.length - 1])).toEqual(
      products.map((p) => p.id),
    );
  });

  it('单个产品抛错 → 只该产品降级为 uncertain，其他产品照常返回', async () => {
    const products = manyMedicalProducts(4);
    const flakyProvider: ProductSemanticMatchingProvider = {
      async match(input) {
        await sleep(5);
        if (input.product.id === 'bulk-medical-2') throw new Error('upstream boom');
        return {
          matchStatus: 'matched',
          matchedNeeds: ['medical'],
          unmatchedNeeds: [],
          evidence: [input.product.id],
          unknownAreas: [],
        };
      },
    };

    const result = await matchProducts(
      makeRequirement({ age: field(30) }),
      makeGaps([gap('medical')]),
      [],
      products,
      flakyProvider,
    );

    expect(result.matches).toHaveLength(4);
    const failed = result.matches.find((m) => m.productId === 'bulk-medical-2');
    expect(failed?.matchStatus).toBe('uncertain');
    expect(failed?.unknownAreas).toContain(SEMANTIC_MATCH_FAILURE_NOTE);
    // 其余产品不受影响
    for (const id of ['bulk-medical-0', 'bulk-medical-1', 'bulk-medical-3']) {
      expect(result.matches.find((m) => m.productId === id)?.matchStatus).toBe('matched');
    }
  });

  it('只对通过硬过滤的产品调用模型（被淘汰的产品不消耗调用）', async () => {
    const calls: string[] = [];
    const countingProvider: ProductSemanticMatchingProvider = {
      async match(input) {
        calls.push(input.product.id);
        return {
          matchStatus: 'matched',
          matchedNeeds: ['medical'],
          unmatchedNeeds: [],
          evidence: [],
          unknownAreas: [],
        };
      },
    };

    const result = await matchProducts(
      makeRequirement({ age: field(30) }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      countingProvider,
    );

    // demo 目录中医疗类只有 a / b 在售，offline 与其他险种都被硬过滤
    expect(result.matches.map((m) => m.productId).sort()).toEqual([
      'demo-medical-a',
      'demo-medical-b',
    ]);
    expect(calls.sort()).toEqual(['demo-medical-a', 'demo-medical-b']);
    expect(result.filteredOutProducts.length).toBe(demoProducts.length - 2);
  });

  it('并发化不改变结果结构（字段集合与串行版本一致）', async () => {
    const result = await matchProducts(
      makeRequirement({ age: field(30), city: field('上海'), occupation: field('产品经理') }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      provider('partial'),
    );

    for (const m of result.matches) {
      expect(Object.keys(m).sort()).toEqual(
        ['constraints', 'evidence', 'matchStatus', 'matchedNeeds', 'productId', 'unmatchedNeeds', 'unknownAreas'].sort(),
      );
      expect(m.matchStatus).toBe('partial');
    }
  });
});

describe('M4 —— 未完成匹配的显式标记（P0：超时 / 失败可区分）', () => {
  function providerOf(fn: (id: string) => Promise<ReturnType<typeof degradedSemanticMatchResult>>) {
    const p: ProductSemanticMatchingProvider = {
      async match(input) {
        return fn(input.product.id);
      },
    };
    return p;
  }

  it('P0-3-1. 超时抛错 → uncertain + 超时文案，不被判成 not_matched', async () => {
    const result = await matchProducts(
      makeRequirement({ age: field(30), city: field('上海'), occupation: field('产品经理') }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      providerOf(async () => {
        throw new LlmError('timeout', 'LLM 请求超时（90000ms）');
      }),
    );

    expect(result.matches.length).toBeGreaterThan(0);
    for (const m of result.matches) {
      expect(m.matchStatus).toBe('uncertain');
      expect(m.matchStatus).not.toBe('not_matched');
      expect(m.unknownAreas).toContain(SEMANTIC_MATCH_TIMEOUT_NOTE);
      expect(m.evidence.filter((e) => e.includes('超时'))).toEqual([]); // 不伪造匹配证据
    }
  });

  it('P0-3-2. 超时与普通失败使用不同文案（可区分）', async () => {
    const timeoutResult = await matchProducts(
      makeRequirement({ age: field(30), city: field('上海'), occupation: field('产品经理') }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      providerOf(async () => {
        throw new LlmError('timeout', 'timeout');
      }),
    );
    const failResult = await matchProducts(
      makeRequirement({ age: field(30), city: field('上海'), occupation: field('产品经理') }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      providerOf(async () => {
        throw new LlmError('http', 'LLM API 500', { status: 500 });
      }),
    );

    expect(timeoutResult.matches[0].unknownAreas).toContain(SEMANTIC_MATCH_TIMEOUT_NOTE);
    expect(timeoutResult.matches[0].unknownAreas).not.toContain(SEMANTIC_MATCH_FAILURE_NOTE);
    expect(failResult.matches[0].unknownAreas).toContain(SEMANTIC_MATCH_FAILURE_NOTE);
    expect(failResult.matches[0].unknownAreas).not.toContain(SEMANTIC_MATCH_TIMEOUT_NOTE);
    // 文案本身必须声明「不代表不匹配」
    expect(SEMANTIC_MATCH_TIMEOUT_NOTE).toContain('不代表该产品不匹配');
    expect(SEMANTIC_MATCH_FAILURE_NOTE).toContain('不代表该产品不匹配');
  });

  it('P0-3-3. 降级不丢记录：调用数、结果数、顺序都不变', async () => {
    const ids: string[] = [];
    const result = await matchProducts(
      makeRequirement({ age: field(30), city: field('上海'), occupation: field('产品经理') }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      {
        async match(input) {
          ids.push(input.product.id);
          throw new LlmError('timeout', 'timeout');
        },
      },
    );

    expect(result.matches.map((m) => m.productId)).toEqual(ids);
    expect(result.matches.length).toBe(ids.length);
  });

  it('P0-1-1. 每个候选都能拿到自己的 poolIndex（0-based，与候选顺序一致）', async () => {
    const seen: Array<{ id: string; poolIndex?: number }> = [];
    await matchProducts(
      makeRequirement({ age: field(30), city: field('上海'), occupation: field('产品经理') }),
      makeGaps([gap('medical')]),
      [],
      demoProducts,
      {
        async match(input) {
          seen.push({ id: input.product.id, poolIndex: input.poolIndex });
          return degradedSemanticMatchResult('failure');
        },
      },
    );

    expect(seen.length).toBeGreaterThan(1);
    expect(seen.map((s) => s.poolIndex)).toEqual(seen.map((_, i) => i));
    expect(new Set(seen.map((s) => s.id)).size).toBe(seen.length); // 一次调用只对应一个产品
  });

  it('P0-3-4. isDegradedMatch：正常 uncertain / matched 一律不误判为降级', () => {
    expect(isDegradedMatch(degradedSemanticMatchResult('timeout'))).toBe(true);
    expect(isDegradedMatch(degradedSemanticMatchResult('failure'))).toBe(true);

    // 标记判定只认这两种固定文案
    expect(isDegradedMatchNote(SEMANTIC_MATCH_TIMEOUT_NOTE)).toBe(true);
    expect(isDegradedMatchNote(SEMANTIC_MATCH_FAILURE_NOTE)).toBe(true);
    expect(isDegradedMatchNote('产品条款未写明等待期')).toBe(false);

    // 模型真实给出的不确定（无降级标记）
    expect(
      isDegradedMatch({ matchedNeeds: [], unknownAreas: ['产品条款未写明等待期'] }),
    ).toBe(false);

    // 真正匹配成功的产品
    expect(
      isDegradedMatch({ matchedNeeds: ['medical'], unknownAreas: [] }),
    ).toBe(false);
  });

  it('P0-3-5. 降级结果形态固定：uncertain + 空需要 + 空证据', () => {
    expect(degradedSemanticMatchResult('timeout')).toEqual({
      matchStatus: 'uncertain',
      matchedNeeds: [],
      unmatchedNeeds: [],
      evidence: [],
      unknownAreas: [SEMANTIC_MATCH_TIMEOUT_NOTE],
    });
  });
});
