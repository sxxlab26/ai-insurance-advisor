/**
 * M5 —— Product Advisor（产品解释与用户决策模块）
 *
 * 职责：把 M4 的 ProductMatchingResult 组织成用户可理解、可比较、可进一步决策的候选方案。
 *
 * 边界（本模块**不做**）：
 * - 不重新判断用户需求 / 不重新计算保障缺口 / 不重跑 M4 硬过滤；
 * - 不创造产品目录中不存在的事实；
 * - 不评分、不排名、不产出「最佳产品」「最适合」/ matchScore / bestProduct；
 * - 用户排除 ≠ AI 判断产品不适合；最终选择是 user selection，不是 aiRecommendation。
 *
 * 分层：
 * - AI / 语义解释：由可替换的 ProductExplanationProvider 承担（V1 用 mock）；
 * - 确定性代码：候选选择、摘要、比较、用户决策状态、被过滤原因解释。
 */

import type {
  Candidate,
  CandidateSummary,
  ComparisonItem,
  ExistingCoverageAnalysis,
  FilteredOutProduct,
  GapAnalysis,
  Product,
  ProductAgeRange,
  ProductComparison,
  ProductExplanation,
  ProductFacts,
  ProductFilterReason,
  ProductMatch,
  ProductMatchingResult,
  StructuredRequirement,
  UserDecisionState,
  UserSelectionResult,
} from '@/lib/types';

/** 重点候选展示上限（可配置；产品库扩大时改这里，无需重构 M5） */
export const MAX_CANDIDATES = 3;

// ─────────────────────────────────────────────────────────────
// 候选选择（确定性）
// ─────────────────────────────────────────────────────────────

/** 从 Product Catalog 提取候选产品事实（只复制，缺失为 null，不创造数据） */
export function extractProductFacts(product: Product): ProductFacts {
  return {
    coverage: [...product.coverageHighlights],
    exclusions: [...product.exclusions],
    insurer: product.insurer,
    targetProfile: product.targetProfile,
    differentiators: [...product.differentiators],
    riskNotes: [...product.riskNotes],
    ageRange: product.ageRange ?? null,
    occupationExclusions: product.occupationExclusions ?? null,
    availableRegion: product.availableRegion ?? null,
    premium: typeof product.premium === 'number' ? product.premium : null,
    premiumType: product.premiumType ?? null,
    productVersion: product.productVersion ?? null,
    productUrl: product.productUrl,
  };
}

/**
 * 候选产品的详情跳转 URL（用户点击入口）。
 * 仅当 Catalog 明确提供 productUrl 时返回；缺失 / 空 → null，
 * 前端据此决定渲染「查看产品详情 →」链接或「即将上线」占位。
 */
export function getProductDetailUrl(candidate: Candidate): string | null {
  const url = candidate.relevantProductFacts.productUrl?.trim();
  return url ? url : null;
}

/** 把 M4 的 ProductMatch 与 Product Catalog 合并为候选 */
export function buildCandidate(match: ProductMatch, product: Product): Candidate {
  return {
    productId: product.id,
    productName: product.name,
    insuranceType: product.insuranceType,
    matchedNeeds: [...match.matchedNeeds],
    unmatchedNeeds: [...match.unmatchedNeeds],
    matchStatus: match.matchStatus,
    evidence: [...match.evidence],
    unknownAreas: [...match.unknownAreas],
    relevantProductFacts: extractProductFacts(product),
  };
}

/**
 * 从 M4 matches 形成重点候选（按 M4 顺序取前 N 个，不做评分排序）。
 * 匹配结果引用了目录中不存在的产品时跳过（不虚构）。
 */
export function selectCandidates(
  matchingResult: ProductMatchingResult,
  products: Product[],
  maxCandidates: number = MAX_CANDIDATES,
): Candidate[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const candidates: Candidate[] = [];
  for (const match of matchingResult.matches) {
    if (candidates.length >= maxCandidates) break;
    const product = byId.get(match.productId);
    if (!product) continue;
    candidates.push(buildCandidate(match, product));
  }
  return candidates;
}

/** 生成候选摘要（直接引用 M4 结果，不重新计算） */
export function buildCandidateSummary(
  matchingResult: ProductMatchingResult,
  candidates: Candidate[],
): CandidateSummary {
  return {
    totalMatchedProducts: matchingResult.matches.length,
    displayedCandidateCount: candidates.length,
    candidateIds: candidates.map((c) => c.productId),
    filteredOutProductCount: matchingResult.filteredOutProducts.length,
  };
}

// ─────────────────────────────────────────────────────────────
// 产品比较（确定性）
// ─────────────────────────────────────────────────────────────

/** 把值格式化为比较用字符串；缺失 / 空 → null（unknown） */
function fmt(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return value.join('、');
  }
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.trim().length > 0 ? value : null;
  return null;
}

