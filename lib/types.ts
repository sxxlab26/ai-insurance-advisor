/**
 * AI 保险顾问 —— 领域类型定义
 *
 * 本文件只包含纯类型与常量，可被服务端（API / 检索）与客户端（表单）
 * 共同引用。**不得**引入任何 server-only 依赖或运行时副作用。
 */

/** 险种（与样本产品库覆盖范围一致） */
export const INSURANCE_TYPES = [
  '寿险',
  '重疾险',
  '医疗险',
  '意外险',
  '年金险',
] as const;

export type InsuranceType = (typeof INSURANCE_TYPES)[number];

/**
 * 购买目的（用户主动表达的保障 / 理财目标，区别于客观需求）。
 * 用户意图与客观需求并存：意图决定「现在想解决什么」。
 */
export const PURCHASE_GOALS = [
  '养老现金流',
  '储蓄',
  '财富传承',
  '家庭责任',
  '医疗费用保障',
  '重疾风险保障',
  '意外风险保障',
] as const;

export type PurchaseGoal = (typeof PURCHASE_GOALS)[number];

/**
 * 已有保障的「性质 / 来源」维度（独立于保险类别）。
 * 用于区分「社保」与「商业医疗险」：二者 insuranceType 都是「医疗险」，
 * 但 social_security 不应被当作「已满足商业医疗需求」。
 */
export type CoverageNature = 'social_security' | 'commercial' | 'unknown';

/** 已有保障（用户需求采集的一部分） */
export interface ExistingCoverage {
  /** 险种 / 保障领域；无法归类（如「团险」）时为 null，不猜测 */
  insuranceType: InsuranceType | null;
  /** 保障性质 / 来源：社保 / 商业 / 未知（由确定性推导） */
  coverageNature: CoverageNature;
  /** 已有保额（描述性，如「50万」）；未明确提供时为 null */
  coverageAmount: string | null;
  /** 备注（真实保障来源，如「社保」「公司团险」） */
  note?: string;
  /** 承保公司（如能确认；缺省 = 未知，不猜测） */
  company?: string;
  /** 产品名称（仅当能确认具体产品时填写；不猜测） */
  productName?: string;
  /** 产品版本（如能确认） */
  productVersion?: string;
}

/** 用户需求采集结果（前端表单提交给 /api/analyze 的输入） */
export interface UserProfile {
  age: number;
  gender: '男' | '女';
  occupation: string;
  city: string;
  /** 收入区间（避免收集精确数字） */
  incomeBand: string;
  maritalStatus: '未婚' | '已婚' | '离异' | '丧偶';
  /** 未成年子女数量 */
  childrenCount: number;
  /** 是否有需赡养的老人 */
  hasDependents: boolean;
  /** 是否有房贷 / 大额负债 */
  hasDebt: boolean;
  existingCoverage: ExistingCoverage[];
  /**
   * 用户明确表示「没有 / 未购买 / 未配置」等否定语义的险种（明确缺失）。
   * 仅由明确否定证据填充；缺省 = UNKNOWN。
   * 严禁从「existingCoverage 中缺少某险种」自动推断为明确缺失。
   */
  explicitlyMissingCoverage?: InsuranceType[];
  /** 已有保险所属公司（M2 澄清采集，用于回填已有保障条目的 company） */
  existingCoverageCompany?: string;
  /** 已有保险大致保额（M2 澄清采集，用于回填已有保障条目的 coverageAmount） */
  existingCoverageAmount?: string;
  /** 年度保费预算区间（描述性） */
  annualPremiumBudget: string;
  /** 保障目标（如 保障家人 / 医疗 / 养老 / 子女教育） */
  goals: string[];
  /** 健康告知备注 */
  healthNote: string;
}

/**
 * 用户意图（一级输入，决定进入「需求规划」还是「产品决策」模式）。
 * 用户意图与客观需求并存：意图决定「现在想解决什么」，客观需求决定「可能还需要什么」，
 * 系统尊重意图、不越俎代庖。
 */
