/**
 * M4 —— Product Matching（产品匹配层）
 *
 * 职责：根据已确定的用户需求（M1/M2）、M3 保障缺口、M3.5 已有保障分析，
 * 以及产品目录，找出与用户「剩余保障需求」相匹配的候选产品。
 *
 * 边界（本模块**不做**）：
 * - 不产出最终购买建议 /「最适合」「最佳产品」等结论；
 * - 不产出 matchScore / ranking / bestProduct；
 * - 不让 LLM 创造产品、修改产品目录或修改用户需求；
 * - 未知信息保持 unknown，不猜测、不补全。
 *
 * 分层：
 * - 确定性代码：剩余需求推导 + 硬过滤（险种 / 年龄 / 职业 / 地区 / 预算软约束）；
 * - AI / 语义 provider：判断「用户需求」与「候选产品特点」的语义匹配关系。
 *
 * M4 只消费 M3（GapAnalysis）与 M3.5（ExistingCoverageAnalysis）的结果，
 * 不重新判断 Gap。
 */

import { INSURANCE_TYPE_TO_GAP_TYPE } from '@/lib/gap';
import { mapWithConcurrency } from '@/lib/concurrency';
import { LlmError } from '@/lib/errors';
import type {
  CoverageGap,
  ExistingCoverageAnalysis,
  FilteredOutProduct,
  GapAnalysis,
  GapType,
  Product,
  ProductFilterReason,
  ProductMatch,
  ProductMatchingResult,
  ProductMatchStatus,
  StructuredRequirement,
} from '@/lib/types';

// ─────────────────────────────────────────────────────────────
// 剩余需求推导（确定性）
// ─────────────────────────────────────────────────────────────

export interface RemainingNeedState {
  /** 是否仍需要为该领域匹配产品 */
  needsMatching: boolean;
  /** 需求本身的不确定性：Gap 已确认 → none，否则 unknown */
  uncertainty: 'none' | 'unknown';
}

/**
 * 由 M3（GapAnalysis）与 M3.5（ExistingCoverageAnalysis）推导「剩余需求」。
 * 规则：
 * - 需求必须出现在 GapAnalysis（用户表达过）；否则不匹配。
 * - 若 M3.5 已明确 matched 该需求（已有保障满足）→ 不再匹配同类产品。
 * - 非审计模式：Gap 未 confirmed（potential / uncertain）→ 保留匹配，但标记 uncertainty。
 * - 审计模式（coverage_gap_check）：仅 confirmed gap 进入匹配；uncertain / potential 表示「信息不足」，不匹配产品。
 */
export function computeRemainingNeeds(
  gaps: GapAnalysis,
  existingCoverage: ExistingCoverageAnalysis[],
  coverageAudit = false,
): Map<GapType, RemainingNeedState> {
  const map = new Map<GapType, RemainingNeedState>();
  for (const g of gaps.gaps) {
    // 审计模式：uncertain / potential 是「信息不足」，不能进入产品匹配
    if (coverageAudit && g.status !== 'confirmed') continue;
    // 只有「商业」已有保障才算「已满足同类需求」；社保(social_security)与 unknown 不阻断商业产品
    const alreadyMatched = existingCoverage.some(
      (a) => a.coverageNature === 'commercial' && a.matchedNeeds.includes(g.type),
    );
    map.set(g.type, {
      needsMatching: !alreadyMatched,
      uncertainty: g.status === 'confirmed' ? 'none' : 'unknown',
    });
  }
  return map;
}

// ─────────────────────────────────────────────────────────────
// 硬过滤（纯确定性）
// ─────────────────────────────────────────────────────────────

export interface HardFilterResult {
  passed: boolean;
  /** 机器可读的淘汰原因（passed = false 时；记录首个触发原因） */
  reason?: ProductFilterReason;
  /** 淘汰原因（人类可读，passed = false 时） */
  reasons: string[];
  /** 通过依据（可追溯） */
  evidence: string[];
  /** 软约束（如预算超出，不淘汰） */
  constraints: string[];
  /** 未知约束（年龄/职业/地区未知等） */
  unknownAreas: string[];
}

