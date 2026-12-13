/**
 * M6 —— 真实 LLM 版 provider 实现。
 *
 * 只替换 M4 语义匹配、M5 解释这两个「语义」provider；M3.5 的研究 provider 仍用 Mock。
 *
 * 设计原则：
 * - LLM 只做语义理解 / 解释；确定性代码负责约束输出结构（校验 / 兜底）；
 * - 绝不让 LLM 编造产品条款 / 保障 / 价格 / 排名 / 购买建议；
 * - 证据不足时如实 uncertain / unknown，不假装确定。
 */

import { completeJson, LLM_TIMEOUT_MS, type LlmCallObserver, type LlmCallRecord } from '@/lib/llm';
import { LlmError } from '@/lib/errors';
import { GAP_TYPES } from '@/lib/types';
import type {
  CoverageDetails,
  ExistingCoverageAnalysis,
  GapType,
  InsuranceType,
  Product,
  ProductExplanation,
  ProductMatchStatus,
} from '@/lib/types';
import type {
  CoverageResearchProvider,
  CoverageResearchQuery,
  CoverageResearchResult,
} from '@/lib/coverage-research';
import { LocalKnowledgeRetriever, type KnowledgeRetriever } from '@/lib/knowledge-base';
import { degradedSemanticMatchResult } from '@/lib/product-matching';
import type {
  ProductSemanticMatchingInput,
  ProductSemanticMatchingResult,
  ProductSemanticMatchingProvider,
} from '@/lib/product-matching';
import type {
  ProductExplanationInput,
  ProductExplanationProvider,
} from '@/lib/product-advisor';

// ─────────────────────────────────────────────────────────────
// 调用上下文（观测 / 预算）：不影响业务判断，只影响超时与日志
// ─────────────────────────────────────────────────────────────

/** provider 级调用上下文：整体请求预算 + 调用观测回调 */
export interface LlmProviderOptions {
  /** 本次 HTTP 请求的截止时间（epoch ms）；缺省不限 */
  deadline?: number;
  /** 调用级观测回调（耗时 / 成败 / token） */
  observer?: LlmCallObserver;
}

/**
 * M4 单次语义匹配调用的产品维度上下文（只用于日志归因）。
 * 只含产品目录 id 与候选池序号：不含用户输入、不含 Prompt、不含任何凭据。
 */
export interface M4CallMeta {
  /** 产品目录 id（如 darwin-12），把一次 m4.match 调用精确定位到产品 */
  productId: string;
  /** 候选池内序号（0-based，按通过硬过滤的候选顺序） */
  poolIndex?: number;
}

/**
 * 带 M4 产品上下文的观测记录。
 *
 * 为什么不改 lib/llm.ts 的 LlmCallRecord：那是所有阶段共用的传输层契约，
 * 为一个阶段的日志字段扩公共类型，会让 m1/m2/m35/m5 的记录也出现「本该为空」的字段。
 * 这里用「provider 侧包装观测器」的方式附加字段，其他阶段的记录形状完全不变。
 */
export type M4CallRecord = LlmCallRecord & M4CallMeta;

/** 把产品上下文附加到调用记录上，再转交给上层观测器（不改变记录原有内容） */
function withM4Meta(observer: LlmCallObserver, meta: M4CallMeta): LlmCallObserver {
  return (record) => {
    const decorated: M4CallRecord = { ...record, ...meta };
    observer(decorated);
  };
}

// ─────────────────────────────────────────────────────────────
// 归一化（确定性，保证 LLM 输出符合结构）
// ─────────────────────────────────────────────────────────────

const MATCH_STATUSES: ProductMatchStatus[] = ['matched', 'partial', 'not_matched', 'uncertain'];

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function asGapTypes(value: unknown): GapType[] {
  const arr = asStringArray(value);
  return arr.filter((item): item is GapType => (GAP_TYPES as readonly string[]).includes(item));
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 归一化 M4 语义匹配结果；非法 / 缺失字段回退为 uncertain，绝不信任裸 LLM 输出。 */
export function normalizeSemanticMatchingResult(raw: unknown): ProductSemanticMatchingResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  const matchStatus: ProductMatchStatus = MATCH_STATUSES.includes(r.matchStatus as ProductMatchStatus)
    ? (r.matchStatus as ProductMatchStatus)
    : 'uncertain';
  return {
    matchStatus,
    matchedNeeds: asGapTypes(r.matchedNeeds),
    unmatchedNeeds: asGapTypes(r.unmatchedNeeds),
    evidence: asStringArray(r.evidence),
    unknownAreas: asStringArray(r.unknownAreas),
  };
}

