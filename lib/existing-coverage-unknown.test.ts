import { describe, it, expect } from 'vitest';
import { parseExtractionResult, normalizeStructuredRequirement } from '@/lib/extraction';
import { analyzeGaps } from '@/lib/gap';
import type { ExistingCoverage, ExtractedField, InsuranceType, StructuredRequirement } from '@/lib/types';

/**
 * R1 —— `existingCoverage` 空数组语义的定点回归。
 *
 * 缺陷：`existingCoverage` 只记录【已确认存在的保障】，但 M3 的 coverageInfo 曾把空数组
 * 无条件读成「用户明确没有任何保障」（absent）。于是「M1 没提取到」「用户跳过」「模型漏提」
 * 都会被折叠成 EXPLICITLY_MISSING，一旦有风险信号就直接产出 confirmed gap。
 *
 * 修复后的不变量（本文件逐条锁定）：
 * 1. 归一化：`[]` / `null` / 缺省 / 全条目无信息 → 字段缺省（undefined）；
 * 2. 判定：M3 遇到空数组一律 unknown，绝不 absent（即使上游没走归一化）；
 * 3. 只有 `explicitlyMissingCoverage`（带否定证据）才能产生 absent → confirmed；
 * 4. 「未提及 ≠ 没有」「UNKNOWN ≠ EXPLICITLY_MISSING」。
 *
 * 所有用例都断言 M3 的最终 gap 状态（status / reason / 是否 present），
 * 不只断言归一化函数的中间输出。
 */

const MEDICAL_RISK = {
  value: '医疗费用保障' as const,
  source: 'user_statement' as const,
  evidence: '我很担心以后住院花很多钱',
  confidence: 'high' as const,
};

const CRITICAL_RISK = {
  value: '重疾风险保障' as const,
  source: 'user_statement' as const,
  evidence: '我比较担心得大病',
  confidence: 'high' as const,
};

/** M1 真实输出形态：JSON 文本 → parseExtractionResult → M3 */
function requirementFromM1(raw: Record<string, unknown>): StructuredRequirement {
  return parseExtractionResult(JSON.stringify(raw));
}

function findGapOf(requirement: StructuredRequirement, type: string) {
  return analyzeGaps(requirement).gaps.find((g) => g.type === type);
}

describe('R1-1. 三种「未提供」形态一律是 UNKNOWN，不是明确缺失', () => {
  it('existingCoverage 缺省（字段完全没有）+ 明确医疗风险 → medical/potential，不是 confirmed', () => {
    const req = requirementFromM1({ purchaseGoal: MEDICAL_RISK });
    expect(req.profile.existingCoverage).toBeUndefined();

    const g = findGapOf(req, 'medical');
    expect(g?.status).toBe('potential');
    expect(g?.status).not.toBe('confirmed');
    // 文案必须表达「缺少信息」，而不是「你说过没有」
    expect(g?.reason).toContain('缺少已有保障信息');
    expect(g?.reason).not.toContain('明确表示没有');
  });

  it('existingCoverage: null（模型显式输出 null）+ 明确医疗风险 → 字段缺省 → medical/potential', () => {
    const req = requirementFromM1({
      profile: { existingCoverage: { value: null, source: 'user_statement', confidence: 'high' } },
      purchaseGoal: MEDICAL_RISK,
    });
    expect(req.profile.existingCoverage).toBeUndefined();

    const g = findGapOf(req, 'medical');
    expect(g?.status).toBe('potential');
    expect(g?.status).not.toBe('confirmed');
  });

  it('existingCoverage: []（R1 缺陷入口）+ 明确医疗风险 → 字段缺省 → medical/potential', () => {
    const req = requirementFromM1({
      profile: { existingCoverage: { value: [], source: 'user_statement', evidence: '没有保险', confidence: 'high' } },
      purchaseGoal: MEDICAL_RISK,
    });
    // 空数组不再被保留（否则下游会读成「明确没有」）
    expect(req.profile.existingCoverage).toBeUndefined();

    const g = findGapOf(req, 'medical');
    expect(g?.status).toBe('potential');
    expect(g?.reason).toContain('缺少已有保障信息');
  });

  it('existingCoverage: [] 且全条目无信息（[{}, {note: ""}]）→ 字段缺省', () => {
    const req = requirementFromM1({
      profile: { existingCoverage: { value: [{}, { insuranceType: null, coverageAmount: null }] } },
    });
    expect(req.profile.existingCoverage).toBeUndefined();
  });
});

