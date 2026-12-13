import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { demoProducts } from '@/data/demo-products';
import { LLM_TIMEOUT_MS, type LlmCallRecord } from '@/lib/llm';
import {
  LlmCoverageResearchProvider,
  LlmProductSemanticMatchingProvider,
  normalizeProductExplanation,
  normalizeSemanticMatchingResult,
  type M4CallRecord,
} from '@/lib/llm-providers';
import { LocalKnowledgeRetriever } from '@/lib/knowledge-base';
import {
  SEMANTIC_MATCH_FAILURE_NOTE,
  SEMANTIC_MATCH_TIMEOUT_NOTE,
  type ProductSemanticMatchingInput,
} from '@/lib/product-matching';

/**
 * M6 真实 LLM provider 的确定性归一化层测试。
 * 不调用真实 LLM，只验证「LLM 输出 → 结构校验/兜底」这一层（代码控制边界）。
 */

describe('normalizeSemanticMatchingResult（M4）', () => {
  it('合法输出原样保留', () => {
    const r = normalizeSemanticMatchingResult({
      matchStatus: 'matched',
      matchedNeeds: ['medical'],
      unmatchedNeeds: ['critical_illness'],
      evidence: ['产品覆盖住院医疗'],
      unknownAreas: [],
    });
    expect(r).toEqual({
      matchStatus: 'matched',
      matchedNeeds: ['medical'],
      unmatchedNeeds: ['critical_illness'],
      evidence: ['产品覆盖住院医疗'],
      unknownAreas: [],
    });
  });

  it('非法 matchStatus → 回退 uncertain', () => {
    const r = normalizeSemanticMatchingResult({ matchStatus: 'excellent', matchedNeeds: ['medical'] });
    expect(r.matchStatus).toBe('uncertain');
  });

  it('非 GapType 领域被过滤', () => {
    const r = normalizeSemanticMatchingResult({
      matchStatus: 'matched',
      matchedNeeds: ['medical', 'education', '医疗'],
    });
    expect(r.matchedNeeds).toEqual(['medical']);
  });

  it('null / 非法输入 → 全默认（uncertain + 空）', () => {
    const r = normalizeSemanticMatchingResult(null);
    expect(r).toEqual({
      matchStatus: 'uncertain',
      matchedNeeds: [],
      unmatchedNeeds: [],
      evidence: [],
      unknownAreas: [],
    });
  });

  it('非数组字段被清空', () => {
    const r = normalizeSemanticMatchingResult({
      matchStatus: 'partial',
      matchedNeeds: 'medical',
      evidence: 123,
    });
    expect(r.matchedNeeds).toEqual([]);
    expect(r.evidence).toEqual([]);
  });
});

describe('normalizeProductExplanation（M5）', () => {
  it('合法输出原样保留', () => {
    const r = normalizeProductExplanation({
      summary: '对应医疗保障需求',
      whyConsider: '覆盖住院医疗',
      matchedNeedsExplanation: '覆盖 medical',
      limitations: '免赔额未知',
      unknownAreasExplanation: '报销比例未知',
    });
    expect(r.summary).toBe('对应医疗保障需求');
    expect(r.limitations).toBe('免赔额未知');
  });

  it('缺失字段 → 空串', () => {
    const r = normalizeProductExplanation({ summary: '只有 summary' });
    expect(r.whyConsider).toBe('');
    expect(r.matchedNeedsExplanation).toBe('');
    expect(r.limitations).toBe('');
    expect(r.unknownAreasExplanation).toBe('');
  });

  it('null → 全空', () => {
    const r = normalizeProductExplanation(null);
    expect(r).toEqual({
      summary: '',
      whyConsider: '',
      matchedNeedsExplanation: '',
      limitations: '',
      unknownAreasExplanation: '',
    });
  });
});

// ─────────────────────────────────────────────────────────────
// M4 provider：降级分类（超时 / 失败）+ 调用记录的产品上下文
// ─────────────────────────────────────────────────────────────

function okJsonResponse(content: unknown) {
  return {
    ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  };
}

function failHttpResponse(status: number) {
  return {
    ok: false,
    status,
    text: async () => '{"error":{"message":"boom"}}',
  };
}

