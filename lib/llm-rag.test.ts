import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LlmProductSemanticMatchingProvider } from '@/lib/llm-providers';
import type { KnowledgeRetriever } from '@/lib/knowledge-base';
import type { ProductSemanticMatchingInput } from '@/lib/product-matching';
import type {
  ExistingCoverage,
  ExistingCoverageAnalysis,
  ExtractedField,
  Product,
  StructuredRequirement,
} from '@/lib/types';

/**
 * M4 RAG 增强层测试：验证参考知识只进入 prompt 的「参考知识」段，
 * 不改变输出结构、不强行改变匹配结果、不泄漏到下游结构。
 */

function field<T>(value: T): ExtractedField<T> {
  return { value };
}

function makeInput(): ProductSemanticMatchingInput {
  const requirement: StructuredRequirement = {
    intent: null,
    profile: {
      age: field(30),
      occupation: field('程序员'),
      city: field('上海'),
      goals: field<string[]>([]),
      existingCoverage: field<ExistingCoverage[]>([]),
      hasDependents: field(false),
      hasDebt: field(true),
      childrenCount: field(1),
      maritalStatus: field('已婚' as const),
      annualPremiumBudget: field('1万/年'),
    },
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };

  const product: Product = {
    id: 'p-accident',
    name: '某意外险',
    insurer: '某财险',
    insuranceType: '意外险',
    termOptions: '一年期',
    coverageAmount: '待补充',
    premiumRange: '待补充',
    coverageHighlights: ['意外身故 / 伤残', '意外医疗'],
    targetProfile: '成人',
    exclusions: [],
    differentiators: [],
    clauses: [],
    riskNotes: [],
    source: '',
    sourceVerified: false,
    note: '',
  };

  return {
    requirement,
    relevantGaps: [
      { type: 'critical_illness', status: 'potential', reason: '', evidence: [], missingInformation: [] },
    ],
    existingCoverageAnalyses: [] as ExistingCoverageAnalysis[],
    product,
    hardFilter: { passed: true, reasons: [], evidence: [], constraints: [], unknownAreas: [] },
  };
}

const MARKER = 'KNOWLEDGE_MARKER_XYZ';

const fakeRetriever: KnowledgeRetriever = {
  retrieve: () => [
    { title: '测试知识', gapTypes: ['critical_illness'], content: MARKER, source: 'k.md' },
  ],
};

function okResponse(matchStatus: string) {
  return {
    ok: true,
    json: async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              matchStatus,
              matchedNeeds: [],
              unmatchedNeeds: [],
              evidence: [],
              unknownAreas: [],
            }),
          },
        },
      ],
    }),
  };
}

describe('LlmProductSemanticMatchingProvider（RAG 参考知识增强）', () => {
  beforeEach(() => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('C. RAG 参考知识不强行改变匹配结果（LLM 判 not_matched 仍为 not_matched）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse('not_matched')));

    const provider = new LlmProductSemanticMatchingProvider(fakeRetriever);
    const result = await provider.match(makeInput());

    expect(result.matchStatus).toBe('not_matched');
    expect(result.matchedNeeds).toEqual([]);
  });

  it('E. 知识只进入 prompt 的「参考知识」段，不进入输出 / 用户事实 / 产品事实', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse('matched'));
    vi.stubGlobal('fetch', fetchMock);

    const provider = new LlmProductSemanticMatchingProvider(fakeRetriever);
    const result = await provider.match(makeInput());

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    const userContent = JSON.parse(body.messages[1].content);

    expect(JSON.stringify(userContent.参考知识)).toContain(MARKER);
    expect(JSON.stringify(userContent.用户事实)).not.toContain(MARKER);
    expect(JSON.stringify(userContent.产品事实)).not.toContain(MARKER);

    // 知识内容绝不进入结构化输出（下游 existingCoverage / ProductMatch 也拿不到它）
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(result).not.toHaveProperty('existingCoverage');
  });
});