export type UserIntent =
  /** 需求规划：用户不知道买什么 */
  | { kind: 'general_planning' }
  /** 已明确想了解某险种 */
  | { kind: 'insurance_type_selection'; insuranceType: InsuranceType }
  /** 已有具体产品，希望比较差异 */
  | { kind: 'product_comparison'; productIds: string[] }
  /** 主动要求「看看还缺什么 / 查保障缺口」→ 保障覆盖审计（由确定性识别，LLM 不输出） */
  | { kind: 'coverage_gap_check' };

/** 产品决策模式的补充约束（由澄清追问得到） */
export interface DecisionConstraints {
  /** 缴费方式（趸交 / 期缴） */
  paymentMethod?: '趸交' | '期缴';
  /** 缴费期限 */
  paymentTerm?: string;
  /** 起领年龄（年金） */
  startAge?: number;
  /** 领取方式 */
  receiveMethod?: string;
  /** 可接受的资金锁定期 */
  lockupTolerance?: string;
  /** 流动性需求 */
  liquidityNeed?: '低' | '中' | '高';
  /** 一次性 / 年缴预算 */
  budget?: string;
  /** 更看重：现金流 / 确定性 / 灵活性（供匹配打分加权） */
  priorityWeights?: {
    cashFlow: number;
    certainty: number;
    flexibility: number;
  };
}

/** 统一分析入口：意图 + 画像 + 购买目的 + 决策约束 */
export interface AnalyzeRequest {
  intent: UserIntent;
  /** 产品决策模式下允许部分缺失 */
  profile: UserProfile;
  purchaseGoal?: PurchaseGoal;
  decisionConstraints?: DecisionConstraints;
}

/** 保障缺口（「分析 → 检索」之间的中间产物） */
export interface Gap {
  insuranceType: InsuranceType;
  /** 当前已有保障（描述性） */
  currentCoverage: string;
  /** 建议保额（描述性） */
  suggestedCoverage: string;
  severity: '高' | '中' | '低';
  note: string;
}

/** 单条推荐 */
export interface RecommendationItem {
  /** 指向样本库中真实存在的产品 id */
  productId: string;
  insuranceType: InsuranceType;
  /** 推荐理由 */
  reason: string;
  /** 匹配度 0–100 */
  matchScore: number;
  /** 风险提示 */
  riskWarning: string;
  /** 备选产品 id */
  alternatives: string[];
}

/** 分析结果（LLM 结构化输出，也是 /api/analyze 的返回体） */
export interface Recommendation {
  /** 一句话结论 */
  summary: string;
  /** 结构化需求分析 */
  needsAnalysis: string;
  gaps: Gap[];
  recommendations: RecommendationItem[];
  /** 统一免责声明 */
  disclaimer: string;
}

/**
 * 年金险标准化比较维度（产品决策模式的比较骨架）。
 * 详细数字（现金价值、领取金额、IRR 等）必须来自已验证的合同数据，
 * 或由 RAG 依据条款原文提供；未核实的字段一律「待补充」。
 */
export interface AnnuityComparison {
  /** 缴费方式（趸交 / 期缴，可多个） */
  paymentMethods: string[];
  /** 缴费期限 */
  paymentTerm: string;
  /** 起领年龄 */
  startAge: string;
  /** 领取方式 */
  receiveMethod: string;
  /** 保证领取年限（确定性的关键指标） */
  guaranteedPayoutYears: string;
  /** 现金价值特征（流动性的关键指标） */
  cashValue: string;
  /** 养老现金流特征（领取金额高低、终身 / 定期） */
  pensionCashFlow: string;
}

/**
 * 样本产品（Demo / Prototype 数据）。
 *
 * 约定：所有「具体数字」（保费金额、保额数字、赔付比例、条款原文）在无法
 * 从官方公开资料可靠确认时，一律填写「待补充」，不把第三方测评的参考值
 * 当作确定事实写入。
 */
