/**
 * M3 —— Coverage Gap Engine（保障缺口引擎）
 *
 * 职责：基于 M1/M2 已结构化的需求（StructuredRequirement），回答
 * 「用户当前可能在哪些保障领域存在缺口」。
 *
 * 边界（本模块**不做**）：
 * - 不做产品推荐 / 匹配 / 排序 / 价格比较（属于 M4）；
 * - 不做保额 / 金额计算；
 * - 不做「应该买什么 / 买多少」的建议。
 *
 * 分层：
 * - AI 语义理解已在 M1 完成（purchaseGoal / goals / extractedSignals 等）；
 * - 本模块是**纯确定性逻辑**：基于结构化字段判定 gap 的领域与证据充分程度（status）。
 *
 * status 语义：
 * - confirmed：用户明确表达了该领域风险 + 明确表示没有相关保障；
 * - potential：用户明确表达了风险，但保障情况未知，或已有保障但不足以判断充分；
 * - uncertain：风险表达不够明确，仅能弱映射到该领域，证据不足。
 *
 * 不变量（由确定性代码保证）：
 * - 没有风险信号、也没有「用户明确表示本人没有该类保障」→ 不生成 gap（不造缺口）；
 * - 「明确没有某类保障」只负责把该领域纳入分析，单独出现时不会升格为 confirmed；
 * - confirmed 必须有「明确无保障」依据，缺保障信息时不会升格为 confirmed；
 * - 同一领域最多一条 gap（同一风险多次表达合并证据，不重复生成）；
 * - 只有「用户本人」主体的信号参与缺口判断：家庭成员（父母 / 配偶 / 子女…）的
 *   保障情况不会被当作本人风险，但信息本身保留在需求与报告中。
 */

import { GAP_TYPES } from '@/lib/types';
import { resolveSignalSubject } from '@/lib/signal-subject';
import type {
  GapAnalysis,
  GapStatus,
  GapType,
  InsuranceType,
  PurchaseGoal,
  StructuredRequirement,
} from '@/lib/types';

// ─────────────────────────────────────────────────────────────
// 映射常量（确定性）
// ─────────────────────────────────────────────────────────────

/** 险种 → gap 领域（用于把已有保障归类到 gap 领域） */
export const INSURANCE_TYPE_TO_GAP_TYPE: Record<InsuranceType, GapType> = {
  寿险: 'life_family_responsibility',
  重疾险: 'critical_illness',
  医疗险: 'medical',
  意外险: 'accident',
  年金险: 'retirement_long_term',
};

/** gap 领域 → 险种（逆映射，由 INSURANCE_TYPE_TO_GAP_TYPE 推导；五险种与五领域一一对应） */
const GAP_TYPE_TO_INSURANCE_TYPE: Record<GapType, InsuranceType> = (() => {
  const map = {} as Record<GapType, InsuranceType>;
  for (const [type, gap] of Object.entries(INSURANCE_TYPE_TO_GAP_TYPE) as [InsuranceType, GapType][]) {
    map[gap] = type;
  }
  return map;
})();

/** 购买目的 → gap 领域（null 表示不属于 M3 的 5 个核心缺口） */
const PURCHASE_GOAL_TO_GAP_TYPE: Record<PurchaseGoal, GapType | null> = {
  养老现金流: 'retirement_long_term',
  储蓄: null,
  财富传承: null,
  家庭责任: 'life_family_responsibility',
  医疗费用保障: 'medical',
  重疾风险保障: 'critical_illness',
  意外风险保障: 'accident',
};

/** gap 领域中文标签（用于 reason / missingInformation 文案） */
export const GAP_TYPE_LABEL: Record<GapType, string> = {
  medical: '医疗费用',
  critical_illness: '重大疾病',
  accident: '意外伤害',
  life_family_responsibility: '家庭经济责任（身故）',
  retirement_long_term: '养老 / 长期资金',
};

/**
 * 非常薄的 fallback 关键词表：仅用于把 M1 放进自由文本
 * （goals / extractedSignals）的风险关注映射到 gap 领域。
 * 这是兜底，不是主要判断机制——主要信号来自 purchaseGoal 等结构化字段。
 */
