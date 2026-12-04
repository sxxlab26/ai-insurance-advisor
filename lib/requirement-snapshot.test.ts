import { describe, it, expect } from 'vitest';
import { coerceRequirementSnapshot, SNAPSHOT_LIMITS } from '@/lib/requirement-snapshot';
import type { ExistingCoverage } from '@/lib/types';

/**
 * P4-S1 需求快照校验测试。
 *
 * 背景：第 2 轮澄清时重新执行 M1 会把「公司基本医疗 social_security +
 * 公司补充医疗 commercial」降级成一条 unknown。现在第 1 轮产物作为快照回传，
 * 快照必须先被校验（不可信输入），再复用 M1 的归一化逻辑产出事实。
 */

/** 一份与 M1 真实输出同形状的快照（两条医疗：社保 + 公司补充） */
function validSnapshot(): Record<string, unknown> {
  return {
    intent: { kind: 'general_planning' },
    profile: {
      age: { value: 28, source: 'user_statement', confidence: 'high' },
      city: { value: '上海', source: 'user_statement', confidence: 'high' },
      existingCoverage: {
        value: [
          {
            insuranceType: '医疗险',
            coverageNature: 'social_security',
            coverageAmount: null,
            note: '公司基本医疗保险',
          },
          {
            insuranceType: '医疗险',
            coverageNature: 'commercial',
            coverageAmount: null,
            note: '公司补充医疗保险',
          },
        ],
        source: 'user_statement',
        evidence: '目前公司提供了基本医疗保险和补充医疗保险',
      },
    },
    extractedSignals: [
      {
        content: '父母均有基本医疗保险',
        category: 'family_situation',
        subject: 'family',
        relatedPerson: '父母',
        evidence: '父母目前都有基本医疗保险',
        confidence: 'high',
      },
    ],
    uncertainties: [],
    providedEvidence: ['目前公司提供了基本医疗保险和补充医疗保险'],
    missingCritical: [],
  };
}

describe('coerceRequirementSnapshot —— 合法快照', () => {
  it('S1. 保留已有保障的条目数量与保障性质（P4 漂移缺陷的定点回归）', () => {
    const r = coerceRequirementSnapshot(validSnapshot());
    expect(r).not.toBeNull();

    const coverage = r?.profile.existingCoverage?.value ?? [];
    expect(coverage).toHaveLength(2);
    expect(coverage.map((c: ExistingCoverage) => c.coverageNature)).toEqual([
      'social_security',
      'commercial',
    ]);
    expect(coverage.map((c: ExistingCoverage) => c.note)).toEqual([
      '公司基本医疗保险',
      '公司补充医疗保险',
    ]);
  });

  it('S2. 保留家庭成员信号的主体标注（主体隔离不因快照丢失）', () => {
    const r = coerceRequirementSnapshot(validSnapshot());
    expect(r?.extractedSignals).toHaveLength(1);
    expect(r?.extractedSignals[0].subject).toBe('family');
    expect(r?.extractedSignals[0].relatedPerson).toBe('父母');
  });

  it('S3. 对快照再次归一化是幂等的（不改变事实）', () => {
    const once = coerceRequirementSnapshot(validSnapshot());
    const twice = coerceRequirementSnapshot(once as unknown as Record<string, unknown>);
    expect(twice).toEqual(once);
  });

  it('S4. 缺省可选字段（purchaseGoal / decisionConstraints 等）仍视为合法', () => {
    const raw = validSnapshot();
    delete raw.uncertainties;
    raw.uncertainties = [];
    const r = coerceRequirementSnapshot(raw);
    expect(r).not.toBeNull();
    expect(r?.decisionConstraints).toEqual({});
    expect(r?.userPreferences).toEqual({});
  });
});

