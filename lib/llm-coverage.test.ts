import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LlmCoverageResearchProvider } from '@/lib/llm-providers';
import { analyzeExistingCoverage } from '@/lib/coverage-research';
import type {
  ExistingCoverage,
  ExtractedField,
  GapAnalysis,
  GapType,
  MedicalCoverageDetails,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M3.5 —— 真实 LLM provider 测试（mock fetch，不真实调用芯云 API）。
 * 验证：LLM 只提取用户明确陈述的保障事实 → 确定性领域匹配；失败保守回退。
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

/** 构造 OpenAI-compatible 成功响应（content 为 JSON 字符串） */
function okResponse(content: unknown) {
  return {
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  };
}

function failResponse(status: number) {
  return {
    ok: false,
    status,
    text: async () => `{"error":{"message":"boom"}}`,
  };
}

describe('LlmCoverageResearchProvider（mock fetch）', () => {
  beforeEach(() => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('a. 已有社保 + 重疾险 → 分别 matched medical / critical_illness', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(okResponse({ insuranceType: '医疗险', coverageScope: '社保' }))
      .mockResolvedValueOnce(okResponse({ insuranceType: '重疾险', sumAssured: '30万' }));
    vi.stubGlobal('fetch', fetchMock);

    const entries: ExistingCoverage[] = [
      { insuranceType: '医疗险', coverageAmount: '待补充', note: '社保', coverageNature: 'social_security' },
      { insuranceType: '重疾险', coverageAmount: '30万', coverageNature: 'commercial' },
    ];
    const provider = new LlmCoverageResearchProvider();
    const out = await analyzeExistingCoverage(
      makeRequirement(entries),
      makeGaps(['medical', 'critical_illness']),
      provider,
    );

    expect(out).toHaveLength(2);
    expect(out[0].researchStatus).toBe('completed');
    expect(out[0].productIdentityStatus).toBe('unknown'); // 无公司无产品名，如实 unknown
    expect(out[0].matchedNeeds).toContain('medical');
    expect(out[1].matchedNeeds).toContain('critical_illness');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('b. existingCoverage 为空 → 返回空数组，不调用 LLM', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const provider = new LlmCoverageResearchProvider();
    const out = await analyzeExistingCoverage(makeRequirement([]), makeGaps(['medical']), provider);

    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('c. 信息不完整（有险种无保额）→ 不 matched，落入 unknownAreas', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse({ insuranceType: '重疾险' })));

    const entries: ExistingCoverage[] = [{ insuranceType: '重疾险', coverageAmount: '待补充', coverageNature: 'commercial' }];
    const provider = new LlmCoverageResearchProvider();
    const out = await analyzeExistingCoverage(
      makeRequirement(entries),
      makeGaps(['critical_illness']),
      provider,
    );

    expect(out[0].matchedNeeds).toEqual([]);
    expect(out[0].unmatchedNeeds).toEqual([]);
    expect(out[0].unknownAreas.some((a) => a.includes('关键保障信息缺失'))).toBe(true);
  });

  it('LLM 失败 → 保守回退 unavailable，不假成功', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(failResponse(500)));

    const entries: ExistingCoverage[] = [
      { insuranceType: '医疗险', coverageAmount: '30万', note: '社保', coverageNature: 'social_security' },
    ];
    const provider = new LlmCoverageResearchProvider();
    const out = await analyzeExistingCoverage(makeRequirement(entries), makeGaps(['medical']), provider);

    expect(out[0].researchStatus).toBe('unavailable');
    expect(out[0].coverageDetails).toBeNull();
    expect(out[0].matchedNeeds).toEqual([]);
    expect(out[0].confidence).toBe('low');
  });

  it('LLM 混入无关字段 → 只保留该险种白名单字段（不编造、不串域）', async () => {
    // 医疗险输出里混入「sumAssured」等重疾字段，应被归一化剔除
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ insuranceType: '医疗险', deductible: '1万', sumAssured: '500万' }),
      ),
    );

    const entries: ExistingCoverage[] = [{ insuranceType: '医疗险', coverageAmount: '待补充', coverageNature: 'commercial' }];
    const provider = new LlmCoverageResearchProvider();
    const out = await analyzeExistingCoverage(makeRequirement(entries), makeGaps(['medical']), provider);

    const d = out[0].coverageDetails as MedicalCoverageDetails;
    expect(d.insuranceType).toBe('医疗险');
    expect(d.deductible).toBe('1万');
    expect((d as unknown as Record<string, unknown>).sumAssured).toBeUndefined();
    expect(out[0].matchedNeeds).toContain('medical');
  });
});
