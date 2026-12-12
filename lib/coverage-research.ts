/**
 * M3.5 —— Existing Coverage Research（已有保障研究层）
 *
 * 职责：识别用户已有保险 → 研究/结构化已有产品保障信息 → 与用户需求对照，
 * 输出 matchedNeeds / unmatchedNeeds / unknownAreas 及证据。
 *
 * 边界（本模块**不做**）：
 * - 不做产品推荐 / 打分 / 购买建议 / 排序（属于 M4）；
 * - 不判断保险公司「好不好」；
 * - 不做最终 Gap 决策（属于后续确定性逻辑；本模块只提供已有保障证据）；
 * - 产品身份不明确时不猜测产品名称；
 * - 缺少资料时不自行补全字段（未知一律 null）。
 *
 * 分层：
 * - AI / 外部资料研究：由可替换的 CoverageResearchProvider 承担（未来接 Web Search / RAG）；
 * - 确定性代码：产品身份状态判定、来源优先级与冲突、需求对照（matched/unmatched/unknown）、
 *   置信度推导、结构装配。
 *
 * 当前项目没有真实联网搜索能力，因此研究 provider 采用**真实 LLM 领域级分析**
 * （复用 Kimi-K3，仅提取用户已明确陈述的保障事实，不编造条款/保障/价格）；
 * 仍保留 provider interface + mock provider 供测试注入。
 */

import { GAP_TYPE_LABEL, INSURANCE_TYPE_TO_GAP_TYPE } from '@/lib/gap';
import { mapWithConcurrency } from '@/lib/concurrency';
import type {
  Confidence,
  CoverageDetails,
  CoverageSource,
  CoverageResearchStatus,
  ExistingCoverage,
  ExistingCoverageAnalysis,
  GapAnalysis,
  GapType,
  InsuranceType,
  ProductIdentity,
  ProductIdentityStatus,
  SourceType,
  StructuredRequirement,
} from '@/lib/types';

// ─────────────────────────────────────────────────────────────
// 来源优先级（确定性）
// ─────────────────────────────────────────────────────────────

const SOURCE_TYPE_RANK: Record<SourceType, number> = {
  official: 0,
  regulatory: 1,
  trusted_third_party: 2,
  unknown: 3,
};

/**
 * 按优先级排序来源：官方 > 监管 > 可信第三方 > 未知。
 * 返回新数组，不修改入参。
 */
export function prioritizeSources(sources: CoverageSource[]): CoverageSource[] {
  return [...sources].sort(
    (a, b) => SOURCE_TYPE_RANK[a.sourceType] - SOURCE_TYPE_RANK[b.sourceType],
  );
}

// ─────────────────────────────────────────────────────────────
// 产品身份（确定性）
// ─────────────────────────────────────────────────────────────

/** 从已有保障条目提取产品身份线索（不猜测：未知字段保持 null） */
export function extractProductIdentity(entry: ExistingCoverage): ProductIdentity {
  const evidence: string[] = [];
  if (entry.note && entry.note.trim().length > 0) evidence.push(entry.note);
  return {
    company: entry.company ?? null,
    productName: entry.productName ?? null,
    productVersion: entry.productVersion ?? null,
    insuranceType: entry.insuranceType ?? null,
    evidence,
  };
}

/**
 * 判定产品身份状态：
 * - 有具体产品名称 → confirmed；
 * - 无产品名称但有承保公司 → ambiguous（可能对应多个产品）；
 * - 无公司、无产品名称 → unknown。
 */
export function determineProductIdentityStatus(identity: ProductIdentity): ProductIdentityStatus {
  if (identity.productName) return 'confirmed';
  if (identity.company) return 'ambiguous';
  return 'unknown';
}

// ─────────────────────────────────────────────────────────────
// 需求对照（确定性）
// ─────────────────────────────────────────────────────────────

export interface NeedMatchResult {
  matchedNeeds: GapType[];
  unmatchedNeeds: GapType[];
  unknownAreas: string[];
}

/** 判断已有保障细节是否包含至少一项有效信息（未知字段全空 → false） */
function hasCoverageInfo(details: CoverageDetails): boolean {
  for (const [key, value] of Object.entries(details)) {
    if (key === 'insuranceType') continue;
    if (Array.isArray(value)) {
      if (value.length > 0) return true;
    } else if (value !== null && value !== undefined && value !== '') {
      return true;
    }
  }
  return false;
}