const GAP_TYPE_KEYWORDS: Record<GapType, string[]> = {
  medical: ['医疗', '住院', '看病', '手术', '医药', '门诊'],
  critical_illness: ['重疾', '大病', '癌症', '心梗', '脑中风'],
  accident: ['意外', '伤残', '事故'],
  life_family_responsibility: ['身故', '家庭责任', '赡养', '房贷', '顶梁柱', '经济支柱', '子女'],
  retirement_long_term: ['养老', '退休', '晚年', '长期资金'],
};

// ─────────────────────────────────────────────────────────────
// 内部类型
// ─────────────────────────────────────────────────────────────

/** 风险信号强弱：none < tentative < explicit */
type SignalLevel = 'none' | 'tentative' | 'explicit';

const LEVEL_RANK: Record<SignalLevel, number> = { none: 0, tentative: 1, explicit: 2 };

/** 已有保障状态 */
type CoverageState = 'absent' | 'present' | 'unknown';

/** 每个 gap 领域的候选信号（收集阶段） */
interface Candidate {
  level: SignalLevel;
  evidence: string[];
  /**
   * 该领域仅由「用户明确表示本人没有这类保障」（explicitlyMissingCoverage）触发，
   * 且没有任何风险 / 需求表达。
   *
   * 这类候选应当进入保障方向分析（用户确实说了没有），但与「用户表达了风险关注」
   * 是两件事：不能升格为 confirmed，也不能写成「确认存在缺口」。
   */
  missingOnly?: boolean;
}

// ─────────────────────────────────────────────────────────────
// 辅助
// ─────────────────────────────────────────────────────────────

function matchesKeyword(text: string, keywords: string[]): boolean {
  return keywords.some((k) => text.includes(k));
}

/** 家庭责任类关键词的否定前缀：出现在关键词前表示「没有该责任」，不应触发 gap */
const NEGATION_PREFIXES = ['没有', '无', '暂无', '不需要', '无需', '不用', '不打算'];

/** 剔除「否定前缀 + 关键词」组合，避免「无子女 / 没有房贷 / 不需要赡养」被误命中 */
function maskNegatedKeywords(text: string, keywords: string[]): string {
  let t = text;
  for (const keyword of keywords) {
    for (const prefix of NEGATION_PREFIXES) {
      t = t.replace(new RegExp(prefix + keyword, 'g'), '');
    }
  }
  return t;
}

/**
 * 按 gap 领域做关键词匹配。
 * - 退休/养老领域先遮蔽「赡养」语境：避免「赡养老人」中的「养老」子串被误命中为退休缺口；
 *   再遮蔽「否定前缀 + 关键词」：避免「暂时没有养老方面的特殊规划」被当成养老风险；
 * - 家庭责任领域先遮蔽「否定前缀 + 关键词」：避免「无子女 / 没有房贷」被误命中为家庭责任。
 */
function matchesGapKeyword(text: string, gapType: GapType): boolean {
  let t = text;
  if (gapType === 'retirement_long_term') {
    t = maskNegatedKeywords(t.replace(/赡养/g, ''), GAP_TYPE_KEYWORDS[gapType]);
  } else if (gapType === 'life_family_responsibility') {
    t = maskNegatedKeywords(t, GAP_TYPE_KEYWORDS[gapType]);
  }
  return matchesKeyword(t, GAP_TYPE_KEYWORDS[gapType]);
}

function lift(a: SignalLevel, b: SignalLevel): SignalLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

function addEvidence(candidate: Candidate, evidence: string | undefined): void {
  if (evidence && evidence.trim().length > 0 && !candidate.evidence.includes(evidence)) {
    candidate.evidence.push(evidence);
  }
}

// ─────────────────────────────────────────────────────────────
// 信号收集（确定性；语义信号已由 M1 结构化）
// ─────────────────────────────────────────────────────────────

function newCandidates(): Record<GapType, Candidate> {
  const out = {} as Record<GapType, Candidate>;
  for (const t of GAP_TYPES) out[t] = { level: 'none', evidence: [] };
  return out;
}