export interface Product {
  /** 稳定唯一标识 */
  id: string;
  /** 产品名称 */
  name: string;
  /** 承保公司（法人主体） */
  insurer: string;
  insuranceType: InsuranceType;
  /** 保障期限 / 形态（结构性信息，如「长期」「一年期」「终身」） */
  termOptions: string;
  /** 保额说明；具体数字无法可靠确认时标「待补充」 */
  coverageAmount: string;
  /** 年缴保费说明；具体金额无法可靠确认时标「待补充」 */
  premiumRange: string;
  /** 保障责任要点 */
  coverageHighlights: string[];
  /** 适用人群 / 产品定位 */
  targetProfile: string;
  /** 主要免责 / 限制条件 */
  exclusions: string[];
  /** 产品特点 / 与同类产品的差异 */
  differentiators: string[];
  /** 条款要点原文（未来 RAG 语料）；未核实标「待补充」 */
  clauses: string[];
  /** 风险提示 / 注意事项 */
  riskNotes: string[];
  /** 官方或可靠公开资料来源 */
  source: string;
  /** 是否已对照官方条款逐项核实 */
  sourceVerified: boolean;
  /**
   * 用户点击「查看产品详情」后实际跳转的产品详情 / 资料 URL。
   * 与 source（资料来源）语义区分：source 是资料出处，productUrl 是用户跳转入口，
   * 二者可能不同。仅在能可靠确认跳转目标时填写；缺省 = 尚未接入真实详情链接。
   */
  productUrl?: string;
  /** 备注（demo 声明、待补充说明等） */
  note: string;
  /**
   * 每险种标准化比较维度。
   * 当前仅年金险提供（AnnuityComparison）；其余险种后续扩展为按险种区分的判别联合。
   */
  comparison?: AnnuityComparison;
  /** 产品版本（如能确认） */
  productVersion?: string;
  /** 年龄范围（用于 M4 硬过滤；缺省 = 未知 / 无年龄约束） */
  ageRange?: ProductAgeRange;
  /** 明确不承保的职业关键词（用于 M4 硬过滤；缺省 = 无职业限制） */
  occupationExclusions?: string[];
  /** 仅在这些地区可售（缺省 = 全国 / 未知） */
  availableRegion?: string[];
  /** 年缴保费（demo 数字；缺省 = 未知，不用于硬淘汰） */
  premium?: number | null;
  /** 保费口径 */
  premiumType?: 'annual' | 'monthly' | 'single';
  /** 是否在售（false = 已下架，M4 硬过滤排除） */
  active?: boolean;
}

// ═══════════════════════════════════════════════════════════════
// 需求理解层（Requirement Extraction / Clarification）类型
//
// 设计原则：
// - AI 负责「理解与发现」，本层类型要能容纳比 UserProfile 更丰富的信息；
// - 每个可追溯字段都带 value + source + evidence + confidence；
// - unknown（null / 缺省）≠ false：用户没说不等于用户说没有；
// - 开放式信号（ExtractedSignal）保存当前结构化字段尚未覆盖的信息；
// - 本层不输出 gap / severity / priority / matchScore / 推荐结果——那属于后续确定性模块。
// ═══════════════════════════════════════════════════════════════

/** 字段来源 */
export type FieldSource =
  /** 用户本轮明确陈述 */
  | 'user_statement'
  /** 用户在澄清环节确认 */
  | 'user_confirmed'
  /** AI 推断（应罕见，通常配合 uncertain） */
  | 'ai_inferred'
  /** 来自外部（未来使用） */
  | 'external';

/** 置信 / 确定程度 */
export type Confidence = 'high' | 'medium' | 'low' | 'uncertain';

/**
 * 可追溯的提取字段（复用型泛型）。
 * value 为 null 表示「未知 / 未提供」，与「明确为 false / 0 / 空字符串」严格区分。
 */
export interface ExtractedField<T> {
  value: T | null;
  source?: FieldSource;
  /** 证据（用户原话 / 依据） */
  evidence?: string;
  confidence?: Confidence;
}

/**
 * UserProfile 的「可追溯、可缺失」版本。
 * 每个字段都变成可选的 ExtractedField：字段缺省或 value 为 null 均表示「未知」。
 * 供需求理解层使用；确定性模块仍消费纯值的 UserProfile。
 */