/** 归一化 M5 解释结果；缺失字段回退为空串。 */
export function normalizeProductExplanation(raw: unknown): ProductExplanation {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    summary: asString(r.summary),
    whyConsider: asString(r.whyConsider),
    matchedNeedsExplanation: asString(r.matchedNeedsExplanation),
    limitations: asString(r.limitations),
    unknownAreasExplanation: asString(r.unknownAreasExplanation),
  };
}

// ─────────────────────────────────────────────────────────────
// 序列化（只把已有结构化数据喂给 LLM，不创造事实）
// ─────────────────────────────────────────────────────────────

function productFacts(product: Product) {
  return {
    name: product.name,
    insurer: product.insurer,
    insuranceType: product.insuranceType,
    coverageHighlights: product.coverageHighlights,
    exclusions: product.exclusions,
    targetProfile: product.targetProfile,
    termOptions: product.termOptions,
    coverageAmount: product.coverageAmount,
    premiumRange: product.premiumRange,
    ageRange: product.ageRange ?? null,
    premium: product.premium ?? null,
    premiumType: product.premiumType ?? null,
    availableRegion: product.availableRegion ?? null,
    occupationExclusions: product.occupationExclusions ?? null,
    productVersion: product.productVersion ?? null,
  };
}

function requirementFacts(input: ProductSemanticMatchingInput['requirement']) {
  const p = input.profile;
  return {
    purchaseGoal: input.purchaseGoal,
    age: p.age,
    occupation: p.occupation,
    city: p.city,
    goals: p.goals,
    existingCoverage: p.existingCoverage,
    hasDependents: p.hasDependents,
    hasDebt: p.hasDebt,
    childrenCount: p.childrenCount,
    maritalStatus: p.maritalStatus,
    annualPremiumBudget: p.annualPremiumBudget,
    extractedSignals: input.extractedSignals,
    uncertainties: input.uncertainties,
  };
}

// ─────────────────────────────────────────────────────────────
// M4 语义匹配（真实 LLM）
// ─────────────────────────────────────────────────────────────

const SEMANTIC_SYSTEM_PROMPT = `你是「AI 保险需求分析与产品决策支持工具」的产品语义匹配阶段。

你的唯一任务：判断「用户需求」与「候选产品」之间的语义关系，输出结构化匹配结果。

## 硬性规则
1. 只输出一个 JSON 对象，不要任何解释文字、Markdown 代码块、前后缀。
2. 只能根据输入中提供的【用户事实】【产品事实】判断；【参考知识】仅用于理解保险概念、辅助覆盖判断，不作为事实。
3. 绝不编造产品条款、保障责任、价格、免责条款等产品目录里不存在的信息；产品没写的保障，不能说它有。
4. 证据不足时如实标记 uncertain / 未知，不要假装确定。
5. 不要扩大产品事实，不要输出购买建议、评分、排名、「最适合」「最佳」等结论。
6. matchStatus 只能是：matched / partial / not_matched / uncertain。
7. matchedNeeds / unmatchedNeeds 只能是这 5 个领域之一：medical / critical_illness / accident / life_family_responsibility / retirement_long_term。

## 输入结构说明
- 【用户事实】：用户需求 / 相关缺口 / 已有保障分析，来自 M1/M2 提取与 M3/M3.5 分析。
- 【产品事实】：候选产品，只能来自产品目录。
- 【参考知识】：来自知识库的背景知识，只用于理解保险概念、辅助判断覆盖范围。
参考知识不是用户事实：不得把参考知识中的内容当作该用户已有的保障、保额、投保状态或具体产品条款。

## 输出 JSON 结构
{
  "matchStatus": "matched | partial | not_matched | uncertain",
  "matchedNeeds": ["medical"],
  "unmatchedNeeds": [],
  "evidence": ["可追溯的判断依据"],
  "unknownAreas": ["无法确定的方面"]
}`;

/** 真实 LLM 版 M4 语义匹配 provider（可注入知识检索器，作为「参考知识」增强，不改变输出结构） */
export class LlmProductSemanticMatchingProvider implements ProductSemanticMatchingProvider {
  constructor(
    private readonly retriever: KnowledgeRetriever = new LocalKnowledgeRetriever(),
    private readonly options: LlmProviderOptions = {},
  ) {}