function collectCandidates(requirement: StructuredRequirement): Record<GapType, Candidate> {
  const candidates = newCandidates();

  // 1) purchaseGoal：M1 直接输出的结构化购买目的（最强信号）
  const pg = requirement.purchaseGoal;
  if (pg && pg.value !== null && pg.value !== undefined) {
    const target = PURCHASE_GOAL_TO_GAP_TYPE[pg.value];
    if (target) {
      candidates[target].level = lift(candidates[target].level, 'explicit');
      addEvidence(candidates[target], pg.evidence);
    }
  }

  // 2) profile.goals：结构化保障目标（自由文本，做薄关键词兜底）
  const goals = requirement.profile.goals;
  if (goals && Array.isArray(goals.value)) {
    for (const goal of goals.value) {
      for (const t of GAP_TYPES) {
        if (matchesGapKeyword(goal, t)) {
          candidates[t].level = lift(candidates[t].level, 'explicit');
          addEvidence(candidates[t], goal);
        }
      }
    }
    addEvidenceFieldToMatched(candidates, goals.evidence);
  }

  // 3) extractedSignals：M1 放不进结构化的开放式风险关注
  //
  // 保障主体边界（P2）：
  // - 家庭成员（父母 / 配偶 / 子女…）的保障与风险不参与用户本人的缺口判断；
  //   信息本身仍保留在 requirement.extractedSignals 与报告的家庭情况中，不删除；
  // - 同一信号同时包含本人与家庭成员时（mixed），只用本人从句做关键词匹配与取证据，
  //   避免出现「reason 说用户关注医疗、evidence 却是父母医保」的自相矛盾；
  // - 文本完全没有第三人称指向（unknown）时按本人语境处理：说话者就是用户本人，
  //   这类表达（如「怕以后住院花钱」）本就是用户自己的风险关注。
  for (const sig of requirement.extractedSignals) {
    const resolved = resolveSignalSubject(sig);
    if (resolved.subject === 'family') continue;

    const text =
      resolved.subject === 'mixed'
        ? (resolved.selfText ?? '')
        : `${sig.content ?? ''} ${sig.category ?? ''}`;
    if (text.trim().length === 0) continue;

    const tentative =
      sig.tentative === true || sig.confidence === 'low' || sig.confidence === 'uncertain';
    const level: SignalLevel = tentative ? 'tentative' : 'explicit';
    const evidence = selfEvidenceOf(sig, resolved);

    for (const t of GAP_TYPES) {
      if (matchesGapKeyword(text, t)) {
        candidates[t].level = lift(candidates[t].level, level);
        addEvidence(candidates[t], evidence);
      }
    }
  }

  // 4) profile.explicitlyMissingCoverage：用户明确表示本人没有某类保障
  //
  // 这是一条「保障状态」事实（不是「风险表达」），因此：
  // - 该领域此前没有任何风险信号时，把它纳入分析（missingOnly），否则用户说了「没有重疾险」
  //   却在报告里完全看不到重疾方向；
  // - 不把 level 抬到 explicit：用户没说这是他的缺口，不能据此升格为 confirmed；
  // - 该领域已有风险信号时，只补证据，状态仍走原有「风险 + 无保障 → confirmed」逻辑。
  // 没提到 ≠ 没有：本分支只读 M1/M2 已确认的明确缺失列表，不做任何文本推断。
  const missingField = requirement.profile.explicitlyMissingCoverage;
  const missingList = missingField?.value;
  if (Array.isArray(missingList)) {
    for (const missingType of missingList) {
      const target = INSURANCE_TYPE_TO_GAP_TYPE[missingType];
      if (!target) continue;
      if (candidates[target].level === 'none') {
        candidates[target].missingOnly = true;
      }
      addEvidence(candidates[target], missingField?.evidence);
    }
  }

  return candidates;
}

/**
 * 取信号的「本人部分」证据原话。
 * mixed 信号若 evidence 也包含家庭成员从句，则只保留本人从句，
 * 防止家庭成员原话被写成本人的风险依据。
 */
