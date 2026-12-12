/**
 * M1 —— Requirement Extraction（AI 用户需求理解）
 *
 * 服务端专用模块：把用户自然语言转换为 StructuredRequirement。
 *
 * 关键边界：
 * - 只做「理解与发现」，不做任何判断 / 推荐 / 计算 / 排名；
 * - API Key 仅从 process.env.XINYUN_API_KEY 读取，绝不写入前端代码或源码常量；
 * - 本模块只应被服务端代码 import（后续经 API Route 暴露给前端）；
 * - 使用原生 fetch 直连 OpenAI 兼容的 Chat Completions 接口，不引入 SDK。
 */

import type {
  Confidence,
  CoverageNature,
  DecisionConstraints,
  ExistingCoverage,
  ExtractedField,
  ExtractedSignal,
  FieldSource,
  InsuranceType,
  PurchaseGoal,
  RequirementExtractionOutput,
  StructuredRequirement,
  TracedUserProfile,
  Uncertainty,
  UserIntent,
  UserPreferences,
} from '@/lib/types';
import { resolveSignalSubject } from '@/lib/signal-subject';
import type { LlmCallObserver } from '@/lib/llm';
import { LlmError } from '@/lib/errors';

// ─────────────────────────────────────────────────────────────
// 常量
// 注意：枚举值在此「本地镜像」lib/types.ts，仅用于运行时校验，
// 以便本模块可独立运行（type-only import 不会在运行时引入 `@/` 路径）。
// 改动 lib/types.ts 中的枚举时，需同步此处。
// ─────────────────────────────────────────────────────────────
const INSURANCE_TYPE_VALUES = ['寿险', '重疾险', '医疗险', '意外险', '年金险'] as const;
const PURCHASE_GOAL_VALUES = [
  '养老现金流',
  '储蓄',
  '财富传承',
  '家庭责任',
  '医疗费用保障',
  '重疾风险保障',
  '意外风险保障',
] as const;
const PREFERENCE_LEVEL_VALUES = ['高', '中', '低'] as const;

// ─────────────────────────────────────────────────────────────
// Prompt
// ─────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `你是「AI 保险需求分析与产品决策支持工具」的需求理解（Requirement Extraction）阶段。

你的唯一任务：把用户这句话里【明确表达】的信息提取成结构化 JSON。
你只做「理解与发现」，不做任何判断、推荐、计算或排名。

## 硬性规则
1. 只输出一个 JSON 对象，不要任何解释文字、不要 Markdown 代码块、不要前后缀。
2. 只能提取用户【明确说过】的信息。用户没说的字段一律 value: null 或缺省；绝对不要把「没提到」当成 false。
3. 每个有值的字段必须给出：value、source（user_statement / user_confirmed / ai_inferred / external）、evidence（用户原话逐字引用）、confidence（high / medium / low / uncertain）。没有 evidence 或 source 的字段不要输出。
4. 用户使用「可能 / 大概 / 以后 / 未来 / 考虑中」等不确定表达时，不得写入确定字段，必须写入 extractedSignals（tentative: true）与 uncertainties，并保留原话 evidence。
5. 当前结构化字段覆盖不到的信息，放入 extractedSignals 或 userPreferences.notes，绝不丢弃。
6. 严禁输出任何 gap / severity / priority / matchScore / recommendedProduct / productRanking / 产品推荐 /「应该买」「推荐」等决策结果。你不是决策模块。
7. 区分：用户明确说「我没有 X」→ 对应布尔字段 value: false；用户没提 X → value: null。
8. insuranceType 只能是：寿险 / 重疾险 / 医疗险 / 意外险 / 年金险。无法归类 → intent 为 null 或 general_planning，并把该信息放进 extractedSignals。
9. 用户明确提到「已有 / 买了 / 有」某保障时，必须写入 profile.existingCoverage 数组，每类保障一条：
   - insuranceType 只能用五类之一；「社保 / 医保 / 新农合 / 居民医保 / 职工医保 / 公司补充医疗」这类医疗保障来源 → insuranceType 用 "医疗险"，并在 note 保留原话来源（如 "社保"），绝不能伪装成商业医疗险。
   - 「团险」等无法判断具体保障领域的 → insuranceType 用 null，note 保留原话。
   - 未明确说保额 → coverageAmount 用 null；说了（如「30万」）→ 保留原话数字。
   - 用户没说承保公司 / 产品名称 / 产品版本 → company / productName / productVersion 一律 null（或省略）。
   - 「没有商业医疗险，但有社保」→ 保留社保这条已有保障，不要误判为「没有任何医疗保障」。
   - 绝不编造保险公司、产品名称、保障期限、保额或条款。
10. hasDependents 表示「是否有需要你承担主要经济支持责任的被扶养人（如老人）」，与 childrenCount 严格区分：
    - 「有孩子 / 两个孩子 / 已婚 / 有房贷」【不】等于 hasDependents=true —— 它们分别只写入 childrenCount / maritalStatus / hasDebt。
    - 仅当用户明确表达需赡养 / 供养 / 经济支持他人（如「需要赡养老人」「父母主要由我供养」「父母需要我的经济支持」「我是家庭主要经济支柱」）时，hasDependents 才为 true，且 evidence 只引用该原话，不要混入「孩子 / 房贷」。
    - 用户没提被扶养人 → hasDependents 为 null。