/**
 * 将已有保障与用户需求领域对照。
 * - 同领域（已有保障的险种映射到该需求领域）且已获得有效保障信息 → matched；
 *   （matched 仅表示「覆盖该需求领域」，不代表「保障充分」）
 * - 同领域但关键保障信息缺失 → unknownAreas（不判断足够/不足）；
 * - 不同领域 → unmatched（例如医疗险不覆盖 critical_illness）。
 */
export function matchNeedsAgainstCoverage(
  needs: GapType[],
  insuranceType: InsuranceType,
  coverageDetails: CoverageDetails | null,
): NeedMatchResult {
  const domain = INSURANCE_TYPE_TO_GAP_TYPE[insuranceType];
  const matched: GapType[] = [];
  const unmatched: GapType[] = [];
  const unknown: string[] = [];

  for (const need of needs) {
    if (need === domain) {
      if (coverageDetails && hasCoverageInfo(coverageDetails)) {
        matched.push(need);
      } else {
        unknown.push(
          `${GAP_TYPE_LABEL[need]}领域已有${insuranceType}保障，但关键保障信息缺失，无法判断覆盖情况`,
        );
      }
    } else {
      unmatched.push(need);
    }
  }

  return { matchedNeeds: matched, unmatchedNeeds: unmatched, unknownAreas: unknown };
}

// ─────────────────────────────────────────────────────────────
// Research Provider（可替换接口 + mock 实现）
// ─────────────────────────────────────────────────────────────

/** 已有产品研究查询 */
export interface CoverageResearchQuery {
  company?: string | null;
  productName?: string | null;
  insuranceType?: InsuranceType | null;
  /** 用户陈述的保额（如「30万」）；未知为 null */
  coverageAmount?: string | null;
  /** 用户陈述的备注（如「社保」「公司团险」）；未知为 null */
  note?: string | null;
  /** 附加检索线索（如用户原话） */
  searchHints?: string[];
}

/** 研究结果：结构化保障细节 + 来源（冲突不静默覆盖，交由上层记录） */
export interface CoverageResearchResult {
  status: 'completed' | 'unavailable';
  coverageDetails: CoverageDetails | null;
  sources: CoverageSource[];
  /** 来源间冲突说明（若有）；上层会原样透出到 unknownAreas，不静默丢弃 */
  conflicts?: string[];
}

/**
 * 可替换的研究接口。
 * 真实实现可接 Web Search / RAG / 其他 provider；核心逻辑不依赖具体搜索 API。
 * 实现约定：无法获得可靠资料时返回 status: 'unavailable'，**不得伪造结果**。
 */
export interface CoverageResearchProvider {
  research(query: CoverageResearchQuery): Promise<CoverageResearchResult>;
}

/** 固定结果的 mock provider（仅用于测试与开发；不代表真实联网结果） */
export class MockCoverageResearchProvider implements CoverageResearchProvider {
  constructor(private readonly result: CoverageResearchResult) {}

  async research(): Promise<CoverageResearchResult> {
    return this.result;
  }
}

// ─────────────────────────────────────────────────────────────
// 置信度（确定性推导，不盲目信任来源）
// ─────────────────────────────────────────────────────────────