describe('coerceRequirementSnapshot —— 非法快照一律返回 null（回退 M1）', () => {
  it('S5. 非对象（null / 字符串 / 数组 / 数字）', () => {
    for (const raw of [null, undefined, 'x', 42, [], [{ profile: {} }]]) {
      expect(coerceRequirementSnapshot(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it('S6. profile 缺失或为空对象（空快照会让 M3 完全看不到事实）', () => {
    expect(coerceRequirementSnapshot({ profile: {} })).toBeNull();
    expect(coerceRequirementSnapshot({ profile: [] })).toBeNull();

    const raw = validSnapshot();
    delete raw.profile;
    expect(coerceRequirementSnapshot(raw)).toBeNull();
  });

  it('S7. intent 结构非法', () => {
    const bad = [
      { kind: 'unknown_kind' },
      { kind: 'insurance_type_selection', insuranceType: '宠物险' },
      { kind: 'insurance_type_selection' },
      { kind: 'product_comparison' },
      'general_planning',
    ];
    for (const intent of bad) {
      const raw = { ...validSnapshot(), intent };
      expect(coerceRequirementSnapshot(raw), JSON.stringify(intent)).toBeNull();
    }
  });

  it('S8. 顶层数组缺失或类型错误', () => {
    for (const key of ['extractedSignals', 'uncertainties', 'providedEvidence', 'missingCritical']) {
      const raw = validSnapshot();
      delete raw[key];
      expect(coerceRequirementSnapshot(raw), key).toBeNull();

      const wrong = { ...validSnapshot(), [key]: 'not-an-array' };
      expect(coerceRequirementSnapshot(wrong), key).toBeNull();
    }
  });

  it('S9. 数组超上限视为不可信（不做截断，避免静默丢事实）', () => {
    const tooManySignals = {
      ...validSnapshot(),
      extractedSignals: Array.from({ length: SNAPSHOT_LIMITS.extractedSignals + 1 }, (_, i) => ({
        content: `信号 ${i}`,
      })),
    };
    expect(coerceRequirementSnapshot(tooManySignals)).toBeNull();

    const tooManyEvidence = {
      ...validSnapshot(),
      providedEvidence: Array.from({ length: SNAPSHOT_LIMITS.providedEvidence + 1 }, (_, i) => `e${i}`),
    };
    expect(coerceRequirementSnapshot(tooManyEvidence)).toBeNull();

    const tooManyCoverage = {
      ...validSnapshot(),
      profile: {
        existingCoverage: {
          value: Array.from({ length: SNAPSHOT_LIMITS.existingCoverage + 1 }, () => ({
            insuranceType: '医疗险',
            coverageNature: 'commercial',
            coverageAmount: null,
          })),
        },
      },
    };
    expect(coerceRequirementSnapshot(tooManyCoverage)).toBeNull();
  });

  it('S10. 信号缺少 content / 不确定项缺少 subject', () => {
    const noContent = { ...validSnapshot(), extractedSignals: [{ category: 'x' }] };
    expect(coerceRequirementSnapshot(noContent)).toBeNull();

    const noSubject = { ...validSnapshot(), uncertainties: [{ kind: 'missing' }] };
    expect(coerceRequirementSnapshot(noSubject)).toBeNull();
  });

  it('S11. 任意畸形结构都不会抛异常（只返回 null 或合法对象）', () => {
    const weird = [
      { profile: { existingCoverage: { value: [null, 1, 'x'] } }, extractedSignals: [], uncertainties: [], providedEvidence: [], missingCritical: [] },
      { profile: { age: { value: { nested: true } } }, extractedSignals: [], uncertainties: [], providedEvidence: [], missingCritical: [] },
      { profile: { existingCoverage: 'x' }, extractedSignals: [], uncertainties: [], providedEvidence: [], missingCritical: [] },
    ];
    for (const raw of weird) {
      expect(() => coerceRequirementSnapshot(raw)).not.toThrow();
    }
  });

  it('S12. profile 只有未知字段 → 归一化后为空 → 判定无效（回退 M1）', () => {
    // 键名存在但本系统不认识：归一化会全部丢弃，结果等价于空 profile
    const unknownOnly = {
      ...validSnapshot(),
      profile: {
        petInsurance: { value: '有', source: 'user_statement', confidence: 'high' },
        favoriteColor: '蓝色',
      },
    };
    expect(Object.keys(unknownOnly.profile).length).toBeGreaterThan(0);
    expect(coerceRequirementSnapshot(unknownOnly)).toBeNull();
  });

  it('S12b. 边界：认识的键名但值非法 → 保留为「未知字段」，不算空 profile', () => {
    // 归一化会把非法值降级为 value: null（字段仍在），这是 M1 的正常输出形态
    // （「问过但不知道」），因此快照依然有效 —— 与「字段名都不认识」不是一回事。
    const invalidValues = {
      ...validSnapshot(),
      profile: { age: { value: '二十八岁' } },
    };
    const r = coerceRequirementSnapshot(invalidValues);
    expect(r).not.toBeNull();
    expect(r?.profile.age?.value).toBeNull();
  });

  it('S13. 有一个合法字段即算有效（不因存在未知字段而整体作废）', () => {
    const mixed = {
      ...validSnapshot(),
      profile: {
        petInsurance: { value: '有' },
        age: { value: 30, source: 'user_statement', confidence: 'high' },
      },
    };
    const r = coerceRequirementSnapshot(mixed);
    expect(r).not.toBeNull();
    expect(r?.profile.age?.value).toBe(30);
    // 未登记字段被归一化丢弃（不进 TracedUserProfile）
    expect(Object.keys(r?.profile ?? {})).toEqual(['age']);
  });
});

// ═══════════════════════════════════════════════════════════════
describe('coerceRequirementSnapshot —— intent 往返（P1-1 修复）', () => {
  /** 模拟真实链路：第 1 轮产物 → 序列化回传（前端 JSON）→ 快照校验/归一化 */
  function roundTrip(intent: unknown) {
    const raw = { ...validSnapshot(), intent };
    const transmitted = JSON.parse(JSON.stringify(raw)) as unknown;
    const restored = coerceRequirementSnapshot(transmitted);
    return restored?.intent;
  }

  it('S14. coverage_gap_check 往返后仍是 coverage_gap_check（审计模式不降级）', () => {
    expect(roundTrip({ kind: 'coverage_gap_check' })).toEqual({ kind: 'coverage_gap_check' });
  });

  it('S14b. 其他 intent 往返行为不变', () => {
    expect(roundTrip({ kind: 'general_planning' })).toEqual({ kind: 'general_planning' });
    expect(roundTrip({ kind: 'insurance_type_selection', insuranceType: '重疾险' })).toEqual({
      kind: 'insurance_type_selection',
      insuranceType: '重疾险',
    });
    expect(roundTrip({ kind: 'product_comparison', productIds: ['p1', 'p2'] })).toEqual({
      kind: 'product_comparison',
      productIds: ['p1', 'p2'],
    });
    expect(roundTrip(null)).toBeNull();
    expect(roundTrip(undefined)).toBeNull();
  });

  /** 非法 intent 时快照整体判无效 → 返回 null（与「合法但 intent 为 null」区分开） */
  function roundTripRequirement(intent: unknown) {
    const raw = { ...validSnapshot(), intent };
    const transmitted = JSON.parse(JSON.stringify(raw)) as unknown;
    return coerceRequirementSnapshot(transmitted);
  }

  it('S14c. 非法 intent 仍被拒绝（未因放开该枚举而放宽校验）', () => {
    // 多余字段不影响：判别联合只取 kind
    expect(roundTripRequirement({ kind: 'coverage_gap_check', extra: 1 })?.intent).toEqual({
      kind: 'coverage_gap_check',
    });
    expect(roundTripRequirement({ kind: 'coverage_gap_check_v2' })).toBeNull();
    expect(roundTripRequirement({ kind: 'coverage_gap_check', insuranceType: '重疾险' })?.intent).toEqual({
      kind: 'coverage_gap_check',
    });
  });
});
