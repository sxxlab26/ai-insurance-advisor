/**
 * M2 —— Clarification（澄清追问）
 *
 * 职责：用尽可能少的追问，降低会实质影响后续 Gap Engine / Product Matching 的关键不确定性。
 * 不是「信息收集门卫」：即使关键字段最终仍为 null，也允许进入 M3。
 *
 * 确定性部分：decideClarification（判缺什么）+ mergeAnswer（合并回答）。
 * LLM 部分：applyAnswer（提取用户回答 → 合并）。
 */

import { INSURANCE_TYPES } from '@/lib/types';
import type {
  ClarificationInputType,
  ClarificationQuestion,
  ExistingCoverage,
  ExtractedField,
  StructuredRequirement,
  UserIntent,
} from '@/lib/types';

/** 澄清轮数上限 */
export const MAX_ROUNDS = 2;
/** 每轮最多问题数（覆盖通用画像 + 职业/城市 + 已有保障公司/保额等核心字段） */
export const MAX_QUESTIONS_PER_ROUND = 12;

/** 关键字段：label + 所在位置 */
const CRITICAL_FIELDS: Record<string, { label: string; source: 'profile' | 'constraint' }> = {
  age: { label: '年龄', source: 'profile' },
  incomeBand: { label: '收入区间', source: 'profile' },
  existingCoverage: { label: '已有保障情况', source: 'profile' },
  annualPremiumBudget: { label: '年度保费预算', source: 'profile' },
  maritalStatus: { label: '婚姻状况', source: 'profile' },
  childrenCount: { label: '未成年子女数量', source: 'profile' },
  hasDependents: { label: '是否有需赡养的老人', source: 'profile' },
  hasDebt: { label: '是否有房贷或大额负债', source: 'profile' },
  startAge: { label: '起领年龄', source: 'constraint' },
  budget: { label: '预算', source: 'constraint' },
  paymentMethod: { label: '缴费方式', source: 'constraint' },
  lockupTolerance: { label: '可接受的资金锁定期', source: 'constraint' },
  liquidityNeed: { label: '流动性需求', source: 'constraint' },
  occupation: { label: '职业', source: 'profile' },
  city: { label: '所在城市', source: 'profile' },
  existingCoverageCompany: { label: '已有保险所属公司', source: 'profile' },
  existingCoverageAmount: { label: '已有保险大致保额', source: 'profile' },
};

/**
 * 各关键字段对应的前端控件元数据（仅供 UI 渲染；不参与 M2 的「问什么 / 何时问」判断）。
 * - single/multi：提供可靠选项（来自类型枚举或明确的需求区间）。
 * - boolean：是/否，无需选项。
 * - text：没有可靠枚举的字段，不强造选项。
 */
const CLARIFICATION_FIELD_META: Record<string, { inputType: ClarificationInputType; options?: string[] }> = {
  // 单选：有可靠枚举或明确区间
  incomeBand: {
    inputType: 'single',
    options: ['5万元以下', '5–10万元', '10–20万元', '20–30万元', '30–50万元', '50–100万元', '100万元以上', '暂不方便提供'],
  },
  annualPremiumBudget: {
    inputType: 'single',
    options: ['5000元以下', '5000–1万元', '1–2万元', '2–5万元', '5–10万元', '10万元以上', '暂不方便提供'],
  },
  maritalStatus: { inputType: 'single', options: ['未婚', '已婚', '离异', '丧偶'] },
  childrenCount: { inputType: 'single', options: ['0', '1', '2', '3个及以上'] },
  paymentMethod: { inputType: 'single', options: ['趸交', '期缴'] },
  liquidityNeed: { inputType: 'single', options: ['低', '中', '高'] },
  // 多选：已有保障（合法选项来自 INSURANCE_TYPES，不新增险种）
  existingCoverage: { inputType: 'multi', options: [...INSURANCE_TYPES] },
  // 是/否
  hasDebt: { inputType: 'boolean' },
  hasDependents: { inputType: 'boolean' },
  // 没有可靠枚举 → 自由输入
  age: { inputType: 'text' },
  startAge: { inputType: 'text' },
  budget: { inputType: 'text' },
  lockupTolerance: { inputType: 'text' },
  occupation: {
    inputType: 'single_other',
    options: ['产品经理', '程序员', '金融从业者', '教师', '医护人员', '公务员/事业单位', '个体经营/自由职业'],
  },
  city: { inputType: 'single_other', options: ['北京', '上海', '广州', '深圳', '杭州', '成都'] },
  existingCoverageCompany: {
    inputType: 'single_other',
    options: ['平安', '众安', '太平洋', '中国人保', '泰康', '不清楚'],
  },
  existingCoverageAmount: {
    inputType: 'single_other',
    options: ['50万以下', '50–100万', '100–200万', '200万以上', '不清楚'],
  },
};

