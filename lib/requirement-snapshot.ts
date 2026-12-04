/**
 * 需求快照（baseRequirement）校验与归一化 —— P4-S1
 *
 * 背景（P4）：原先第 2 轮澄清请求会重新执行 M1。同一段输入两次抽取结果可能不同，
 * 于是第 1 轮已确认的事实（公司基本医疗 social_security + 公司补充医疗 commercial）
 * 在第 2 轮被降级成一条 insuranceType=null / coverageNature=unknown，
 * 进而让 M3 认为「已有保障信息不足」、M4 不再判「该需求已被已有保障满足」。
 *
 * 现在第 1 轮 M1 的产物作为快照由客户端回传，第 2 轮直接沿用，不再重新抽取。
 *
 * 本模块只做两件事：
 *   1) 白名单校验（结构 / 类型 / 数组上限）—— 不合格一律返回 null，由调用方回退 M1；
 *   2) 复用 M1 的归一化逻辑（`normalizeStructuredRequirement`）产出可信的 requirement。
 *
 * 明确不做：不实现事实撤销墓碑 / 三级身份匹配 / 多轮事实管理（P4-S2 只做了
 * existingCoverage 的增量合并，见 lib/coverage-merge.ts），
 * 不改变 M3 缺口规则与 M4 硬过滤规则。
 */

import { normalizeStructuredRequirement } from '@/lib/extraction';
import { INSURANCE_TYPES } from '@/lib/types';
import type { StructuredRequirement } from '@/lib/types';

/**
 * 主要数组上限。
 * 目的只是挡住异常 / 伪造请求，不做截断 —— 超限视为「不可信快照」直接回退 M1，
 * 避免静默丢弃用户事实。
 */
export const SNAPSHOT_LIMITS = {
  /** 开放式信号 */
  extractedSignals: 30,
  /** 不确定项 */
  uncertainties: 30,
  /** 用户原话证据 */
  providedEvidence: 60,
  /** 缺失关键字段 */
  missingCritical: 20,
  /** 已有保障条目 */
  existingCoverage: 20,
  /** 意图中引用的产品 id（product_comparison） */
  productIds: 20,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown, max: number): boolean {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((item) => typeof item === 'string')
  );
}

/** 每条记录的指定字段必须是字符串（空字符串由归一化层过滤） */
function isRecordArray(
  value: unknown,
  max: number,
  requiredStringField: string,
): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every(
      (item) => isRecord(item) && typeof item[requiredStringField] === 'string',
    )
  );
}

/** 意图：null / 缺省视为「尚未确定」（合法），其余按判别联合逐项校验 */
function isIntentValid(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (!isRecord(raw)) return false;

  switch (raw.kind) {
    case 'general_planning':
    case 'coverage_gap_check':
      return true;
    case 'insurance_type_selection':
      return (INSURANCE_TYPES as readonly string[]).includes(raw.insuranceType as string);
    case 'product_comparison':
      return isStringArray(raw.productIds, SNAPSHOT_LIMITS.productIds);
    default:
      return false;
  }
}

/**
 * 校验并归一化客户端回传的需求快照。
 *
 * @returns 可信的 StructuredRequirement；任何不合规情况返回 null（调用方回退 M1）。
 *          永不抛异常 —— 快照来自客户端，不可信。
 */
export function coerceRequirementSnapshot(raw: unknown): StructuredRequirement | null {
  try {
    if (!isRecord(raw)) return null;

    // profile 必须是非空对象：空 profile 会让 M3 完全看不到事实（比回退 M1 更糟），
    // 因此视为无效快照，宁可多花一次 M1 调用。
    const profile = raw.profile;
    if (!isRecord(profile) || Object.keys(profile).length === 0) return null;

    if (!isIntentValid(raw.intent)) return null;

    // 四个顶层数组必须存在且类型正确（M1 输出恒包含它们，缺失说明快照被裁剪或伪造）
    if (
      !isRecordArray(raw.extractedSignals, SNAPSHOT_LIMITS.extractedSignals, 'content') ||
      !isRecordArray(raw.uncertainties, SNAPSHOT_LIMITS.uncertainties, 'subject') ||
      !isStringArray(raw.providedEvidence, SNAPSHOT_LIMITS.providedEvidence) ||
      !isStringArray(raw.missingCritical, SNAPSHOT_LIMITS.missingCritical)
    ) {
      return null;
    }

    // 已有保障：允许缺省，但给出时必须是数组且不超上限
    const existingCoverage = profile.existingCoverage;
    if (existingCoverage !== undefined && existingCoverage !== null) {
      const value = isRecord(existingCoverage) ? existingCoverage.value : existingCoverage;
      if (value !== undefined && value !== null) {
        if (!Array.isArray(value) || value.length > SNAPSHOT_LIMITS.existingCoverage) {
          return null;
        }
      }
    }

    // purchaseGoal：缺省合法，给出时必须是可追溯字段对象
    if (raw.purchaseGoal !== undefined && raw.purchaseGoal !== null && !isRecord(raw.purchaseGoal)) {
      return null;
    }

    const normalized = normalizeStructuredRequirement(raw);

    // 归一化会丢弃未知 / 非法字段。如果 profile 只剩下空对象（例如客户端只回传了
    // {foo: ...} 这类本系统不认识的字段，或所有字段值都不合法），这份快照就没有任何
    // 可用事实 —— 与「profile 为空」等价，同样会让 M3 完全看不到事实，因此判为无效、回退 M1。
    if (Object.keys(normalized.profile ?? {}).length === 0) return null;

    return normalized;
  } catch {
    // 归一化层理论上不抛异常；这里只作为最后一道保险，确保 API 不会因快照而 500
    return null;
  }
}
