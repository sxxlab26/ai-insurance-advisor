/**
 * 保障主体识别（Signal Subject Resolution）
 *
 * 职责：判断一条 M1 开放式信号（ExtractedSignal）说的是「谁」的保障 / 风险。
 *
 * 背景（P2 修复）：真实测试中「父母目前都有基本医疗保险」这条信号仅因含「医疗」
 * 二字就被当作「用户本人有医疗风险关注」，生成了以父母原话为用户证据的错误缺口。
 * 保障缺口必须是「本人的」缺口，因此需要先确定信号主体，再决定是否参与 M3 判断。
 *
 * 边界：
 * - 纯确定性、无副作用、不调用 LLM；
 * - 只做「主体归类」，不做风险/缺口判断（那是 M3 的职责）；
 * - 不做删除：家庭成员信息由调用方保留（extractedSignals / 报告的家庭情况），
 *   本模块只回答「能否用于本人缺口判断」。
 *
 * 判定顺序（单个从句）：并列主语 → 家庭成员称谓 → 本人家庭责任 → 本人称谓 → 未知。
 * 之所以先判家庭成员：「父母有房贷」不应被「房贷」当作本人的家庭责任。
 * 之所以先判并列主语：「我和岳父都有医保」两边都要留，不能被整体归给任一方。
 */

import type { ExtractedSignal, SignalSubject } from '@/lib/types';

/** 解析结果：mixed 表示同一信号内同时包含本人与家庭成员两部分 */
export type ResolvedSubject = SignalSubject | 'mixed';

export interface ResolvedSignalSubject {
  subject: ResolvedSubject;
  /** 仅本人部分的文本（mixed 时剔除家庭成员从句；无法判断时为 null） */
  selfText: string | null;
  /** 仅家庭成员部分的文本（非 family / mixed 时为 null） */
  familyText: string | null;
}

/**
 * 家庭成员称谓（封闭词表）。
 *
 * 注意：**出现词语不等于就是家庭成员信号**。是否判为 family 由 `classifyClause` 决定：
 * 称谓必须位于从句开头，或其后紧跟保障 / 情况类谓语（`FAMILY_PREDICATE_PATTERN`）。
 * 因此「我需要赡养岳父」不会被「岳父」劫持（谓语守卫不通过 → 落到责任词「赡养」→ self）。
 *
 * 词表按「直系 → 配偶 → 姻亲 → 旁系 / 晚辈」排列，覆盖口语说法；
 * 新增词时请同步在 `signal-subject.test.ts` 补正反两个方向的用例。
 */
const FAMILY_MEMBER_TERMS = [
  // 长辈（直系 / 口语）
  '父母',
  '爸妈',
  '双亲',
  '父亲',
  '母亲',
  '爸爸',
  '妈妈',
  '老人',
  '长辈',
  // 祖辈
  '祖父',
  '祖母',
  '爷爷',
  '奶奶',
  '外公',
  '外婆',
  '姥姥',
  '姥爷',
  // 配偶
  '配偶',
  '丈夫',
  '妻子',
  '老公',
  '老婆',
  '爱人',
  // 姻亲
  '岳父',
  '岳母',
  '岳父母',
  '公公',
  '婆婆',
  '公婆',
  '继父',
  '继母',
  // 平辈
  '兄弟',
  '姐妹',
  '哥哥',
  '姐姐',
  '弟弟',
  '妹妹',
  '嫂子',
  '姐夫',
  '妹夫',
  '弟媳',
  // 旁系长辈
  '叔叔',
  '伯伯',
  '舅舅',
  '姑姑',
  '阿姨',
  '舅妈',
  // 子女
  '孩子',
  '子女',
  '儿子',
  '女儿',
  // 晚辈
  '侄子',
  '侄女',
  '外甥',
  '外甥女',
  '孙子',
  '孙女',
  '外孙',
  '外孙女',
  // 泛称
  '家人',
  '家属',
] as const;

/** 本人称谓 */
const SELF_TERMS = ['我', '本人', '自己', '咱'] as const;

/**
 * 家庭成员称谓之后紧跟这些词，说明该从句在讲「他们的」保障 / 情况或归属，
 * 而不是仅仅把他们当作本人开销的宾语。
 *
 * 注意 `的` 也在其中：`我担心孩子的医疗费` 判为 family 是**有意**的——
 * 需要保障的是孩子，而本工具分析的是用户本人的保障；
 * 若去掉 `的`，`家里孩子的医保` 这类从句会失去主语、退化成 unknown 并被当作本人信号。
 */