/** 返回某字段的控件元数据；未登记字段默认 text（安全兜底，不猜测） */
function clarificationFieldMeta(field: string): { inputType: ClarificationInputType; options?: string[] } {
  return CLARIFICATION_FIELD_META[field] ?? { inputType: 'text' };
}

const GENERAL_FIELDS = [
  'age',
  'incomeBand',
  'existingCoverage',
  'annualPremiumBudget',
  'maritalStatus',
  'childrenCount',
  'hasDependents',
  'hasDebt',
  'occupation',
  'city',
  'existingCoverageCompany',
  'existingCoverageAmount',
];
const ANNUITY_FIELDS = [
  'age',
  'incomeBand',
  'existingCoverage',
  'annualPremiumBudget',
  'startAge',
  'budget',
  'paymentMethod',
  'lockupTolerance',
  'liquidityNeed',
];
const BASE_FIELDS = [
  'age',
  'incomeBand',
  'existingCoverage',
  'annualPremiumBudget',
  'occupation',
  'city',
  'existingCoverageCompany',
  'existingCoverageAmount',
];

/**
 * 保障覆盖审计（coverage_gap_check）的追问优先级：
 * existingCoverage 是审计的核心判别字段（决定每个领域是「有 / 没有 / 未知」），必须优先问；
 * 其余字段沿用通用顺序，不做新的审计专用状态机。
 */
const COVERAGE_AUDIT_FIELDS = [
  'existingCoverage',
  'age',
  'incomeBand',
  'annualPremiumBudget',
  'maritalStatus',
  'childrenCount',
  'hasDependents',
  'hasDebt',
  'occupation',
  'city',
  'existingCoverageCompany',
  'existingCoverageAmount',
];

function criticalFields(intent: UserIntent | null): string[] {
  if (!intent) return GENERAL_FIELDS;
  if (intent.kind === 'general_planning') return GENERAL_FIELDS;
  if (intent.kind === 'coverage_gap_check') return COVERAGE_AUDIT_FIELDS;
  if (intent.kind === 'insurance_type_selection') {
    return intent.insuranceType === '年金险' ? ANNUITY_FIELDS : BASE_FIELDS;
  }
  if (intent.kind === 'product_comparison') return ['budget'];
  return BASE_FIELDS;
}

type FieldState = 'provided' | 'missing' | 'uncertain';

/** 可被 M2 追问「公司 / 保额」的商业（非社保）已有保障条目 */
function detailableCoverage(requirement: StructuredRequirement): ExistingCoverage[] {
  const list = requirement.profile.existingCoverage?.value;
  if (!Array.isArray(list)) return [];
  return list.filter((e) => e.coverageNature !== 'social_security' && e.insuranceType != null);
}