11. 用户明确表示「没有 / 没买 / 未购买 / 没配置 / 从来没买过 / 不存在」某险种时，必须写入 profile.explicitlyMissingCoverage（字符串数组，每项只能是五类险种之一），并给出 evidence（用户原话）。
    - 「我有百万医疗险，但是没有重疾险」→ existingCoverage 含医疗险，explicitlyMissingCoverage 含「重疾险」。
    - 「我想买重疾险」「我主要担心重大疾病」≠ 明确缺失，绝不能写入 explicitlyMissingCoverage。
    - 「我不清楚有没有重疾险」「好像没有重疾险」等不确定表达 → 不写入（保持未知）。
    - 「没有商业医疗险，但有社保」→ 不把「医疗险」写入 explicitlyMissingCoverage（社保仍是医疗保障）。
12. 任何信息都要区分「是谁的」：profile.existingCoverage / explicitlyMissingCoverage / purchaseGoal 只描述【用户本人】。
    - 父母 / 配偶 / 子女等家庭成员的保障（如「父母都有基本医疗保险」「孩子有学平险」）不要写入 profile.existingCoverage，必须写入 extractedSignals 且 subject 用 "family"。
    - 家庭成员是独立的保障主体，他们的保障不能当作本人已有保障，也不能当作本人的保障缺口。
    - 同一句话同时包含本人与家庭成员时，分别记录：本人的进结构化字段，家庭成员的进 extractedSignals（subject: "family"）。
    - 家庭成员的保障信息不要丢弃，它们用于「家庭情况」展示。
13. extractedSignals 的每条信号必须标注 subject：
    - "self"：只描述用户本人；
    - "family"：只描述父母 / 配偶 / 子女等家庭成员，并在 relatedPerson 写明称谓（如 "父母"）；
    - "unknown"：确实无法判断属于谁。
    - 一条信号里本人和家庭成员都有 → 拆成两条（各自 subject），不要混写。

