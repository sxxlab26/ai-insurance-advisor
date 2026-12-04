/**
 * existingCoverage 增量合并 —— P4-S2
 *
 * 背景（P4）：`mergeAnswer` 此前把 `profile.existingCoverage` 当普通字段做「整表替换」。
 * 用户在澄清轮只补充「公司补充医疗的承保公司是 A 公司」时，M1/M2 输出的数组往往只含
 * 这一次提到的条目，替换后「社保」「公司基本医疗」等既有记录就丢失了 → M3 误判缺口、
 * M3.5/M4 基于残缺事实做判断。
 *
 * 本模块只解决一件事：把一次回答里的保障条目**并入**已有列表，而不是替换列表。
 * 明确不做：撤销墓碑、三级身份匹配、五级主体判定、多轮事实管理。
 *
 * 两条保守原则：
 *   1) 宁可不合并，不要误合并 —— 无法确定是否同一条时，保留为独立记录（不覆盖任何既有事实）；
 *   2) 普通补充只填空字段，只有用户明确更正时才允许改写已确认字段，且只改被提到的字段。
 */

import type { ExistingCoverage } from '@/lib/types';

/** 合并模式：普通补充 / 明确更正 */
export type CoverageMergeMode = 'supplement' | 'correction';

// ─────────────────────────────────────────────────────────────
// 明确更正判定（确定性，仅用于选择合并模式；不做通用意图分类）
// ─────────────────────────────────────────────────────────────

/**
 * 更正表达的模式。
 * 只收录「用户明确否定先前说法 / 要求改写」的说法；
 * 「大概 / 应该是 / 可能」属于不确定表达，**不**视为更正（避免把猜测当更正覆盖事实）。
 */
const CORRECTION_PATTERNS: RegExp[] = [
  /** 说错 / 记错 / 填错 / 搞错 / 看错 */
  /(?:说|记|填|弄|搞|看|算)错/,
  /** 更正 / 纠正 / 修正 */
  /(?:更正|纠正|修正)/,
  /** 不是 A，而是 B / 不是 A，是 B */
  /不是.{0,12}(?:而是|是)/,
  /** 改成 / 改为 / 换成 / 换为 */
  /(?:改|换)(?:成|为)/,
  /** 之前 / 刚才 / 前面 … 不对 / 有误 / 不准确 */
  /(?:之前|刚才|前面|上一条).{0,12}(?:不对|有误|不准确|错了)/,
  /** 收回刚才说的 */
  /收回(?:刚才|之前)?(?:说的|的话)?/,
  /** 重新说一下 / 重新填 */
  /重新(?:说|填|报|确认)一下/,
];

/**
 * 判断一段用户原话是否表达了「明确更正」。
 * 命中即按更正模式合并（允许改写被提到字段）；未命中一律按普通补充（只填空字段）。
 */
export function detectCorrectionUtterance(text: string | undefined | null): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  return CORRECTION_PATTERNS.some((re) => re.test(t));
}

// ─────────────────────────────────────────────────────────────
// 身份匹配（单层保守匹配，不做三级体系）
// ─────────────────────────────────────────────────────────────