function fieldState(requirement: StructuredRequirement, field: string): FieldState {
  // 已有保障的「公司 / 保额」是附属信息：只有存在可追问的商业已有保障时才问，
  // 且已提供（或只有社保 / 无商业保障）时不再问。
  if (field === 'existingCoverageCompany' || field === 'existingCoverageAmount') {
    const detailable = detailableCoverage(requirement);
    if (detailable.length === 0) return 'provided';
    const satisfied =
      field === 'existingCoverageCompany'
        ? detailable.some((e) => e.company)
        : detailable.some((e) => e.coverageAmount);
    return satisfied ? 'provided' : 'missing';
  }

  const def = CRITICAL_FIELDS[field];
  if (!def) return 'provided';
  if (def.source === 'profile') {
    const f = (requirement.profile as Record<string, ExtractedField<unknown> | undefined>)[field];
    if (!f || f.value === null || f.value === undefined) return 'missing';
    if (f.confidence === 'uncertain' || f.confidence === 'low') return 'uncertain';
    return 'provided';
  }
  const v = (requirement.decisionConstraints as Record<string, unknown>)[field];
  return v === undefined ? 'missing' : 'provided';
}

/**
 * 判定当前需要澄清的关键字段（确定性）。
 * 最多返回 maxQuestions 条；alreadyAsked 中的字段不重复问。
 */
export function decideClarification(
  requirement: StructuredRequirement,
  alreadyAsked: string[] = [],
  maxQuestions: number = MAX_QUESTIONS_PER_ROUND,
): ClarificationQuestion[] {
  const asked = new Set(alreadyAsked);
  const questions: ClarificationQuestion[] = [];

  for (const field of criticalFields(requirement.intent)) {
    if (questions.length >= maxQuestions) break;
    if (asked.has(field)) continue;

    const state = fieldState(requirement, field);
    const label = CRITICAL_FIELDS[field]?.label ?? field;
    if (state === 'missing') {
      questions.push({ field, question: `请提供您的${label}。`, kind: 'missing', ...clarificationFieldMeta(field) });
    } else if (state === 'uncertain') {
      questions.push({ field, question: `您之前提到的${label}信息不确定，能否确认一下？`, kind: 'confirm', ...clarificationFieldMeta(field) });
    }
  }

  return questions;
}

/**
 * 把 M2 采集到的「已有保险所属公司 / 大致保额」回填进第一条商业已有保障条目。
 * 不回填到社保条目、不改变 coverageNature、不新增条目；无商业保障或未提供时原样返回。
 */
function enrichExistingCoverage(
  coverage: ExtractedField<ExistingCoverage[]> | undefined,
  company: ExtractedField<string | undefined> | undefined,
  amount: ExtractedField<string | undefined> | undefined,
): ExtractedField<ExistingCoverage[]> | undefined {
  const list = coverage?.value;
  if (!Array.isArray(list) || list.length === 0) return coverage;

  const companyRaw = company?.value;
  const amountRaw = amount?.value;
  const companyValue = typeof companyRaw === 'string' && companyRaw.trim() ? companyRaw.trim() : null;
  const amountValue = typeof amountRaw === 'string' && amountRaw.trim() ? amountRaw.trim() : null;
  if (!companyValue && !amountValue) return coverage;

  const idx = list.findIndex((e) => e.coverageNature !== 'social_security' && e.insuranceType != null);
  if (idx < 0) return coverage;

  const target = list[idx];
  const updated: ExistingCoverage = { ...target };
  let changed = false;
  if (companyValue && !target.company) {
    updated.company = companyValue;
    changed = true;
  }
  if (amountValue && !target.coverageAmount) {
    updated.coverageAmount = amountValue;
    changed = true;
  }
  if (!changed) return coverage;

  const newList = [...list];
  newList[idx] = updated;
  return { ...coverage, value: newList };
}

/**
 * 合并用户澄清回答（确定性、纯函数）。
 * 只更新本次明确提供的信息；不确定信息不升级为确定事实；未提供的字段保留原值。
 */