function selfEvidenceOf(
  sig: StructuredRequirement['extractedSignals'][number],
  resolved: ReturnType<typeof resolveSignalSubject>,
): string | undefined {
  const raw = sig.evidence;
  if (!raw) return resolved.selfText ?? sig.content;
  if (resolved.subject !== 'mixed') return raw;

  const fromEvidence = resolveSignalSubject({ content: raw });
  if (fromEvidence.subject === 'mixed') return fromEvidence.selfText ?? resolved.selfText ?? undefined;
  if (fromEvidence.subject === 'family') return resolved.selfText ?? undefined;
  return raw;
}

/**
 * 把 goals 字段级 evidence 归属到所有被 goals 命中的领域。
 * 实现上先缓存命中的领域，再补 evidence，避免把整段 evidence 摊到无关领域。
 */
function addEvidenceFieldToMatched(
  candidates: Record<GapType, Candidate>,
  fieldEvidence: string | undefined,
): void {
  if (!fieldEvidence) return;
  // goals 已在上一步被逐个命中；此处仅对已产生信号的领域补字段级证据。
  for (const t of GAP_TYPES) {
    if (candidates[t].level !== 'none') addEvidence(candidates[t], fieldEvidence);
  }
}

// ─────────────────────────────────────────────────────────────
// 已有保障状态（确定性）
// ─────────────────────────────────────────────────────────────

function coverageInfo(
  requirement: StructuredRequirement,
  gapType: GapType,
): { state: CoverageState; evidence?: string } {
  // 1. 明确缺失：该领域对应险种出现在 explicitlyMissingCoverage
  const missingField = requirement.profile.explicitlyMissingCoverage;
  const missingList = missingField?.value;
  if (Array.isArray(missingList)) {
    const missingType = GAP_TYPE_TO_INSURANCE_TYPE[gapType];
    if (missingType && missingList.includes(missingType)) {
      return { state: 'absent', evidence: missingField?.evidence };
    }
  }

  // 2. 已有保障：只有「含该险种的条目」才算 present；其余一律 unknown。
  //
  // 空数组 / null / 缺省都不是「明确没有」——`existingCoverage` 只记录已确认存在的保障，
  // 它没有能力表达「确认没有任何保障」（那是 explicitlyMissingCoverage 的职责）。
  // 因此这里不再把 [] 判为 absent：即使上游没有走归一化，也不会凭空产生 EXPLICITLY_MISSING。
  const field = requirement.profile.existingCoverage;
  const list = field?.value;
  const evidence = field?.evidence;
  if (!Array.isArray(list) || list.length === 0) return { state: 'unknown', evidence }; // 未提及 ≠ 没有
  const present = list.some(
    (item) => item.insuranceType !== null && INSURANCE_TYPE_TO_GAP_TYPE[item.insuranceType] === gapType,
  );
  return { state: present ? 'present' : 'unknown', evidence }; // 有保障但不属于该领域 → 未知
}

// ─────────────────────────────────────────────────────────────
// 判定与文案
// ─────────────────────────────────────────────────────────────

/**
 * 判定 gap 状态。
 * missingOnly：用户只说「没有这类保障」，没有表达风险 / 需求 → 最多到 potential。
 */
function decideStatus(
  level: SignalLevel,
  coverage: CoverageState,
  missingOnly = false,
): GapStatus {
  if (level === 'tentative') return 'uncertain';
  if (missingOnly) return 'potential'; // 明确缺失但无风险表达 → 不升格为 confirmed
  // level === 'explicit'
  if (coverage === 'absent') return 'confirmed';
  return 'potential'; // coverage === 'present' 或 'unknown'
}