const FAMILY_PREDICATE_PATTERN =
  /^(?:目前|现在|都|也|均|的|有|没有|没|无|是否|情况|不清|不明|买|购买|配置|参保|投保|缴纳|享受|保障|保险|医保|社保|身体|健康)/;

/** 表达「本人的家庭经济责任」的词：这类从句的主体是本人，不是被赡养人 */
const SELF_OBLIGATION_TERMS = [
  '赡养',
  '供养',
  '抚养',
  '承担',
  '顶梁柱',
  '经济支柱',
  '房贷',
  '负债',
  '家庭责任',
  '养家',
] as const;

const CLAUSE_SEPARATOR = /[，,。.；;！!？?\n]+/;

function splitClauses(text: string): string[] {
  return text
    .split(CLAUSE_SEPARATOR)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 并列主语连接词：「我和岳父都有医保」中的「和」 */
const CO_SUBJECT_CONNECTORS = ['以及', '还有', '和', '跟', '与', '及', '、'] as const;

/** 并列主语两个名词之间的最大间隔，超出视为两个独立短语而非并列主语 */
const CO_SUBJECT_MAX_GAP = 6;

/**
 * 单个从句的主体判定结果。
 * 'mixed' 只出现在并列主语句（「我和岳父都有医保」）中：
 * 该从句的谓语同时作用于本人与家庭成员。
 */
type ClauseSubject = SignalSubject | 'mixed';

/** 家庭成员称谓是否处于「讲他们的保障 / 情况」的位置（开头，或后接保障类谓语） */
function isFamilyTermPositioned(clause: string, idx: number, term: string): boolean {
  const after = clause.slice(idx + term.length, idx + term.length + 4);
  return idx === 0 || FAMILY_PREDICATE_PATTERN.test(after);
}

/**
 * 是否为并列主语句：「我和岳父都有医保」「岳父和我都有医保」「父母、我都有医保」。
 * 要求 ①本人称谓与家庭称谓同时出现 ②两者之间只隔连接词 ③家庭称谓同样通过谓语守卫，
 * 避免「我和岳父关系很好」这类描述被当成保障信息。
 */
function hasCoSubject(clause: string): boolean {
  if (clause.length === 0) return false;

  const selfHits: Array<{ pos: number; len: number }> = [];
  for (const t of SELF_TERMS) {
    let i = clause.indexOf(t);
    while (i !== -1) {
      selfHits.push({ pos: i, len: t.length });
      i = clause.indexOf(t, i + t.length);
    }
  }
  if (selfHits.length === 0) return false;

  for (const term of FAMILY_MEMBER_TERMS) {
    let idx = clause.indexOf(term);
    while (idx !== -1) {
      if (isFamilyTermPositioned(clause, idx, term)) {
        for (const hit of selfHits) {
          const gap =
            hit.pos < idx
              ? clause.slice(hit.pos + hit.len, idx)
              : clause.slice(idx + term.length, hit.pos);
          if (gap.length <= CO_SUBJECT_MAX_GAP && CO_SUBJECT_CONNECTORS.some((c) => gap.includes(c))) {
            return true;
          }
        }
      }
      idx = clause.indexOf(term, idx + term.length);
    }
  }
  return false;
}

/**
 * 从并列主语句中提取「只属于本人」的部分：
 * 「我和岳父都有医保」→「我有医保」（去掉家庭称谓、连接词与共享谓语前的「都」）。
 * 该文本仅用于本人方向的匹配与取证据，不含任何家庭成员称谓。
 */
function selfTextFromCoSubject(clause: string): string {
  let out = clause;
  for (const t of FAMILY_MEMBER_TERMS) out = out.split(t).join('');
  out = out.replace(/以及|还有|[和跟与及、]/g, '');
  out = out.replace(/^(我|本人|自己|咱)(?:都|也|均)/, '$1');
  return out.trim();
}

/** 判断单个从句的主体；无法判断返回 'unknown'（由调用方继承上一从句的主体） */
function classifyClause(clause: string): ClauseSubject {
  // 0. 并列主语：本人与家庭成员共享同一谓语（谓语本身通常是「都有医保」这类中性描述）
  if (hasCoSubject(clause)) return 'mixed';

  // 1. 家庭成员称谓：从句开头，或称谓后紧跟保障 / 情况类描述
  for (const term of FAMILY_MEMBER_TERMS) {
    let idx = clause.indexOf(term);
    while (idx !== -1) {
      if (isFamilyTermPositioned(clause, idx, term)) return 'family';
      idx = clause.indexOf(term, idx + term.length);
    }
  }

  // 2. 本人的家庭责任（赡养 / 房贷 / 经济支柱…）→ 主体是本人
  if (SELF_OBLIGATION_TERMS.some((t) => clause.includes(t))) return 'self';

  // 3. 本人称谓
  if (SELF_TERMS.some((t) => clause.includes(t))) return 'self';

  return 'unknown';
}

function mentionsFamily(text: string): boolean {
  return FAMILY_MEMBER_TERMS.some((t) => text.includes(t));
}

function resolveFromText(text: string): ResolvedSignalSubject {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { subject: 'unknown', selfText: null, familyText: null };

  const clauses = splitClauses(trimmed);
  const selfClauses: string[] = [];
  const familyClauses: string[] = [];
  // 无主语从句沿用上一从句的主体：「父母有医保，但没有详细了解」→ 两句都属于父母
  let lastSubject: SignalSubject = 'unknown';

  for (const clause of clauses) {
    const classified = classifyClause(clause);

    // 并列主语句：同一谓语同时落在本人与家庭成员上，两边都要留，
    // 但本人部分只保留「去掉家庭称谓后」的内容，避免把他人信息写成本人证据。
    if (classified === 'mixed') {
      const selfPart = selfTextFromCoSubject(clause);
      if (selfPart.length > 0) selfClauses.push(selfPart);
      familyClauses.push(clause);
      lastSubject = 'unknown'; // 并列句之后的无主语句不擅自归属任何一方
      continue;
    }

    let subject = classified;
    if (subject === 'unknown') subject = lastSubject;
    if (subject === 'self') selfClauses.push(clause);
    else if (subject === 'family') familyClauses.push(clause);
    lastSubject = subject;
  }

  if (selfClauses.length > 0 && familyClauses.length > 0) {
    return {
      subject: 'mixed',
      selfText: selfClauses.join('，'),
      familyText: familyClauses.join('，'),
    };
  }
  if (familyClauses.length > 0) {
    return { subject: 'family', selfText: null, familyText: familyClauses.join('，') };
  }
  if (selfClauses.length > 0) {
    return { subject: 'self', selfText: trimmed, familyText: null };
  }
  // 全部从句均无主语：只要文本提到家庭成员，就按家庭成员处理（保守方向：不生成本人缺口）
  if (mentionsFamily(trimmed)) {
    return { subject: 'family', selfText: null, familyText: trimmed };
  }
  return { subject: 'unknown', selfText: trimmed, familyText: null };
}

/**
 * 解析信号主体。
 *
 * 模型标注与文本证据的优先级（两个方向都复核，避免任一方的错误被无条件放大）：
 *
 * - `subject: "self"` + 文本明确只讲家庭成员 → 以文本为准判 `family`；
 * - `subject: "family"` + 文本明确含本人从句（本人保障 / 需求 / 风险）→ 降级为 `mixed`，
 *   本人部分单独取出，不因整条被标 family 而丢失；
 * - `subject: "family"` + 文本明确只有本人信息 → 以文本为准判 `self`（标注与文本直接冲突时信任文本）；
 * - `subject: "family"` + 文本无法判定 → 采信标注（模型看过上下文，默认最保守）；
 * - 未标注 → 完全由文本确定性判定（历史信号 / 模型漏标时的兜底）。
 */
export function resolveSignalSubject(signal: ExtractedSignal): ResolvedSignalSubject {
  // content 与 evidence 是两句独立表述（例如 AI 概括 + 用户原话），必须按从句边界拼接：
  // 若用空格拼接，「我没有商业医疗险 父母都有医保」会被当成一个从句整体判为 family，
  // 本人那半句会被吞掉（无法形成 mixed）。
  const text = [signal.content, signal.evidence]
    .map((s) => (s ?? '').trim())
    .filter((s) => s.length > 0)
    .join('，');
  const inferred = resolveFromText(text);

  if (signal.subject === 'family') {
    // 复核：标注 family 不得吞掉文本中明确属于本人的部分
    if (inferred.subject === 'mixed' || inferred.subject === 'self') return inferred;
    return {
      subject: 'family',
      selfText: null,
      familyText: inferred.familyText ?? (text.length > 0 ? text : null),
    };
  }

  if (signal.subject === 'self') {
    if (inferred.subject === 'family') return inferred; // 文本证据优先
    return { subject: 'self', selfText: text.length > 0 ? text : null, familyText: null };
  }

  return inferred;
}

/** 该信号是否为家庭成员信号（用于报告展示家庭保障信息） */
export function isFamilySignal(signal: ExtractedSignal): boolean {
  return resolveSignalSubject(signal).subject === 'family';
}