function fmtAgeRange(ageRange: ProductAgeRange | null | undefined): string | null {
  if (!ageRange) return null;
  const min = ageRange.min ?? null;
  const max = ageRange.max ?? null;
  if (min == null && max == null) return null;
  if (min != null && max != null) return `${min}–${max}岁`;
  if (min != null) return `${min}岁以上`;
  return `${max}岁以下`;
}

/** 两候选产品的结构化比较；所有值来自 Catalog / M4 结构化数据，缺失为 null */
export function compareProducts(a: Candidate, b: Candidate): ProductComparison {
  const fa = a.relevantProductFacts;
  const fb = b.relevantProductFacts;
  const items: ComparisonItem[] = [
    { label: 'insuranceType', productA: fmt(a.insuranceType), productB: fmt(b.insuranceType) },
    { label: 'coreCoverage', productA: fmt(fa.coverage), productB: fmt(fb.coverage) },
    { label: 'premium', productA: fmt(fa.premium), productB: fmt(fb.premium) },
    { label: 'premiumType', productA: fmt(fa.premiumType), productB: fmt(fb.premiumType) },
    { label: 'ageRange', productA: fmtAgeRange(fa.ageRange), productB: fmtAgeRange(fb.ageRange) },
    { label: 'availableRegion', productA: fmt(fa.availableRegion), productB: fmt(fb.availableRegion) },
    { label: 'occupationRestrictions', productA: fmt(fa.occupationExclusions), productB: fmt(fb.occupationExclusions) },
    { label: 'importantLimitations', productA: fmt(fa.exclusions), productB: fmt(fb.exclusions) },
    { label: 'matchToUserNeeds', productA: fmt(a.matchedNeeds), productB: fmt(b.matchedNeeds) },
  ];
  return { productA: a, productB: b, comparisonItems: items };
}

// ─────────────────────────────────────────────────────────────
// 解释层（provider 抽象 + mock）
// ─────────────────────────────────────────────────────────────

export interface ProductExplanationInput {
  requirement: StructuredRequirement;
  gaps: GapAnalysis;
  existingCoverage: ExistingCoverageAnalysis[];
  candidate: Candidate;
  match: ProductMatch;
}

/**
 * 可替换的解释接口：把结构化事实转成用户可理解的说明。
 * 只做解释，不创造产品事实 / 不推荐购买 / 不判断「最佳」。
 * 真实实现可接 LLM；核心逻辑不依赖具体模型。
 */
export interface ProductExplanationProvider {
  explain(input: ProductExplanationInput): Promise<ProductExplanation>;
}

/** 固定结果的 mock provider（仅测试；不代表真实 AI 解释） */
export class MockProductExplanationProvider implements ProductExplanationProvider {
  constructor(private readonly explanation: ProductExplanation) {}

  async explain(): Promise<ProductExplanation> {
    return this.explanation;
  }
}

/** M5 解释层入口：委托给 provider */
export async function explainCandidate(
  input: ProductExplanationInput,
  provider: ProductExplanationProvider,
): Promise<ProductExplanation> {
  return provider.explain(input);
}

// ─────────────────────────────────────────────────────────────
// 被过滤原因解释（确定性，直接读取 M4 filteredOutProducts）
// ─────────────────────────────────────────────────────────────

const FILTER_REASON_EXPLANATIONS: Record<ProductFilterReason, string> = {
  inactive: '该产品已下架 / 不在售',
  insurance_type_mismatch: '该产品的险种与用户当前剩余保障需求不匹配',
  age_not_eligible: '用户年龄不符合该产品的投保年龄范围',
  occupation_excluded: '用户职业在该产品的职业限制范围内',
  region_not_available: '用户所在地区不在该产品的可售范围内',
};

/** 解释某产品为何被硬过滤淘汰（读 M4 结果，不重新判断） */
export function explainFilteredOutProduct(filteredOut: FilteredOutProduct): string {
  return FILTER_REASON_EXPLANATIONS[filteredOut.reason] ?? '不符合基础筛选条件';
}

// ─────────────────────────────────────────────────────────────
// 用户决策状态（确定性、纯函数；独立于 M4 结果）
// ─────────────────────────────────────────────────────────────

export function createUserDecisionState(candidateIds: string[]): UserDecisionState {
  return { candidateIds: [...candidateIds], excludedProductIds: [], selectedProductId: null };
}

/** 用户主动排除某候选：从 active candidates 移除，记录到 excludedProductIds。不修改 M4 结果。 */
export function excludeCandidate(state: UserDecisionState, productId: string): UserDecisionState {
  return {
    candidateIds: state.candidateIds.filter((id) => id !== productId),
    excludedProductIds: [...new Set([...state.excludedProductIds, productId])],
    selectedProductId: state.selectedProductId,
  };
}

/** 用户选择最终产品（仅记录用户选择，不做 AI 推荐） */
export function selectProduct(state: UserDecisionState, productId: string): UserDecisionState {
  return { ...state, selectedProductId: productId };
}

/** 生成用户最终选择结果（selectionSource 固定为 user） */
export function buildSelectionResult(productId: string): UserSelectionResult {
  return { selectedProductId: productId, selectionSource: 'user' };
}