  async match(input: ProductSemanticMatchingInput): Promise<ProductSemanticMatchingResult> {
    const knowledge = this.retriever.retrieve({
      gapTypes: input.relevantGaps.map((g) => g.type),
      insuranceType: input.product.insuranceType,
    });

    const user = JSON.stringify({
      用户事实: {
        用户需求: requirementFacts(input.requirement),
        相关缺口: input.relevantGaps,
        已有保障分析: input.existingCoverageAnalyses.map((a: ExistingCoverageAnalysis) => ({
          insuranceType: a.insuranceType,
          matchedNeeds: a.matchedNeeds,
          unmatchedNeeds: a.unmatchedNeeds,
          unknownAreas: a.unknownAreas,
        })),
      },
      产品事实: productFacts(input.product),
      参考知识:
        knowledge.length > 0
          ? knowledge.map((k) => ({ 标题: k.title, 内容: k.content }))
          : '（无相关知识）',
    });

    try {
      const raw = await completeJson<unknown>(SEMANTIC_SYSTEM_PROMPT, user, {
        label: 'm4.match',
        timeoutMs: LLM_TIMEOUT_MS.semantic,
        deadline: this.options.deadline,
        observer: this.options.observer
          ? withM4Meta(this.options.observer, {
              productId: input.product.id,
              poolIndex: input.poolIndex,
            })
          : undefined,
      });
      return normalizeSemanticMatchingResult(raw);
    } catch (err) {
      // LLM 失败 / 解析失败 → 保守回退，不假装确定。
      // 超时与其它失败必须可区分：两者都留在 uncertain，但提示语不同，
      // 避免「没跑完」被读成「模型认为不匹配」或「模型判断不确定」。
      return degradedSemanticMatchResult(
        err instanceof LlmError && err.kind === 'timeout' ? 'timeout' : 'failure',
      );
    }
  }
}

// ─────────────────────────────────────────────────────────────
// M5 解释（真实 LLM）
// ─────────────────────────────────────────────────────────────

const EXPLANATION_SYSTEM_PROMPT = `你是「AI 保险需求分析与产品决策支持工具」的产品解释阶段。

你的唯一任务：根据输入中的【用户需求】【保障缺口】【已有保障】【候选产品事实】【匹配信息】，
生成结构化、可追溯的产品解释。

## 硬性规则
1. 只输出一个 JSON 对象，不要任何解释文字、Markdown 代码块、前后缀。
2. 只根据输入中已有的事实解释；绝不凭空增加产品事实，绝不编造条款 / 保障 / 价格 / 收益 / 理赔概率。
3. 不改变 M4 的硬过滤结果，不自行创造新产品。
4. 不把「解释」变成未经依据的销售话术；不输出「最适合」「最佳」「推荐购买」等结论。
5. 信息不足时如实说明「未知 / 待确认」。

## 输出 JSON 结构
{
  "summary": "一句话概述该方案与用户需求的对应关系",
  "whyConsider": "为什么值得纳入比较（基于事实）",
  "matchedNeedsExplanation": "该产品覆盖了哪些需求领域",
  "limitations": "该产品的限制 / 需要用户注意的点",
  "unknownAreasExplanation": "尚无法确定的方面"
}`;

/** 真实 LLM 版 M5 解释 provider */
export class LlmProductExplanationProvider implements ProductExplanationProvider {
  constructor(private readonly options: LlmProviderOptions = {}) {}

  async explain(input: ProductExplanationInput): Promise<ProductExplanation> {
    const user = JSON.stringify({
      用户需求: requirementFacts(input.requirement),
      保障缺口: input.gaps,
      已有保障: input.existingCoverage.map((a) => ({
        insuranceType: a.insuranceType,
        matchedNeeds: a.matchedNeeds,
        unknownAreas: a.unknownAreas,
      })),
      候选产品: {
        productId: input.candidate.productId,
        productName: input.candidate.productName,
        insuranceType: input.candidate.insuranceType,
        facts: input.candidate.relevantProductFacts,
      },
      匹配信息: {
        matchStatus: input.match.matchStatus,
        matchedNeeds: input.match.matchedNeeds,
        unmatchedNeeds: input.match.unmatchedNeeds,
        evidence: input.match.evidence,
        unknownAreas: input.match.unknownAreas,
        constraints: input.match.constraints,
      },
    });

    try {
      const raw = await completeJson<unknown>(EXPLANATION_SYSTEM_PROMPT, user, {
        label: 'm5.explain',
        timeoutMs: LLM_TIMEOUT_MS.explain,
        deadline: this.options.deadline,
        observer: this.options.observer,
      });
      return normalizeProductExplanation(raw);
    } catch {
      return {
        summary: '',
        whyConsider: '',
        matchedNeedsExplanation: '',
        limitations: '',
        unknownAreasExplanation: '解释 LLM 调用失败，无法生成解释',
      };
    }
  }
}

// ─────────────────────────────────────────────────────────────
// M3.5 已有保障分析（真实 LLM）
// ─────────────────────────────────────────────────────────────

/** 各险种 coverageDetails 允许的字段（白名单，杜绝 LLM 混入无关字段 / 编造） */
const COVERAGE_DETAILS_FIELDS: Record<
  InsuranceType,
  { string: string[]; array: string[] }
