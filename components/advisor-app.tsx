"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  AdvisorExistingCoverage,
  AdvisorGap,
  AdvisorReport,
  Candidate,
  CandidateSummary,
  ClarificationQuestion,
  CoverageDetails,
  ExistingCoverageAnalysis,
  ProductMatchStatus,
  StructuredRequirement,
} from "@/lib/types";
import { getProductDetailUrl } from "@/lib/product-advisor";
import { buildAnalyzeBody } from "@/lib/analyze-payload";
import { CLIENT_TIMEOUT_MS, describeFailure, waitingHint } from "@/lib/ui-feedback";
import { consumeAnalyzeResponse, type AnalyzeStreamEvent } from "@/lib/analyze-stream-client";

/** /api/analyze 返回体的前端投影（只取前端需要的字段，忽略内部结构） */
type ApiResult = {
  status?: "needs_clarification" | "completed";
  /** 需求快照：第 1 轮保存下来，第 2 轮原样回传，避免服务端重新执行 M1（P4） */
  requirement?: StructuredRequirement;
  clarification?: { questions: ClarificationQuestion[] };
  report?: AdvisorReport;
  /**
   * M3.5 已有保障调研结果（API 已返回，只读取用）。
   * report.existingCoverage 只带 insuranceType / note / matchedNeeds，
   * 承保公司与保额要回到这里取，且必须按「险种 + note 全等」唯一命中才使用。
   */
  existingCoverage?: ExistingCoverageAnalysis[];
  advisor?: { candidates: Candidate[]; summary: CandidateSummary };
  error?: string;
  /** 服务端稳定错误码（区分超时 / 限流 / 上游错误 / 内部错误） */
  code?: string;
};

type Phase = "idle" | "loading" | "clarification" | "completed" | "error";

/** 险种 → 用户向的一句话用途（候选产品 / 已有保障展示用） */
const INSURANCE_TYPE_PURPOSE: Record<string, string> = {
  寿险: "主要用于家庭经济责任保障。",
  重疾险: "主要用于应对重大疾病期间的治疗、康复及收入损失风险。",
  医疗险: "主要用于住院及医疗费用风险。",
  意外险: "主要用于意外伤害相关风险保障。",
  年金险: "主要用于长期养老或稳定现金流规划。",
};

/**
 * 服务端 stage 事件 → 用户向措辞。
 * 只翻译「已经完成的阶段」，未登记的阶段名不猜、不显示，避免说出协议没给的信息。
 */
const STAGE_LABEL: Record<string, string> = {
  m1: "需求提取",
  m2: "澄清信息合并",
  m3: "保障缺口判断",
  m35: "已有保障整理",
  m4: "产品匹配",
  m5: "报告整理",
};

/** 保障领域 → 用户向的中文短标签（「已覆盖方向」标签用，不参与任何判断） */
const GAP_NEED_LABEL: Record<string, string> = {
  medical: "医疗费用",
  critical_illness: "重大疾病",
  accident: "意外伤害",
  life_family_responsibility: "家庭经济责任",
  retirement_long_term: "长期养老",
};

/** 缺口状态 → 徽标文案（语义来自 M3，不在前端重新判断） */
const GAP_STATUS_LABEL: Record<string, string> = {
  confirmed: "已确认",
  potential: "值得进一步了解",
  // 曾用「信息尚不明确」，与统计卡 / 「待确认信息」区域同名不同义，改为「信息不足」
  uncertain: "信息不足",
};

/** 状态色：琥珀（已确认）/ 蓝（值得了解）/ 中性灰（信息不足），刻意不用红色 */
const GAP_STATUS_BADGE: Record<string, string> = {
  confirmed: "bg-amber-50 text-amber-800 ring-amber-200",
  potential: "bg-sky-50 text-sky-800 ring-sky-200",
  uncertain: "bg-zinc-100 text-zinc-600 ring-zinc-300",
};

/**
 * 仅在 reason 缺失时使用：不断言「有没有保障」，不改变 M3 语义。
 * 正常情况下页面直接展示 report.gaps[].reason。
 */
function gapFallbackReason(g: AdvisorGap): string {
  if (g.status === "confirmed") return "这一方向的已有保障信息不足，建议先补充确认。";
  if (g.status === "potential") return "这一方向的信息还不够明确，可以进一步了解。";
  return "这一方向的信息尚不明确，建议先补充相关信息再判断。";
}

/** 卡片统一外壳：白底、1px 描边、极轻阴影、统一圆角 */
const CARD = "rounded-xl border border-zinc-200 bg-white p-6 shadow-[0_1px_2px_rgba(16,24,40,0.04)]";

/** 内层条目的统一外壳：左侧强调线用于区分同险种的多条保障 */
const ENTRY = "rounded-lg border border-zinc-200 border-l-2 border-l-teal-600/60 bg-zinc-50/60 p-4";

/** 页面容器：统一最大宽度与移动端左右留白 */
const SHELL = "mx-auto w-full max-w-3xl px-4 sm:px-6";

/** 表单控件统一样式：同一高度、同一描边、同一 focus 反馈 */
const FIELD =
  "w-full rounded-lg border border-zinc-300 bg-white px-3 py-2.5 text-sm leading-6 text-zinc-900 transition-colors hover:border-zinc-400 focus:border-teal-700";

/** 可点选项（单选 / 多选 / 是-否）：真实 input 隐藏，胶囊负责视觉 */
const CHIP =
  "inline-flex cursor-pointer select-none items-center justify-center rounded-lg border border-zinc-300 bg-white px-3.5 py-2 text-sm text-zinc-700 transition-colors hover:border-zinc-400 peer-checked:border-teal-700 peer-checked:bg-teal-50 peer-checked:font-medium peer-checked:text-teal-900 peer-focus-visible:ring-2 peer-focus-visible:ring-teal-700 peer-focus-visible:ring-offset-2";

/** 「不清楚 / 暂不确定」类选项：虚线描边 + 弱化配色，与业务选项区分 */
const CHIP_SKIP =
  "inline-flex cursor-pointer select-none items-center justify-center rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-3.5 py-2 text-sm text-zinc-500 transition-colors hover:border-zinc-400 peer-checked:border-solid peer-checked:border-zinc-400 peer-checked:bg-zinc-100 peer-checked:font-medium peer-checked:text-zinc-700 peer-focus-visible:ring-2 peer-focus-visible:ring-zinc-500 peer-focus-visible:ring-offset-2";

const BTN_PRIMARY =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-teal-800 px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-teal-900 disabled:cursor-not-allowed disabled:opacity-60";

const BTN_GHOST =
  "inline-flex items-center justify-center gap-2 rounded-lg border border-zinc-300 bg-white px-4 py-2.5 text-sm text-zinc-600 transition-colors hover:border-zinc-400 hover:text-zinc-900";

/**
 * 「暂不确定」类选项：只用于视觉降级，不改变任何业务语义。
 * 命中后该选项仍按原有逻辑处理（single_other 的「不清楚」依旧不写入答案）。
 */
const SKIP_OPTIONS = new Set(["不清楚", "暂不确定", "不确定", "说不好", "暂不方便提供"]);

function isSkipOption(option: string): boolean {
  return SKIP_OPTIONS.has(option.trim());
}

/** 是否已作答（用于进度展示，只做展示判断，不参与答案组装） */
function isFilled(q: ClarificationQuestion, value: string | string[] | undefined): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === "string" && value.trim() !== "";
}

/**
 * 该题的当前值是否会被真正写进提交文本。
 *
 * 与 buildAnswerText 共用同一判定，避免「进度显示已回答、提交却拼出空串」：
 * single_other 的「不清楚」表示跳过、「其他」还没填具体内容，两者都不写入答案，
 * 因此都不算「已回答」。其余题型（含「暂不方便提供」）的值一律原样提交。
 */
