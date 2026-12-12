import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * M2 自由文本原话留证（只 mock 模型传输层；解析、合并、三态判定全部走真实实现）。
 *
 * 修复前：M2 「成功」但内容为空 / 非法 JSON / 空对象时，parseExtractionResult 兜底成
 * emptyOutput，结构化 patch 还在，但用户自由文本被静默丢弃 —— 用户说了话，报告里当没说过。
 * 修复后：这类「没解析出任何东西」与模型调用失败同等对待：结构化答案照旧合并，
 * 原话作为一条「补充说明」待确认留证，且绝不写进任何结构化字段。
 */

const { completeTextMock } = vi.hoisted(() => ({ completeTextMock: vi.fn() }));

vi.mock('@/lib/llm', () => ({
  completeText: completeTextMock,
  LLM_TIMEOUT_MS: { extract: 180_000, merge: 90_000, coverage: 90_000, semantic: 90_000, explain: 90_000 },
}));

const { applyAnswer } = await import('@/lib/clarification');
const { analyzeGaps } = await import('@/lib/gap');
import { LlmError } from '@/lib/errors';
import type { ExistingCoverage, ExtractedField, PurchaseGoal, StructuredRequirement } from '@/lib/types';

function field<T>(value: T, overrides: Partial<ExtractedField<T>> = {}): ExtractedField<T> {
  return { value, ...overrides };
}