/** 比较用的归一化：去掉空白与常见标点，只保留语义字符 */
function normalizeText(text: string | undefined): string {
  return (text ?? '')
    .replace(/\s+/g, '')
    .replace(/[，,。.、；;：:（）()【】「」“”"']/g, '');
}

function isEmptyText(value: string | null | undefined): boolean {
  return value === undefined || value === null || value.trim() === '';
}

/** 保障性质冲突：双方都明确且不同（social_security vs commercial）→ 必然不是同一条 */
function natureConflicts(a: ExistingCoverage, b: ExistingCoverage): boolean {
  return (
    a.coverageNature !== b.coverageNature && a.coverageNature !== 'unknown' && b.coverageNature !== 'unknown'
  );
}

/** 险种冲突：双方都明确且不同 → 必然不是同一条 */
function typeConflicts(a: ExistingCoverage, b: ExistingCoverage): boolean {
  return a.insuranceType !== null && b.insuranceType !== null && a.insuranceType !== b.insuranceType;
}

/** 匹配层级：数值越大越可信；同一层级出现多个候选视为「无法确认」 */
const MATCH_PRODUCT_NAME = 4;
const MATCH_NOTE = 3;
const MATCH_TYPE_AND_NATURE = 2;

/**
 * 计算「已有记录」与「新记录」的匹配层级；null = 不匹配。
 *
 * 设计取向：只用产品名、note（来源说明）、险种 + 性质这三类现有字段，
 * 不引入相似度 / 模糊评分 —— 分数越细，误合并越难解释。
 */
function matchLevel(target: ExistingCoverage, incoming: ExistingCoverage): number | null {
  const targetName = normalizeText(target.productName);
  const incomingName = normalizeText(incoming.productName);
  // 产品名一致：最强身份证据（同一款产品即同一条记录）
  if (targetName && incomingName && targetName === incomingName) return MATCH_PRODUCT_NAME;

  // 产品名都给了但不同 → 明确的两条不同产品，不再往下猜
  if (targetName && incomingName && targetName !== incomingName) return null;

  const targetNote = normalizeText(target.note);
  const incomingNote = normalizeText(incoming.note);
  if (targetNote && incomingNote && !natureConflicts(target, incoming) && !typeConflicts(target, incoming)) {
    if (targetNote === incomingNote) return MATCH_NOTE;
    // 一方是另一方的子串（「公司补充医疗」/「公司补充医疗保险」）才算同一来源；
    // 要求较短一方至少 4 个字符，避免「社保」「团险」这类短词吞掉更长的不同来源。
    const shorter = targetNote.length <= incomingNote.length ? targetNote : incomingNote;
    const longer = shorter === targetNote ? incomingNote : targetNote;
    if (shorter.length >= 4 && longer.includes(shorter)) return MATCH_NOTE;
  }

  // 没有可用的名称信息：只有「险种 + 性质」都明确且一致时才可能是同一条
  if (
    target.insuranceType !== null &&
    target.insuranceType === incoming.insuranceType &&
    target.coverageNature !== 'unknown' &&
    target.coverageNature === incoming.coverageNature
  ) {
    return MATCH_TYPE_AND_NATURE;
  }

  return null;
}

/**
 * 在已有列表中定位与新记录对应的下标。
 * 最高层级唯一命中才返回下标；命中多个（无法确认是谁）→ null（交由调用方追加为独立记录）。
 */
function findMatchIndex(list: ExistingCoverage[], incoming: ExistingCoverage): number | null {
  let best: number | null = null;
  let bestLevel = 0;
  let tie = false;

  for (let i = 0; i < list.length; i += 1) {
    const level = matchLevel(list[i], incoming);
    if (level === null) continue;
    if (level > bestLevel) {
      best = i;
      bestLevel = level;
      tie = false;
    } else if (level === bestLevel) {
      tie = true;
    }
  }

  return tie ? null : best;
}

// ─────────────────────────────────────────────────────────────
// 记录级合并
// ─────────────────────────────────────────────────────────────

/**
 * 把新信息合并进一条已有记录。
 * - supplement：只填空字段，绝不改写已确认值；
 * - correction：改写本次被提到的字段，未提到的字段原样保留（不清空、不整条替换）。
 * 返回新对象，不修改入参。
 */
function mergeRecord(
  target: ExistingCoverage,
  incoming: ExistingCoverage,
  mode: CoverageMergeMode,
): ExistingCoverage {
  const next: ExistingCoverage = { ...target };

  const writeCompany = !isEmptyText(incoming.company);
  const writeAmount = !isEmptyText(incoming.coverageAmount);
  const writeProductName = !isEmptyText(incoming.productName);
  const writeProductVersion = !isEmptyText(incoming.productVersion);
  const writeNote = !isEmptyText(incoming.note);

  if (mode === 'correction') {
    // 更正：允许改写被提到的字段
    if (writeAmount) next.coverageAmount = incoming.coverageAmount;
    if (writeCompany) next.company = incoming.company!.trim();
    if (writeProductName) next.productName = incoming.productName!.trim();
    if (writeProductVersion) next.productVersion = incoming.productVersion!.trim();
    if (writeNote) {
      // note 只是来源说明：若两者本就是同一说法的长短写法（「公司补充医疗」/「公司补充医疗保险」），
      // 保留原有更完整的表述，不让一次保额更正把标签改糙。
      const targetNote = normalizeText(next.note);
      const incomingNote = normalizeText(incoming.note);
      const cosmetic = !!targetNote && !!incomingNote && (targetNote.includes(incomingNote) || incomingNote.includes(targetNote));
      if (!cosmetic) next.note = incoming.note;
    }
    // 险种 / 性质：只在双方都明确时按新值改写（匹配层已保证不冲突，除非产品名同一）
    if (incoming.insuranceType !== null) next.insuranceType = incoming.insuranceType;
    if (incoming.coverageNature !== 'unknown') next.coverageNature = incoming.coverageNature;
    return next;
  }

  // 补充：只在原字段为空时补齐（用户此前确认过的值一律不动）
  if (isEmptyText(next.coverageAmount) && writeAmount) next.coverageAmount = incoming.coverageAmount;
  if (isEmptyText(next.company) && writeCompany) next.company = incoming.company!.trim();
  if (isEmptyText(next.productName) && writeProductName) next.productName = incoming.productName!.trim();
  if (isEmptyText(next.productVersion) && writeProductVersion) {
    next.productVersion = incoming.productVersion!.trim();
  }
  if (isEmptyText(next.note) && writeNote) next.note = incoming.note;
  // 险种 / 性质原本未知 → 用新信息补全（这是补事实，不是覆盖）
  if (next.insuranceType === null && incoming.insuranceType !== null) {
    next.insuranceType = incoming.insuranceType;
    if (next.coverageNature === 'unknown' && incoming.coverageNature !== 'unknown') {
      next.coverageNature = incoming.coverageNature;
    }
  }

  return next;
}

/**
 * 是否「只有险种级信息」：除 insuranceType / coverageNature 外没有任何识别字段。
 *
 * 这类记录的唯一来源是 M2 澄清控件（multi 勾选险种）——它只表达「我有这个险种」，
 * 不携带「是哪一份 / 谁的」信息。ExistingCoverage 结构里没有被保险人字段
 * （家庭成员保障按 M1 规则只进 extractedSignals），所以它不可能代表某个特定对象的独立保障。
 */
function isTypeOnlyCoverage(item: ExistingCoverage): boolean {
  return (
    item.insuranceType !== null &&
    item.coverageNature !== 'unknown' &&
    isEmptyText(item.note) &&
    isEmptyText(item.productName) &&
    isEmptyText(item.productVersion) &&
    isEmptyText(item.company) &&
    isEmptyText(item.coverageAmount)
  );
}

/**
 * 增量合并已有保障列表（纯函数，不修改入参）。
 *
 * - 能确认是同一条 → 合并字段（按 mode 决定是否允许改写）；
 * - 无法确认 / 明确不是同一条 → 追加为独立记录，既有记录一条都不删。
 *
 * 一个例外（P4-S2 F1 修复）：只含险种级信息的记录，若列表中已存在**同险种且同性质**的记录，
 * 则视为用户对该项保障的再次确认，不追加 —— 否则用户在 multi 控件里重复勾选已提过的险种，
 * 会生成一条全空字段的重复记录，虚增「已识别 N 项已有保障」。这类记录不携带任何新事实，
 * 跳过不会丢失可区分的信息。社保 / 商业性质不同、险种不同的情形照常追加。
 */
export function mergeExistingCoverageList(
  existing: ExistingCoverage[],
  incoming: ExistingCoverage[],
  mode: CoverageMergeMode = 'supplement',
): ExistingCoverage[] {
  // 空的新信息 → 原样返回（不把「这次没提」当成「没有了」）
  if (!Array.isArray(incoming) || incoming.length === 0) return existing;

  const list = existing.map((item) => ({ ...item }));

  for (const item of incoming) {
    if (!item) continue;

    // 险种级「再次确认」：无任何识别字段，且同险种同性质的记录已存在 → 不追加重复项。
    // 性质必须严格相等（unknown 不参与），因此社保 vs 商业、医疗险 vs 意外险都不会被吞。
    if (isTypeOnlyCoverage(item)) {
      const echoed = list.some(
        (entry) => entry.insuranceType === item.insuranceType && entry.coverageNature === item.coverageNature,
      );
      if (echoed) continue;
    }

    const idx = findMatchIndex(list, item);
    if (idx === null) {
      list.push({ ...item });
      continue;
    }
    list[idx] = mergeRecord(list[idx], item, mode);
  }

  return list;
}