export function mergeAnswer(
  requirement: StructuredRequirement,
  answer: StructuredRequirement,
): StructuredRequirement {
  const next: StructuredRequirement = {
    intent: answer.intent ?? requirement.intent,
    profile: { ...requirement.profile },
    // 默认保留原 purchaseGoal，避免澄清回答未提及时丢失（仅当 answer 明确给出新值时才覆盖）
    purchaseGoal: requirement.purchaseGoal,
    decisionConstraints: { ...requirement.decisionConstraints },
    userPreferences: { ...requirement.userPreferences },
    extractedSignals: [...requirement.extractedSignals],
    uncertainties: [...requirement.uncertainties],
    providedEvidence: [...requirement.providedEvidence],
    missingCritical: [...requirement.missingCritical],
  };

  // profile：仅覆盖本次明确提供（value 非 null）的字段
  for (const [key, field] of Object.entries(answer.profile)) {
    const f = field as ExtractedField<unknown>;
    if (f && f.value !== null && f.value !== undefined) {
      // existingCoverage 是「已有保障」事实：澄清回答未提及（空数组）时保留 M1 已提取的原值，
      // 仅当用户明确补充了新的已有保障（非空数组）时才覆盖，避免把「有保障」误清空成「没有保障」。
      if (key === 'existingCoverage' && Array.isArray(f.value) && f.value.length === 0) {
        continue;
      }
      (next.profile as Record<string, unknown>)[key] = f;
    }
  }

  // purchaseGoal：仅当本次明确给出
  if (answer.purchaseGoal && answer.purchaseGoal.value !== null) {
    next.purchaseGoal = answer.purchaseGoal;
  }

  // decisionConstraints：仅覆盖本次明确给出的字段
  for (const [key, value] of Object.entries(answer.decisionConstraints)) {
    if (value !== undefined) {
      (next.decisionConstraints as Record<string, unknown>)[key] = value;
    }
  }

  // userPreferences：仅覆盖本次明确给出的字段；notes 追加
  for (const [key, value] of Object.entries(answer.userPreferences)) {
    if (key === 'notes') continue;
    const f = value as ExtractedField<unknown>;
    if (f && f.value !== null && f.value !== undefined) {
      (next.userPreferences as Record<string, unknown>)[key] = f;
    }
  }
  if (answer.userPreferences.notes && answer.userPreferences.notes.length > 0) {
    next.userPreferences.notes = [
      ...(next.userPreferences.notes ?? []),
      ...answer.userPreferences.notes,
    ];
  }

  // signals / uncertainties 追加
  next.extractedSignals.push(...answer.extractedSignals);
  next.uncertainties.push(...answer.uncertainties);

  // evidence 去重合并
  const evidenceSet = new Set(next.providedEvidence);
  for (const e of answer.providedEvidence) evidenceSet.add(e);
  next.providedEvidence = [...evidenceSet];

  // 把 M2 采集到的「已有保险所属公司 / 大致保额」回填进已有保障条目
  next.profile.existingCoverage = enrichExistingCoverage(
    next.profile.existingCoverage,
    next.profile.existingCoverageCompany,
    next.profile.existingCoverageAmount,
  );

  return next;
}

/** 结构化澄清答案的确定性解析结果 */
export interface StructuredAnswerParse {
  /** 确定性写回的结构化字段（无命中则为 null） */
  patch: StructuredRequirement | null;
  /** 剔除结构化选项后的剩余文本（供 text 类型与自由补充继续走 LLM） */
  residualText: string;
}

/** 单选：从 options 中找第一个在文本中出现的选项（最长优先，避免子串歧义） */
function matchSingleOption(options: string[], text: string): string | null {
  const sorted = [...options].sort((a, b) => b.length - a.length);
  for (const o of sorted) {
    if (text.includes(o)) return o;
  }
  return null;
}

/** 从文本中移除首个匹配子串 */
function removeOnce(text: string, substr: string): string {
  const idx = text.indexOf(substr);
  if (idx === -1) return text;
  return text.slice(0, idx) + text.slice(idx + substr.length);
}