/** 与生产一致的起始需求：医疗风险 + 1 条商业已有保障（会追问公司 / 保额） */
function makeRequirement(): StructuredRequirement {
  return {
    intent: { kind: 'coverage_gap_check' },
    profile: {
      existingCoverage: field<ExistingCoverage[]>([
        { insuranceType: '医疗险', coverageNature: 'commercial', coverageAmount: null, note: '百万医疗险' },
      ]),
    },
    purchaseGoal: field<PurchaseGoal>('医疗费用保障', { evidence: '我很担心以后住院花很多钱' }),
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
}

/** 结构化 2 项 + 自由文本（自由文本原话 = 「我在互联网公司工作……」） */
const ANSWER = '收入区间：20–30万元；是否有房贷：否；其他情况/补充说明：我在互联网公司工作，想给父母也看看';

/** 一次正常的 M2 输出 */
const VALID_M2_JSON = JSON.stringify({
  intent: { kind: 'coverage_gap_check' },
  purchaseGoal: { value: '医疗费用保障', source: 'user_statement', evidence: '想给父母也看看' },
  extractedSignals: [{ content: '想给父母也看看', subject: 'family', relatedPerson: '父母' }],
  uncertainties: [{ subject: '父母年龄', kind: 'missing', description: '未说明父母年龄' }],
});

/** 失败路径的共同断言：结构化答案落地 + 原话留证 + 原话没被当成结构化事实 */
function expectPreservedWithEvidence(merged: StructuredRequirement): void {
  // 结构化 patch 已合并（模型失败不影响确定性写回）
  expect(merged.profile.incomeBand?.value).toBe('20–30万元');
  expect(merged.profile.incomeBand?.source).toBe('user_confirmed');
  expect(merged.profile.hasDebt?.value).toBe(false);
  // 原话留证：恰好一条，不重复，带原文
  const notes = merged.uncertainties.filter((u) => u.subject === '补充说明');
  expect(notes).toHaveLength(1);
  // 起始需求没有待确认项 → 整体只应有这一条（解析兜底的 requirement_extraction 不得混进来）
  expect(merged.uncertainties).toHaveLength(1);
  expect(notes[0].kind).toBe('uncertain');
  expect(notes[0].description).toContain('没能解析');
  expect(notes[0].evidence).toContain('我在互联网公司工作');
  // 未经模型理解的原话不得变成结构化事实
  expect(merged.extractedSignals).toHaveLength(0);
  expect(merged.profile.existingCoverageCompany).toBeUndefined();
  expect(merged.profile.goals).toBeUndefined();
  // 上一轮已确认的保障不受影响
  expect(merged.profile.existingCoverage?.value).toHaveLength(1);
}

describe('M2 自由文本 —— 正常成功路径不变', () => {
  beforeEach(() => {
    completeTextMock.mockReset();
    completeTextMock.mockResolvedValue(VALID_M2_JSON);
  });

  it('结构化答案与模型提取结果同时保留，不额外添加「补充说明」', async () => {
    const merged = await applyAnswer(makeRequirement(), ANSWER);
    expect(completeTextMock).toHaveBeenCalledTimes(1);
    // 只把自由文本送进模型
    const [, prompt] = completeTextMock.mock.calls[0];
    expect(prompt).toContain('我在互联网公司工作');
    expect(prompt).not.toContain('20–30万元');
    // 结构化写回
    expect(merged.profile.incomeBand?.value).toBe('20–30万元');
    expect(merged.profile.hasDebt?.value).toBe(false);
    // 模型提取结果合并
    expect(merged.purchaseGoal?.value).toBe('医疗费用保障');
    expect(merged.extractedSignals.map((s) => s.content)).toContain('想给父母也看看');
    expect(merged.uncertainties.map((u) => u.subject)).toContain('父母年龄');
    // 成功路径不得伪造一条「没能解析」
    expect(merged.uncertainties.filter((u) => u.subject === '补充说明')).toHaveLength(0);
  });
});

describe('M2 自由文本 —— 失败路径都保留结构化答案与原话', () => {
  beforeEach(() => {
    completeTextMock.mockReset();
  });

  it('timeout（LlmError）→ 结构化答案保留，原话留证', async () => {
    completeTextMock.mockRejectedValue(new LlmError('timeout', 'LLM 请求超时（90000ms）'));
    expectPreservedWithEvidence(await applyAnswer(makeRequirement(), ANSWER));
  });

  it('空 content → 结构化答案保留，原话留证', async () => {
    completeTextMock.mockResolvedValue('');
    expectPreservedWithEvidence(await applyAnswer(makeRequirement(), ANSWER));
  });

  it('非法 JSON → 结构化答案保留，原话留证', async () => {
    completeTextMock.mockResolvedValue('抱歉，我无法完成这个请求');
    expectPreservedWithEvidence(await applyAnswer(makeRequirement(), ANSWER));
  });

  it('合法的空对象（无效提取结果）→ 结构化答案保留，原话留证', async () => {
    completeTextMock.mockResolvedValue('{}');
    expectPreservedWithEvidence(await applyAnswer(makeRequirement(), ANSWER));
  });

  it('传输层判定的截断（finish_reason=length → parse）→ 同上，且说明措辞对得上', async () => {
    completeTextMock.mockRejectedValue(new LlmError('parse', 'LLM 输出被截断（finish_reason=length）'));
    const merged = await applyAnswer(makeRequirement(), ANSWER);
    expectPreservedWithEvidence(merged);
    const note = merged.uncertainties.find((u) => u.subject === '补充说明');
    expect(note?.description).toContain('为空或无法解析');
  });

  it('空 content 与原话留证：原话完整（不是被截断的片段）', async () => {
    completeTextMock.mockResolvedValue('');
    const merged = await applyAnswer(makeRequirement(), ANSWER);
    const note = merged.uncertainties.find((u) => u.subject === '补充说明');
    expect(note?.evidence).toBe('其他情况/补充说明：我在互联网公司工作，想给父母也看看');
  });
});

describe('M2 自由文本 —— 边界与副作用', () => {
  beforeEach(() => {
    completeTextMock.mockReset();
  });

  it('没有自由文本 → 不调用模型，也不新增任何「补充说明」', async () => {
    const merged = await applyAnswer(makeRequirement(), '已有保险所属公司：平安；已有保险大致保额：不清楚');
    expect(completeTextMock).not.toHaveBeenCalled();
    expect(merged.uncertainties).toHaveLength(0);
  });

  it('原有 uncertainties 不丢失、不重复，且入参对象未被就地修改', async () => {
    const req = makeRequirement();
    req.uncertainties = [{ subject: '父母年龄', kind: 'missing', description: '未说明父母年龄' }];
    completeTextMock.mockResolvedValue('{}');
    const merged = await applyAnswer(req, ANSWER);

    expect(merged.uncertainties).toHaveLength(2);
    expect(merged.uncertainties[0]).toEqual({
      subject: '父母年龄',
      kind: 'missing',
      description: '未说明父母年龄',
    });
    expect(merged.uncertainties.filter((u) => u.subject === '补充说明')).toHaveLength(1);
    // 入参的数组没有被 push 污染
    expect(req.uncertainties).toHaveLength(1);
  });

  it('解析失败不会让 UNKNOWN 升级成明确缺失', async () => {
    completeTextMock.mockResolvedValue('');
    const merged = await applyAnswer(
      makeRequirement(),
      '收入区间：暂不方便提供；年度保费预算：暂不方便提供；其他情况/补充说明：我不太确定自己的保障够不够',
    );

    // 跳过项保持 UNKNOWN（没写回）
    expect(merged.profile.incomeBand).toBeUndefined();
    expect(merged.profile.annualPremiumBudget).toBeUndefined();
    // 失败也不能被读成「用户明确没有保障」
    expect(merged.profile.explicitlyMissingCoverage).toBeUndefined();
    expect(merged.profile.existingCoverage?.value).toHaveLength(1);
    // M3 不产出任何 confirmed 缺口
    const analysis = analyzeGaps(merged);
    expect(analysis.gaps.every((g) => g.status !== 'confirmed')).toBe(true);
    // 原话仍在待确认里
    expect(merged.uncertainties.filter((u) => u.subject === '补充说明')).toHaveLength(1);
  });
});
