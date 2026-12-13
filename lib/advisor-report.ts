/**
 * M5 —— AdvisorReport 装配层（Deterministic V1）。
 *
 * 只把 M1-M4 已有的结构化结果组装成面向用户的保障分析报告；
 * 不重新判断 gap、不重新匹配产品、不做购买推荐、不编造事实。
 */

import { INSURANCE_TYPE_TO_GAP_TYPE } from '@/lib/gap';
import { isDegradedMatch } from '@/lib/product-matching';
import { isFamilySignal } from '@/lib/signal-subject';
import type {
  AdvisorExistingCoverage,
  AdvisorGap,
  AdvisorReport,
  Candidate,
  ExistingCoverageAnalysis,
  GapAnalysis,
  GapType,
  InsuranceType,
  ProductMatchingResult,
  StructuredRequirement,
} from '@/lib/types';

/** 报告用的缺口中文标签（面向用户，与 gap.ts 的 GAP_TYPE_LABEL 措辞不同） */
const REPORT_GAP_LABEL: Record<GapType, string> = {
  medical: '医疗保障',
  critical_illness: '重大疾病保障',
  accident: '意外保障',
  life_family_responsibility: '身故/家庭责任保障',
  retirement_long_term: '养老/长期保障',
};

/** gap → 相关险种的逆映射（由现有 INSURANCE_TYPE_TO_GAP_TYPE 推导，不让 LLM 决定） */
const GAP_TYPE_TO_INSURANCE_TYPES: Record<GapType, InsuranceType[]> = (() => {
  const map: Record<GapType, InsuranceType[]> = {
    medical: [],
    critical_illness: [],
    accident: [],
    life_family_responsibility: [],
    retirement_long_term: [],
  };
  for (const [insuranceType, gapType] of Object.entries(INSURANCE_TYPE_TO_GAP_TYPE) as [InsuranceType, GapType][]) {
    map[gapType].push(insuranceType);
  }
  return map;
})();

function buildOverview(gaps: GapAnalysis, existingCoverage: ExistingCoverageAnalysis[]): AdvisorReport['overview'] {
  let confirmed = 0;
  let potential = 0;
  let uncertain = 0;
  for (const g of gaps.gaps) {
    if (g.status === 'confirmed') confirmed += 1;
    else if (g.status === 'potential') potential += 1;
    else if (g.status === 'uncertain') uncertain += 1;
  }
  return {
    hasExistingCoverage: existingCoverage.length > 0,
    gapCount: gaps.gaps.length,
    confirmedGapCount: confirmed,
    potentialGapCount: potential,
    uncertainGapCount: uncertain,
    overallUncertainty: gaps.overallUncertainty,
  };
}

function buildExistingCoverage(existingCoverage: ExistingCoverageAnalysis[]): AdvisorExistingCoverage[] {
  return existingCoverage.map((a) => ({
    insuranceType: a.insuranceType,
    note: a.productIdentity.evidence.length > 0 ? a.productIdentity.evidence.join('、') : '',
    matchedNeeds: [...a.matchedNeeds],
  }));
}

function buildGaps(gaps: GapAnalysis): AdvisorGap[] {
  return gaps.gaps.map((g) => ({
    type: g.type,
    label: REPORT_GAP_LABEL[g.type],
    status: g.status,
    reason: g.reason,
    relatedInsuranceTypes: [...GAP_TYPE_TO_INSURANCE_TYPES[g.type]],
  }));
}