export type TracedUserProfile = {
  [K in keyof UserProfile]?: ExtractedField<UserProfile[K]>;
};

/** 偏好程度（结构化档位，供后续匹配代码使用） */
export type PreferenceLevel = '高' | '中' | '低';

/** 用户偏好：结构化档位 + 开放式补充，不被枚举锁死 */
export interface UserPreferences {
  /** 保障充分度偏好（更看重保障够不够） */
  coveragePriority?: ExtractedField<PreferenceLevel>;
  /** 预算 / 成本敏感度 */
  budgetSensitivity?: ExtractedField<PreferenceLevel>;
  /** 流动性偏好（是否怕资金被锁） */
  liquidityPreference?: ExtractedField<PreferenceLevel>;
  /** 确定性偏好（是否看重确定给付） */
  certaintyPreference?: ExtractedField<PreferenceLevel>;
  /** 现金流 / 收益关注 */
  cashflowPreference?: ExtractedField<PreferenceLevel>;
  /** 风险容忍度 */
  riskTolerance?: ExtractedField<PreferenceLevel>;
  /** 产品复杂度偏好 */
  complexityPreference?: ExtractedField<'简单' | '可接受' | '无所谓'>;
  /** 开放式偏好补充（自然语言，枚举覆盖不到的偏好） */
  notes?: string[];
}

/**
 * 信号主体：这条信号描述的是「谁」的保障 / 风险。
 * - self：用户本人；
 * - family：家庭成员（父母 / 配偶 / 子女等），不得作为用户本人的风险信号；
 * - unknown：无法判断（缺省时由 M3 按文本确定性判定）。
 */
export type SignalSubject = 'self' | 'family' | 'unknown';

/**
 * 开放式信号：AI 发现、但当前结构化字段尚未覆盖的信息。
 * 信号 ≠ 缺口（Gap）、≠ 推荐（Recommendation）、≠ 匹配分（matchScore）。
 */
export interface ExtractedSignal {
  /** 可选标识，便于引用 */
  id?: string;
  /** 信号内容（自然语言，如「未来两年可能出国」） */
  content: string;
  /** 类别（自由文本，用于分组展示，不强制枚举） */
  category?: string;
  /**
   * 信号主体（M1 标注；缺省 = 未标注，由 M3 按文本判定）。
   * 只有本人信号才能参与用户本人的保障缺口判断。
   */
  subject?: SignalSubject;
  /** 家庭成员称谓（subject = family 时填写，如「父母」） */
  relatedPerson?: string;
  /** 证据（用户原话） */
  evidence?: string;
  confidence?: Confidence;
  /** 是否为「未来 / 潜在 / 可能」，而非当前事实 */
  tentative?: boolean;
}

/** 不确定性：信息缺失 / 模糊 / AI 不确定 / 多义 / 用户使用「可能·大概·以后」等表达 */
export interface Uncertainty {
  /** 涉及的主题或字段（自由文本或字段名） */
  subject: string;
  kind: 'missing' | 'ambiguous' | 'uncertain' | 'multiple_interpretations';
  /** 说明 */
  description: string;
  /** 证据（用户原话，如「以后可能需要养父母」） */
  evidence?: string;
  /** 供 Clarification 模块使用的追问问题 */
  clarificationQuestion?: string;
}

/**
 * 结构化需求：Requirement Extraction 的最终产物，供后续确定性模块消费。
 *
 * 只保存「用户说了什么 / 关注什么 / 偏好什么 / 不确定什么 / 缺什么」，
 * 不包含 gap / severity / priority / matchScore / 推荐产品。
 */