function buildReason(
  gapType: GapType,
  status: GapStatus,
  coverage: CoverageState,
  missingOnly = false,
): string {
  const label = GAP_TYPE_LABEL[gapType];
  if (missingOnly) {
    const missingType = GAP_TYPE_TO_INSURANCE_TYPE[gapType];
    return `用户明确表示本人没有${missingType}，但尚未表达该方向的具体保障需求；暂列为潜在方向，是否构成缺口还需进一步确认。`;
  }
  switch (status) {
    case 'confirmed':
      return `用户明确表达了${label}风险关注，且明确表示没有相关保障，因此确认存在该领域缺口。`;
    case 'potential':
      if (coverage === 'unknown') {
        return `用户表达了${label}风险关注，但当前缺少已有保障信息，无法确认缺口，标记为潜在缺口。`;
      }
      return `用户表达了${label}风险关注，已有相关保障但信息不足以判断是否充分，标记为潜在缺口。`;
    case 'uncertain':
      return `用户的风险表达不够明确，仅能弱映射到${label}领域，证据不足，标记为不确定。`;
  }
}

function buildMissing(
  gapType: GapType,
  status: GapStatus,
  coverage: CoverageState,
  missingOnly = false,
): string[] {
  const label = GAP_TYPE_LABEL[gapType];
  if (missingOnly) return [`${label}方向的具体保障需求`];
  switch (status) {
    case 'confirmed':
      return [];
    case 'potential':
      if (coverage === 'unknown') return [`已有保障情况（是否已有${label}相关保障）`];
      return [`已有${label}保障的保额与充分性`];
    case 'uncertain':
      return [`更明确的${label}风险 / 保障需求表达`];
  }
}

function computeOverallUncertainty(gaps: GapAnalysis['gaps']): GapAnalysis['overallUncertainty'] {
  if (gaps.length === 0) return 'high';
  if (gaps.some((g) => g.status === 'uncertain')) return 'high';
  if (gaps.some((g) => g.status === 'potential')) return 'medium';
  return 'low';
}

// ─────────────────────────────────────────────────────────────
// Coverage Audit（coverage_gap_check 专用）
//
// 与普通 gap 检测分离：审计「已有保障覆盖情况」，只做 covered / confirmed / unknown 三态判断，
// 不凭画像主动推断风险、不做充分性/金额判断、不把未知当缺失。
// ─────────────────────────────────────────────────────────────

/** 审计模式 reason：区分「无信息」与「有缺失但无明确风险需求」，绝不表达充分性 / 金额 / 购买建议 */
function buildAuditReason(gapType: GapType, status: GapStatus, coverage: CoverageState): string {
  const label = GAP_TYPE_LABEL[gapType];
  if (status === 'confirmed') {
    return `用户明确表达了${label}风险关注，且明确表示没有相关保障，因此确认该领域存在缺口。`;
  }
  if (coverage === 'absent') {
    return `用户表示没有${label}相关保障，但未明确表达该领域的风险需求，无法确认是否构成缺口。`;
  }
  return `未提供${label}领域的已有保障与风险信息，无法判断是否存在缺口。`;
}

function buildAuditMissing(gapType: GapType, status: GapStatus, coverage: CoverageState): string[] {
  const label = GAP_TYPE_LABEL[gapType];
  if (status === 'confirmed') return [];
  if (coverage === 'absent') return [`更明确的${label}风险 / 保障需求表达`];
  return [`已有${label}保障情况`];
}

/** 审计模式 overallUncertainty：任何 uncertain → high；仅 potential → medium；其余（全 covered / 全 confirmed）→ low */
function computeAuditOverallUncertainty(gaps: GapAnalysis['gaps']): GapAnalysis['overallUncertainty'] {
  if (gaps.some((g) => g.status === 'uncertain')) return 'high';
  if (gaps.some((g) => g.status === 'potential')) return 'medium';
  return 'low';
}

/**
 * Coverage Audit：对 5 个保障领域逐一做「覆盖情况」审计。
 * - present → covered（不产生 gap，也不做充分性判断）；
 * - explicit 风险信号 + absent 覆盖 → confirmed gap（二者缺一不可）；
 * - 其余（无信息 / 有缺失但无明确风险需求）→ uncertain（unknown / unassessed）。
 */
