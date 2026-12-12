import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * M1 输出完整性（只 mock 模型传输层，解析 / 归一化 / 错误映射全部走真实实现）。
 *
 * 修复前：M1 拿到空内容或半截 JSON 时，parseExtractionResult 兜底成 emptyOutput，
 * 第一轮看起来「成功」，前端随即展示一个 8 个空白问题的澄清页 —— 失败被伪装成正常结果。
 * 修复后：M1 走严格解析，拿不到可用内容就抛 LlmError('parse')，
 * 路由映射为 502 upstream_invalid_output，前端显示失败并允许重试。
 */

const { completeTextMock } = vi.hoisted(() => ({ completeTextMock: vi.fn() }));

vi.mock('@/lib/llm', () => ({
  completeText: completeTextMock,
  LLM_TIMEOUT_MS: { extract: 180_000, merge: 90_000, coverage: 90_000, semantic: 90_000, explain: 90_000 },
}));

const { extractRequirement, parseExtractionResult, parseRequirementExtraction, isUnusableExtraction } =
  await import('@/lib/extraction');
import { LlmError, toApiError } from '@/lib/errors';

/** 一次正常的 M1 JSON 输出（含画像字段 + 意图 + 一条 signal） */
const VALID_M1_JSON = JSON.stringify({
  intent: { kind: 'general_planning' },
  profile: {
    age: { value: 28, source: 'user_statement', evidence: '我今年28岁' },
    incomeBand: { value: '20–30万元', source: 'user_statement' },
  },
  purchaseGoal: { value: '医疗费用保障', source: 'user_statement', evidence: '担心住院花很多钱' },
  extractedSignals: [{ content: '未来可能要养父母', subject: 'family' }],
});

describe('parseRequirementExtraction —— 严格解析', () => {
  it('合法 JSON → 正常归一化，字段与 schema 不变', () => {
    const out = parseRequirementExtraction(VALID_M1_JSON);
    expect(out.intent).toEqual({ kind: 'general_planning' });
    expect(out.profile.age?.value).toBe(28);
    expect(out.profile.incomeBand?.value).toBe('20–30万元');
    expect(out.purchaseGoal?.value).toBe('医疗费用保障');
    expect(out.extractedSignals.map((s) => s.content)).toContain('未来可能要养父母');
    // 宽松解析的产物应与严格解析一致（严格版只加校验，不改归一化）
    expect(out).toEqual(parseExtractionResult(VALID_M1_JSON));
  });

  it('空内容 / 纯空白 → 抛 parse，不再兜底成空需求', () => {
    for (const raw of ['', '   ', '\n\n']) {
      expect(() => parseRequirementExtraction(raw)).toThrow(LlmError);
      try {
        parseRequirementExtraction(raw);
      } catch (err) {
        expect(err).toMatchObject({ kind: 'parse' });
      }
    }
  });

  it('截断的 JSON → 抛 parse（不能把半截输出当成功）', () => {
    expect(() => parseRequirementExtraction('{"profile":{"age":{"value":2')).toThrow(LlmError);
    try {
      parseRequirementExtraction('{"profile":{"age":{"value":2');
    } catch (err) {
      expect(err).toMatchObject({ kind: 'parse', message: 'M1 输出无法解析为 JSON 对象' });
    }
  });

  it('合法但完全空的 JSON（{}）→ 抛 parse（没有任何可用字段）', () => {
    try {
      parseRequirementExtraction('{}');
      throw new Error('不该走到这里');
    } catch (err) {
      expect(err).toBeInstanceOf(LlmError);
      expect(err).toMatchObject({ kind: 'parse', message: 'M1 输出没有任何可用字段' });
    }
  });

  it('宽松解析的兜底结果被判为「无效提取」', () => {
    // parseExtractionResult 永不抛错：非法 JSON 会返回「空 + requirement_extraction 待确认」
    const lenient = parseExtractionResult('这不是 JSON');
    expect(lenient.uncertainties).toHaveLength(1);
    expect(isUnusableExtraction(lenient)).toBe(true);
  });

  it('只要模型给出任何一类内容（含一条 uncertainty）就判为有效，不误杀', () => {
    expect(isUnusableExtraction(parseExtractionResult('{"uncertainties":[{"subject":"父母年龄","description":"未说明"}]}'))).toBe(false);
    expect(isUnusableExtraction(parseExtractionResult('{"intent":{"kind":"general_planning"}}'))).toBe(false);
    expect(isUnusableExtraction(parseExtractionResult(VALID_M1_JSON))).toBe(false);
  });
});

describe('extractRequirement —— 失败必须冒泡，不能变成澄清页', () => {
  beforeEach(() => {
    completeTextMock.mockReset();
  });

  it('模型返回空内容 → 抛 kind=parse', async () => {
    completeTextMock.mockResolvedValue('');
    await expect(extractRequirement('我今年28岁，想看看医疗险')).rejects.toMatchObject({
      name: 'LlmError',
      kind: 'parse',
    });
  });

  it('传输层判定的截断（finish_reason=length）→ 原样冒泡，不被吞掉', async () => {
    completeTextMock.mockRejectedValue(new LlmError('parse', 'LLM 输出被截断（finish_reason=length）'));
    await expect(extractRequirement('我今年28岁，想看看医疗险')).rejects.toMatchObject({
      kind: 'parse',
      message: expect.stringContaining('finish_reason=length'),
    });
  });

  it('失败映射为 502 + upstream_invalid_output（前端据此显示失败并可重试）', async () => {
    completeTextMock.mockResolvedValue('{"profile":');
    const err = await extractRequirement('我今年28岁，想看看医疗险').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LlmError);
    expect(toApiError(err)).toMatchObject({ status: 502, code: 'upstream_invalid_output' });
  });

  it('超时仍映射为 504 + upstream_timeout（与解析失败区分）', async () => {
    completeTextMock.mockRejectedValue(new LlmError('timeout', 'LLM 请求超时（180000ms）'));
    const err = await extractRequirement('我今年28岁，想看看医疗险').then(
      () => null,
      (e: unknown) => e,
    );
    expect(toApiError(err)).toMatchObject({ status: 504, code: 'upstream_timeout' });
  });

  it('正常返回 → 字段照常可用（新增校验不影响正常路径）', async () => {
    completeTextMock.mockResolvedValue(VALID_M1_JSON);
    const out = await extractRequirement('我今年28岁，想看看医疗险');
    expect(out.profile.age?.value).toBe(28);
    expect(out.profile.incomeBand?.value).toBe('20–30万元');
    expect(out.purchaseGoal?.value).toBe('医疗费用保障');
  });
});