export interface StructuredRequirement {
  /** 用户意图；null = 尚未确定（需澄清） */
  intent: UserIntent | null;
  /** 可追溯画像（部分字段可能 unknown） */
  profile: TracedUserProfile;
  /** 购买目的（value 为 null 表示未知） */
  purchaseGoal?: ExtractedField<PurchaseGoal>;
  /** 决策约束（部分，未提供即缺省） */
  decisionConstraints: Partial<DecisionConstraints>;
  /** 用户偏好 */
  userPreferences: UserPreferences;
  /** 开放式信号（当前 schema 未覆盖的信息） */
  extractedSignals: ExtractedSignal[];
  /** 不确定性 / 待澄清项 */
  uncertainties: Uncertainty[];
  /** 已提供的证据（用户原话片段汇总，便于回溯与调试） */
  providedEvidence: string[];
  /** 缺失的关键字段名（供 Clarification 决定问什么，由规则填充） */
  missingCritical: string[];
}

/**
 * Requirement Extraction（M1）的直接输出。
 * 在 StructuredRequirement 基础上附带 LLM 的澄清建议（非事实，供 Clarification 参考）。
 */
export interface RequirementExtractionOutput extends StructuredRequirement {
  /** LLM 建议关注的字段 / 方向（参考，最终「问什么」由规则决定） */
  clarificationHints: string[];
}

/** 澄清问题的前端输入控件类型（由后端结构化输出，前端不得按文案猜测） */
export type ClarificationInputType = 'single' | 'single_other' | 'multi' | 'boolean' | 'text';

/** M2 澄清追问：一条待问问题 */
export interface ClarificationQuestion {
  /** 目标字段名（用于去重 / 追踪；可能是 UserProfile 字段或决策约束字段） */
  field: string;
  /** 自然语言问题 */
  question: string;
  kind: 'missing' | 'confirm' | 'ambiguous';
  /** 前端渲染控件类型（single/multi/boolean/text） */
  inputType: ClarificationInputType;
  /** single/multi 的合法选项；boolean/text 可不提供 */
  options?: string[];
}

// ═══════════════════════════════════════════════════════════════
// 保障缺口层（M3 Gap Engine）类型
//
// 设计原则：
// - 与推荐层（Recommendation / 旧 Gap）严格分离：M3 只回答「哪些保障领域
//   存在缺口」，不产出 suggestedCoverage / severity / 推荐 / 保额金额；
// - status 表达「证据充分程度」，而非「缺口严重程度」；
// - 证据不足时宁可 potential / uncertain，也不伪装成 confirmed。
// ═══════════════════════════════════════════════════════════════

/** 保障缺口领域（M3 第一版仅这 5 个核心领域） */
export const GAP_TYPES = [
  'medical',
  'critical_illness',
  'accident',
  'life_family_responsibility',
  'retirement_long_term',
] as const;

export type GapType = (typeof GAP_TYPES)[number];

/** 缺口证据充分程度 */
export const GAP_STATUSES = ['confirmed', 'potential', 'uncertain'] as const;

export type GapStatus = (typeof GAP_STATUSES)[number];

/** 单条保障缺口（可追溯到用户信息） */
export interface CoverageGap {
  /** 缺口领域 */
  type: GapType;
  /** 证据充分程度 */
  status: GapStatus;
  /** 为什么形成该缺口（简洁说明） */
  reason: string;
  /** 支持该判断的用户信息（原话 / 依据） */
  evidence: string[];
  /** 若不能确认，还缺少哪些信息 */
  missingInformation: string[];
}

/** Gap Engine（M3）输出 */
export interface GapAnalysis {
  gaps: CoverageGap[];
  /** 整体不确定性（对结论可靠性的综合判断） */
  overallUncertainty: 'low' | 'medium' | 'high';
  /** 附加说明 */
  notes: string[];
}

// ═══════════════════════════════════════════════════════════════
// 已有保障研究层（M3.5 Existing Coverage Research）类型
//
// 职责：识别用户已有保险 → 研究/结构化已有产品保障信息 → 与需求对照。
// 不负责：产品推荐 / 打分 / 购买建议 / 最终 Gap 决策。
// 未知信息一律 null / 缺省，不猜测、不补全。
// ═══════════════════════════════════════════════════════════════

/** 产品身份确认程度 */
export type ProductIdentityStatus = 'confirmed' | 'ambiguous' | 'unknown';