/** 把选中的选项值转换成 canonical 字段值（按字段做类型还原） */
function toCanonicalValue(field: string, raw: string | string[] | boolean): unknown {
  if (field === 'existingCoverage') {
    const types = (Array.isArray(raw) ? raw : [raw]) as string[];
    // UI 多选列出的是商业险种（寿险/重疾/医疗/意外/年金），用户主动选择 → commercial
    return types.map((t) => ({ insuranceType: t, coverageAmount: null, coverageNature: 'commercial' as const }));
  }
  if (field === 'childrenCount') {
    const s = Array.isArray(raw) ? String(raw[0]) : String(raw);
    const digits = s.match(/\d+/);
    return digits ? Number.parseInt(digits[0], 10) : 0;
  }
  // incomeBand / annualPremiumBudget / maritalStatus / hasDebt / hasDependents /
  // paymentMethod / liquidityNeed：字符串或布尔原样写回
  return raw;
}

/** 把单个结构化回答写入 canonical 字段（profile 用 ExtractedField，constraint 用纯值） */
function writeStructuredValue(
  field: string,
  raw: string | string[] | boolean,
  profile: Record<string, ExtractedField<unknown>>,
  decisionConstraints: Record<string, unknown>,
): void {
  const def = CRITICAL_FIELDS[field];
  if (!def) return; // 未知字段不写回（防御，避免引入非标准字段）
  const value = toCanonicalValue(field, raw);
  if (def.source === 'profile') {
    profile[field] = { value, source: 'user_confirmed', confidence: 'high' };
  } else {
    decisionConstraints[field] = value;
  }
}

/** 从文本中提取「label：value」形式的 value（供 single_other 的「其他」自由输入确定性写回） */
function captureLabeledValue(label: string, text: string): { value: string; consumed: string } | null {
  const re = new RegExp(`${label}[:：]\\s*([^；;，,]+)`);
  const m = text.match(re);
  if (!m) return null;
  const value = m[1].trim();
  if (!value) return null;
  return { value, consumed: m[0] };
}

/**
 * 结构化澄清答案的确定性写回。
 *
 * 对 single / single_other / multi / boolean 的澄清问题，直接从 answerText 匹配已知 options
 * （或 boolean 是/否），写回 canonical 字段（incomeBand → profile.incomeBand 等），不再让 LLM 猜字段。
 * single_other 在未命中具体选项时，按「label：value」捕获「其他」的自由输入。
 * text 类型不做处理，保留在 residualText 中继续走 LLM。
 */
export function applyStructuredAnswers(
  questions: ClarificationQuestion[],
  answerText: string,
): StructuredAnswerParse {
  let residual = answerText;
  const profile: Record<string, ExtractedField<unknown>> = {};
  const decisionConstraints: Record<string, unknown> = {};
  let wrote = false;

  for (const q of questions) {
    if (q.inputType === 'single' && q.options && q.options.length > 0) {
      const option = matchSingleOption(q.options, residual);
      if (option !== null) {
        residual = removeOnce(residual, option);
        writeStructuredValue(q.field, option, profile, decisionConstraints);
        wrote = true;
      }
    } else if (q.inputType === 'single_other' && q.options && q.options.length > 0) {
      // 先匹配具体选项（排除「不清楚」）；未命中则按「label：value」捕获「其他」的自由输入。
      const concreteOptions = q.options.filter((o) => o !== '不清楚');
      const option = matchSingleOption(concreteOptions, residual);
      if (option !== null) {
        residual = removeOnce(residual, option);
        writeStructuredValue(q.field, option, profile, decisionConstraints);
        wrote = true;
      } else {
        const label = CRITICAL_FIELDS[q.field]?.label;
        if (label) {
          const captured = captureLabeledValue(label, residual);
          if (captured && captured.value !== '不清楚' && captured.value !== '其他') {
            residual = residual.replace(captured.consumed, '');
            writeStructuredValue(q.field, captured.value, profile, decisionConstraints);
            wrote = true;
          }
        }
      }
    } else if (q.inputType === 'multi' && q.options && q.options.length > 0) {
      const selected = q.options
        .filter((o) => residual.includes(o))
        .sort((a, b) => residual.indexOf(a) - residual.indexOf(b));
      if (selected.length > 0) {
        for (const o of selected) residual = removeOnce(residual, o);
        writeStructuredValue(q.field, selected, profile, decisionConstraints);
        wrote = true;
      }
    } else if (q.inputType === 'boolean') {
      const m = residual.match(/(?:：|:)\s*(是|否)/);
      if (m) {
        residual = residual.replace(m[0], '');
        writeStructuredValue(q.field, m[1] === '是', profile, decisionConstraints);
        wrote = true;
      }
    }
    // text：不处理，保留在 residual 中走 LLM
  }

  if (!wrote) return { patch: null, residualText: answerText };

  const patch: StructuredRequirement = {
    intent: null,
    profile: profile as unknown as StructuredRequirement['profile'],
    decisionConstraints: decisionConstraints as unknown as StructuredRequirement['decisionConstraints'],
    userPreferences: {},
    extractedSignals: [],
    uncertainties: [],
    providedEvidence: [],
    missingCritical: [],
  };
  return { patch, residualText: residual };
}