## 输出 JSON 结构
{
  "intent": null 或 {"kind":"general_planning"} 或 {"kind":"insurance_type_selection","insuranceType":"五类之一"} 或 {"kind":"product_comparison","productIds":["..."]},
  "profile": {
    "age": {"value": 28, "source": "user_statement", "evidence": "我今年28岁", "confidence": "high"},
    "gender": "男|女", "occupation": "...", "city": "...", "incomeBand": "...",
    "maritalStatus": "未婚|已婚|离异|丧偶", "childrenCount": number,
    "hasDependents": boolean（需赡养/供养的被扶养人，非「有孩子」）, "hasDebt": boolean,
    "existingCoverage": {"value":[{"insuranceType":"医疗险","coverageAmount":null,"note":"社保"}],"source":"user_statement","evidence":"我有社保","confidence":"high"},
    "explicitlyMissingCoverage": {"value":["重疾险"],"source":"user_statement","evidence":"我没有重疾险","confidence":"high"},
    "annualPremiumBudget": "...", "goals": [string], "healthNote": "..."
  },
  "purchaseGoal": {"value": "养老现金流|储蓄|财富传承|家庭责任|医疗费用保障|重疾风险保障|意外风险保障", "source": "...", "evidence": "...", "confidence": "..."} 或 null,
  "decisionConstraints": {"paymentMethod": "趸交|期缴", "paymentTerm": "...", "startAge": number, "receiveMethod": "...", "lockupTolerance": "...", "liquidityNeed": "低|中|高", "budget": "...", "priorityWeights": {"cashFlow": number, "certainty": number, "flexibility": number}},
  "userPreferences": {
    "coveragePriority": {"value": "高|中|低", ...}, "budgetSensitivity": {...}, "liquidityPreference": {...},
    "certaintyPreference": {...}, "cashflowPreference": {...}, "riskTolerance": {...},
    "complexityPreference": {"value": "简单|可接受|无所谓", ...}, "notes": [string]
  },
  "extractedSignals": [{"content": "...", "category": "...", "subject": "self|family|unknown", "relatedPerson": "父母（可选）", "evidence": "...", "confidence": "...", "tentative": true}],
  "uncertainties": [{"subject": "...", "kind": "missing|ambiguous|uncertain|multiple_interpretations", "description": "...", "evidence": "...", "clarificationQuestion": "..."}],
  "providedEvidence": ["用户原话..."],
  "missingCritical": ["字段名..."],
  "clarificationHints": ["..."]
}`;

// ─────────────────────────────────────────────────────────────
// 类型守卫（基础）
// ─────────────────────────────────────────────────────────────
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}
function isString(value: unknown): value is string {
  return typeof value === 'string';
}
function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}
function isFieldSource(value: unknown): value is FieldSource {
  return (
    value === 'user_statement' ||
    value === 'user_confirmed' ||
    value === 'ai_inferred' ||
    value === 'external'
  );
}
function isConfidence(value: unknown): value is Confidence {
  return value === 'high' || value === 'medium' || value === 'low' || value === 'uncertain';
}

// ─────────────────────────────────────────────────────────────
// 规范化辅助
// ─────────────────────────────────────────────────────────────

/**
 * 把 LLM 返回的单个字段规范化为可追溯的 ExtractedField。
 *
 * 核心防幻觉规则：
 * - value 为 null/缺失 且无 evidence → 丢弃（无信息）；
 * - value 类型不合法 → 视为未知（value: null）；
 * - value 合法但既无 source 也无 evidence → 拒绝（value: null），
 *   防止「裸 false」被当成事实（unknown ≠ false）。
 */
function normalizeExtractedField(
  raw: unknown,
  validate: (value: unknown) => boolean,
): ExtractedField<unknown> | undefined {
  if (!isRecord(raw)) return undefined;

  const value = raw.value;
  const source = isFieldSource(raw.source) ? raw.source : undefined;
  const evidence = typeof raw.evidence === 'string' ? raw.evidence : undefined;
  const confidence = isConfidence(raw.confidence) ? raw.confidence : undefined;

  if (value === undefined || value === null) {
    if (evidence !== undefined) {
      return { value: null, source, evidence, confidence: confidence ?? 'uncertain' };
    }
    return undefined;
  }

  if (!validate(value)) {
    return { value: null, source, evidence, confidence };
  }

  if (source === undefined && evidence === undefined) {
    return { value: null, confidence: 'uncertain' };
  }

  return { value, source, evidence, confidence };
}

function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function normalizeIntent(raw: unknown): UserIntent | null {
  if (!isRecord(raw)) return null;
  if (raw.kind === 'general_planning') return { kind: 'general_planning' };

  // 保障覆盖审计意图：通常由 applyCoverageGapCheckOverride 确定性写入，LLM 也可能直接输出。
  // 快照往返（P4-S1）会重新走一遍本归一化，若不识别该枚举，第 2 轮会把审计模式降级为普通分析。
  if (raw.kind === 'coverage_gap_check') return { kind: 'coverage_gap_check' };

  if (raw.kind === 'insurance_type_selection') {
    const t = raw.insuranceType;
    if (typeof t === 'string' && (INSURANCE_TYPE_VALUES as readonly string[]).includes(t)) {
      return { kind: 'insurance_type_selection', insuranceType: t as InsuranceType };
    }
    return null; // 无法归类到五类 → 意图视为未确定
  }

  if (raw.kind === 'product_comparison') {
    const ids = raw.productIds;
    if (Array.isArray(ids) && ids.every((item) => typeof item === 'string')) {
      return { kind: 'product_comparison', productIds: ids as string[] };
    }
    return null;
  }

  return null;
}

/**
 * 查缺 / 保障审计意图的确定性触发词。
 * 只有这些短语明确出现时才判定为用户主动要求「看看还缺什么」，
 * 不依赖 LLM 稳定输出 `coverage_gap_check`。
 * 「我缺钱 / 我缺时间 / 我缺经验」等不含这些词，不会命中。
 */
const COVERAGE_GAP_CHECK_PATTERNS = [
  '还缺什么',
  '保障缺口',
  '保险缺口',
  '缺什么保险',
  '缺哪些保险',
  '缺什么保障',
  '缺哪些保障',
  '保险缺',
  '保障缺',
  '保障够不够',
  '保障够吗',
  '查一下我的保障',
  '查查我的保障',
  '查一下保障',
  '查查保障',
] as const;

/**
 * 确定性 override：当用户原话明确表达查缺 / 保障审计意图时，把 intent 置为 coverage_gap_check。
 *
 * 优先级（宁可保守，不粗暴覆盖）：
 * - 已识别到更具体意图（insurance_type_selection / product_comparison）→ 不覆盖，直接返回；
 * - 仅当当前 intent 为 null 或 general_planning 时才覆盖；
 * - 输入未命中任何查缺触发词 → 不覆盖。
 */
export function applyCoverageGapCheckOverride(
  requirement: RequirementExtractionOutput,
  userInput: string,
): RequirementExtractionOutput {
  const input = (userInput ?? '').trim();
  if (!input) return requirement;

  const intent = requirement.intent;
  if (intent !== null && intent.kind !== 'general_planning') return requirement;

  if (!COVERAGE_GAP_CHECK_PATTERNS.some((p) => input.includes(p))) return requirement;

  return { ...requirement, intent: { kind: 'coverage_gap_check' } };
}

const PROFILE_VALIDATORS: Record<string, (value: unknown) => boolean> = {
  age: isNumber,
  gender: (v) => v === '男' || v === '女',
  occupation: isString,
  city: isString,
  incomeBand: isString,
  maritalStatus: (v) => v === '未婚' || v === '已婚' || v === '离异' || v === '丧偶',
  childrenCount: isNumber,
  hasDependents: isBoolean,
  hasDebt: isBoolean,
  existingCoverage: Array.isArray,
  explicitlyMissingCoverage: Array.isArray,
  annualPremiumBudget: isString,
  goals: (v) => Array.isArray(v) && v.every(isString),
  healthNote: isString,
};

/** hasDependents 边界：仅当 evidence 明确表达「赡养 / 供养 / 经济支持」等依赖责任时才确认为 true */
const DEPENDENT_EVIDENCE_KEYWORDS = ['赡养', '供养', '依靠', '经济支持', '经济支柱', '顶梁柱'];

/**
 * childrenCount 明确数量证据：中文数量词（一 / 两 / 二 … 十 / 俩）或「数字 + 个/名/位」。
 * 「有孩子 / 有娃」这类只有存在性、没有数量的表达不会命中，因此不支撑任何具体数字；
 * 阿拉伯数字必须紧跟量词才视为子女数量，避免把「30 岁」里的数字误判成子女数。
 */
const EXPLICIT_CHILD_COUNT_PATTERN = /(?:一|两|二|三|四|五|六|七|八|九|十|俩)|\d+\s*[个名位]/;

function normalizeProfile(raw: unknown): TracedUserProfile {
  const out: Record<string, ExtractedField<unknown>> = {};
  if (isRecord(raw)) {
    for (const [key, validate] of Object.entries(PROFILE_VALIDATORS)) {
      if (key === 'existingCoverage') {
        const field = normalizeExistingCoverage(raw[key]);
        if (field) out[key] = field;
        continue;
      }
      if (key === 'explicitlyMissingCoverage') {
        const field = normalizeExplicitlyMissingCoverage(raw[key]);
        if (field) out[key] = field;
        continue;
      }
      const field = normalizeExtractedField(raw[key], validate);
      if (!field) continue;
      // hasDependents 边界：仅凭「有孩子 / 已婚 / 有房贷」推断的 true 不可信，降为不确定（value: null）
      if (key === 'hasDependents' && field.value === true) {
        const evidence = field.evidence ?? '';
        if (!DEPENDENT_EVIDENCE_KEYWORDS.some((k) => evidence.includes(k))) {
          out[key] = { value: null, source: field.source, evidence: field.evidence, confidence: 'uncertain' };
          continue;
        }
      }
      // childrenCount 边界：非零数字必须有明确数量证据；
      // 「有孩子 / 有娃」只证明存在性、不证明数量，降为未知（value: null），绝不默认映射为 1。
      // value 为 0（「没有孩子 / 无子女」）是明确的自洽表达，予以保留。
      if (key === 'childrenCount' && typeof field.value === 'number' && field.value !== 0) {
        const evidence = field.evidence ?? '';
        if (!EXPLICIT_CHILD_COUNT_PATTERN.test(evidence)) {
          out[key] = { value: null, source: field.source, evidence: field.evidence, confidence: 'uncertain' };
          continue;
        }
      }
      out[key] = field;
    }
  }
  return out as TracedUserProfile;
}

// ─────────────────────────────────────────────────────────────
// existingCoverage 归一化（专项；M3.5 依赖其结构稳定性）
// ─────────────────────────────────────────────────────────────

/** 极小兜底关键词：仅纠正模型偶尔输出的「来源/非枚举险种」，不替代模型判断 */
const COVERAGE_SOURCE_TO_TYPE: Array<[RegExp, InsuranceType]> = [
  [/社保|医保|农合|新农合|居民医保|职工医保|补充医疗|商业医疗|百万医疗|住院/, '医疗险'],
  [/重疾|重大疾病|大病|癌症/, '重疾险'],
  [/意外/, '意外险'],
  [/寿险|定期寿|终身寿|身故/, '寿险'],
  [/年金|养老|退休/, '年金险'],
];

/** 社会保障来源关键词（仅对医疗险生效） */
const SOCIAL_SECURITY_KEYWORDS = [
  '社保',
  '医保',
  '农合',
  '新农合',
  '居民医保',
  '职工医保',
  '基本医疗',
  '基本医疗保险',
  '社会医疗保险',
];
/** 明确商业性质关键词（优先级高于社会保障，避免「商业补充医疗」被判成社保） */
const COMMERCIAL_KEYWORDS = [
  '商业',
  '百万',
  '补充',
  '个人医疗',
  '团险',
  '公司团险',
  '商业医疗',
  '商业保险',
];
/** 商业性质关键词的否定前缀：「非商业 / 无商业 / 没有商业 / 不是商业」表示非商业 */
const COMMERCIAL_NEGATION_PREFIXES = ['非', '无', '没有', '不是'];

/** 剔除「否定前缀 + 商业关键词」组合，避免「非商业医疗险」被误判为 commercial */
function maskNegatedCommercial(text: string): string {
  let t = text;
  for (const keyword of COMMERCIAL_KEYWORDS) {
    for (const prefix of COMMERCIAL_NEGATION_PREFIXES) {
      t = t.replace(new RegExp(prefix + keyword, 'g'), '');
    }
  }
  return t;
}

/**
 * 确定性推导已有保障的「性质 / 来源」（coverageNature）。
 *
 * 规则（优先级从高到低）：
 * 1. insuranceType 为 null（无法归类）→ unknown；
 * 2. note 命中（非否定）商业关键词 → commercial；
 * 3. 医疗险 + note 命中社保关键词 → social_security；
 * 4. 医疗险 + 否定商业表达（非商业/无商业…）→ social_security；
 * 5. 其余（重疾/寿险/意外/年金天然商业；医疗险无社保标记）→ commercial。
 */
export function deriveCoverageNature(
  insuranceType: InsuranceType | null,
  note?: string,
): CoverageNature {
  if (insuranceType === null) return 'unknown';

  const n = (note ?? '').trim();
  // 先剔除「非商业 / 无商业 / 没有商业 / 不是商业」等否定商业表达
  const masked = maskNegatedCommercial(n);
  const hadNegatedCommercial = masked !== n;

  // 明确商业性质（已剔除否定商业表达）
  if (COMMERCIAL_KEYWORDS.some((k) => masked.includes(k))) return 'commercial';

  // 社会保障：仅医疗险，且 note 命中社保来源关键词
  if (insuranceType === '医疗险' && SOCIAL_SECURITY_KEYWORDS.some((k) => n.includes(k))) {
    return 'social_security';
  }

  // 医疗险 + 否定商业表达（如「非商业医疗险」）→ 视为社会/非商业保障
  if (insuranceType === '医疗险' && hadNegatedCommercial) {
    return 'social_security';
  }

  // 其余：重疾/寿险/意外/年金天然商业；医疗险无社保标记 → 商业
  return 'commercial';
}

function asCoverageItem(raw: unknown): ExistingCoverage | null {
  if (!isRecord(raw)) return null;

  const rawNote = typeof raw.note === 'string' ? raw.note.trim() : '';
  const rawAmount = typeof raw.coverageAmount === 'string' ? raw.coverageAmount.trim() : '';

  // 险种：优先取模型给出的合法枚举；否则仅对模型输出的非枚举 rawType 做极小关键词兜底。
  // 不扫描 note —— note 是解释文字（可能含「社保 / 团险 / 商业险」等词），扫描会把用户没说的险种误当成事实。
  let insuranceType: InsuranceType | null = null;
  const rawType = raw.insuranceType;
  if (typeof rawType === 'string' && (INSURANCE_TYPE_VALUES as readonly string[]).includes(rawType)) {
    insuranceType = rawType as InsuranceType;
  } else {
    const haystack = typeof rawType === 'string' ? rawType : '';
    for (const [re, type] of COVERAGE_SOURCE_TO_TYPE) {
      if (re.test(haystack)) {
        insuranceType = type;
        break;
      }
    }
  }

  // 保额：未明确提供 → null（不用「待补充」哨兵）
  const coverageAmount = rawAmount.length > 0 && rawAmount !== '待补充' ? rawAmount : null;

  // note：保留真实来源；若来源散落在 insuranceType 里而模型没给 note，用原话兜底
  let note = rawNote;
  if (!note && typeof rawType === 'string' && rawType.trim().length > 0 && !(INSURANCE_TYPE_VALUES as readonly string[]).includes(rawType)) {
    note = rawType.trim();
  }

  // 完全无信息（无险种、无保额、无备注）→ 丢弃
  if (insuranceType === null && coverageAmount === null && !note) return null;

  const item: ExistingCoverage = {
    insuranceType,
    coverageAmount,
    coverageNature: deriveCoverageNature(insuranceType, note),
  };
  if (note) item.note = note;
  if (typeof raw.company === 'string' && raw.company.trim()) item.company = raw.company.trim();
  if (typeof raw.productName === 'string' && raw.productName.trim()) item.productName = raw.productName.trim();
  if (typeof raw.productVersion === 'string' && raw.productVersion.trim()) item.productVersion = raw.productVersion.trim();
  return item;
}

/**
 * 归一化 profile.existingCoverage：接受「包裹对象 {value:[...]}」或「裸数组 [...]」两种形式，
 * 逐项归一化为合法 ExistingCoverage，丢弃无信息项。
 *
 * 空结果（`[]`，或所有条目都无信息被丢弃）返回 undefined —— 即「字段缺省」= UNKNOWN。
 * 原因：`existingCoverage` 记录的是【已确认存在的保障】，它无法表达「确认没有任何保障」。
 * 保留空数组会让下游把它读成「用户明确没有保障」（EXPLICITLY_MISSING），
 * 而 M1 没提取到保障通常只是「没提到」或「漏提」，与「未提及 ≠ 没有」的原则直接冲突。
 * 明确缺失只能由 profile.explicitlyMissingCoverage（有否定证据）表达，两者不可互相顶替。
 */
function normalizeExistingCoverage(raw: unknown): ExtractedField<ExistingCoverage[]> | undefined {
  let value: unknown = raw;
  let source: FieldSource | undefined;
  let evidence: string | undefined;
  let confidence: Confidence | undefined;

  if (isRecord(raw)) {
    value = raw.value;
    if (isFieldSource(raw.source)) source = raw.source;
    if (typeof raw.evidence === 'string') evidence = raw.evidence;
    if (isConfidence(raw.confidence)) confidence = raw.confidence;
  }

  if (!Array.isArray(value)) return undefined;

  const items: ExistingCoverage[] = [];
  for (const entry of value) {
    const item = asCoverageItem(entry);
    if (item) items.push(item);
  }
  // 没有任何一条可确认的保障 → 视为未提及（字段缺省），而不是「明确没有保障」。
  if (items.length === 0) return undefined;

  const result: ExtractedField<ExistingCoverage[]> = {
    value: items,
    source: source ?? 'user_statement',
    confidence: confidence ?? 'high',
  };
  if (evidence) result.evidence = evidence;
  return result;
}

/** 明确缺失险种的否定证据关键词（避免把「想买 / 担心」误判为明确缺失） */
const MISSING_COVERAGE_NEGATION_KEYWORDS = [
  '没有',
  '没买',
  '未购买',
  '没配置',
  '从未',
  '不存在',
  '没投保',
  '未投保',
];

/** 不确定 / 模糊表达：命中即不视为明确否定（保守：默认 UNKNOWN） */
const MISSING_COVERAGE_UNCERTAINTY_MARKERS = [
  '有没有',
  '不清楚',
  '不确定',
  '不知道',
  '好像',
  '似乎',
  '可能',
  '大概',
  '记不清',
  '记不太清',
  '忘了',
  '不太清楚',
];

/** 判断 evidence 是否表达「明确否定」（含否定关键词且不含不确定表达） */
function isExplicitNegationEvidence(evidence: string | undefined): boolean {
  if (!evidence) return false;
  const t = evidence.trim();
  if (MISSING_COVERAGE_UNCERTAINTY_MARKERS.some((m) => t.includes(m))) return false;
  return MISSING_COVERAGE_NEGATION_KEYWORDS.some((k) => t.includes(k));
}

/** 「没有商业医疗险」只表示「无商业医疗险」，不等于「无医疗保障」（社保仍属医疗险） */
function scopedToCommercialMedical(evidence: string): boolean {
  return evidence.includes('商业') && evidence.includes('医疗');
}

/**
 * 归一化 profile.explicitlyMissingCoverage：只接受合法险种枚举，且必须带明确否定证据。
 * 无证据 / 证据不含明确否定 / 只是「商业医疗险缺失」→ 丢弃（保持 UNKNOWN，
 * 绝不把「没提到」误当「明确没有」）。
 */
function normalizeExplicitlyMissingCoverage(raw: unknown): ExtractedField<InsuranceType[]> | undefined {
  let value: unknown = raw;
  let source: FieldSource | undefined;
  let evidence: string | undefined;
  let confidence: Confidence | undefined;

  if (isRecord(raw)) {
    value = raw.value;
    if (isFieldSource(raw.source)) source = raw.source;
    if (typeof raw.evidence === 'string') evidence = raw.evidence;
    if (isConfidence(raw.confidence)) confidence = raw.confidence;
  }

  if (!Array.isArray(value)) return undefined;

  const types: InsuranceType[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && (INSURANCE_TYPE_VALUES as readonly string[]).includes(entry)) {
      const t = entry as InsuranceType;
      if (!types.includes(t)) types.push(t);
    }
  }
  if (types.length === 0) return undefined;

  if (!isExplicitNegationEvidence(evidence)) return undefined;
  const evidenceText = evidence as string; // isExplicitNegationEvidence 已保证 evidence 非空

  // 家庭成员（父母 / 配偶 / 子女…）的保障缺失不是【本人】的明确缺失。
  // 证据整体只描述家庭成员（如「孩子没有重疾险」）时丢弃，避免被 M3 当作已确认的本人缺口。
  // 边界：主体判定只看这段文本；混合表述（「我没有重疾险，家人也没有」）无法拆分险种归属，
  // 维持原有行为，不在此处扩大拦截范围。
  if (resolveSignalSubject({ content: evidenceText, evidence: evidenceText }).subject === 'family') {
    return undefined;
  }

  // 「商业医疗险缺失」≠「医疗保障缺失」：医疗险有社保等非商业来源，不标记为明确缺失
  if (scopedToCommercialMedical(evidenceText)) {
    const idx = types.indexOf('医疗险');
    if (idx >= 0) types.splice(idx, 1);
    if (types.length === 0) return undefined;
  }

  const result: ExtractedField<InsuranceType[]> = {
    value: types,
    source: source ?? 'user_statement',
    confidence: confidence ?? 'high',
  };
  result.evidence = evidence;
  return result;
}

/** 把未知值转成可读字符串（用于降级为 signal 的 content） */
function readableValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 兜底：把 raw.profile 中不属于已知字段的未知 key 降级为 ExtractedSignal。
 * 避免 schema 未覆盖的信息因 LLM 放错位置而被静默丢弃。
 * 不生成新的确定性 profile 字段（避免 UserProfile 成为信息天花板）。
 */
function collectUnknownProfileSignals(raw: unknown): ExtractedSignal[] {
  if (!isRecord(raw)) return [];
  const knownKeys = new Set(Object.keys(PROFILE_VALIDATORS));
  const signals: ExtractedSignal[] = [];

  for (const [key, value] of Object.entries(raw)) {
    if (knownKeys.has(key)) continue;
    if (value === undefined || value === null) continue;

    let content: string;
    let evidence: string | undefined;
    let confidence: Confidence | undefined;
    let tentative: boolean | undefined;

    if (isRecord(value)) {
      content = readableValue(value.value);
      evidence = typeof value.evidence === 'string' ? value.evidence : undefined;
      confidence = isConfidence(value.confidence) ? value.confidence : undefined;
      tentative = value.tentative === true ? true : undefined;
    } else {
      content = readableValue(value);
    }

    if (!content) continue;

    const signal: ExtractedSignal = {
      content: `${key}: ${content}`,
      category: 'schema_extension',
    };
    if (evidence) signal.evidence = evidence;
    if (confidence) signal.confidence = confidence;
    else if (!evidence) signal.confidence = 'uncertain'; // 有值但无证据 → 来源不确定
    if (tentative) signal.tentative = true;

    signals.push(signal);
  }

  return signals;
}

function normalizePreferences(raw: unknown): UserPreferences {
  const out: UserPreferences = {};
  if (!isRecord(raw)) return out;

  const isLevel = (v: unknown) => (PREFERENCE_LEVEL_VALUES as readonly string[]).includes(v as string);
  const isComplexity = (v: unknown) => v === '简单' || v === '可接受' || v === '无所谓';

  const validators: Record<string, (value: unknown) => boolean> = {
    coveragePriority: isLevel,
    budgetSensitivity: isLevel,
    liquidityPreference: isLevel,
    certaintyPreference: isLevel,
    cashflowPreference: isLevel,
    riskTolerance: isLevel,
    complexityPreference: isComplexity,
  };

  for (const [key, validate] of Object.entries(validators)) {
    const field = normalizeExtractedField(raw[key], validate);
    if (field) (out as Record<string, unknown>)[key] = field;
  }

  const notes = normalizeStringArray(raw.notes);
  if (notes.length > 0) out.notes = notes;

  return out;
}

function normalizeDecisionConstraints(raw: unknown): Partial<DecisionConstraints> {
  const out: DecisionConstraints = {};
  if (!isRecord(raw)) return out;

  if (raw.paymentMethod === '趸交' || raw.paymentMethod === '期缴') out.paymentMethod = raw.paymentMethod;
  if (typeof raw.paymentTerm === 'string') out.paymentTerm = raw.paymentTerm;
  if (isNumber(raw.startAge)) out.startAge = raw.startAge;
  if (typeof raw.receiveMethod === 'string') out.receiveMethod = raw.receiveMethod;
  if (typeof raw.lockupTolerance === 'string') out.lockupTolerance = raw.lockupTolerance;
  if (raw.liquidityNeed === '低' || raw.liquidityNeed === '中' || raw.liquidityNeed === '高') {
    out.liquidityNeed = raw.liquidityNeed;
  }
  if (typeof raw.budget === 'string') out.budget = raw.budget;
  if (
    isRecord(raw.priorityWeights) &&
    isNumber(raw.priorityWeights.cashFlow) &&
    isNumber(raw.priorityWeights.certainty) &&
    isNumber(raw.priorityWeights.flexibility)
  ) {
    out.priorityWeights = {
      cashFlow: raw.priorityWeights.cashFlow,
      certainty: raw.priorityWeights.certainty,
      flexibility: raw.priorityWeights.flexibility,
    };
  }

  return out;
}

function normalizeSignals(raw: unknown): ExtractedSignal[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtractedSignal[] = [];

  for (const item of raw) {
    if (!isRecord(item)) continue;
    const content = typeof item.content === 'string' ? item.content.trim() : '';
    if (!content) continue;

    const signal: ExtractedSignal = { content };
    if (typeof item.id === 'string') signal.id = item.id;
    if (typeof item.category === 'string') signal.category = item.category;
    // 主体标注：只接受合法枚举；缺省 = 未标注（由 M3 按文本确定性判定），不强行补值
    if (item.subject === 'self' || item.subject === 'family' || item.subject === 'unknown') {
      signal.subject = item.subject;
    }
    if (typeof item.relatedPerson === 'string' && item.relatedPerson.trim().length > 0) {
      signal.relatedPerson = item.relatedPerson.trim();
    }
    if (typeof item.evidence === 'string') signal.evidence = item.evidence;
    if (isConfidence(item.confidence)) signal.confidence = item.confidence;
    if (item.tentative === true) signal.tentative = true;
    out.push(signal);
  }

  return out;
}

function normalizeUncertainties(raw: unknown): Uncertainty[] {
  if (!Array.isArray(raw)) return [];
  const kinds = ['missing', 'ambiguous', 'uncertain', 'multiple_interpretations'];
  const out: Uncertainty[] = [];

  for (const item of raw) {
    if (!isRecord(item)) continue;
    const subject = typeof item.subject === 'string' ? item.subject.trim() : '';
    if (!subject) continue;

    const kind = (kinds as string[]).includes(item.kind as string)
      ? (item.kind as Uncertainty['kind'])
      : 'uncertain';

    const u: Uncertainty = {
      subject,
      kind,
      description: typeof item.description === 'string' ? item.description : '',
    };
    if (typeof item.evidence === 'string') u.evidence = item.evidence;
    if (typeof item.clarificationQuestion === 'string') u.clarificationQuestion = item.clarificationQuestion;
    out.push(u);
  }

  return out;
}

function fieldEvidence(value: unknown): string | undefined {
  if (isRecord(value) && typeof value.evidence === 'string') return value.evidence;
  return undefined;
}

function normalizeOutput(obj: Record<string, unknown>): RequirementExtractionOutput {
  const profile = normalizeProfile(obj.profile);
  const userPreferences = normalizePreferences(obj.userPreferences);
  const decisionConstraints = normalizeDecisionConstraints(obj.decisionConstraints);
  const extractedSignals = normalizeSignals(obj.extractedSignals);
  // 兜底：raw profile 中的未知字段降级为 signal，避免静默丢失
  extractedSignals.push(...collectUnknownProfileSignals(obj.profile));
  const uncertainties = normalizeUncertainties(obj.uncertainties);
  const purchaseGoal = normalizeExtractedField(
    obj.purchaseGoal,
    (v) => (PURCHASE_GOAL_VALUES as readonly string[]).includes(v as string),
  ) as ExtractedField<PurchaseGoal> | undefined;

  // 汇总 evidence（去重），供回溯与调试
  const evidenceSet = new Set<string>();
  for (const e of normalizeStringArray(obj.providedEvidence)) evidenceSet.add(e);
  for (const key of Object.keys(profile)) {
    const e = fieldEvidence((profile as Record<string, unknown>)[key]);
    if (e) evidenceSet.add(e);
  }
  if (purchaseGoal?.evidence) evidenceSet.add(purchaseGoal.evidence);
  for (const key of Object.keys(userPreferences)) {
    const e = fieldEvidence((userPreferences as Record<string, unknown>)[key]);
    if (e) evidenceSet.add(e);
  }
  for (const s of extractedSignals) if (s.evidence) evidenceSet.add(s.evidence);
  for (const u of uncertainties) if (u.evidence) evidenceSet.add(u.evidence);

  return {
    intent: normalizeIntent(obj.intent),
    profile,
    purchaseGoal,
    decisionConstraints,
    userPreferences,
    extractedSignals,
    uncertainties,
    providedEvidence: [...evidenceSet],
    missingCritical: normalizeStringArray(obj.missingCritical),
    clarificationHints: normalizeStringArray(obj.clarificationHints),
  };
}

function emptyOutput(reason: string): RequirementExtractionOutput {
  return {
    intent: null,
    profile: {},
    decisionConstraints: {},
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [{ subject: 'requirement_extraction', kind: 'uncertain', description: reason }],
    providedEvidence: [],
    missingCritical: [],
    clarificationHints: [],
  };
}

// ─────────────────────────────────────────────────────────────
// JSON 解析（防御式：不信任 LLM 一定输出纯净 JSON）
// ─────────────────────────────────────────────────────────────
function extractJsonObject(raw: string): Record<string, unknown> | null {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) return parsed;
  } catch {
    // 继续尝试提取子串
  }

  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (isRecord(parsed)) return parsed;
    } catch {
      // 忽略
    }
  }

  return null;
}

/**
 * 解析并规范化 LLM 返回的 JSON 文本。
 * 永不抛异常：解析失败或字段不合格时返回「空 + uncertainty」。
 */
export function parseExtractionResult(raw: string): RequirementExtractionOutput {
  const obj = extractJsonObject(raw);
  if (!obj) return emptyOutput('LLM 返回内容无法解析为 JSON');
  return normalizeOutput(obj);
}

/**
 * 判定一次提取结果是否「什么都没拿到」。
 *
 * 只有九类内容全为空时才为 true，因此不会把「模型只说了半句话」的合法响应当成失败。
 * `requirement_extraction` 是解析兜底自己塞进去的内部待确认信号，不代表模型给出了内容，
 * 判定时排除，避免把 parseExtractionResult 的兜底结果误认为「有效提取」。
 */
export function isUnusableExtraction(out: RequirementExtractionOutput): boolean {
  const modelUncertainties = out.uncertainties.filter((u) => u.subject !== 'requirement_extraction');
  return (
    out.intent === null &&
    Object.keys(out.profile).length === 0 &&
    (out.purchaseGoal === undefined || out.purchaseGoal === null || out.purchaseGoal.value === null) &&
    Object.keys(out.decisionConstraints).length === 0 &&
    Object.keys(out.userPreferences).length === 0 &&
    out.extractedSignals.length === 0 &&
    modelUncertainties.length === 0 &&
    out.providedEvidence.length === 0 &&
    out.missingCritical.length === 0
  );
}

/**
 * M1 专用严格解析：拿不到有效提取结果时抛 LlmError('parse')。
 *
 * 与 `parseExtractionResult` 的宽松兜底刻意分开：
 * - M1 是「需求识别的唯一来源」，兜底成 emptyOutput 会让前端把一次模型失败
 *   当成正常结果展示成澄清页（8 个空白问题），用户既看不到失败也不会重试；
 * - M2 的自由文本合并有独立的降级路径，需要保留宽松语义，故不改其全局行为。
 */
export function parseRequirementExtraction(raw: string): RequirementExtractionOutput {
  const obj = extractJsonObject(raw);
  if (!obj) {
    throw new LlmError('parse', 'M1 输出无法解析为 JSON 对象');
  }
  const out = normalizeOutput(obj);
  if (isUnusableExtraction(out)) {
    throw new LlmError('parse', 'M1 输出没有任何可用字段');
  }
  return out;
}

/**
 * 把「已经是 StructuredRequirement 形状」的对象按 M1 的归一化规则重新规范化。
 *
 * 用途：需求快照（baseRequirement）复用本模块的字段级归一化，避免为快照另写一套校验。
 * 边界：只做归一化，不做任何业务判断；不返回 clarificationHints（那是 M1 的过程产物，
 * 不属于事实，也不应随快照传播）。
 *
 * 幂等性：对 M1 自身的输出再跑一次，结果与输入一致 —— profile 只保留已知字段
 * （因此 collectUnknownProfileSignals 不会二次生成信号），existingCoverage 的
 * coverageNature 由 (insuranceType, note) 确定性重算，而这两者在输出中已固定。
 */
export function normalizeStructuredRequirement(
  obj: Record<string, unknown>,
): StructuredRequirement {
  const out = normalizeOutput(obj);
  return {
    intent: out.intent,
    profile: out.profile,
    purchaseGoal: out.purchaseGoal,
    decisionConstraints: out.decisionConstraints,
    userPreferences: out.userPreferences,
    extractedSignals: out.extractedSignals,
    uncertainties: out.uncertainties,
    providedEvidence: out.providedEvidence,
    missingCritical: out.missingCritical,
  };
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────
export interface ExtractRequirementOptions {
  /** 本次 HTTP 请求的截止时间（epoch ms）；用于整体预算收敛 */
  deadline?: number;
  /** 调用级观测回调（耗时 / 成败 / token 用量） */
  observer?: LlmCallObserver;
}

export async function extractRequirement(
  userInput: string,
  options: ExtractRequirementOptions = {},
): Promise<RequirementExtractionOutput> {
  const input = (userInput ?? '').trim();
  if (!input) {
    return emptyOutput('用户输入为空');
  }
  // 惰性引入 LLM 传输层：避免纯函数测试加载本模块时解析 `@/` 路径
  const { completeText, LLM_TIMEOUT_MS } = await import('@/lib/llm');
  const raw = await completeText(SYSTEM_PROMPT, input, {
    label: 'm1.extract',
    timeoutMs: LLM_TIMEOUT_MS.extract,
    deadline: options.deadline,
    observer: options.observer,
  });
  // 严格解析：模型没给出可用内容时必须抛错（→ 502 upstream_invalid_output + 可重试），
  // 不能静默兜底成「空需求」让前端展示一个看不出问题的澄清页。
  return applyCoverageGapCheckOverride(parseRequirementExtraction(raw), input);
}