/** 已有保障研究状态 */
export type CoverageResearchStatus =
  | 'not_started'
  | 'in_progress'
  | 'completed'
  | 'needs_clarification'
  | 'unavailable';

/** 已有产品身份（所有未知字段明确为 null，禁止猜测） */
export interface ProductIdentity {
  /** 承保公司 */
  company: string | null;
  /** 产品名称（具体可确认的产品；无法确认时 null） */
  productName: string | null;
  /** 产品版本 */
  productVersion: string | null;
  /** 险种 */
  insuranceType: InsuranceType | null;
  /** 支持身份判断的用户原话 */
  evidence: string[];
}

/** 资料来源类型 */
export type SourceType = 'official' | 'regulatory' | 'trusted_third_party' | 'unknown';

/** 来源（记录出处与证据；未知字段为 null） */
export interface CoverageSource {
  url: string | null;
  sourceType: SourceType;
  title: string | null;
  /** ISO 时间字符串；未知为 null */
  retrievedAt: string | null;
  evidence: string | null;
}

/**
 * 已有保障细节（按险种区分的判别联合；未知字段保持 null / 缺省，
 * 不为填满结构而造数据）。
 */
export interface MedicalCoverageDetails {
  insuranceType: '医疗险';
  coverageScope?: string | null;
  coverageAmount?: string | null;
  deductible?: string | null;
  waitingPeriod?: string | null;
  renewalCondition?: string | null;
  exclusions?: string[];
}

export interface CriticalIllnessCoverageDetails {
  insuranceType: '重疾险';
  coveredCriticalIllness?: string[];
  sumAssured?: string | null;
  waitingPeriod?: string | null;
  paymentCondition?: string | null;
  exclusions?: string[];
}

export interface LifeCoverageDetails {
  insuranceType: '寿险';
  deathBenefit?: string | null;
  sumAssured?: string | null;
  coveragePeriod?: string | null;
  exclusions?: string[];
}

export interface AccidentCoverageDetails {
  insuranceType: '意外险';
  accidentalDeathBenefit?: string | null;
  accidentalDisabilityBenefit?: string | null;
  medicalCoverage?: string | null;
  exclusions?: string[];
}

export interface AnnuityCoverageDetails {
  insuranceType: '年金险';
  paymentPeriod?: string | null;
  annuityBenefit?: string | null;
  benefitStart?: string | null;
  coveragePeriod?: string | null;
}

export type CoverageDetails =
  | MedicalCoverageDetails
  | CriticalIllnessCoverageDetails
  | LifeCoverageDetails
  | AccidentCoverageDetails
  | AnnuityCoverageDetails;

/** 已有保障分析（M3.5 单条已有产品的输出） */
export interface ExistingCoverageAnalysis {
  /** 产品身份 */
  productIdentity: ProductIdentity;
  /** 身份确认程度 */
  productIdentityStatus: ProductIdentityStatus;
  /** 险种 */
  insuranceType: InsuranceType | null;
  /** 保障性质 / 来源（从 M1 existingCoverage 透传） */
  coverageNature: CoverageNature;
  /** 研究到的保障细节（未知为 null） */
  coverageDetails: CoverageDetails | null;
  /** 已匹配的用户需求领域 */
  matchedNeeds: GapType[];
  /** 未匹配的用户需求领域 */
  unmatchedNeeds: GapType[];
  /** 无法判断的领域 / 冲突 / 待澄清项 */
  unknownAreas: string[];
  /** 资料来源（按优先级排序） */
  sources: CoverageSource[];
  /** 研究状态 */
  researchStatus: CoverageResearchStatus;
  /** 置信度（确定性推导，不盲目信任来源） */
  confidence: Confidence;
  /** 是否需要用户补充澄清 */
  needsUserClarification: boolean;
}

// ═══════════════════════════════════════════════════════════════
// 产品匹配层（M4 Product Matching）类型
//
// 设计原则：可解释的「匹配」，不是打分排名。
// 不产出 matchScore / ranking / bestProduct / 推荐购买。
// ═══════════════════════════════════════════════════════════════

