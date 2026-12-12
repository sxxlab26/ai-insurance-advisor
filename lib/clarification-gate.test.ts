import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * 第二轮性能优化：M2 无效调用 —— 调用门禁（applyAnswer）。
 *
 * 这里只替换模型调用与解析两个外部依赖，其余（结构化写回、合并、保障回填）全部走真实实现，
 * 用来证明「只填结构化选项时不发起 M2 调用」且「写回结果不变」。
 */

const { completeTextMock } = vi.hoisted(() => ({ completeTextMock: vi.fn() }));

vi.mock('@/lib/llm', () => ({
  completeText: completeTextMock,
  LLM_TIMEOUT_MS: { extract: 180_000, merge: 90_000, coverage: 90_000, semantic: 90_000, explain: 90_000 },
}));

vi.mock('@/lib/extraction', () => ({
  parseExtractionResult: vi.fn(() => ({
    intent: null,
    profile: {},
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  })),
  // 本文件只关注「调用门禁 / 结构化写回 / 失败降级」这三件事；
  // 「空 content / 非法 JSON 判定为无效提取」由 m2-free-text-evidence.test.ts 用真实 parser 覆盖。
  isUnusableExtraction: () => false,
}));

const { applyAnswer } = await import('@/lib/clarification');
import { LlmError } from '@/lib/errors';
import type { ExistingCoverage, ExtractedField, StructuredRequirement } from '@/lib/types';

function field<T>(value: T, overrides: Partial<ExtractedField<T>> = {}): ExtractedField<T> {
  return { value, ...overrides };
}