function computeConfidence(
  identityStatus: ProductIdentityStatus,
  researchStatus: CoverageResearchStatus,
  coverageDetails: CoverageDetails | null,
  sources: CoverageSource[],
): Confidence {
  if (identityStatus !== 'confirmed' || researchStatus === 'needs_clarification') return 'uncertain';
  if (researchStatus === 'unavailable') return 'low';
  if (!coverageDetails || !hasCoverageInfo(coverageDetails)) return 'low';
  const top = sources[0]; // 已按优先级排序
  if (!top) return 'low';
  if (top.sourceType === 'official' || top.sourceType === 'regulatory') return 'high';
  if (top.sourceType === 'trusted_third_party') return 'medium';
  return 'low';
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

function readExistingCoverage(requirement: StructuredRequirement): ExistingCoverage[] {
  const value = requirement.profile.existingCoverage?.value;
  return Array.isArray(value) ? value : [];
}

function deriveNeeds(gaps: GapAnalysis): GapType[] {
  return [...new Set(gaps.gaps.map((g) => g.type))];
}

async function analyzeSingle(
  entry: ExistingCoverage,
  needs: GapType[],
  provider: CoverageResearchProvider,
): Promise<ExistingCoverageAnalysis> {
  const identity = extractProductIdentity(entry);
  const identityStatus = determineProductIdentityStatus(identity);

  // 领域级分析的前提是「险种已知」：连险种都未知时无法对照需求领域，转澄清。
  // 产品身份（company / productName）是否确认只影响置信度，不阻止领域级分析。
  const insuranceType = entry.insuranceType as InsuranceType | null | undefined;
  if (!insuranceType || !(insuranceType in INSURANCE_TYPE_TO_GAP_TYPE)) {
    return {
      productIdentity: identity,
      productIdentityStatus: identityStatus,
      insuranceType: insuranceType ?? null,
      coverageNature: entry.coverageNature,
      coverageDetails: null,
      matchedNeeds: [],
      unmatchedNeeds: [],
      unknownAreas: ['已有保障的险种未知，无法进行领域级保障分析，需要用户补充信息'],
      sources: [],
      researchStatus: 'needs_clarification',
      confidence: 'uncertain',
      needsUserClarification: true,
    };
  }

  const result = await provider.research({
    company: identity.company,
    productName: identity.productName,
    insuranceType,
    coverageAmount: entry.coverageAmount,
    note: entry.note,
    searchHints: identity.evidence,
  });

  if (result.status === 'unavailable') {
    return {
      productIdentity: identity,
      productIdentityStatus: identityStatus,
      insuranceType,
      coverageNature: entry.coverageNature,
      coverageDetails: null,
      matchedNeeds: [],
      unmatchedNeeds: [],
      unknownAreas: ['未获取到足够可靠的已有产品资料'],
      sources: prioritizeSources(result.sources),
      researchStatus: 'unavailable',
      confidence: 'low',
      needsUserClarification: false,
    };
  }

  // completed：对照需求 + 透出来源冲突与身份不确定性（不静默覆盖）
  const match = matchNeedsAgainstCoverage(needs, insuranceType, result.coverageDetails);
  const sources = prioritizeSources(result.sources);
  const unknownAreas = [...match.unknownAreas];
  if (identityStatus === 'ambiguous') {
    unknownAreas.push('产品身份不明确（缺少具体产品名称），以上为领域级分析结果');
  } else if (identityStatus === 'unknown') {
    unknownAreas.push('产品身份未知（缺少承保公司与产品名称），以上为领域级分析结果');
  }
  for (const conflict of result.conflicts ?? []) {
    unknownAreas.push(`来源冲突：${conflict}`);
  }

  return {
    productIdentity: identity,
    productIdentityStatus: identityStatus,
    insuranceType,
    coverageNature: entry.coverageNature,
    coverageDetails: result.coverageDetails,
    matchedNeeds: match.matchedNeeds,
    unmatchedNeeds: match.unmatchedNeeds,
    unknownAreas,
    sources,
    researchStatus: 'completed',
    confidence: computeConfidence(identityStatus, 'completed', result.coverageDetails, sources),
    needsUserClarification: false,
  };
}

/**
 * M3.5 已有保障分析的并发上限。
 * 条目数通常为 1–3 条，取 4 意味着典型场景一次并行完成，同时避免上游限流。
 */
export const M35_CONCURRENCY = 4;

/**
 * 研究用户的已有保障（M3.5 主入口，异步因为研究 provider 可能联网）。
 * 输入：M1/M2 合并后的 StructuredRequirement + M3 的 GapAnalysis + 一个研究 provider。
 * 输出：每条已有保障对应一份 ExistingCoverageAnalysis，顺序与 requirement 中的条目顺序一致。
 *
 * 为什么可以并发：每条 analyzeSingle 只读取自己那条 entry 与只读的 needs，
 * 相互之间没有数据依赖、没有共享可变状态（provider 实现需自身无状态竞争），
 * 因此并发执行不改变任何业务判断，只缩短总耗时。
 */
export async function analyzeExistingCoverage(
  requirement: StructuredRequirement,
  gaps: GapAnalysis,
  provider: CoverageResearchProvider,
): Promise<ExistingCoverageAnalysis[]> {
  const entries = readExistingCoverage(requirement);
  const needs = deriveNeeds(gaps);
  return mapWithConcurrency(entries, M35_CONCURRENCY, (entry) =>
    analyzeSingle(entry, needs, provider),
  );
}
