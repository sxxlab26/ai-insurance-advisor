import { describe, it, expect } from 'vitest';
import { deriveCoverageNature } from '@/lib/extraction';

/** P1-1：existingCoverage 的 coverageNature 确定性推导。 */

describe('deriveCoverageNature', () => {
  it('社保 → social_security', () => {
    expect(deriveCoverageNature('医疗险', '社保')).toBe('social_security');
  });

  it('医保 / 职工医保 / 基本医疗保险 → social_security', () => {
    expect(deriveCoverageNature('医疗险', '医保')).toBe('social_security');
    expect(deriveCoverageNature('医疗险', '职工医保')).toBe('social_security');
    expect(deriveCoverageNature('医疗险', '基本医疗保险')).toBe('social_security');
  });

  it('百万医疗 / 商业医疗 → commercial', () => {
    expect(deriveCoverageNature('医疗险', '百万医疗险')).toBe('commercial');
    expect(deriveCoverageNature('医疗险', '商业医疗险')).toBe('commercial');
  });

  it('重疾险 / 寿险 / 意外险 / 年金险 → commercial（天然商业险）', () => {
    expect(deriveCoverageNature('重疾险')).toBe('commercial');
    expect(deriveCoverageNature('寿险')).toBe('commercial');
    expect(deriveCoverageNature('意外险')).toBe('commercial');
    expect(deriveCoverageNature('年金险')).toBe('commercial');
  });

  it('医疗险无 note → commercial', () => {
    expect(deriveCoverageNature('医疗险')).toBe('commercial');
  });

  it('insuranceType null → unknown（不猜测）', () => {
    expect(deriveCoverageNature(null, '有一份保险但不知道是什么')).toBe('unknown');
    expect(deriveCoverageNature(null)).toBe('unknown');
  });

  it('商业补充医疗 / 补充医疗 → commercial（不被误判为社保）', () => {
    expect(deriveCoverageNature('医疗险', '商业补充医疗')).toBe('commercial');
    expect(deriveCoverageNature('医疗险', '补充医疗')).toBe('commercial');
  });
});

describe('deriveCoverageNature —— 否定商业表达（P1-1 回归）', () => {
  it('社保（用户原话，非商业医疗险）→ social_security', () => {
    expect(deriveCoverageNature('医疗险', '社保（用户原话，非商业医疗险）')).toBe('social_security');
  });

  it('非商业医疗险 → social_security（医疗险）', () => {
    expect(deriveCoverageNature('医疗险', '非商业医疗险')).toBe('social_security');
  });

  it('无商业 / 没有商业 / 不是商业 → 不返回 commercial', () => {
    expect(deriveCoverageNature('医疗险', '无商业保险')).not.toBe('commercial');
    expect(deriveCoverageNature('医疗险', '没有商业保险')).not.toBe('commercial');
    expect(deriveCoverageNature('医疗险', '不是商业医疗')).not.toBe('commercial');
  });

  it('商业医疗险 / 商业保险 / 百万医疗险 / 补充医疗险 → commercial（不被否定屏蔽误伤）', () => {
    expect(deriveCoverageNature('医疗险', '商业医疗险')).toBe('commercial');
    expect(deriveCoverageNature('医疗险', '商业保险')).toBe('commercial');
    expect(deriveCoverageNature('医疗险', '百万医疗险')).toBe('commercial');
    expect(deriveCoverageNature('医疗险', '补充医疗险')).toBe('commercial');
  });
});
