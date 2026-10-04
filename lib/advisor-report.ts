/**
 * M5 —— AdvisorReport 装配层（Deterministic V1）。
 *
 * 只把 M1-M4 已有的结构化结果组装成面向用户的保障分析报告；
 * 不重新判断 gap、不重新匹配产品、不做购买推荐、不编造事实。
 */

import { INSURANCE_TYPE_TO_GAP_TYPE } from '@/lib/gap';
import type {
  AdvisorExistingCoverage,
  AdvisorGap,
  AdvisorReport,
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

/** 下一步动作（确定性，面向用户，最多 3 个可执行动作，非购买建议） */
function buildNextSteps(gaps: GapAnalysis, existingCoverage: ExistingCoverageAnalysis[]): string[] {
  const steps: string[] = [];

  // 1. 每个保障方向对应一个「查看相关产品」动作（最多 2 个）
  for (const g of gaps.gaps.slice(0, 2)) {
    steps.push(`查看${REPORT_GAP_LABEL[g.type]}相关产品`);
  }

  // 2. 已有商业保障时，提示核对已有保障的保障范围与保额
  const commercial = existingCoverage.find(
    (a) => a.coverageNature === 'commercial' && a.insuranceType != null,
  );
  if (commercial && commercial.insuranceType) {
    steps.push(`进一步核对已有${commercial.insuranceType}的保障范围与保额`);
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

/** M5 装配入口：把 M1-M4 的结构化结果组装成面向用户的 AdvisorReport */
export function buildAdvisorReport(
  requirement: StructuredRequirement,
  gaps: GapAnalysis,
  existingCoverage: ExistingCoverageAnalysis[],
  matching: ProductMatchingResult,
): AdvisorReport {
  const isCoverageAudit = requirement.intent?.kind === 'coverage_gap_check';
  const overview = buildOverview(gaps, existingCoverage);
  const unknowns = buildUnknowns(requirement, gaps, existingCoverage, matching);
  return {
    isCoverageAudit,
    overview,
    existingCoverage: buildExistingCoverage(existingCoverage),
    gaps: buildGaps(gaps),
    unknowns,
    nextSteps: buildNextSteps(gaps, existingCoverage),
    summary: isCoverageAudit
      ? buildAuditSummary(overview, existingCoverage.length)
      : buildSummary(overview, existingCoverage.length),
  };
}