describe('R1-2. 非空条目仍然正常识别 EXISTING', () => {
  it('existingCoverage=[医疗险] + 明确医疗风险 → medical 判为「已有保障，需看保额充分性」', () => {
    const req = requirementFromM1({
      profile: {
        existingCoverage: {
          value: [{ insuranceType: '医疗险', coverageAmount: null, note: '百万医疗险' }],
          source: 'user_statement',
          evidence: '我有一份百万医疗险',
        },
      },
      purchaseGoal: MEDICAL_RISK,
    });
    expect(req.profile.existingCoverage?.value).toHaveLength(1);
    expect(req.profile.existingCoverage?.value?.[0].insuranceType).toBe('医疗险');

    // 非审计模式：已有保障 + 风险关注 → potential（待评估充分性），
    // 关键点是 reason 走「已有相关保障」分支，而不是「缺少已有保障信息」。
    const g = findGapOf(req, 'medical');
    expect(g?.status).toBe('potential');
    expect(g?.reason).toContain('已有相关保障');
    expect(g?.reason).not.toContain('缺少已有保障信息');
    expect(g?.missingInformation).toContain('已有医疗费用保障的保额与充分性');
  });

  it('coverage_gap_check 审计 + existingCoverage 覆盖该领域 → 不产生该领域 gap（covered）', () => {
    const req = requirementFromM1({
      intent: { kind: 'coverage_gap_check' },
      profile: {
        existingCoverage: {
          value: [{ insuranceType: '医疗险', coverageAmount: null, note: '社保' }],
          source: 'user_statement',
          evidence: '我有社保',
        },
      },
    });
    expect(findGapOf(req, 'medical')).toBeUndefined();
  });

  it('existingCoverage=[重疾险] + 明确医疗风险 → 医疗领域仍是 unknown/potential（不是 absent）', () => {
    const req = requirementFromM1({
      profile: { existingCoverage: { value: [{ insuranceType: '重疾险', coverageAmount: '30万' }] } },
      purchaseGoal: MEDICAL_RISK,
    });
    const g = findGapOf(req, 'medical');
    expect(g?.status).toBe('potential');
    expect(g?.reason).toContain('缺少已有保障信息');
  });
});

describe('R1-3. 空数组 + 强风险信号不得产生 confirmed（缺陷主场景）', () => {
  it('空数组 + 明确 purchaseGoal + explicit 信号 → 全表零 confirmed', () => {
    const req = requirementFromM1({
      profile: {
        existingCoverage: { value: [], source: 'user_statement', evidence: '我什么都没有', confidence: 'high' },
        goals: { value: ['医疗'], evidence: '我想覆盖住院费用' },
      },
      purchaseGoal: MEDICAL_RISK,
      extractedSignals: [
        { content: '担心住院花费', category: 'risk_concern', subject: 'self', evidence: '我很担心以后住院花很多钱' },
      ],
    });
    const a = analyzeGaps(req);
    expect(a.gaps.length).toBeGreaterThan(0);
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
    expect(a.overallUncertainty).toBe('medium'); // potential 而非 confirmed
  });

  it('covereage_gap_check 审计 + 空数组 → 5 个领域全部 uncertain，零 confirmed', () => {
    const req = requirementFromM1({
      intent: { kind: 'coverage_gap_check' },
      profile: { existingCoverage: { value: [], source: 'user_statement', evidence: '不知道有没有' } },
    });
    const a = analyzeGaps(req);
    expect(a.gaps).toHaveLength(5);
    expect(a.gaps.every((g) => g.status === 'uncertain')).toBe(true);
    expect(a.gaps.some((g) => g.status === 'confirmed')).toBe(false);
    // 审计文案不能声称「用户表示没有」
    for (const g of a.gaps) expect(g.reason).not.toContain('用户表示没有');
  });
});