/** 从描述性字符串中提取首个数字（用于预算软比较；取不到则 null） */
function extractNumber(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.match(/\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

/** 标记淘汰并记录首个机器可读原因（后触发的淘汰不覆盖首个原因） */
function eliminate(result: HardFilterResult, reason: ProductFilterReason, message: string): void {
  result.passed = false;
  if (!result.reason) result.reason = reason;
  result.reasons.push(message);
}

/**
 * 对单个产品做确定性硬过滤。
 * 未知信息不猜测、不因未知而淘汰，只记录到 unknownAreas。
 */
export function hardFilterProduct(
  product: Product,
  requirement: StructuredRequirement,
  remainingNeeds: Map<GapType, RemainingNeedState>,
): HardFilterResult {
  const result: HardFilterResult = {
    passed: true,
    reasons: [],
    evidence: [],
    constraints: [],
    unknownAreas: [],
  };

  // 1. 在售状态
  if (product.active === false) {
    eliminate(result, 'inactive', '产品已下架 / 不在售');
  }

  // 2. 险种 → 剩余需求领域
  const gapType = INSURANCE_TYPE_TO_GAP_TYPE[product.insuranceType];
  const need = remainingNeeds.get(gapType);
  if (!need) {
    eliminate(result, 'insurance_type_mismatch', '该险种对应的保障需求不存在');
  } else if (!need.needsMatching) {
    eliminate(result, 'insurance_type_mismatch', '该险种对应的保障需求已被已有保障满足');
  } else {
    result.evidence.push(`产品属于${product.insuranceType}，对应 ${gapType} 保障需求`);
  }

  // 3. 年龄
  const age = requirement.profile.age?.value;
  const ageRange = product.ageRange;
  if (ageRange && (ageRange.min != null || ageRange.max != null)) {
    if (typeof age === 'number') {
      if (ageRange.min != null && age < ageRange.min) {
        eliminate(result, 'age_not_eligible', `用户年龄 ${age} 低于产品最低年龄 ${ageRange.min}`);
      } else if (ageRange.max != null && age > ageRange.max) {
        eliminate(result, 'age_not_eligible', `用户年龄 ${age} 高于产品最高年龄 ${ageRange.max}`);
      } else {
        result.evidence.push(`用户年龄 ${age} 符合产品年龄范围`);
      }
    } else {
      result.unknownAreas.push('用户年龄未知，未做年龄硬过滤');
    }
  }

  // 4. 职业
  const occupation = requirement.profile.occupation?.value;
  const exclusions = product.occupationExclusions;
  if (exclusions && exclusions.length > 0) {
    if (typeof occupation === 'string' && occupation.trim().length > 0) {
      const excluded = exclusions.some((e) => occupation.includes(e));
      if (excluded) {
        eliminate(result, 'occupation_excluded', `用户职业「${occupation}」不符合产品承保要求`);
      } else {
        result.evidence.push(`用户职业「${occupation}」符合产品承保要求`);
      }
    } else {
      result.unknownAreas.push('用户职业未知，未做职业硬过滤');
    }
  }

  // 5. 地区
  const city = requirement.profile.city?.value;
  const regions = product.availableRegion;
  if (regions && regions.length > 0) {
    if (typeof city === 'string' && city.trim().length > 0) {
      const available = regions.some((r) => city.includes(r) || r.includes(city));
      if (!available) {
        eliminate(result, 'region_not_available', `用户所在地区「${city}」不在产品可售范围`);
      } else {
        result.evidence.push(`用户所在地区「${city}」在产品可售范围内`);
      }
    } else {
      result.unknownAreas.push('用户所在地区未知，未做地区硬过滤');
    }
  }

  // 6. 预算（软约束，绝不淘汰）
  const budgetText =
    requirement.decisionConstraints?.budget ?? requirement.profile.annualPremiumBudget?.value;
  const budget = extractNumber(budgetText);
  const premium = typeof product.premium === 'number' ? product.premium : null;
  if (budget != null && premium != null && premium > budget) {
    result.constraints.push(`产品年缴保费 ${premium} 超出用户预算 ${budget}`);
  }

  return result;
}

// ─────────────────────────────────────────────────────────────
// 语义匹配 provider（可替换 + mock）
// ─────────────────────────────────────────────────────────────

export interface ProductSemanticMatchingInput {
  requirement: StructuredRequirement;
  /** 与该产品领域相关的 gap */
  relevantGaps: CoverageGap[];
  existingCoverageAnalyses: ExistingCoverageAnalysis[];
  product: Product;
  hardFilter: HardFilterResult;
  /**
   * 候选池内序号（0-based，按「通过硬过滤」的候选顺序）。
   * 仅用于把一次模型调用对应回具体候选（日志归因），不参与任何匹配判断。
   */
  poolIndex?: number;
}

export interface ProductSemanticMatchingResult {
  matchStatus: ProductMatchStatus;
  matchedNeeds: GapType[];
  unmatchedNeeds: GapType[];
  evidence: string[];
  unknownAreas: string[];
}

// ─────────────────────────────────────────────────────────────
// 「未完成匹配」的显式标记（超时 / 调用失败）
//
// matchStatus 枚举是业务契约（matched / partial / not_matched / uncertain），
// 不因「这次没跑完」而扩枚举，更不把超时判成 not_matched；
// 但「模型判断不确定」与「这次根本没拿到模型判断」必须可区分，
// 否则报告层会把未完成当成结论，甚至据此给出「可以去看这款产品」的建议。
// ─────────────────────────────────────────────────────────────

/** 超时导致语义匹配未完成时的显式标记文案（写入 unknownAreas） */
export const SEMANTIC_MATCH_TIMEOUT_NOTE =
  '本次语义匹配未在时限内完成（超时），不代表该产品不匹配。';

/** 非超时失败（解析 / 网络 / 上游 HTTP 等）导致语义匹配未完成时的显式标记文案 */
export const SEMANTIC_MATCH_FAILURE_NOTE =
  '本次语义匹配未能完成（调用失败），不代表该产品不匹配。';

/** 该条 unknownAreas 是否表示「语义匹配未完成」（而非模型给出的不确定判断） */
export function isDegradedMatchNote(note: string): boolean {
  return note === SEMANTIC_MATCH_TIMEOUT_NOTE || note === SEMANTIC_MATCH_FAILURE_NOTE;
}

/**
 * 该匹配结果是否使用了降级兜底。
 * 判定条件：matchedNeeds 为空 且 unknownAreas 带「未完成匹配」标记。
 * 只读判断，不改变任何状态；正常完成的 uncertain（无标记）不会被误判。
 */
export function isDegradedMatch(match: {
  matchedNeeds: readonly GapType[];
  unknownAreas: readonly string[];
}): boolean {
  return match.matchedNeeds.length === 0 && match.unknownAreas.some(isDegradedMatchNote);
}

/**
 * 构造「未完成匹配」的降级结果。
 * 唯一的合法形态：matchStatus=uncertain + 空证据 + 显式标记文案。
 * 绝不伪造匹配证据，也绝不把结果丢弃。
 */
export function degradedSemanticMatchResult(
  reason: 'timeout' | 'failure',
): ProductSemanticMatchingResult {
  return {
    matchStatus: 'uncertain',
    matchedNeeds: [],
    unmatchedNeeds: [],
    evidence: [],
    unknownAreas: [
      reason === 'timeout' ? SEMANTIC_MATCH_TIMEOUT_NOTE : SEMANTIC_MATCH_FAILURE_NOTE,
    ],
  };
}

/**
 * 可替换的语义匹配接口。
 * 只负责判断「需求」与「候选产品特点」的语义关系；不创造 / 修改产品、需求或 Gap。
 * 真实实现可接 LLM；核心逻辑不依赖具体模型。
 */
export interface ProductSemanticMatchingProvider {
  match(input: ProductSemanticMatchingInput): Promise<ProductSemanticMatchingResult>;
}

/** 固定结果的 mock provider（仅测试；不代表真实 AI 语义匹配） */
export class MockProductSemanticMatchingProvider implements ProductSemanticMatchingProvider {
  constructor(private readonly result: ProductSemanticMatchingResult) {}

  async match(): Promise<ProductSemanticMatchingResult> {
    return this.result;
  }
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

/**
 * M4 语义匹配的并发上限。
 * 取 4：产品库每个保障领域约 3 个产品，典型场景一轮内即可完成；
 * 同时限制同时在飞的请求数，避免上游限流（429）。
 */
export const M4_CONCURRENCY = 4;

/**
 * M4 主入口：匹配用户剩余保障需求对应的候选产品。
 * 流程：剩余需求 → 硬过滤 → candidates → 语义匹配（受控并发）→ ProductMatch[]。
 * 同时返回被硬过滤淘汰的产品（filteredOutProducts），供 M5 解释「为什么没推荐」。
 * 只读入参，不修改 requirement / gaps / existingCoverage / products。
 *
 * 顺序保证：matches 按产品目录原始顺序排列（按下标回填，与并发完成先后无关）。
 */
export async function matchProducts(
  requirement: StructuredRequirement,
  gaps: GapAnalysis,
  existingCoverage: ExistingCoverageAnalysis[],
  products: Product[],
  provider: ProductSemanticMatchingProvider,
): Promise<ProductMatchingResult> {
  const coverageAudit = requirement.intent?.kind === 'coverage_gap_check';
  const remainingNeeds = computeRemainingNeeds(gaps, existingCoverage, coverageAudit);
  const filteredOutProducts: FilteredOutProduct[] = [];

  // 1. 硬过滤：纯确定性，同步执行，保持产品目录顺序
  const candidates: Array<{
    product: Product;
    hardFilter: HardFilterResult;
    gapType: GapType;
    relevantGaps: CoverageGap[];
  }> = [];

  for (const product of products) {
    const hardFilter = hardFilterProduct(product, requirement, remainingNeeds);
    if (!hardFilter.passed) {
      filteredOutProducts.push({
        productId: product.id,
        reason: hardFilter.reason ?? 'insurance_type_mismatch', // 防御兜底：eliminate 总会设置 reason
        evidence: [...hardFilter.reasons],
      });
      continue;
    }
    const gapType = INSURANCE_TYPE_TO_GAP_TYPE[product.insuranceType];
    candidates.push({
      product,
      hardFilter,
      gapType,
      relevantGaps: gaps.gaps.filter((g) => g.type === gapType),
    });
  }

  // 2. 语义匹配：只对通过硬过滤的产品调用模型，受控并发
  const semantics = await mapWithConcurrency(
    candidates,
    M4_CONCURRENCY,
    async (candidate, index): Promise<ProductSemanticMatchingResult> => {
      try {
        return await provider.match({
          requirement,
          relevantGaps: candidate.relevantGaps,
          existingCoverageAnalyses: existingCoverage,
          product: candidate.product,
          hardFilter: candidate.hardFilter,
          poolIndex: index,
        });
      } catch (err) {
        // 单个产品调用失败不中断其他产品：沿用既有 uncertain 降级语义，
        // 但把「超时」与「其他失败」分开标记 —— 超时不得被折叠成普通的「判断不确定」。
        return degradedSemanticMatchResult(
          err instanceof LlmError && err.kind === 'timeout' ? 'timeout' : 'failure',
        );
      }
    },
  );

  // 3. 按原始顺序装配结果
  const matches: ProductMatch[] = candidates.map((candidate, index) => {
    const semantic = semantics[index];
    const unknownAreas = [...candidate.hardFilter.unknownAreas, ...semantic.unknownAreas];
    const needState = remainingNeeds.get(candidate.gapType);
    if (needState && needState.uncertainty === 'unknown') {
      unknownAreas.push('该保障需求本身存在不确定性（Gap 状态未确认为 confirmed）');
    }

    return {
      productId: candidate.product.id,
      matchStatus: semantic.matchStatus,
      matchedNeeds: semantic.matchedNeeds,
      unmatchedNeeds: semantic.unmatchedNeeds,
      constraints: [...candidate.hardFilter.constraints],
      evidence: [...candidate.hardFilter.evidence, ...semantic.evidence],
      unknownAreas,
    };
  });

  return { matches, filteredOutProducts };
}