function isAnswerSent(q: ClarificationQuestion, value: string | string[] | undefined): boolean {
  if (!isFilled(q, value)) return false;
  if (typeof value !== "string") return true;
  if (q.inputType !== "single_other") return true;
  return value !== "不清楚" && value !== "其他";
}

/** 主动跳过：选了不会被写入答案的跳过项（single_other 的「不清楚」/ 未填内容的「其他」） */
function isSkippedAnswer(q: ClarificationQuestion, value: string | string[] | undefined): boolean {
  return isFilled(q, value) && !isAnswerSent(q, value);
}

/** 进度口径：已回答 = 会真正提交的题目；已跳过 = 选了跳过项的题目；留空 = 两者都不算 */
function countAnswerProgress(
  questions: ClarificationQuestion[],
  answers: Record<string, string | string[]>,
): { answered: number; skipped: number } {
  let answered = 0;
  let skipped = 0;
  for (const q of questions) {
    if (isSkippedAnswer(q, answers[q.field])) skipped += 1;
    else if (isAnswerSent(q, answers[q.field])) answered += 1;
  }
  return { answered, skipped };
}

/**
 * 字段 → 主题标签。仅用于帮助阅读，**不参与排序**：
 * 问题始终按后端返回的顺序渲染，标签随问题逐条出现，不做重排。
 */
const FIELD_THEME: Record<string, string> = {
  age: "基本情况",
  maritalStatus: "基本情况",
  childrenCount: "基本情况",
  hasDependents: "基本情况",
  hasDebt: "基本情况",
  incomeBand: "收入与预算",
  annualPremiumBudget: "收入与预算",
  budget: "收入与预算",
  paymentMethod: "收入与预算",
  existingCoverage: "已有保障",
  existingCoverageCompany: "已有保障",
  existingCoverageAmount: "已有保障",
  occupation: "职业与城市",
  city: "职业与城市",
  startAge: "养老规划",
  lockupTolerance: "养老规划",
  liquidityNeed: "养老规划",
};

function themeOf(field: string): string {
  return FIELD_THEME[field] ?? "其他信息";
}

/** 首页示例：描述的是保障需求，不含任何具体产品或推荐暗示 */
const HOME_EXAMPLES: Array<{ short: string; text: string }> = [
  {
    short: "有房贷和孩子，想查缺口",
    text: "我 34 岁，已婚，孩子上小学，家里有房贷。目前只有公司交的社保，几年前买过一份 30 万的重疾险，想看看现在的保障还有哪些缺口。",
  },
  {
    short: "只有社保，先梳理方向",
    text: "我 28 岁，单身，目前只有社保，收入一般，也没想好先买什么。想先弄清楚自己最需要关注哪方面的保障。",
  },
  {
    short: "个体经营，担心医疗和意外",
    text: "我 45 岁，自己做小生意，收入不太稳定，没有社保。主要担心生病住院和意外受伤，想了解一下该怎么规划。",
  },
];