describe('R1-4. M3 防御：未经归一化的 existingCoverage: [] 也不得判 absent', () => {
  /** 直接构造 requirement（绕过 normalizeExistingCoverage），模拟快照 / 历史数据 / 外部调用 */
  function rawRequirement(coverage: ExtractedField<ExistingCoverage[]>): StructuredRequirement {
    return {
      intent: null,
      profile: { existingCoverage: coverage },
      purchaseGoal: MEDICAL_RISK as ExtractedField<'医疗费用保障'>,
      decisionConstraints: {},
      userPreferences: {},
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    };
  }

  it('existingCoverage: {value: [], evidence: "我没有保险"} → medical/potential（unknown），不是 confirmed', () => {
    const g = findGapOf(
      rawRequirement({ value: [], source: 'user_statement', evidence: '我没有保险', confidence: 'high' }),
      'medical',
    );
    expect(g?.status).toBe('potential');
    expect(g?.evidence).not.toContain('我没有保险');
  });

  it('快照路径 normalizeStructuredRequirement 也会把空数组降为字段缺省', () => {
    const normalized = normalizeStructuredRequirement({
      profile: { existingCoverage: { value: [] } },
      extractedSignals: [],
      uncertainties: [],
      providedEvidence: [],
      missingCritical: [],
    });
    expect(normalized.profile.existingCoverage).toBeUndefined();
  });
});

describe('R1-5. 明确缺失（explicitlyMissingCoverage）逻辑不受影响', () => {
  it('明确否定 + 明确风险 → confirmed（证据同时含风险与否定原话）', () => {
    const req = requirementFromM1({
      profile: {
        explicitlyMissingCoverage: {
          value: ['重疾险'],
          source: 'user_statement',
          evidence: '我没有重疾险',
          confidence: 'high',
        },
      },
      purchaseGoal: CRITICAL_RISK,
    });
    const g = findGapOf(req, 'critical_illness');
    expect(g?.status).toBe('confirmed');
    expect(g?.evidence).toContain('我比较担心得大病');
    expect(g?.evidence).toContain('我没有重疾险');
  });

  it('只有明确否定、没有风险表达 → 最多 potential（missingOnly 不升格）', () => {
    const req = requirementFromM1({
      profile: {
        explicitlyMissingCoverage: {
          value: ['重疾险'],
          source: 'user_statement',
          evidence: '我没有重疾险',
          confidence: 'high',
        },
      },
    });
    const g = findGapOf(req, 'critical_illness');
    expect(g?.status).toBe('potential');
  });

  it('已有保障与明确缺失同时存在 → 各自生效（互不吞并）', () => {
    const req = requirementFromM1({
      profile: {
        existingCoverage: {
          value: [{ insuranceType: '医疗险', coverageAmount: null, note: '社保' }],
          source: 'user_statement',
          evidence: '我有社保',
        },
        explicitlyMissingCoverage: {
          value: ['重疾险'] as InsuranceType[],
          source: 'user_statement',
          evidence: '但没有重疾险',
        },
      },
      purchaseGoal: CRITICAL_RISK,
    });
    // 医疗：已有 → covered，不产生 gap
    expect(findGapOf(req, 'medical')).toBeUndefined();
    // 重疾：明确没有 + 风险表达 → confirmed
    expect(findGapOf(req, 'critical_illness')?.status).toBe('confirmed');
  });
});