/** M4 语义匹配的最小输入（真实产品目录中的演示医疗险） */
function semanticInput(overrides: Partial<ProductSemanticMatchingInput> = {}): ProductSemanticMatchingInput {
  const product = demoProducts[0];
  return {
    requirement: {
      intent: null,
      profile: { age: { value: 30 } },
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    },
    relevantGaps: [
      { type: 'medical', status: 'confirmed', reason: '', evidence: [], missingInformation: [] },
    ],
    existingCoverageAnalyses: [],
    product,
    hardFilter: { passed: true, reasons: [], evidence: [], constraints: [], unknownAreas: [] },
    poolIndex: 2,
    ...overrides,
  };
}

describe('LlmProductSemanticMatchingProvider —— 未完成匹配的分类（P0）', () => {
  beforeEach(() => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('P0-3-a. 预算耗尽（超时类）→ uncertain + 超时文案，且不发起上游请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const provider = new LlmProductSemanticMatchingProvider(new LocalKnowledgeRetriever(), {
      deadline: Date.now() - 1_000,
    });
    const r = await provider.match(semanticInput());

    expect(r.matchStatus).toBe('uncertain');
    expect(r.unknownAreas).toEqual([SEMANTIC_MATCH_TIMEOUT_NOTE]);
    expect(r.matchedNeeds).toEqual([]);
    expect(r.evidence).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('P0-3-b. 真实超时（90s 中止）→ 同样归入超时，而不是普通失败', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const provider = new LlmProductSemanticMatchingProvider(new LocalKnowledgeRetriever());
    const pending = provider.match(semanticInput());
    await vi.advanceTimersByTimeAsync(LLM_TIMEOUT_MS.semantic + 10);
    const r = await pending;

    expect(r.matchStatus).toBe('uncertain');
    expect(r.unknownAreas).toEqual([SEMANTIC_MATCH_TIMEOUT_NOTE]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('P0-3-c. 上游 500 → 失败文案（与超时文案不同），仍不判 not_matched', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(failHttpResponse(500)));

    const provider = new LlmProductSemanticMatchingProvider(new LocalKnowledgeRetriever());
    const r = await provider.match(semanticInput());

    expect(r.matchStatus).toBe('uncertain');
    expect(r.unknownAreas).toEqual([SEMANTIC_MATCH_FAILURE_NOTE]);
  });

  it('P0-1-a. 成功调用：业务结果不变，观测记录带 productId / poolIndex', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okJsonResponse({
          matchStatus: 'matched',
          matchedNeeds: ['medical'],
          unmatchedNeeds: [],
          evidence: ['覆盖住院医疗'],
          unknownAreas: [],
        }),
      ),
    );

    const records: LlmCallRecord[] = [];
    const provider = new LlmProductSemanticMatchingProvider(new LocalKnowledgeRetriever(), {
      observer: (r) => records.push(r),
    });
    const r = await provider.match(semanticInput({ poolIndex: 4 }));

    expect(r).toEqual({
      matchStatus: 'matched',
      matchedNeeds: ['medical'],
      unmatchedNeeds: [],
      evidence: ['覆盖住院医疗'],
      unknownAreas: [],
    });
    expect(records).toHaveLength(1);
    expect(records[0].label).toBe('m4.match');
    expect(records[0].ok).toBe(true);
    const m4 = records[0] as M4CallRecord;
    expect(m4.productId).toBe(demoProducts[0].id);
    expect(m4.poolIndex).toBe(4);
  });

  it('P0-1-b. 失败的调用同样带 productId（可定位到具体产品）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(failHttpResponse(500)));

    const records: LlmCallRecord[] = [];
    const provider = new LlmProductSemanticMatchingProvider(new LocalKnowledgeRetriever(), {
      observer: (r) => records.push(r),
    });
    await provider.match(semanticInput({ poolIndex: 5 }));

    expect(records).toHaveLength(1);
    expect(records[0].ok).toBe(false);
    expect(records[0].kind).toBe('http');
    const m4 = records[0] as M4CallRecord;
    expect(m4.productId).toBe(demoProducts[0].id);
    expect(m4.poolIndex).toBe(5);
  });

  it('P0-1-c. 其他阶段（M3.5）的调用记录不出现 M4 产品字段', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(failHttpResponse(500)));

    const records: LlmCallRecord[] = [];
    const provider = new LlmCoverageResearchProvider({
      observer: (r) => records.push(r),
    });
    await provider.research({ insuranceType: '医疗险' });

    expect(records).toHaveLength(1);
    const m4 = records[0] as M4CallRecord;
    expect(m4.productId).toBeUndefined();
    expect(m4.poolIndex).toBeUndefined();
  });
});