/** 产品年龄范围（min/max 均可缺省，缺省 = 未知） */
export interface ProductAgeRange {
  min?: number | null;
  max?: number | null;
}

/** 匹配状态（有限枚举，语义清晰） */
export type ProductMatchStatus = 'matched' | 'partial' | 'not_matched' | 'uncertain';

/** 单条产品匹配结果（可解释、可追溯） */
export interface ProductMatch {
  /** 指向产品目录中真实存在的产品 id */
  productId: string;
  /** 匹配状态 */
  matchStatus: ProductMatchStatus;
  /** 该产品覆盖的用户需求领域 */
  matchedNeeds: GapType[];
  /** 该产品未覆盖的用户需求领域 */
  unmatchedNeeds: GapType[];
  /** 约束（软约束 / 预算等，非淘汰理由） */
  constraints: string[];
  /** 匹配依据（可追溯） */
  evidence: string[];
  /** 无法确定的领域 / 信息缺失 */
  unknownAreas: string[];
}

/** 硬过滤淘汰原因（机器可读，来自 Hard Filter 的真实淘汰条件） */
export type ProductFilterReason =
  | 'inactive'
  | 'insurance_type_mismatch'
  | 'age_not_eligible'
  | 'occupation_excluded'
  | 'region_not_available';

/** 被硬过滤淘汰、未进入候选池的产品（为 M5「为什么没推荐」提供可解释依据） */
export interface FilteredOutProduct {
  productId: string;
  reason: ProductFilterReason;
  /** 人类可读的淘汰说明 */
  evidence: string[];
}

/** M4 产品匹配的完整输出 */
export interface ProductMatchingResult {
  matches: ProductMatch[];
  filteredOutProducts: FilteredOutProduct[];
}

// ═══════════════════════════════════════════════════════════════
// 产品解释与用户决策层（M5 Product Advisor）类型
//
// 设计原则：把 M4 的筛选结果组织成用户可理解、可比较、可进一步决策的候选方案。
// 不评分、不排名、不推荐「最佳」，用户保留最终选择权。
// ═══════════════════════════════════════════════════════════════

/** 候选产品事实（从 Product Catalog 提取；缺失为 null，不创造数据） */
export interface ProductFacts {
  /** 保障责任要点 */
  coverage: string[];
  /** 主要免责 / 限制 */
  exclusions: string[];
  /** 承保公司（法人主体） */
  insurer: string;
  /** 适用人群 / 产品定位 */
  targetProfile: string;
  /** 产品特点 / 与同类产品的差异 */
  differentiators: string[];
  /** 风险提示 / 注意事项 */
  riskNotes: string[];
  ageRange: ProductAgeRange | null;
  occupationExclusions: string[] | null;
  availableRegion: string[] | null;
  premium: number | null;
  premiumType: 'annual' | 'monthly' | 'single' | null;
  productVersion: string | null;
  /** 用户跳转的产品详情 URL；缺省 = 未接入真实详情链接 */
  productUrl?: string;
}

/** 重点候选（M4 匹配信息 + 产品目录事实，二者合并） */
export interface Candidate {
  productId: string;
  productName: string;
  insuranceType: InsuranceType;
  matchedNeeds: GapType[];
  unmatchedNeeds: GapType[];
  matchStatus: ProductMatchStatus;
  evidence: string[];
  unknownAreas: string[];
  relevantProductFacts: ProductFacts;
}

/** 候选摘要（直接引用 M4 结果，不重新计算） */
export interface CandidateSummary {
  /** = ProductMatchingResult.matches.length */
  totalMatchedProducts: number;
  /** 当前展示的重点候选数（≤ MAX_CANDIDATES） */
  displayedCandidateCount: number;
  candidateIds: string[];
  /** = ProductMatchingResult.filteredOutProducts.length */
  filteredOutProductCount: number;
}

/** 结构化产品解释（provider 输出，非自由大段文本） */
export interface ProductExplanation {
  summary: string;
  whyConsider: string;
  matchedNeedsExplanation: string;
  limitations: string;
  unknownAreasExplanation: string;
}

