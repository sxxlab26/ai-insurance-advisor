import { describe, it, expect } from 'vitest';
import { LocalKnowledgeRetriever } from '@/lib/knowledge-base';

/**
 * RAG V1 检索层测试：验证本地知识库的确定性标签匹配。
 * 不调用真实 LLM，只测 retrieve() 的命中 / 排序 / 空结果。
 */

describe('LocalKnowledgeRetriever（RAG 检索）', () => {
  const retriever = new LocalKnowledgeRetriever();

  it('A. medical gap + 医疗险 → 检索到医疗相关知识', () => {
    const result = retriever.retrieve({ gapTypes: ['medical'], insuranceType: '医疗险' });
    expect(result.length).toBeGreaterThan(0);
    expect(result.some((k) => k.gapTypes.includes('medical'))).toBe(true);
    // 医疗专项文档（社保 vs 商业医疗）应被检索到
    expect(result.some((k) => k.source === 'social-vs-commercial-medical.md')).toBe(true);
  });

  it('B. accident gap + 意外险 → 检索到意外相关知识', () => {
    const result = retriever.retrieve({ gapTypes: ['accident'], insuranceType: '意外险' });
    expect(result.length).toBeGreaterThan(0);
    expect(result.some((k) => k.gapTypes.includes('accident'))).toBe(true);
  });

  it('D. 无命中 → 返回 []', () => {
    const result = retriever.retrieve({ gapTypes: [], insuranceType: null });
    expect(result).toEqual([]);
  });

  it('最多返回 3 条', () => {
    const result = retriever.retrieve({
      gapTypes: ['medical', 'critical_illness', 'accident', 'life_family_responsibility', 'retirement_long_term'],
      insuranceType: '医疗险',
    });
    expect(result.length).toBeLessThanOrEqual(3);
  });

  it('每条 KnowledgeContext 都具备 title / content / source / gapTypes', () => {
    const result = retriever.retrieve({ gapTypes: ['medical'], insuranceType: '医疗险' });
    for (const k of result) {
      expect(k.title.length).toBeGreaterThan(0);
      expect(k.content.length).toBeGreaterThan(0);
      expect(k.source.endsWith('.md')).toBe(true);
      expect(Array.isArray(k.gapTypes)).toBe(true);
    }
  });
});