function analyzeCoverageAudit(requirement: StructuredRequirement): GapAnalysis {
  const candidates = collectCandidates(requirement);
  const gaps: GapAnalysis['gaps'] = [];

  for (const t of GAP_TYPES) {
    const coverage = coverageInfo(requirement, t);
    const signal = candidates[t].level;

    if (coverage.state === 'present') continue; // covered：已有该领域保障 → 不产生 gap

    const status: GapStatus =
      signal === 'explicit' && coverage.state === 'absent' ? 'confirmed' : 'uncertain';

    const evidence = [...candidates[t].evidence];
    if (coverage.state !== 'unknown' && coverage.evidence && !evidence.includes(coverage.evidence)) {
      evidence.push(coverage.evidence);
    }

    gaps.push({
      type: t,
      status,
      reason: buildAuditReason(t, status, coverage.state),
      evidence,
      missingInformation: buildAuditMissing(t, status, coverage.state),
    });
  }

  // 不变量：confirmed 必须有 evidence（与既有逻辑一致；缺则降为 potential）
  for (const g of gaps) {
    if (g.status === 'confirmed' && g.evidence.length === 0) {
      g.status = 'potential';
      g.missingInformation = ['已有保障情况（是否已有相关保障）'];
    }
  }

  const notes: string[] = [];
  if (gaps.length === 0) {
    notes.push('已审计的保障领域均有明确已有保障覆盖，未发现确认缺口。');
  }
  if (gaps.some((g) => g.status === 'uncertain')) {
    notes.push('部分领域因缺少已有保障信息或风险表达不够明确，无法判断是否构成缺口。');
  }

  return { gaps, overallUncertainty: computeAuditOverallUncertainty(gaps), notes };
}

// ─────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────

/**
 * 分析结构化需求中的保障缺口（纯函数，确定性）。
 * 输入：M1/M2 合并后的 StructuredRequirement。
 * 输出：GapAnalysis（gaps / overallUncertainty / notes）。
 */
export function analyzeGaps(requirement: StructuredRequirement): GapAnalysis {
  if (requirement.intent?.kind === 'coverage_gap_check') {
    return analyzeCoverageAudit(requirement);
  }

  const candidates = collectCandidates(requirement);

  const gaps: GapAnalysis['gaps'] = [];
  for (const t of GAP_TYPES) {
    const candidate = candidates[t];
    // 有风险信号，或用户明确说过「没有这类保障」→ 进入分析；其余领域不造缺口
    if (candidate.level === 'none' && !candidate.missingOnly) continue;

    const coverage = coverageInfo(requirement, t);
    const status = decideStatus(candidate.level, coverage.state, candidate.missingOnly);
    const evidence = [...candidate.evidence];
    // 把已有保障的原话证据并入（confirmed 需同时含「风险表达」与「无保障声明」）
    if (coverage.state !== 'unknown' && coverage.evidence && !evidence.includes(coverage.evidence)) {
      evidence.push(coverage.evidence);
    }
    gaps.push({
      type: t,
      status,
      reason: buildReason(t, status, coverage.state, candidate.missingOnly),
      evidence,
      missingInformation: buildMissing(t, status, coverage.state, candidate.missingOnly),
    });
  }

  // 兜底：同一领域只保留一条（按 GAP_TYPES 遍历天然不重复，这里显式去重以自证不变量）
  const seen = new Set<GapType>();
  const deduped = gaps.filter((g) => {
    if (seen.has(g.type)) return false;
    seen.add(g.type);
    return true;
  });

  // 不变量：confirmed 必须有 evidence（构造逻辑已保证，此处再防御一次）
  for (const g of deduped) {
    if (g.status === 'confirmed' && g.evidence.length === 0) {
      // 理论不可达；若发生则降级为 potential，避免无证据的 confirmed。
      g.status = 'potential';
      g.missingInformation = ['已有保障情况（是否已有相关保障）'];
    }
  }

  const notes: string[] = [];
  if (deduped.length === 0) {
    notes.push('未识别到明确的保障缺口：缺少足够明确的风险/保障需求表达或已有保障信息。');
  }
  if (deduped.some((g) => g.status === 'potential' || g.status === 'uncertain')) {
    notes.push('部分缺口因缺少已有保障信息或风险表达不够明确而无法确认。');
  }

  return {
    gaps: deduped,
    overallUncertainty: computeOverallUncertainty(deduped),
    notes,
  };
}