function Badge({ children, tone }: { children: ReactNode; tone: string }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset ${tone}`}
    >
      {children}
    </span>
  );
}

/** M3.5 记录里的 note 口径：与 M5 装配 report.note 的取值方式一致（evidence 用「、」拼接） */
function evidenceNote(a: ExistingCoverageAnalysis): string {
  return a.productIdentity.evidence.join("、");
}

/**
 * 把 report 的已有保障条目对应回 M3.5 调研结果，仅用于补展示承保公司 / 产品名 / 保额。
 *
 * 安全约束：只按「险种 + note 全等」定位，且必须**唯一命中**；
 * 不按下标、不做模糊匹配、不做包含匹配。定位不到或命中多条一律返回 null（不展示），
 * 宁可少显示，也不把公司和保额挂到错误的记录上。
 */
function findCoverageAnalysis(
  item: AdvisorExistingCoverage,
  analyses: ExistingCoverageAnalysis[],
): ExistingCoverageAnalysis | null {
  if (!item.note) return null;
  const hits = analyses.filter(
    (a) => a.insuranceType === item.insuranceType && evidenceNote(a) === item.note,
  );
  return hits.length === 1 ? hits[0] : null;
}

/** 从险种判别联合中取「保额」语义字段：只认 coverageAmount / sumAssured 两个明确等价字段，不猜 */
function coverageAmountOf(details: CoverageDetails | null): string | null {
  if (!details) return null;
  const rec = details as unknown as Record<string, unknown>;
  for (const key of ["coverageAmount", "sumAssured"]) {
    const v = rec[key];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

/** M4 匹配状态 → 面向用户的说法（不排名、不评分、不给推荐结论） */
const MATCH_STATUS_LABEL: Record<ProductMatchStatus, string> = {
  matched: "完全匹配",
  partial: "部分匹配",
  uncertain: "待确认",
  not_matched: "未匹配",
};

const MATCH_STATUS_BADGE: Record<ProductMatchStatus, string> = {
  matched: "bg-teal-50 text-teal-800 ring-teal-200",
  partial: "bg-sky-50 text-sky-800 ring-sky-200",
  uncertain: "bg-zinc-100 text-zinc-600 ring-zinc-300",
  not_matched: "bg-zinc-100 text-zinc-600 ring-zinc-300",
};

/** 字段名 → 中文标签（仅用于把用户选择组装成自然语言 answer 文本，不用于猜测 inputType） */
const FIELD_LABEL: Record<string, string> = {
  age: "年龄",
  incomeBand: "收入区间",
  existingCoverage: "已有保险",
  annualPremiumBudget: "年度保费预算",
  maritalStatus: "婚姻状态",
  childrenCount: "子女情况",
  hasDependents: "是否有需赡养的老人",
  hasDebt: "是否有房贷",
  startAge: "起领年龄",
  budget: "预算",
  paymentMethod: "缴费方式",
  lockupTolerance: "资金锁定期",
  liquidityNeed: "流动性需求",
  occupation: "职业",
  city: "所在城市",
  existingCoverageCompany: "已有保险所属公司",
  existingCoverageAmount: "已有保险大致保额",
};

/**
 * 单个问题的控件。
 * - 单选 / 多选 / 是否：统一为可点击胶囊，真实 input 保留（键盘与读屏可用）；
 * - 文本：与胶囊同高同描边的输入框 / 文本域；
 * - 「不清楚 / 暂不确定」类选项单独一行、虚线描边，避免与业务选项混在一起。
 * 输出值结构完全沿用原有约定（string 或 string[]），不改动答案语义。
 */
function QuestionControl({
  q,
  value,
  onChange,
  id,
  labelId,
  invalid,
}: {
  q: ClarificationQuestion;
  value: string | string[] | undefined;
  onChange: (v: string | string[]) => void;
  /** 文本控件的 id（供 label htmlFor 关联） */
  id: string;
  /** 问题文本的 id（供 role=group 的 aria-labelledby 关联） */
  labelId: string;
  /** 是否在提交校验中被判定为未填写 */
  invalid: boolean;
}) {
  const describedBy = invalid ? `${id}-error` : undefined;

  /** 选项胶囊（radio / checkbox 共用，差异只在 input 类型） */
  function chip(
    option: string,
    checked: boolean,
    onPick: () => void,
    multiple: boolean,
    skip: boolean,
  ) {
    return (
      <label key={option} className="block">
        <input
          type={multiple ? "checkbox" : "radio"}
          name={q.field}
          value={option}
          checked={checked}
          onChange={onPick}
          className="peer sr-only"
        />
        <span className={skip ? CHIP_SKIP : CHIP}>{option}</span>
      </label>
    );
  }

  if (q.inputType === "boolean") {
    const current = typeof value === "string" ? value : "";
    return (
      <div role="group" aria-labelledby={labelId} className="mt-2 flex flex-wrap gap-2">
        {["是", "否"].map((opt) =>
          chip(opt, current === opt, () => onChange(opt), false, false),
        )}
      </div>
    );
  }

  if ((q.inputType === "single" || q.inputType === "single_other") && q.options) {
    const current = typeof value === "string" ? value : "";
    const options = q.options;
    const concrete = options.filter((o) => !isSkipOption(o) && o !== "其他");
    const skip = options.filter(isSkipOption);
    const allowOther = q.inputType === "single_other";
    // 「其他」下自由输入：当前值既不是预设选项，也不是跳过项，也不是「其他」本身
    const isCustomText =
      current !== "" &&
      current !== "其他" &&
      !options.includes(current) &&
      !isSkipOption(current);
    const otherSelected = allowOther && (current === "其他" || isCustomText);
    const showText = otherSelected;
    const textValue = isCustomText ? current : "";

    return (
      <div
        role="group"
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        className="mt-2 space-y-2"
      >
        <div className="flex flex-wrap gap-2">
          {concrete.map((opt) =>
            chip(opt, current === opt, () => onChange(opt), false, false),
          )}
          {allowOther && chip("其他", otherSelected, () => onChange("其他"), false, false)}
        </div>
        {skip.length > 0 && (
          <div className="flex flex-wrap gap-2 border-t border-dashed border-zinc-200 pt-2">
            {skip.map((opt) => chip(opt, current === opt, () => onChange(opt), false, true))}
          </div>
        )}
        {showText && (
          <input
            type="text"
            value={textValue}
            onChange={(e) => onChange(e.target.value === "" ? "其他" : e.target.value)}
            placeholder="请填写具体内容"
            aria-label="其他内容"
            className={FIELD}
          />
        )}
        {current === "不清楚" && (
          <p className="text-xs leading-5 text-zinc-500">
            选择「不清楚」表示这一项暂不提供，AI 会按未知处理。
          </p>
        )}
      </div>
    );
  }

  if (q.inputType === "multi" && q.options) {
    const current = Array.isArray(value) ? value : [];
    const concrete = q.options.filter((o) => !isSkipOption(o));
    const skip = q.options.filter(isSkipOption);
    return (
      <div
        role="group"
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        className="mt-2 space-y-2"
      >
        <div className="flex flex-wrap gap-2">
          {concrete.map((opt) =>
            chip(
              opt,
              current.includes(opt),
              () => {
                const next = current.includes(opt)
                  ? current.filter((x) => x !== opt)
                  : [...current, opt];
                onChange(next);
              },
              true,
              false,
            ),
          )}
        </div>
        {skip.length > 0 && (
          <div className="flex flex-wrap gap-2 border-t border-dashed border-zinc-200 pt-2">
            {skip.map((opt) =>
              chip(
                opt,
                current.includes(opt),
                () => {
                  const next = current.includes(opt)
                    ? current.filter((x) => x !== opt)
                    : [...current, opt];
                  onChange(next);
                },
                true,
                true,
              ),
            )}
          </div>
        )}
        <p className="text-xs leading-5 text-zinc-500">可多选，已选的会一起提交。</p>
      </div>
    );
  }

  // text（含未登记字段兜底）
  return (
    <textarea
      id={id}
      value={typeof value === "string" ? value : ""}
      onChange={(e) => onChange(e.target.value)}
      placeholder="请输入"
      rows={2}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      className={`${FIELD} mt-2 resize-y`}
    />
  );
}

export default function AdvisorApp() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [input, setInput] = useState("");
  const [lastInput, setLastInput] = useState("");
  const [questions, setQuestions] = useState<ClarificationQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [notes, setNotes] = useState("");
  const [report, setReport] = useState<AdvisorReport | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [candidateSummary, setCandidateSummary] = useState<CandidateSummary | null>(null);
  /** M3.5 已有保障调研结果：只用于补展示承保公司 / 保额，不参与任何业务判断 */
  const [coverageAnalyses, setCoverageAnalyses] = useState<ExistingCoverageAnalysis[]>([]);
  const [error, setError] = useState<string | null>(null);
  /**
   * 第 1 轮 M1 产物的快照。只在浏览器内存里，不落 localStorage、不进服务端 session。
   * 第 2 轮随请求回传，服务端据此跳过 M1，避免重新抽取导致已确认事实漂移（P4）。
   */
  const [snapshot, setSnapshot] = useState<StructuredRequirement | null>(null);
  /** 澄清页提交中：表单保持可见，只禁用按钮，避免重复提交 */
  const [submitting, setSubmitting] = useState(false);
  /** 澄清页提交失败：就地提示，不清空已填内容 */
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** 澄清页提交时的就地提示：区分「一条都没填」与「全都选了跳过项」两种情况 */
  const [blankError, setBlankError] = useState<{ kind: "empty" | "skipped"; message: string } | null>(null);
  /** 首页空输入提交提示 */
  const [emptyInput, setEmptyInput] = useState(false);
  /** 等待秒数：分析耗时较长时给用户「仍在运行」的反馈 */
  const [elapsed, setElapsed] = useState(0);
  /**
   * 流式连接状态：只反映协议真实事件，不是估算出来的进度。
   * - streamConnected：已收到 started / heartbeat（即连接确实活着）；
   * - lastStageLabel：最后一条 stage（**已完成**的阶段）的措辞。
   */
  const [streamConnected, setStreamConnected] = useState(false);
  const [lastStageLabel, setLastStageLabel] = useState<string | null>(null);
  /**
   * 长时间（90s）没有收到任何合法事件：只改等待区的措辞，**不改请求状态**。
   * 没有消息不等于后端已经停止，所以既不取消请求、也不提示失败。
   */
  const [idleWaiting, setIdleWaiting] = useState(false);
  /** 同一时刻只允许一个请求（防连点、防回车重复触发） */
  const inFlight = useRef(false);

  useEffect(() => {
    // 首次分析（loading）与澄清页提交（submitting）都需要计时反馈
    if (phase !== "loading" && !submitting) return;
    // 只在回调里自增，避免在 effect 体内同步 setState
    const timer = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [phase, submitting]);

  /**
   * 流事件 → 等待提示的输入。
   * `progress`（单次模型调用已结束）刻意不展示：它不是“实时生成进度”，
   * 也不该让用户以为报告正在逐字产出。
   */
  function handleStreamEvent(event: AnalyzeStreamEvent) {
    // 任何合法事件都说明连接仍在活动：解除「长时间没有消息」的提示
    setIdleWaiting(false);
    if (event.type === "started" || event.type === "heartbeat") {
      // heartbeat 只证明连接还活着，不代表任何业务进展
      setStreamConnected(true);
      return;
    }
    if (event.type === "stage") {
      setStreamConnected(true);
      // 只翻译已登记的阶段名；未登记的保持原提示，不臆造
      setLastStageLabel(STAGE_LABEL[event.stage] ?? null);
    }
  }

  async function analyze(
    nextInput: string,
    clarificationAnswer?: string,
    baseRequirement?: StructuredRequirement | null,
    origin: "start" | "answer" = "start",
  ) {
    if (inFlight.current) return;
    inFlight.current = true;
    // 两轮都重新计时：澄清页提交同样需要「已等待 N 秒」的反馈
    setElapsed(0);
    // 每次请求都重建连接状态：不沿用上一次的 reader / controller / 提示
    setStreamConnected(false);
    setLastStageLabel(null);
    setIdleWaiting(false);
    if (origin === "start") {
      setPhase("loading");
    } else {
      setSubmitting(true);
    }
    setError(null);
    setSubmitError(null);
    setBlankError(null);

    const timeoutMessage = "等待超过 4 分钟，已停止本次请求。分析可能没有完成，可以重试。";
    const networkMessage = "网络错误，请求没有送达或连接中断。请检查网络后重试。";

    /** 失败只改提示，不动已填答案 / 补充说明 / 快照：用户可以直接重试 */
    const fail = (message: string) => {
      if (origin === "answer") {
        setSubmitError(message);
      } else {
        setError(message);
        setPhase("error");
      }
    };

    /** 结果装配沿用原有分支与字段来源，流式与非流式走同一份 */
    const applyResult = (data: ApiResult) => {
      if (data.status === "needs_clarification") {
        setQuestions(data.clarification?.questions ?? []);
        setAnswers({});
        setNotes("");
        // 保存本轮快照，供澄清回答的请求复用
        setSnapshot(data.requirement ?? null);
        setPhase("clarification");
        return;
      }
      setReport(data.report ?? null);
      setCandidates(data.advisor?.candidates ?? []);
      setCandidateSummary(data.advisor?.summary ?? null);
      setCoverageAnalyses(data.existingCoverage ?? []);
      setPhase("completed");
    };

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
    try {
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // 显式协商 NDJSON；不带该头时服务端仍返回原有一次性 JSON
          accept: "application/x-ndjson",
        },
        body: JSON.stringify(buildAnalyzeBody(nextInput, clarificationAnswer, baseRequirement)),
        signal: controller.signal,
      });

      const outcome = await consumeAnalyzeResponse(res, {
        signal: controller.signal,
        onEvent: handleStreamEvent,
        // 90s 没有消息只切措辞：不取消请求、不提示失败
        onIdleWarning: () => setIdleWaiting(true),
      });

      // 非流式响应（参数错误 / 配置错误 / 网关 HTML）：完全沿用原有判定逻辑
      if (outcome.kind === "legacy-json") {
        const data = outcome.data as ApiResult | null;
        if (!outcome.resOk || data === null || data.error) {
          fail(
            describeFailure(
              data?.code,
              outcome.status === 504
                ? "服务端处理超时，这次分析没有完成。可以重试。"
                : "请求失败，请稍后重试。",
            ),
          );
          return;
        }
        applyResult(data);
        return;
      }

      if (outcome.kind === "result") {
        // 前瞻性防御：result.data 与服务端 JSON 响应同构，原样交给原有装配
        applyResult(outcome.data as unknown as ApiResult);
        return;
      }

      if (outcome.kind === "stream-error") {
        // 流开始后 HTTP 可能仍是 200，不能只看状态码：
        // 优先用稳定错误码映射文案，未知码则直接采用服务端给的可读说明
        fail(
          describeFailure(
            outcome.code,
            outcome.message || "请求失败，请稍后重试。",
          ),
        );
        return;
      }

      if (outcome.kind === "aborted") {
        fail(timeoutMessage);
        return;
      }

      if (outcome.kind === "incomplete") {
        // 流正常关闭但没有 result/error：属于不完整响应，绝不能当成功
        fail("与分析服务的连接提前结束，没有拿到完整结果。这次分析没有完成，可以重试。");
        return;
      }

      // read-error：读取途中 reader 或网络报错
      fail(networkMessage);
    } catch (err) {
      // 区分「自己被超时取消」与「网络异常」：不把两种情况混成一句话
      const aborted = err instanceof DOMException && err.name === "AbortError";
      fail(aborted ? timeoutMessage : networkMessage);
    } finally {
      window.clearTimeout(timer);
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function handleStart() {
    const text = input.trim();
    if (!text) {
      setEmptyInput(true);
      return;
    }
    setEmptyInput(false);
    setLastInput(text);
    void analyze(text);
  }

  function buildAnswerText(): string {
    const parts: string[] = [];
    for (const q of questions) {
      const v = answers[q.field];
      const label = FIELD_LABEL[q.field] ?? q.field;
      // 与进度展示共用 isAnswerSent：不会被提交的值（跳过项 / 未填内容的「其他」）一律不拼进来
      if (Array.isArray(v)) {
        if (!isAnswerSent(q, v)) continue;
        parts.push(`${label}：${v.join("、")}`);
      } else if (typeof v === "string" && v !== "") {
        if (!isAnswerSent(q, v)) continue;
        parts.push(`${label}：${v}`);
      }
    }
    if (notes.trim()) parts.push(`其他情况/补充说明：${notes.trim()}`);
    return parts.join("；");
  }

  function handleAnswer() {
    const text = buildAnswerText();
    if (!text) {
      // 不静默失败：区分「一条都没填」与「全都选了跳过项」，并聚焦第一题
      const { skipped } = countAnswerProgress(questions, answers);
      setBlankError(
        skipped > 0
          ? {
              kind: "skipped",
              message: `你选的 ${skipped} 项都是「不清楚」这类跳过项，这样提交不会补充任何信息。请至少回答其中一项，或在补充说明里说明你的情况。`,
            }
          : {
              kind: "empty",
              message: "还没有填写任何信息。可以先回答其中一两项，或在补充说明里写点什么。",
            },
      );
      window.requestAnimationFrame(() => {
        const el =
          document.querySelector<HTMLElement>(
            '[data-question="1"] input, [data-question="1"] textarea, [data-question="1"] select',
          ) ?? document.querySelector<HTMLElement>('[data-question="1"]');
        el?.focus();
        el?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
      return;
    }
    setBlankError(null);
    void analyze(lastInput, text, snapshot, "answer");
  }

  function reset() {
    setPhase("idle");
    setInput("");
    setLastInput("");
    setQuestions([]);
    setAnswers({});
    setNotes("");
    setReport(null);
    setCandidates([]);
    setCandidateSummary(null);
    setCoverageAnalyses([]);
    setError(null);
    setSubmitting(false);
    setSubmitError(null);
    setBlankError(null);
    setEmptyInput(false);
    // 快照只服务于一次澄清流程：重新开始时清空，避免下一轮分析误用上一轮的事实
    setSnapshot(null);
    // 连接状态属于单次请求，重新开始后必须复位，否则会残留上一轮的阶段提示
    setStreamConnected(false);
    setLastStageLabel(null);
    setIdleWaiting(false);
  }

  /**
   * 错误页「返回首页」：清空分析状态，但把用户原始描述留在输入框里，可以直接改完重试。
   *
   * 不能给 reset 加参数：ClarificationView / ReportView 里是 `onClick={onReset}`，
   * React 会把 MouseEvent 当成第一个实参传进来（setInput 就会收到一个事件对象）。
   * 所以用独立 handler：先取 lastInput（reset 会清空它），reset 之后再写回输入框。
   * 正常新建分析（handleStart）仍然走原来的清理逻辑，行为不变。
   */
  function restartWithDescription() {
    const text = lastInput;
    reset();
    setInput(text);
  }

  /**
   * 等待区的一行状态：只由协议真实事件推导。
   * 没有百分比、没有“正在生成”，因为服务端只告诉我们「阶段已完成」与「连接还活着」。
   *
   * 长时间没有任何消息时只说明「仍在等待」——不能写成失败、中断或后端已停止，
   * 因为中间层缓冲也会造成同样的现象，请求本身可能仍在正常进行。
   */
  const streamNotice = idleWaiting
    ? "分析仍在进行，正在等待服务端返回消息……"
    : !streamConnected
      ? "正在连接分析服务…"
      : lastStageLabel
        ? `已完成${lastStageLabel}，正在等待后续分析结果…`
        : "已连接分析服务，正在等待分析结果…";

  return (
    <div className="flex min-h-screen flex-col bg-zinc-50 text-zinc-900">
      <header className="border-b border-zinc-200 bg-white">
        <div className={`${SHELL} flex items-center justify-between gap-3 py-3.5`}>
          <div className="flex items-center gap-2.5">
            <span
              aria-hidden
              className="grid h-7 w-7 place-items-center rounded-md bg-teal-800 text-[11px] font-semibold text-white"
            >
              保
            </span>
            <div className="leading-tight">
              <div className="text-sm font-semibold tracking-tight text-zinc-900">AI 保险顾问</div>
              <div className="text-[11px] text-zinc-500">需求梳理与保障分析</div>
            </div>
          </div>
          <span className="shrink-0 rounded-full bg-zinc-100 px-2.5 py-1 text-[11px] text-zinc-500">
            仅供参考
          </span>
        </div>
      </header>

      <main className={`${SHELL} flex-1 py-6 sm:py-10`}>
        {phase === "idle" && (
          <HomeView
            input={input}
            emptyInput={emptyInput}
            busy={submitting}
            onInputChange={(v) => {
              setInput(v);
              if (emptyInput && v.trim()) setEmptyInput(false);
            }}
            onExample={(text) => {
              setInput(text);
              setEmptyInput(false);
            }}
            onSubmit={handleStart}
          />
        )}

        {phase === "loading" && <LoadingView elapsed={elapsed} notice={streamNotice} />}

        {phase === "clarification" && (
          <ClarificationView
            lastInput={lastInput}
            questions={questions}
            answers={answers}
            notes={notes}
            submitting={submitting}
            elapsed={elapsed}
            streamNotice={streamNotice}
            blankError={blankError}
            submitError={submitError}
            onFieldChange={(field, v) => {
              setAnswers((prev) => ({ ...prev, [field]: v }));
              if (blankError) setBlankError(null);
            }}
            onNotesChange={setNotes}
            onSubmit={handleAnswer}
            onReset={reset}
          />
        )}

        {phase === "completed" && report && (
          <ReportView
            report={report}
            candidates={candidates}
            candidateSummary={candidateSummary}
            coverageAnalyses={coverageAnalyses}
            onRestart={reset}
          />
        )}

        {phase === "error" && (
          <section className="mx-auto max-w-lg rounded-xl border border-red-200 bg-white p-6">
            <h1 className="text-lg font-semibold text-zinc-900">分析没有完成</h1>
            <p className="mt-2 text-sm leading-6 text-zinc-600">{error}</p>
            <p className="mt-1 text-xs leading-5 text-zinc-500">
              你刚才的描述还留着，可以直接重试。
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" onClick={() => void analyze(lastInput)} className={BTN_PRIMARY}>
                重试
              </button>
              <button type="button" onClick={restartWithDescription} className={BTN_GHOST}>
                返回首页
              </button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

/** 分析中的等待界面：真实模型耗时可能较长，需要明确的「仍在运行」反馈 */
function LoadingView({ elapsed, notice }: { elapsed: number; notice?: string }) {
  const stage = elapsed < 30 ? 0 : elapsed < 60 ? 1 : 2;
  return (
    <section className="mx-auto max-w-md py-12 text-center" role="status" aria-live="polite">
      <span
        aria-hidden
        className="mx-auto block h-9 w-9 animate-spin rounded-full border-[3px] border-zinc-200 border-t-teal-700"
      />
      <h1 className="mt-5 text-lg font-semibold text-zinc-900">正在分析你的描述</h1>
      <p className="mt-2 text-sm leading-6 text-zinc-600">{waitingHint(elapsed)}</p>
      {notice && (
        <p className="mt-1 break-words text-xs leading-5 text-zinc-500">{notice}</p>
      )}
      <p className="mt-4 text-xs tabular-nums text-zinc-400">已等待 {elapsed} 秒 · 请勿重复提交</p>
      {stage === 2 && (
        <p className="mx-auto mt-3 max-w-xs text-xs leading-5 text-zinc-500">
          如果超过 4 分钟仍没有结果，页面会自动停止并提示重试，不会一直停在等待状态。
        </p>
      )}
      <p className="mx-auto mt-4 max-w-xs text-[11px] leading-5 text-zinc-400">
        以上提示按等待时长估算，不代表后端实际处理进度。
      </p>
    </section>
  );
}

/** 首页视图（导出仅为便于离线渲染验证，业务上只由 AdvisorApp 使用） */
export function HomeView({
  input,
  emptyInput,
  busy,
  onInputChange,
  onExample,
  onSubmit,
}: {
  input: string;
  emptyInput: boolean;
  busy: boolean;
  onInputChange: (v: string) => void;
  onExample: (text: string) => void;
  onSubmit: () => void;
}) {
  const steps = [
    {
      title: "描述个人及家庭保障需求",
      desc: "用日常语言写下家庭结构、收入情况、已有保障和担心的事。",
    },
    {
      title: "AI 识别信息并进行必要澄清",
      desc: "先识别你的需求，再对说不清的地方追问几项关键信息。",
    },
    {
      title: "生成保障分析报告",
      desc: "得到已有保障、值得关注的保障方向，以及信息盲区。",
    },
  ];

  const canDo = [
    "把你的想法整理成结构化的保障需求",
    "指出哪些信息还不充分、为什么需要补充",
    "分析保障方向与已有保障的覆盖情况",
  ];

  const cannotDo = [
    "替代专业保险顾问的当面评估",
    "替你做决定，或推荐某一款具体产品",
    "给出产品排名或「最佳产品」结论",
  ];

  return (
    <div className="space-y-8">
      <section>
        <p className="text-xs font-medium tracking-wide text-teal-800">保险需求梳理</p>
        <h1 className="mt-3 text-[26px] font-semibold leading-tight tracking-tight text-zinc-900 sm:text-4xl">
          先把需求说清楚，再谈买什么
        </h1>
        <p className="mt-3 max-w-2xl text-[15px] leading-7 text-zinc-600">
          从你本人的家庭结构、收入稳定性和已有保障出发，梳理真正需要关注的保障方向——而不是从一份产品清单出发。
        </p>
      </section>

      <section aria-labelledby="steps-title">
        <h2 id="steps-title" className="sr-only">
          使用流程
        </h2>
        <ol className="grid gap-3 sm:grid-cols-3">
          {steps.map((s, i) => (
            <li
              key={s.title}
              className="rounded-xl border border-zinc-200 bg-white p-4 shadow-[0_1px_2px_rgba(16,24,40,0.04)]"
            >
              <div className="flex gap-3 sm:block">
                <span
                  aria-hidden
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-teal-50 text-[11px] font-semibold text-teal-800"
                >
                  {i + 1}
                </span>
                <div className="min-w-0 sm:mt-2.5">
                  <h3 className="text-sm font-medium leading-6 text-zinc-900">{s.title}</h3>
                  <p className="mt-1 text-xs leading-5 text-zinc-500">{s.desc}</p>
                </div>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section className={`${CARD} sm:p-7`}>
        <label htmlFor="input" className="block text-base font-semibold text-zinc-900">
          你目前的保障情况
        </label>
        <p className="mt-1 text-xs leading-5 text-zinc-500">
          一两句话即可，写清家庭成员、收入来源、已有保险或社保会更有帮助。
        </p>
        <textarea
          id="input"
          value={input}
          onChange={(e) => onInputChange(e.target.value)}
          placeholder="例如：我 32 岁，有社保，几年前买过一份 30 万的重疾险，家里有房贷，想看看保障还有哪些缺口。"
          rows={5}
          aria-invalid={emptyInput || undefined}
          aria-describedby={emptyInput ? "input-error" : undefined}
          className={`${FIELD} mt-3 resize-y`}
        />
        {emptyInput && (
          <p id="input-error" role="alert" className="mt-2 text-xs leading-5 text-amber-700">
            请先描述一下你的情况，再开始分析。
          </p>
        )}

        <div className="mt-4">
          <p className="text-xs text-zinc-500">没有头绪？可以从这些情况开始：</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {HOME_EXAMPLES.map((ex) => (
              <button
                key={ex.short}
                type="button"
                onClick={() => onExample(ex.text)}
                aria-label={`填入示例：${ex.short}`}
                className="rounded-full border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-600 transition-colors hover:border-teal-400 hover:text-teal-800"
              >
                {ex.short}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-5 flex flex-col gap-3 border-t border-zinc-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <button
            type="button"
            onClick={onSubmit}
            disabled={busy}
            className={`${BTN_PRIMARY} w-full sm:w-auto`}
          >
            {busy ? "正在分析…" : "开始分析"}
          </button>
          <p className="text-center text-xs leading-5 text-zinc-500 sm:text-right">
            分析需要一点时间，提交后请稍候，不要重复点击。
          </p>
        </div>
      </section>

      <section aria-labelledby="scope-title" className="rounded-xl border border-zinc-200 bg-white/70 p-5 sm:p-6">
        <h2 id="scope-title" className="text-sm font-semibold text-zinc-900">
          这个工具会做什么、不会做什么
        </h2>
        <div className="mt-3 grid gap-4 sm:grid-cols-2 sm:gap-6">
          <div>
            <p className="text-xs font-medium text-teal-800">会做</p>
            <ul className="mt-1.5 space-y-1.5 text-sm leading-6 text-zinc-600">
              {canDo.map((t) => (
                <li key={t} className="flex gap-2">
                  <span aria-hidden className="mt-2.5 h-1 w-1 shrink-0 rounded-full bg-teal-700" />
                  <span className="min-w-0">{t}</span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="text-xs font-medium text-zinc-500">不会做</p>
            <ul className="mt-1.5 space-y-1.5 text-sm leading-6 text-zinc-600">
              {cannotDo.map((t) => (
                <li key={t} className="flex gap-2">
                  <span aria-hidden className="mt-2.5 h-1 w-1 shrink-0 rounded-full bg-zinc-400" />
                  <span className="min-w-0">{t}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * 需求澄清视图（导出仅为便于离线渲染验证）。
 * 问题顺序完全按后端返回顺序渲染，主题标签只作阅读辅助，不做重排。
 */
export function ClarificationView({
  lastInput,
  questions,
  answers,
  notes,
  submitting,
  elapsed,
  streamNotice,
  blankError,
  submitError,
  onFieldChange,
  onNotesChange,
  onSubmit,
  onReset,
}: {
  lastInput: string;
  questions: ClarificationQuestion[];
  answers: Record<string, string | string[]>;
  notes: string;
  submitting: boolean;
  elapsed: number;
  streamNotice?: string;
  blankError: { kind: "empty" | "skipped"; message: string } | null;
  submitError: string | null;
  onFieldChange: (field: string, v: string | string[]) => void;
  onNotesChange: (v: string) => void;
  onSubmit: () => void;
  onReset: () => void;
}) {
  const total = questions.length;
  // 口径与 buildAnswerText 一致：只有会真正提交的题才算「已回答」，选了跳过项的单列为「已跳过」
  const { answered, skipped } = countAnswerProgress(questions, answers);
  const pct = total === 0 ? 0 : Math.round((answered / total) * 100);
  // 提交中：按等待时长给出「仍在运行」的反馈，超过 30 秒起补充说明
  const submitHint = submitting
    ? elapsed < 30
      ? `正在分析，已等待 ${elapsed} 秒，请不要重复提交。`
      : `正在分析，已等待 ${elapsed} 秒。模型响应较慢时会更久，请不要刷新页面。`
    : "提交后会生成保障分析报告。";

  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={onReset}
        className="text-sm text-zinc-500 transition-colors hover:text-teal-800"
      >
        ← 重新开始
      </button>

      <section className={CARD}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h1 className="text-xl font-semibold tracking-tight text-zinc-900">需求补充</h1>
          <span className="text-xs text-zinc-500">共 {total} 项</span>
        </div>
        <p className="mt-2 text-sm leading-6 text-zinc-600">
          根据你刚才的描述，还有几处信息需要确认。回答得越具体，分析越贴近你的实际情况；确实不确定的可以留空。
        </p>

        <figure className="mt-4 rounded-lg border-l-2 border-teal-700/60 bg-zinc-50 px-3.5 py-3">
          <figcaption className="text-[11px] text-zinc-500">你的描述</figcaption>
          <blockquote className="mt-1 max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6 text-zinc-700">
            {lastInput || "（暂无描述）"}
          </blockquote>
        </figure>

        <div className="mt-5">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <p className="text-xs leading-5 text-zinc-500" aria-live="polite">
              已回答 <span className="font-medium tabular-nums text-zinc-900">{answered}</span> / 共{" "}
              <span className="tabular-nums">{total}</span> 项
            </p>
            <p className="text-[11px] text-zinc-400">
              {skipped > 0 ? `已跳过 ${skipped} 项（不计入已回答）` : "留空的题目会被跳过"}
            </p>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
            <div
              className="h-full rounded-full bg-teal-700 transition-[width] duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      </section>

      <section
        aria-labelledby="questions-title"
        className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)]"
      >
        <h2 id="questions-title" className="sr-only">
          需要补充的信息
        </h2>
        <ul className="divide-y divide-zinc-100">
          {questions.map((q) => {
            const controlId = `q-${q.field}`;
            const labelId = `${controlId}-label`;
            const invalid =
              blankError?.kind === "empty" && q.inputType === "text" && !isFilled(q, answers[q.field]);
            // 只有纯文本题用 label 关联；选项组用 role=group + aria-labelledby
            const labelAsControl = q.inputType === "text";
            return (
              <li
                key={q.field}
                data-question="1"
                className="grid gap-2 p-4 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:gap-4 sm:p-5"
              >
                <div className="flex flex-wrap items-center gap-1.5 sm:block sm:pt-0.5">
                  <span className="rounded-md bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-500">
                    {themeOf(q.field)}
                  </span>
                  {q.kind === "confirm" && (
                    <span className="rounded-md bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-700">
                      请确认
                    </span>
                  )}
                  {q.kind === "ambiguous" && (
                    <span className="rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-700">
                      需要明确
                    </span>
                  )}
                </div>

                <div className="min-w-0">
                  {labelAsControl ? (
                    <label
                      htmlFor={controlId}
                      className="block text-sm font-medium leading-6 text-zinc-800"
                    >
                      {q.question}
                    </label>
                  ) : (
                    <div id={labelId} className="text-sm font-medium leading-6 text-zinc-800">
                      {q.question}
                    </div>
                  )}
                  <QuestionControl
                    q={q}
                    value={answers[q.field]}
                    onChange={(v) => onFieldChange(q.field, v)}
                    id={controlId}
                    labelId={labelId}
                    invalid={invalid}
                  />
                  {invalid && (
                    <p id={`${controlId}-error`} className="mt-1.5 text-xs leading-5 text-amber-700">
                      这一项还没有填写；如果暂时不确定，可以留空。
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>

        <div className="border-t border-zinc-100 p-4 sm:p-5">
          <label htmlFor="notes" className="block text-sm font-medium leading-6 text-zinc-800">
            其他情况 / 补充说明
            <span className="ml-1.5 text-xs font-normal text-zinc-400">可选</span>
          </label>
          <textarea
            id="notes"
            value={notes}
            onChange={(e) => onNotesChange(e.target.value)}
            placeholder="例如：家族病史、近期体检异常、对未来收入的担心…"
            rows={3}
            className={`${FIELD} mt-2 resize-y`}
          />
        </div>
      </section>

      {/* 移动端固定在底部，滚动到哪里都能提交；桌面端回到普通卡片 */}
      <div className="sticky bottom-0 z-10 -mx-4 border-t border-zinc-200 bg-zinc-50/95 px-4 py-3 backdrop-blur sm:static sm:mx-0 sm:rounded-xl sm:border sm:bg-white sm:px-5 sm:py-4 sm:shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
        {blankError && (
          <p
            role="alert"
            className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800"
          >
            {blankError.message}
          </p>
        )}
        {submitError && (
          <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs leading-5 text-red-700">
            提交失败：{submitError} 已填写的内容还在，可以直接重试。
          </p>
        )}
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onSubmit}
            disabled={submitting}
            aria-busy={submitting}
            className={`${BTN_PRIMARY} w-full sm:w-auto`}
          >
            {submitting && (
              <span
                aria-hidden
                className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white"
              />
            )}
            {submitting ? "正在分析…" : "提交回答"}
          </button>
          <p className="hidden text-xs leading-5 text-zinc-500 sm:block">
            {submitHint}
          </p>
        </div>
        <p className="mt-2 text-center text-[11px] leading-5 text-zinc-400 sm:hidden">
          {submitHint}
        </p>
        {submitting && (
          <p className="mt-1 break-words text-center text-[11px] leading-5 text-zinc-400">
            {streamNotice}
          </p>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value, dot }: { label: string; value: string; dot?: string }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
      <div className="text-2xl font-semibold tabular-nums text-zinc-900">{value}</div>
      <div className="mt-1 flex items-center gap-1.5 text-xs text-zinc-500">
        {dot && <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />}
        <span>{label}</span>
      </div>
    </div>
  );
}

/** 报告页视图（导出仅为便于离线渲染验证，业务上只由 AdvisorApp 使用） */
export function ReportView({
  report,
  candidates,
  candidateSummary,
  coverageAnalyses,
  onRestart,
}: {
  report: AdvisorReport;
  candidates: Candidate[];
  candidateSummary: CandidateSummary | null;
  coverageAnalyses: ExistingCoverageAnalysis[];
  onRestart: () => void;
}) {
  const o = report.overview;
  return (
    <div className="space-y-6">
      <button
        onClick={onRestart}
        className="text-sm text-zinc-500 transition-colors hover:text-teal-800"
      >
        ← 重新开始
      </button>

      <section className={CARD}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-zinc-900">
            {report.isCoverageAudit ? "保障覆盖审计结果" : "保障分析总结"}
          </h2>
          {report.isCoverageAudit && (
            <Badge tone="bg-teal-50 text-teal-800 ring-teal-200">覆盖审计</Badge>
          )}
        </div>
        {report.isCoverageAudit && (
          <p className="mt-2 rounded-lg bg-teal-50/60 px-3 py-2 text-sm leading-6 text-teal-900">
            本次重点核对保障覆盖情况，不判断保额是否充足。
          </p>
        )}
        <p className="mt-2 leading-7 text-zinc-700">{report.summary}</p>
      </section>

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="已有保障" value={String(report.existingCoverage.length)} />
        <Stat label="已确认缺口" value={String(o.confirmedGapCount)} dot="bg-amber-400" />
        <Stat label="值得进一步了解" value={String(o.potentialGapCount)} dot="bg-sky-400" />
        {/* 口径：status = uncertain 的缺口数量；与下方「待确认信息」（report.unknowns）不是同一个数 */}
        <Stat label="不确定缺口" value={String(o.uncertainGapCount)} dot="bg-zinc-400" />
      </section>

      <section className={CARD}>
        <h2 className="text-lg font-semibold text-zinc-900">已有保障</h2>
        {report.existingCoverage.length === 0 ? (
          <p className="mt-2 text-sm leading-6 text-zinc-500">未识别到明确的已有保障</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {report.existingCoverage.map((c, i) => {
              // 只在「险种 + note」唯一命中时才补展示承保公司 / 产品名 / 保额
              const analysis = findCoverageAnalysis(c, coverageAnalyses);
              const company = analysis?.productIdentity.company?.trim() || null;
              const productName = analysis?.productIdentity.productName?.trim() || null;
              const amount = coverageAmountOf(analysis?.coverageDetails ?? null);
              const needs = c.matchedNeeds.map((n) => GAP_NEED_LABEL[n] ?? n);
              const hasMeta = Boolean(company || productName || amount);

              return (
                <li key={`${c.insuranceType ?? "other"}-${c.note || i}`} className={ENTRY}>
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="font-medium text-zinc-900">{c.insuranceType ?? "其他已有保障"}</span>
                    {c.note && <span className="text-sm text-zinc-600">· {c.note}</span>}
                  </div>

                  {hasMeta ? (
                    <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm">
                      {company && (
                        <div className="flex gap-2">
                          <dt className="shrink-0 text-zinc-500">承保公司</dt>
                          <dd className="text-zinc-700">{company}</dd>
                        </div>
                      )}
                      {productName && (
                        <div className="flex gap-2">
                          <dt className="shrink-0 text-zinc-500">产品名称</dt>
                          <dd className="text-zinc-700">{productName}</dd>
                        </div>
                      )}
                      {amount && (
                        <div className="flex gap-2">
                          <dt className="shrink-0 text-zinc-500">保额</dt>
                          <dd className="tabular-nums text-zinc-700">{amount}</dd>
                        </div>
                      )}
                    </dl>
                  ) : (
                    c.insuranceType &&
                    !c.note && (
                      <p className="mt-1 text-sm leading-6 text-zinc-600">
                        {INSURANCE_TYPE_PURPOSE[c.insuranceType]}
                      </p>
                    )
                  )}

                  {needs.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-zinc-500">已覆盖方向</span>
                      {needs.map((n) => (
                        <span
                          key={n}
                          className="rounded-full bg-white px-2 py-0.5 text-xs text-teal-800 ring-1 ring-inset ring-teal-200"
                        >
                          {n}
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className={CARD}>
        <h2 className="text-lg font-semibold text-zinc-900">值得关注的保障方向</h2>
        <p className="mt-1 text-xs text-zinc-500">
          状态表示信息确认程度，不代表缺口严重程度。
        </p>
        {report.gaps.length === 0 ? (
          <p className="mt-2 text-sm leading-6 text-zinc-500">暂未发现值得关注的保障方向</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {report.gaps.map((g) => (
              <li key={g.type} className={ENTRY}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-zinc-900">{g.label}</span>
                  <Badge tone={GAP_STATUS_BADGE[g.status] ?? GAP_STATUS_BADGE.uncertain}>
                    {GAP_STATUS_LABEL[g.status] ?? g.status}
                  </Badge>
                </div>
                <p className="mt-1.5 text-sm leading-6 text-zinc-600">
                  {g.reason?.trim() ? g.reason.trim() : gapFallbackReason(g)}
                </p>
                {g.relatedInsuranceTypes.length > 0 && (
                  <p className="mt-1 text-xs text-zinc-500">
                    相关险种：{g.relatedInsuranceTypes.join("、")}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {report.familyCoverageNotes.length > 0 && (
        <section className={CARD}>
          <h2 className="text-lg font-semibold text-zinc-900">家庭成员的保障情况</h2>
          <p className="mt-1 text-xs text-zinc-500">
            以下信息来自你的描述，仅作记录，未计入你本人的保障缺口判断。
          </p>
          <ul className="mt-2 space-y-1 text-sm leading-6 text-zinc-700">
            {report.familyCoverageNotes.map((n, i) => (
              <li key={i}>• {n}</li>
            ))}
          </ul>
        </section>
      )}

      {report.unknowns.length > 0 && (
        <section className={CARD}>
          {/* 口径：report.unknowns（M1 不确定性 + M3 missingInformation + M3.5/M4 unknownAreas 去重），
              与统计卡「不确定缺口」（uncertainGapCount）不是同一个指标 */}
          <h2 className="text-lg font-semibold text-zinc-900">待确认信息</h2>
          <p className="mt-1 text-sm leading-6 text-zinc-600">
            仍有 <span className="tabular-nums font-medium text-zinc-900">{report.unknowns.length}</span>{" "}
            项信息待确认。这些不会改变已有结论，但会让判断更保守。
          </p>
          <details className="mt-3 rounded-lg border border-zinc-200 bg-zinc-50/60 px-4 py-3">
            <summary className="cursor-pointer text-sm font-medium text-teal-800 hover:underline">
              展开查看 {report.unknowns.length} 项待确认信息
            </summary>
            <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-6 text-zinc-700">
              {report.unknowns.map((u, i) => (
                <li key={i}>{u}</li>
              ))}
            </ul>
          </details>
        </section>
      )}

      <section className={CARD}>
        <h2 className="text-lg font-semibold text-zinc-900">可以进一步了解</h2>
        {/*
          三个统计数字属于三个不同集合，不能拼成「总数 = 展示 + 未展示」的分区句式：
          - totalMatchedProducts：通过 M4 前置筛选的产品数（含语义判定 not_matched / uncertain 的条目）；
          - displayedCandidateCount：实际展示的分析结果数（受展示上限截断）；
          - filteredOutProductCount：产品库中未通过前置筛选的产品数，与上面两个集合互补而非包含。
          因此逐句陈述各自含义，避免用户推导出错误的集合关系。
        */}
        {candidateSummary && (
          <div className="mt-1 space-y-1 text-sm leading-6 text-zinc-600">
            {candidateSummary.displayedCandidateCount > 0 ? (
              <>
                <p>
                  本次展示了{" "}
                  <span className="tabular-nums">{candidateSummary.displayedCandidateCount}</span>{" "}
                  个产品的分析结果。
                </p>
                {candidateSummary.totalMatchedProducts > candidateSummary.displayedCandidateCount && (
                  <p>
                    另有{" "}
                    <span className="tabular-nums">
                      {candidateSummary.totalMatchedProducts - candidateSummary.displayedCandidateCount}
                    </span>{" "}
                    个通过前置筛选的产品未展示。
                  </p>
                )}
                {candidateSummary.filteredOutProductCount > 0 && (
                  <p>
                    产品库中还有{" "}
                    <span className="tabular-nums">{candidateSummary.filteredOutProductCount}</span>{" "}
                    个产品未通过本次前置筛选。
                  </p>
                )}
              </>
            ) : (
              <>
                <p>本次没有可展示的产品分析结果。</p>
                {candidateSummary.filteredOutProductCount > 0 && (
                  <p>
                    当前产品库中的{" "}
                    <span className="tabular-nums">{candidateSummary.filteredOutProductCount}</span>{" "}
                    个产品均未通过本次前置筛选，因此暂时没有可供进一步了解的候选产品。
                  </p>
                )}
                <p className="text-xs leading-5 text-zinc-500">
                  这不代表市场上不存在符合需求的产品，也不代表你的保障需求无法满足。
                </p>
              </>
            )}
          </div>
        )}
        {!candidateSummary && candidates.length === 0 && (
          <p className="mt-2 text-sm leading-6 text-zinc-500">本次没有可展示的产品分析结果。</p>
        )}
        {candidates.length > 0 && (
          <ul className="mt-3 space-y-3">
            {candidates.map((c) => {
              const facts = c.relevantProductFacts;
              const detailUrl = getProductDetailUrl(c);
              const highlights = facts.coverage.slice(0, 3);
              const features = facts.differentiators.slice(0, 3);
              const risks = facts.riskNotes.slice(0, 2);
              const matchedLabels = c.matchedNeeds.map((n) => GAP_NEED_LABEL[n] ?? n);
              const unmatchedLabels = c.unmatchedNeeds.map((n) => GAP_NEED_LABEL[n] ?? n);
              return (
                <li key={c.productId} className={ENTRY}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="font-medium text-zinc-900">{c.productName}</div>
                      <div className="mt-0.5 text-sm text-zinc-500">
                        {facts.insurer} · {c.insuranceType}
                      </div>
                    </div>
                    <Badge tone={MATCH_STATUS_BADGE[c.matchStatus] ?? MATCH_STATUS_BADGE.uncertain}>
                      {MATCH_STATUS_LABEL[c.matchStatus] ?? c.matchStatus}
                    </Badge>
                  </div>

                  <div className="mt-3 space-y-1.5 text-sm">
                    {matchedLabels.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-zinc-500">已覆盖方向</span>
                        {matchedLabels.map((n) => (
                          <span
                            key={n}
                            className="rounded-full bg-white px-2 py-0.5 text-xs text-teal-800 ring-1 ring-inset ring-teal-200"
                          >
                            {n}
                          </span>
                        ))}
                      </div>
                    )}
                    {unmatchedLabels.length > 0 && (
                      <>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs text-zinc-500">未覆盖方向</span>
                          {unmatchedLabels.map((n) => (
                            <span
                              key={n}
                              className="rounded-full bg-white px-2 py-0.5 text-xs text-zinc-600 ring-1 ring-inset ring-zinc-300"
                            >
                              {n}
                            </span>
                          ))}
                        </div>
                        <p className="text-xs text-zinc-500">该产品未包含上述方向的保障责任。</p>
                      </>
                    )}
                  </div>

                  {highlights.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-zinc-500">核心保障</div>
                      <ul className="mt-1 space-y-0.5 text-sm leading-6 text-zinc-700">
                        {highlights.map((h, i) => (
                          <li key={i}>• {h}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {features.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-zinc-500">产品特点</div>
                      <ul className="mt-1 space-y-0.5 text-sm leading-6 text-zinc-700">
                        {features.map((f, i) => (
                          <li key={i}>• {f}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {risks.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-zinc-500">风险提示</div>
                      <ul className="mt-1 space-y-0.5 text-sm leading-6 text-zinc-700">
                        {risks.map((r, i) => (
                          <li key={i}>• {r}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {c.unknownAreas.length > 0 && (
                    <details className="mt-3">
                      <summary className="cursor-pointer text-xs font-medium text-teal-800 hover:underline">
                        该产品待确认信息（{c.unknownAreas.length} 项）
                      </summary>
                      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-zinc-600">
                        {c.unknownAreas.map((u, i) => (
                          <li key={i}>{u}</li>
                        ))}
                      </ul>
                    </details>
                  )}

                  {detailUrl && (
                    <a
                      href={detailUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-3 inline-block rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-700 transition-colors hover:border-teal-300 hover:text-teal-800"
                    >
                      查看产品详情 →
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-2 text-xs text-zinc-500">
          产品信息仅供参考，不构成购买建议；展示顺序不代表排名或推荐。
        </p>
      </section>

      {report.nextSteps.length > 0 && (
        <section className={CARD}>
          <h2 className="text-lg font-semibold text-zinc-900">下一步</h2>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm leading-6 text-zinc-600">
            {report.nextSteps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </section>
      )}

      <p className="pb-2 text-xs leading-5 text-zinc-500">
        以上分析基于你提供的信息，仅供参考，不构成购买建议。
      </p>
    </div>
  );
}