/** 合并信息不足项：M1 uncertainties + M3 missingInformation + M3.5 unknownAreas + M4 unknownAreas（去重） */
function buildUnknowns(
  requirement: StructuredRequirement,
  gaps: GapAnalysis,
  existingCoverage: ExistingCoverageAnalysis[],
  matching: ProductMatchingResult,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (s: string | null | undefined) => {
    if (!s) return;
    const t = s.trim();
    if (t.length === 0 || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };

  for (const u of requirement.uncertainties) {
    push(u.subject ? (u.description ? `${u.subject}：${u.description}` : u.subject) : u.description);
  }
  for (const g of gaps.gaps) {
    for (const m of g.missingInformation) push(m);
  }
  for (const a of existingCoverage) {
    for (const u of a.unknownAreas) push(u);
  }
  for (const m of matching.matches) {
    for (const u of m.unknownAreas) push(u);
  }

  return out;
}

/**
 * 该保障缺口方向是否真的有可查看的候选产品。
 *
 * 只读取 M4 / M5 的结果，绝不重新计算匹配、也绝不绕过硬过滤：
 * - 传入 candidates（workflow 实际展示的候选）→ 以它为准，保证「下一步」与页面一致；
 * - 未传入（如单元测试）→ 退化为按 M4 matches 推导（not_matched / uncertain 不算候选）。
 *
 * 「未完成匹配」的排除规则（P0）：语义匹配超时 / 调用失败时，matchedNeeds 必为空，
 * 该产品没有任何匹配结论。此时不能仅凭它的险种把它算作「该方向有可查看的候选」——
 * 否则一个「根本没判断成」的产品会让报告给出「可以去看这款产品」的下一步建议。
 * 正常完成的 uncertain（模型确实给出了不确定判断）不在此列，行为保持不变。
 */
function availableProductNeeds(
  matching: ProductMatchingResult,
  candidates?: Candidate[],
): Set<GapType> {
  const out = new Set<GapType>();
  if (candidates !== undefined) {
    for (const c of candidates) {
      for (const n of c.matchedNeeds) out.add(n);
      // 未完成匹配：不因其险种方向触发「查看产品」
      if (isDegradedMatch(c)) continue;
      // 展示中的产品本身即代表其险种对应的方向，避免 matchedNeeds 为空时文案与页面脱节
      const byType = INSURANCE_TYPE_TO_GAP_TYPE[c.insuranceType];
      if (byType) out.add(byType);
    }
    return out;
  }
  for (const m of matching.matches) {
    if (m.matchStatus === 'not_matched' || m.matchStatus === 'uncertain') continue;
    // 防御：未完成匹配永不产生「查看产品」建议（即使未来出现非 uncertain 的降级形态）
    if (isDegradedMatch(m)) continue;
    for (const n of m.matchedNeeds) out.add(n);
  }
  return out;
}

/**
 * 下一步动作（确定性，面向用户，最多 3 个可执行动作，非购买建议）。
 *
 * 与候选产品强一致（P3）：
 * - 该方向有候选产品 → 提示查看产品的保障责任与免责条款；
 * - 没有候选产品 → 绝不出现「查看产品」字样，改为核对已有保障范围 / 保额 / 免赔额，
 *   或提示补充缺失信息；不通过放宽硬过滤来「造出」候选产品。
 */
function buildNextSteps(
  gaps: GapAnalysis,
  existingCoverage: ExistingCoverageAnalysis[],
  matching: ProductMatchingResult,
  candidates?: Candidate[],
): string[] {
  const steps: string[] = [];
  const seen = new Set<string>();
  const push = (s: string) => {
    if (seen.has(s)) return;
    seen.add(s);
    steps.push(s);
  };

  const available = availableProductNeeds(matching, candidates);
  const mentionedInsuranceTypes = new Set<InsuranceType>();

  for (const g of gaps.gaps) {
    const label = REPORT_GAP_LABEL[g.type];

    if (available.has(g.type)) {
      push(`查看${label}相关产品的保障责任与免责条款`);
      for (const t of GAP_TYPE_TO_INSURANCE_TYPES[g.type]) mentionedInsuranceTypes.add(t);
      continue;
    }

    const existing = existingCoverage.find(
      (a) => a.insuranceType !== null && a.matchedNeeds.includes(g.type),
    );
    if (existing?.insuranceType) {
      mentionedInsuranceTypes.add(existing.insuranceType);
      push(`核对已有${existing.insuranceType}的保障范围、保额与免赔额`);
      continue;
    }

    const missing = g.missingInformation[0];
    push(missing ? `补充${missing}` : `补充${label}的已有保障信息（是否已投保、保额、保障范围）`);
  }

  // 已有商业保障时，提示核对已有保障的保障范围与保额（避免与上面的核对动作重复）
  const commercial = existingCoverage.find(
    (a) => a.coverageNature === 'commercial' && a.insuranceType != null,
  );
  if (commercial?.insuranceType && !mentionedInsuranceTypes.has(commercial.insuranceType)) {
    push(`进一步核对已有${commercial.insuranceType}的保障范围与保额`);
  }

  return steps.slice(0, 3);
}

function buildSummary(overview: AdvisorReport['overview'], existingCoverageCount: number): string {
  const parts: string[] = [];
  if (overview.hasExistingCoverage) parts.push(`目前已识别 ${existingCoverageCount} 项已有保障`);
  else parts.push('目前未识别到明确的已有保障');

  if (overview.gapCount > 0) parts.push(`并发现 ${overview.gapCount} 个值得进一步关注的保障方向`);
  else parts.push('暂未发现值得进一步关注的保障方向');

  return parts.join('，') + '。';
}

/** 保障覆盖审计模式的 summary：只做覆盖审计，不判断保额是否足够、不构成购买建议 */
function buildAuditSummary(overview: AdvisorReport['overview'], existingCoverageCount: number): string {
  const parts: string[] = [];

  if (overview.hasExistingCoverage) {
    parts.push(`本次为保障覆盖审计：已识别 ${existingCoverageCount} 项已有保障`);
  } else {
    parts.push('本次为保障覆盖审计');
  }

  if (overview.confirmedGapCount > 0) {
    parts.push(`发现 ${overview.confirmedGapCount} 项已确认的保障缺口`);
  } else {
    parts.push('目前没有发现可确认的保障缺口');
  }

  if (overview.uncertainGapCount > 0) {
    parts.push(`${overview.uncertainGapCount} 项信息不足，暂无法判断`);
  }

  parts.push('本次结果基于当前已提供的保障与需求信息，不判断保额是否充足，也不构成购买建议');

  return parts.join('，') + '。';
}

/** 家庭成员保障情况（来自 M1 家庭成员信号，仅展示，不参与本人缺口判断） */
function buildFamilyCoverageNotes(requirement: StructuredRequirement): string[] {
  const out: string[] = [];
  for (const sig of requirement.extractedSignals) {
    if (!isFamilySignal(sig)) continue;
    const note = (sig.content || sig.evidence || '').trim();
    if (!note || out.includes(note)) continue;
    out.push(note);
    if (out.length >= 3) break;
  }
  return out;
}

/** M5 装配入口：把 M1-M4 的结构化结果组装成面向用户的 AdvisorReport */
export function buildAdvisorReport(
  requirement: StructuredRequirement,
  gaps: GapAnalysis,
  existingCoverage: ExistingCoverageAnalysis[],
  matching: ProductMatchingResult,
  candidates?: Candidate[],
): AdvisorReport {
  const isCoverageAudit = requirement.intent?.kind === 'coverage_gap_check';
  const overview = buildOverview(gaps, existingCoverage);
  const unknowns = buildUnknowns(requirement, gaps, existingCoverage, matching);
  return {
    isCoverageAudit,
    overview,
    existingCoverage: buildExistingCoverage(existingCoverage),
    gaps: buildGaps(gaps),
    familyCoverageNotes: buildFamilyCoverageNotes(requirement),
    unknowns,
    nextSteps: buildNextSteps(gaps, existingCoverage, matching, candidates),
    summary: isCoverageAudit
      ? buildAuditSummary(overview, existingCoverage.length)
      : buildSummary(overview, existingCoverage.length),
  };
}