/** 与生产一致的起始需求：coverage_gap_check + 1 条商业已有保障（会追问公司 / 保额） */
function makeRequirement(): StructuredRequirement {
  return {
    intent: { kind: 'coverage_gap_check' },
    profile: {
      existingCoverage: field<ExistingCoverage[]>([
        { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
      ]),
    },
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

describe('applyAnswer —— M2 调用门禁', () => {
  beforeEach(() => {
    completeTextMock.mockReset();
    completeTextMock.mockResolvedValue('{}');
  });

  it('只填结构化选项 → 不调用模型，且结构化写回照常生效', async () => {
    const merged = await applyAnswer(makeRequirement(), '已有保险所属公司：平安；已有保险大致保额：30万');
    expect(completeTextMock).not.toHaveBeenCalled();
    expect(merged.profile.existingCoverageCompany?.value).toBe('平安');
    expect(merged.profile.existingCoverageAmount?.value).toBe('30万');
    // 保障条目回填（业务语义不变）
    expect(merged.profile.existingCoverage?.value?.[0].company).toBe('平安');
    expect(merged.profile.existingCoverage?.value?.[0].coverageAmount).toBe('30万');
    expect(merged.profile.existingCoverage?.value?.[0].note).toBe('百万医疗险');
    expect(merged.profile.existingCoverage?.value).toHaveLength(1);
  });

  it('结构化选项 + 空标签 / 标点 → 不调用模型', async () => {
    const merged = await applyAnswer(makeRequirement(), '已有保险所属公司：平安；已有保险大致保额：；');
    expect(completeTextMock).not.toHaveBeenCalled();
    expect(merged.profile.existingCoverageCompany?.value).toBe('平安');
  });

  it('纯空白或无意义标点 → 不调用模型，需求原样返回', async () => {
    const req = makeRequirement();
    for (const text of ['   ', '；。，', '：：']) {
      const merged = await applyAnswer(req, text);
      expect(merged).toEqual(req);
    }
    expect(completeTextMock).not.toHaveBeenCalled();
  });

  it('结构化选项 + 真正自由文本 → 调用一次模型，且只把自由文本传进去', async () => {
    await applyAnswer(
      makeRequirement(),
      '已有保险所属公司：平安；已有保险大致保额：30万；其他情况/补充说明：我想给孩子也看看',
    );
    expect(completeTextMock).toHaveBeenCalledTimes(1);
    const [, prompt] = completeTextMock.mock.calls[0];
    expect(prompt).toContain('其他情况/补充说明：我想给孩子也看看');
    expect(prompt).not.toContain('已有保险所属公司');
    expect(prompt).not.toContain('30万');
  });

  it('只有自由文本 → 照常调用模型（自然语言理解能力不变）', async () => {
    const text = '我今年35岁，在互联网公司工作，想给全家看看保障';
    await applyAnswer(makeRequirement(), text);
    expect(completeTextMock).toHaveBeenCalledTimes(1);
    expect(completeTextMock.mock.calls[0][1]).toBe(text);
  });

  it('多字段结构化答案 + 自由文本 → 仍只调用一次，且各字段互不串写', async () => {
    const merged = await applyAnswer(
      makeRequirement(),
      '收入区间：10–20万元；年度保费预算：2–5万元；子女数量：2；其他情况/补充说明：我想给孩子也看看',
    );
    expect(completeTextMock).toHaveBeenCalledTimes(1);
    const [, prompt] = completeTextMock.mock.calls[0];
    // 只把自由文本送给模型，结构化值不重复送入
    expect(prompt).toContain('我想给孩子也看看');
    expect(prompt).not.toContain('2–5万元');
    // 三个字段各自写回自己的值（修复前「2–5万元」会额外写出子女数量）
    expect(merged.profile.incomeBand?.value).toBe('10–20万元');
    expect(merged.profile.annualPremiumBudget?.value).toBe('2–5万元');
    expect(merged.profile.childrenCount?.value).toBe(2);
  });
});

/**
 * P1-2：M2 自由文本解析失败不能拖垮整轮。
 *
 * 失败时唯一允许的行为是「丢掉这次自由文本理解，保留已确定的结构化答案，
 * 并把原话降级为一条待确认信息」；config / 非 LlmError 异常照旧上抛。
 */
describe('applyAnswer —— M2 自由文本失败降级（P1-2）', () => {
  /** 结构化 2 项 + 自由文本：失败时结构化部分必须完好 */
  const ANSWER =
    '收入区间：20–30万元；是否有房贷：否；其他情况/补充说明：我在互联网公司工作，想给父母也看看';

  beforeEach(() => {
    completeTextMock.mockReset();
    completeTextMock.mockRejectedValue(new LlmError('timeout', 'LLM 请求超时（90000ms）'));
  });

  it('timeout 不再抛出，结构化答案全部保留', async () => {
    const merged = await applyAnswer(makeRequirement(), ANSWER);
    expect(merged.profile.incomeBand?.value).toBe('20–30万元');
    expect(merged.profile.incomeBand?.source).toBe('user_confirmed');
    expect(merged.profile.hasDebt?.value).toBe(false);
  });

  it('timeout → uncertainties 增加一条，明确标记解析失败并保留原话', async () => {
    const merged = await applyAnswer(makeRequirement(), ANSWER);
    const added = merged.uncertainties.filter((u) => u.subject === '补充说明');
    expect(added).toHaveLength(1);
    expect(added[0].kind).toBe('uncertain');
    expect(added[0].description).toContain('没能解析');
    expect(added[0].evidence).toContain('我在互联网公司工作');
  });

  it('config 错误仍然抛出（不把部署故障伪装成「用户没提供信息」）', async () => {
    completeTextMock.mockRejectedValue(new LlmError('config', 'XINYUN_API_KEY 未配置'));
    await expect(applyAnswer(makeRequirement(), ANSWER)).rejects.toMatchObject({ kind: 'config' });
  });

  it('非 LlmError 异常仍然抛出（不扩大吞错范围）', async () => {
    completeTextMock.mockRejectedValue(new TypeError('boom'));
    await expect(applyAnswer(makeRequirement(), ANSWER)).rejects.toBeInstanceOf(TypeError);
  });

  it('纯自由文本失败 → 不就地修改传入的 requirement', async () => {
    const req = makeRequirement();
    expect(req.uncertainties).toHaveLength(0);
    const merged = await applyAnswer(req, '我今年35岁，想给全家看看保障');
    expect(merged).not.toBe(req);
    // 入参的 uncertainties 数组未被就地 push 污染
    expect(req.uncertainties).toHaveLength(0);
    expect(merged.uncertainties).toHaveLength(1);
    // 上一轮已有的保障事实原样保留
    expect(merged.profile.existingCoverage?.value).toHaveLength(1);
  });

  it('existingCoverage 更正模式 + M2 失败 → 确定性回填仍按更正合并，不重复条目', async () => {
    const req = makeRequirement(); // 1 条商业医疗险，company 缺失
    const merged = await applyAnswer(req, '已有保险所属公司：平安；其他情况/补充说明：上次说错了');
    const list = merged.profile.existingCoverage?.value ?? [];
    expect(list).toHaveLength(1); // 不因一次回答变成两条
    expect(list[0].company).toBe('平安');
    expect(list[0].note).toBe('百万医疗险'); // 原事实不被覆盖
    expect(merged.profile.existingCoverageCompany?.value).toBe('平安');
    expect(merged.uncertainties.some((u) => u.subject === '补充说明')).toBe(true);
  });

  it('纯自由文本的保障更正 + M2 失败 → 条目不被破坏，更正原话保留在待确认', async () => {
    const req = makeRequirement();
    req.profile.existingCoverage = field<ExistingCoverage[]>([
      {
        insuranceType: '医疗险',
        coverageNature: 'commercial',
        coverageAmount: '30万',
        company: '众安',
        note: '百万医疗险',
      },
    ]);
    const merged = await applyAnswer(req, '其他情况/补充说明：上次说错了，不是众安，是平安');
    const list = merged.profile.existingCoverage?.value ?? [];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ company: '众安', coverageAmount: '30万', note: '百万医疗险' });
    const added = merged.uncertainties.filter((u) => u.subject === '补充说明');
    expect(added).toHaveLength(1);
    // 模型没解析成功时，更正原话也不能丢
    expect(added[0].evidence).toContain('不是众安，是平安');
  });
});

/** P2-2：跳过项只消费文本区间，不写回、也不触发模型调用 */
describe('applyAnswer —— 跳过项不触发模型调用（P2-2 门禁）', () => {
  beforeEach(() => {
    completeTextMock.mockReset();
    completeTextMock.mockResolvedValue('{}');
  });

  it('所有带跳过选项的字段都选跳过 → 不调用模型，且这些字段都不写回', async () => {
    // 现网真正提供跳过项的就是这四个字段：
    // incomeBand / annualPremiumBudget（「暂不方便提供」）、existingCoverageCompany / Amount（「不清楚」）
    const merged = await applyAnswer(
      makeRequirement(),
      '收入区间：暂不方便提供；年度保费预算：暂不方便提供；已有保险所属公司：不清楚；已有保险大致保额：不清楚',
    );
    expect(completeTextMock).not.toHaveBeenCalled();
    expect(merged.profile.incomeBand).toBeUndefined();
    expect(merged.profile.annualPremiumBudget).toBeUndefined();
    expect(merged.profile.existingCoverageCompany).toBeUndefined();
    expect(merged.profile.existingCoverageAmount).toBeUndefined();
    // 上一轮已有的保障事实不受影响
    expect(merged.profile.existingCoverage?.value).toHaveLength(1);
  });
});