> = {
  医疗险: {
    string: ['coverageScope', 'coverageAmount', 'deductible', 'waitingPeriod', 'renewalCondition'],
    array: ['exclusions'],
  },
  重疾险: {
    string: ['sumAssured', 'waitingPeriod', 'paymentCondition'],
    array: ['coveredCriticalIllness', 'exclusions'],
  },
  寿险: {
    string: ['deathBenefit', 'sumAssured', 'coveragePeriod'],
    array: ['exclusions'],
  },
  意外险: {
    string: ['accidentalDeathBenefit', 'accidentalDisabilityBenefit', 'medicalCoverage'],
    array: ['exclusions'],
  },
  年金险: {
    string: ['paymentPeriod', 'annuityBenefit', 'benefitStart', 'coveragePeriod'],
    array: [],
  },
};

const COVERAGE_RESEARCH_SYSTEM_PROMPT = `你是「AI 保险需求分析与产品决策支持工具」的已有保障分析阶段。

你的唯一任务：把用户【已经明确陈述】的已有保障信息，整理成该险种对应的结构化保障事实对象。

## 硬性规则
1. 只输出一个 JSON 对象，不要任何解释文字、Markdown 代码块、前后缀。
2. 只提取用户【明确说过】的事实；用户没说的字段一律不要输出（省略），绝对不要把未知信息当成事实。
3. 绝不编造产品条款、保障范围、保额、价格、免责条款、等待期等任何用户没说过的信息。
4. 保额 / 金额保留用户原话表述（如「30万」），不换算、不推断。
5. 备注（如「社保」「公司团险」）只放入与之对应的字段（如 coverageScope），不自行扩写。
6. insuranceType 字段值固定等于输入给定的险种，不要改动。
7. 严禁输出任何缺口判断、severity、推荐、购买建议、matchScore、排名。

## 输出结构（按输入险种选其一，只填用户明确说过的字段）
- 医疗险：{"insuranceType":"医疗险","coverageScope":"...","coverageAmount":"...","deductible":"...","waitingPeriod":"...","renewalCondition":"...","exclusions":["..."]}
- 重疾险：{"insuranceType":"重疾险","coveredCriticalIllness":["..."],"sumAssured":"...","waitingPeriod":"...","paymentCondition":"...","exclusions":["..."]}
- 寿险：{"insuranceType":"寿险","deathBenefit":"...","sumAssured":"...","coveragePeriod":"...","exclusions":["..."]}
- 意外险：{"insuranceType":"意外险","accidentalDeathBenefit":"...","accidentalDisabilityBenefit":"...","medicalCoverage":"...","exclusions":["..."]}
- 年金险：{"insuranceType":"年金险","paymentPeriod":"...","annuityBenefit":"...","benefitStart":"...","coveragePeriod":"..."}`;

/** 归一化 LLM 输出为 CoverageDetails：只保留该险种白名单字段，insuranceType 以输入为准 */
function normalizeCoverageDetails(raw: unknown, insuranceType: InsuranceType): CoverageDetails {
  const cfg = COVERAGE_DETAILS_FIELDS[insuranceType];
  const r = (raw ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { insuranceType };

  for (const key of cfg.string) {
    const v = r[key];
    if (typeof v === 'string' && v.trim().length > 0) out[key] = v.trim();
  }
  for (const key of cfg.array) {
    if (Array.isArray(r[key])) {
      const arr = r[key]
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((s) => s.trim());
      if (arr.length > 0) out[key] = arr;
    }
  }

  return out as unknown as CoverageDetails;
}

/** 真实 LLM 版 M3.5 已有保障分析 provider */
export class LlmCoverageResearchProvider implements CoverageResearchProvider {
  constructor(private readonly options: LlmProviderOptions = {}) {}

  async research(query: CoverageResearchQuery): Promise<CoverageResearchResult> {
    const insuranceType = query.insuranceType;
    if (!insuranceType) {
      return { status: 'unavailable', coverageDetails: null, sources: [] };
    }

    const user = JSON.stringify({
      险种: insuranceType,
      已有保额: query.coverageAmount ?? null,
      备注: query.note ?? null,
      承保公司: query.company ?? null,
      产品名称: query.productName ?? null,
      检索线索: query.searchHints ?? [],
    });

    try {
      const raw = await completeJson<unknown>(COVERAGE_RESEARCH_SYSTEM_PROMPT, user, {
        label: 'm35.research',
        timeoutMs: LLM_TIMEOUT_MS.coverage,
        deadline: this.options.deadline,
        observer: this.options.observer,
      });
      return {
        status: 'completed',
        coverageDetails: normalizeCoverageDetails(raw, insuranceType),
        sources: [],
        conflicts: [],
      };
    } catch {
      // LLM / 解析失败 → 保守回退，不假成功
      return { status: 'unavailable', coverageDetails: null, sources: [] };
    }
  }
}