/** 单条比较项（productA/B 为字符串；null = unknown） */
export interface ComparisonItem {
  label: string;
  productA: string | null;
  productB: string | null;
}

/** 两候选产品结构化比较 */
export interface ProductComparison {
  productA: Candidate;
  productB: Candidate;
  comparisonItems: ComparisonItem[];
}

/** 用户决策状态（独立于 M4 结果；用户排除 ≠ AI 判断不适合） */
export interface UserDecisionState {
  candidateIds: string[];
  excludedProductIds: string[];
  selectedProductId: string | null;
}

/** 用户最终选择结果（selectionSource 明确为 user，非 AI 推荐） */
export interface UserSelectionResult {
  selectedProductId: string;
  selectionSource: 'user';
}

// ═══════════════════════════════════════════════════════════════
// RAG 知识上下文（M4 语义匹配的「参考知识」增强层）
//
// 只作为 LLM 提示词里的背景知识，用于理解保险概念、辅助覆盖判断；
// 绝不作为用户事实 / 产品事实，也不进入任何分析输出结构。
// ═══════════════════════════════════════════════════════════════

/** RAG 检索到的知识片段 */
export interface KnowledgeContext {
  /** 知识文档标题 */
  title: string;
  /** 关联的缺口领域（用于可追溯性） */
  gapTypes: GapType[];
  /** 关联的险种（单值；未知时缺省） */
  insuranceType?: InsuranceType;
  /** 知识正文（截断后） */
  content: string;
  /** 来源（知识库文件名，便于审计） */
  source: string;
}

// ═══════════════════════════════════════════════════════════════
// 面向用户的 AdvisorReport（M5 装配层输出，Deterministic V1）
//
// 只把 M1-M4 已有的结构化结果组装成用户可读的保障分析报告；
// 不重新判断 gap、不重新匹配产品、不做购买推荐、不编造事实。
// ═══════════════════════════════════════════════════════════════

/** 保障状态概览 */
export interface AdvisorOverview {
  /** 是否识别到已有保障（来自 M3.5） */
  hasExistingCoverage: boolean;
  /** 缺口总数（来自 M3） */
  gapCount: number;
  /** 明确缺口数（status = confirmed） */
  confirmedGapCount: number;
  /** 潜在缺口数（status = potential） */
  potentialGapCount: number;
  /** 不确定项数（status = uncertain） */
  uncertainGapCount: number;
  /** 整体不确定性（直接来自 M3） */
  overallUncertainty: GapAnalysis['overallUncertainty'];
}

/** 已有保障条目（只读自 M3.5，不编造） */
export interface AdvisorExistingCoverage {
  insuranceType: InsuranceType | null;
  /** 来源备注（如「社保」「公司团险」） */
  note: string;
  /** 已覆盖的需求领域 */
  matchedNeeds: GapType[];
}

/** 保障缺口条目（只读自 M3，不重新判断） */
export interface AdvisorGap {
  type: GapType;
  /** 面向用户的中文标签 */
  label: string;
  status: GapStatus;
  reason: string;
  /** 相关险种（由 gap → 险种映射的逆映射推导，非 LLM 判断） */
  relatedInsuranceTypes: InsuranceType[];
}

/** 面向用户的保障分析报告 */
export interface AdvisorReport {
  overview: AdvisorOverview;
  existingCoverage: AdvisorExistingCoverage[];
  gaps: AdvisorGap[];
  /**
   * 家庭成员（父母 / 配偶 / 子女等）的保障情况，仅作记录与展示。
   * 明确不参与用户本人的缺口判断，也不会被算作「用户已有保障」。
   */
  familyCoverageNotes: string[];
  /** 合并的信息不足 / 不确定项（去重） */
  unknowns: string[];
  /** 下一步了解方向（非购买建议） */
  nextSteps: string[];
  /** 一句话总结（deterministic 模板，不新增事实） */
  summary: string;
  /** 是否为保障覆盖审计模式（coverage_gap_check）；仅用于前端展示审计语义，不改判 gap / 推荐 */
  isCoverageAudit: boolean;
}
