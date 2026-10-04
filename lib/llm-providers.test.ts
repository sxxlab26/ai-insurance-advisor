import { describe, it, expect } from 'vitest';
import {
  normalizeProductExplanation,
  normalizeSemanticMatchingResult,
} from '@/lib/llm-providers';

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
