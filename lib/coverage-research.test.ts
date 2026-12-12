import { describe, it, expect } from 'vitest';
import {
  analyzeExistingCoverage,
  determineProductIdentityStatus,
  extractProductIdentity,
  matchNeedsAgainstCoverage,
  MockCoverageResearchProvider,
  prioritizeSources,
} from '@/lib/coverage-research';
import { M35_CONCURRENCY } from '@/lib/coverage-research';
import type { CoverageResearchProvider, CoverageResearchResult } from '@/lib/coverage-research';
import type {
  CoverageSource,
  ExistingCoverage,
  ExtractedField,
  GapAnalysis,
  GapType,
  MedicalCoverageDetails,
  ProductIdentity,
  SourceType,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M3.5 —— Existing Coverage Research 测试。
 * 覆盖需求「十三」列出的 13 个场景（第 13 项为全量回归，由 npm test 保证）。
 */

function field<T>(value: T): ExtractedField<T> {
  return { value };
}

function makeRequirement(existingCoverage: ExistingCoverage[]): StructuredRequirement {
  return {
    intent: null,
    profile: { existingCoverage: field<ExistingCoverage[]>(existingCoverage) },
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

function makeGaps(types: GapType[]): GapAnalysis {
  return {
    gaps: types.map((type) => ({
      type,
      status: 'potential' as const,
      reason: '',
      evidence: [],
      missingInformation: [],
    })),
    overallUncertainty: 'medium',
    notes: [],
  };
}

function source(sourceType: SourceType, overrides: Partial<CoverageSource> = {}): CoverageSource {
  return { url: null, sourceType, title: null, retrievedAt: null, evidence: null, ...overrides };
}

function completed(
  coverageDetails: CoverageResearchResult['coverageDetails'],
  sources: CoverageSource[] = [],
  conflicts?: string[],
): CoverageResearchResult {
  return { status: 'completed', coverageDetails, sources, conflicts };
}

function medicalDetails(overrides: Partial<MedicalCoverageDetails> = {}): MedicalCoverageDetails {
  return { insuranceType: '医疗险', coverageAmount: '200万', deductible: '1万', ...overrides };
}

const confirmedMedicalEntry: ExistingCoverage = {
  insuranceType: '医疗险',
  coverageNature: 'commercial',
  coverageAmount: '待补充',
  company: '平安健康',
  productName: '平安e生保·长期医疗',
};

describe('M3.5 —— 产品身份判定', () => {
  it('1. 明确产品名称 → confirmed', () => {
    const identity: ProductIdentity = {
      company: '平安健康',
      productName: '平安e生保·长期医疗',
      productVersion: null,
      insuranceType: '医疗险',
      evidence: [],
    };
    expect(determineProductIdentityStatus(identity)).toBe('confirmed');
  });

  it('2. 公司+险种但没有产品名称 → ambiguous', () => {
    const identity: ProductIdentity = {
      company: '平安',
      productName: null,
      productVersion: null,
      insuranceType: '医疗险',
      evidence: [],
    };
    expect(determineProductIdentityStatus(identity)).toBe('ambiguous');
  });

  it('3. 完全没有产品信息 → unknown', () => {
    const identity: ProductIdentity = {
      company: null,
      productName: null,
      productVersion: null,
      insuranceType: '医疗险',
      evidence: [],
    };
    expect(determineProductIdentityStatus(identity)).toBe('unknown');
  });

  it('11. 不允许猜测产品名称（公司+险种 → productName 保持 null）', () => {
    const entry: ExistingCoverage = {
      insuranceType: '医疗险',
      coverageNature: 'commercial',
      coverageAmount: '待补充',
      company: '平安',
      note: '平安百万医疗',
    };
    const identity = extractProductIdentity(entry);
    expect(identity.company).toBe('平安');
    expect(identity.productName).toBeNull();
    expect(determineProductIdentityStatus(identity)).toBe('ambiguous');
  });
});

describe('M3.5 —— 需求对照', () => {
  it('4. 医疗险覆盖 medical need → matchedNeeds', () => {
    const r = matchNeedsAgainstCoverage(['medical'], '医疗险', medicalDetails());
    expect(r.matchedNeeds).toEqual(['medical']);
    expect(r.unmatchedNeeds).toEqual([]);
  });

  it('5. 医疗险不能自动覆盖 critical_illness → unmatchedNeeds', () => {
    const r = matchNeedsAgainstCoverage(['medical', 'critical_illness'], '医疗险', medicalDetails());
    expect(r.matchedNeeds).toEqual(['medical']);
    expect(r.unmatchedNeeds).toEqual(['critical_illness']);
  });

  it('6. 缺少关键产品信息 → unknownAreas（不判断足够/不足）', () => {
    const r = matchNeedsAgainstCoverage(['medical'], '医疗险', { insuranceType: '医疗险' });
    expect(r.matchedNeeds).toEqual([]);
    expect(r.unmatchedNeeds).toEqual([]);
    expect(r.unknownAreas.length).toBeGreaterThan(0);
  });
});

describe('M3.5 —— 来源', () => {
  it('8. 官方来源优先', () => {
    const ordered = prioritizeSources([
      source('trusted_third_party'),
      source('official'),
      source('unknown'),
      source('regulatory'),
    ]);
    expect(ordered.map((s) => s.sourceType)).toEqual([
      'official',
      'regulatory',
      'trusted_third_party',
      'unknown',
    ]);
  });

  it('7. 来源存在冲突 → 不静默覆盖，透出到 unknownAreas', async () => {
    const provider = new MockCoverageResearchProvider(
      completed(
        medicalDetails(),
        [source('official'), source('trusted_third_party')],
        ['官方条款与第三方测评对保额描述不一致'],
      ),
    );
    const out = await analyzeExistingCoverage(
      makeRequirement([confirmedMedicalEntry]),
      makeGaps(['medical']),
      provider,
    );
    expect(out[0].unknownAreas.some((a) => a.includes('来源冲突'))).toBe(true);
  });
});

describe('M3.5 —— 研究状态与置信度', () => {
  it('9. 搜索失败 → unavailable', async () => {
    const provider = new MockCoverageResearchProvider({
      status: 'unavailable',
      coverageDetails: null,
      sources: [],
    });
    const out = await analyzeExistingCoverage(
      makeRequirement([confirmedMedicalEntry]),
      makeGaps(['medical']),
      provider,
    );
    expect(out[0].researchStatus).toBe('unavailable');
    expect(out[0].coverageDetails).toBeNull();
  });

  it('险种未知 → needs_clarification + needsUserClarification', async () => {
    const entry: ExistingCoverage = {
      insuranceType: null,
      coverageNature: 'unknown',
      coverageAmount: '待补充',
      note: '有保险但说不清',
    };
    const provider = new MockCoverageResearchProvider(completed(medicalDetails()));
    const out = await analyzeExistingCoverage(makeRequirement([entry]), makeGaps(['medical']), provider);
    expect(out[0].researchStatus).toBe('needs_clarification');
    expect(out[0].needsUserClarification).toBe(true);
    expect(out[0].insuranceType).toBeNull();
    expect(out[0].matchedNeeds).toEqual([]);
  });

  it('有公司但无产品名 → ambiguous，仍进入领域级分析（身份如实保留）', async () => {
    const entry: ExistingCoverage = {
      insuranceType: '医疗险',
      coverageNature: 'commercial',
      coverageAmount: '待补充',
      company: '平安',
    };
    const provider = new MockCoverageResearchProvider(completed(medicalDetails()));
    const out = await analyzeExistingCoverage(makeRequirement([entry]), makeGaps(['medical']), provider);
    expect(out[0].productIdentityStatus).toBe('ambiguous');
    expect(out[0].researchStatus).toBe('completed');
    expect(out[0].needsUserClarification).toBe(false);
    expect(out[0].matchedNeeds).toContain('medical');
    expect(out[0].unknownAreas.some((a) => a.includes('产品身份不明确'))).toBe(true);
  });

  it('官方来源 + 完整细节 → confidence high', async () => {
    const provider = new MockCoverageResearchProvider(
      completed(medicalDetails(), [source('official')]),
    );
    const out = await analyzeExistingCoverage(
      makeRequirement([confirmedMedicalEntry]),
      makeGaps(['medical']),
      provider,
    );
    expect(out[0].confidence).toBe('high');
  });
});

describe('M3.5 —— 边界（不推荐、不补全）', () => {
  it('10. 已有保障信息不应触发产品推荐', async () => {
    const provider = new MockCoverageResearchProvider(
      completed(medicalDetails(), [source('official')]),
    );
    const out = await analyzeExistingCoverage(
      makeRequirement([confirmedMedicalEntry]),
      makeGaps(['medical']),
      provider,
    );
    const keys = Object.keys(out[0]).sort();
    expect(keys).toEqual([
      'confidence',
      'coverageDetails',
      'coverageNature',
      'insuranceType',
      'matchedNeeds',
      'needsUserClarification',
      'productIdentity',
      'productIdentityStatus',
      'researchStatus',
      'sources',
      'unknownAreas',
      'unmatchedNeeds',
    ]);
  });

  it('12. 不允许补全未知保额 / 保障责任', async () => {
    const details: MedicalCoverageDetails = { insuranceType: '医疗险', deductible: '1万' };
    const provider = new MockCoverageResearchProvider(completed(details, [source('official')]));
    const out = await analyzeExistingCoverage(
      makeRequirement([confirmedMedicalEntry]),
      makeGaps(['medical']),
      provider,
    );
    const d = out[0].coverageDetails as MedicalCoverageDetails;
    expect(d.deductible).toBe('1万'); // 已提供的保留
    expect(d.coverageAmount).toBeUndefined(); // 未知保额不被补全
    expect(d.coverageScope).toBeUndefined(); // 未知保障责任不被补全
  });
});

/**
 * M3.5 —— 已有保障并发分析（P0-2）。
 * 验证：并行执行、顺序保持、条目之间输入不串用、单条失败不影响其他条目。
 */
describe('M3.5 —— 并发分析（顺序 / 隔离 / 降级）', () => {
  function entry(note: string): ExistingCoverage {
    return {
      insuranceType: '医疗险',
      coverageNature: 'commercial',
      coverageAmount: null,
      note,
    };
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  it('多条已有保障并行分析，结果顺序与输入顺序一致', async () => {
    const entries = [entry('最慢的'), entry('快的'), entry('中间的')];
    const delays: Record<string, number> = { 最慢的: 40, 快的: 5, 中间的: 20 };
    let inFlight = 0;
    let maxInFlight = 0;

    const provider: CoverageResearchProvider = {
      async research(query) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(delays[query.note ?? ''] ?? 5);
        inFlight -= 1;
        return completed(medicalDetails({ coverageAmount: `保额-${query.note}` }));
      },
    };

    const analyses = await analyzeExistingCoverage(
      makeRequirement(entries),
      makeGaps(['medical']),
      provider,
    );

    expect(analyses).toHaveLength(3);
    // 顺序 = 条目顺序，而不是完成先后
    expect(
      analyses.map((a) => (a.coverageDetails as MedicalCoverageDetails | null)?.coverageAmount),
    ).toEqual([
      '保额-最慢的',
      '保额-快的',
      '保额-中间的',
    ]);
    // 确实并行（串行时根本不会有并发）
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('并发上限生效：条目多于上限时不会无限制并发', async () => {
    const entries = Array.from({ length: 9 }, (_, i) => entry(`第${i}条`));
    let inFlight = 0;
    let maxInFlight = 0;

    const provider: CoverageResearchProvider = {
      async research() {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(10);
        inFlight -= 1;
        return completed(medicalDetails());
      },
    };

    const analyses = await analyzeExistingCoverage(
      makeRequirement(entries),
      makeGaps(['medical']),
      provider,
    );

    expect(analyses).toHaveLength(9);
    expect(maxInFlight).toBeLessThanOrEqual(M35_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('每条分析只拿到自己的输入（并发不串用数据）', async () => {
    const entries: ExistingCoverage[] = [
      { ...entry('A公司团险'), company: 'A公司' },
      { ...entry('B公司团险'), company: 'B公司' },
    ];
    const seen: Array<string | null | undefined> = [];

    const provider: CoverageResearchProvider = {
      async research(query) {
        await sleep(query.company === 'A公司' ? 20 : 5);
        seen.push(`${query.company}/${query.note}`);
        return completed(medicalDetails());
      },
    };

    const analyses = await analyzeExistingCoverage(
      makeRequirement(entries),
      makeGaps(['medical']),
      provider,
    );

    expect(seen.sort()).toEqual(['A公司/A公司团险', 'B公司/B公司团险']);
    expect(analyses.map((a) => a.productIdentity.company)).toEqual(['A公司', 'B公司']);
  });

  it('单条资料不可用不影响其他条目（保持原有降级语义）', async () => {
    const entries = [entry('可获取'), entry('查不到')];

    const provider: CoverageResearchProvider = {
      async research(query) {
        await sleep(5);
        if (query.note === '查不到') {
          return { status: 'unavailable' as const, coverageDetails: null, sources: [] };
        }
        return completed(medicalDetails({ coverageAmount: '200万' }));
      },
    };

    const analyses = await analyzeExistingCoverage(
      makeRequirement(entries),
      makeGaps(['medical']),
      provider,
    );

    expect(analyses[0].researchStatus).toBe('completed');
    expect(analyses[0].matchedNeeds).toContain('medical');
    expect(analyses[1].researchStatus).toBe('unavailable');
    expect(analyses[1].confidence).toBe('low');
  });
});