/** 澄清阶段的 system prompt */
const CLARIFICATION_SYSTEM_PROMPT = `你是「AI 保险需求分析与产品决策支持工具」的澄清阶段，正在解析用户对澄清问题的回答。

## 硬性规则
1. 只输出一个 JSON 对象，无解释、无 Markdown 代码块。
2. source 一律用 "user_confirmed"。
3. 用户说「不知道 / 不想说 / 无所谓」→ 对应字段 value: null，并放入 uncertainties（kind: "missing" 或 "uncertain"）。
4. 用户用「大概 / 可能 / 以后 / 左右」等不确定表达 → 放入 extractedSignals（tentative: true）与 uncertainties，**不要**写成确定字段。
5. 用户只是确认（"对 / 是的"）→ 不要重复提取已确认字段，除非给出新值或纠正。
6. 用户纠正 / 补充新值 → 正常提取该字段（value + evidence 原话）。
7. 严禁输出 gap / severity / priority / matchScore / 推荐。
8. 输出 JSON 结构与需求提取阶段相同（intent / profile / purchaseGoal / decisionConstraints / userPreferences / extractedSignals / uncertainties / providedEvidence / missingCritical）。
9. 用户补充已有保障时写入 profile.existingCoverage（每类一条）：社保/医保/补充医疗 → insuranceType 用 "医疗险" + note 保留来源；无法判断险种（如「团险」）→ insuranceType 用 null + note；未说保额 → coverageAmount 用 null；不编造承保公司/产品名/条款。`;

/** 把用户对澄清问题的回答合并回需求（结构化确定性写回 + text 走 LLM + 确定性合并） */
export async function applyAnswer(
  requirement: StructuredRequirement,
  answerText: string,
): Promise<StructuredRequirement> {
  const input = (answerText ?? '').trim();
  if (!input) return requirement;

  // 结构化字段由 M2 的 questions 确定性写回，避免 LLM 猜字段；text 与自由补充继续走 LLM
  const questions = decideClarification(requirement);
  const { patch, residualText } = applyStructuredAnswers(questions, input);

  const llmInput = residualText.trim();
  let result = requirement;
  if (llmInput) {
    // 惰性引入：避免纯函数测试加载本模块时解析 `@/` 路径
    const { completeText } = await import('@/lib/llm');
    const { parseExtractionResult } = await import('@/lib/extraction');

    const raw = await completeText(CLARIFICATION_SYSTEM_PROMPT, llmInput);
    const extracted = parseExtractionResult(raw);
    result = mergeAnswer(requirement, extracted);
  }

  // 结构化写回后置：覆盖 LLM 对同一字段的猜测，保证 canonical 字段以确定性结果为准
  return patch ? mergeAnswer(result, patch) : result;
}
