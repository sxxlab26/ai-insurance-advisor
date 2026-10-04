"use client";

import { useState } from "react";
import type { AdvisorGap, AdvisorReport, Candidate, CandidateSummary, ClarificationQuestion } from "@/lib/types";
import { getProductDetailUrl } from "@/lib/product-advisor";

/** /api/analyze 返回体的前端投影（只取前端需要的字段，忽略内部结构） */
type ApiResult = {
  status?: "needs_clarification" | "completed";
  clarification?: { questions: ClarificationQuestion[] };
  report?: AdvisorReport;
  advisor?: { candidates: Candidate[]; summary: CandidateSummary };
  error?: string;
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

/** 保障领域 → 用户向的风险主题（用于「值得关注的保障方向」一句话原因） */
const GAP_RISK_TOPIC: Record<string, string> = {
  medical: "住院及医疗费用风险",
  critical_illness: "重大疾病期间的治疗、康复及收入损失风险",
  accident: "意外伤害相关风险",
  life_family_responsibility: "家庭经济责任",
  retirement_long_term: "长期养老保障",
};

/** 由 gap 领域 + status 生成一句自然语言原因（不展示内部 status 徽标 / missingInformation） */
function gapUserReason(g: AdvisorGap): string {
  const topic = GAP_RISK_TOPIC[g.type] ?? g.label;
  if (g.status === "confirmed") {
    return `你关注${topic}，目前未识别到对应的已有保障，可以重点考虑这一方向。`;
  }
  if (g.status === "potential") {
    return `你关注${topic}，目前尚未明确识别到对应的已有保障，可以进一步了解这一方向。`;
  }
  return `可以进一步了解${g.label}相关保障，并结合自身情况确认是否需要。`;
}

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

function QuestionControl({
  q,
  value,
  onChange,
}: {
  q: ClarificationQuestion;
  value: string | string[] | undefined;
  onChange: (v: string | string[]) => void;
}) {
  if (q.inputType === "boolean") {
    const current = typeof value === "string" ? value : "";
    return (
      <div className="mt-2 flex gap-3">
        {["是", "否"].map((opt) => (
          <label key={opt} className="flex items-center gap-1.5 text-sm">
            <input
              type="radio"
              name={q.field}
              checked={current === opt}
              onChange={() => onChange(opt)}
              className="accent-zinc-900"
            />
            {opt}
          </label>
        ))}
      </div>
    );
  }

  if (q.inputType === "single" && q.options) {
    const current = typeof value === "string" ? value : "";
    return (
      <select
        value={current}
        onChange={(e) => onChange(e.target.value)}
        className="mt-2 w-full rounded-lg border border-zinc-200 p-2 text-sm focus:border-zinc-400 focus:outline-none"
      >
        <option value="">请选择…</option>
        {q.options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    );
  }

  if (q.inputType === "single_other" && q.options) {
    const current = typeof value === "string" ? value : "";
    const isConcrete = q.options.includes(current);
    // 「其他」时展示文本框；「不清楚」是跳过项（不写入答案）。
    const selectValue = current === ""
      ? ""
      : isConcrete
        ? current
        : current === "不清楚"
          ? "不清楚"
          : "其他";
    const showText = selectValue === "其他";
    const textValue = !isConcrete && current !== "" && current !== "其他" && current !== "不清楚" ? current : "";
    return (
      <div className="mt-2 space-y-2">
        <select
          value={selectValue}
          onChange={(e) => onChange(e.target.value)}
          className="w-full rounded-lg border border-zinc-200 p-2 text-sm focus:border-zinc-400 focus:outline-none"
        >
          <option value="">请选择…</option>
          {q.options.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
          {!q.options.includes("其他") && <option value="其他">其他</option>}
          {!q.options.includes("不清楚") && <option value="不清楚">不清楚</option>}
        </select>
        {showText && (
          <input
            type="text"
            value={textValue}
            onChange={(e) => onChange(e.target.value)}
            placeholder="请输入…"
            className="w-full rounded-lg border border-zinc-200 p-2 text-sm focus:border-zinc-400 focus:outline-none"
          />
        )}
      </div>
    );
  }

  if (q.inputType === "multi" && q.options) {
    const current = Array.isArray(value) ? value : [];
    return (
      <div className="mt-2 flex flex-wrap gap-3">
        {q.options.map((opt) => (
          <label key={opt} className="flex items-center gap-1.5 text-sm">
            <input
              type="checkbox"
              checked={current.includes(opt)}
              onChange={(e) => {
                const next = e.target.checked ? [...current, opt] : current.filter((x) => x !== opt);
                onChange(next);
              }}
              className="accent-zinc-900"
            />
            {opt}
          </label>
        ))}
      </div>
    );
  }

  // text（含未登记字段兜底）
  return (
    <textarea
      value={typeof value === "string" ? value : ""}
      onChange={(e) => onChange(e.target.value)}
      placeholder="请输入…"
      rows={2}
      className="mt-2 w-full rounded-lg border border-zinc-200 p-3 text-sm focus:border-zinc-400 focus:outline-none"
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
  const [error, setError] = useState<string | null>(null);

  async function analyze(nextInput: string, clarificationAnswer?: string) {
    setPhase("loading");
    setError(null);
    try {
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: nextInput, clarificationAnswer }),
      });
      const data = (await res.json()) as ApiResult;
      if (!res.ok || data.error) {
        setError(data.error ?? "请求失败，请稍后重试");
        setPhase("error");
        return;
      }
      if (data.status === "needs_clarification") {
        setQuestions(data.clarification?.questions ?? []);
        setAnswers({});
        setNotes("");
        setPhase("clarification");
        return;
      }
      setReport(data.report ?? null);
      setCandidates(data.advisor?.candidates ?? []);
      setPhase("completed");
    } catch {
      setError("网络错误，请稍后重试");
      setPhase("error");
    }
  }

  function handleStart() {
    const text = input.trim();
    if (!text) return;
    setLastInput(text);
    void analyze(text);
  }

  function buildAnswerText(): string {
    const parts: string[] = [];
    for (const q of questions) {
      const v = answers[q.field];
      const label = FIELD_LABEL[q.field] ?? q.field;
      if (Array.isArray(v)) {
        if (v.length === 0) continue;
        parts.push(`${label}：${v.join("、")}`);
      } else if (typeof v === "string" && v !== "") {
        // single_other 的「不清楚」表示跳过、「其他」且未填文本也跳过，均不写入答案。
        if (q.inputType === "single_other" && (v === "不清楚" || v === "其他")) continue;
        parts.push(`${label}：${v}`);
      }
    }
    if (notes.trim()) parts.push(`其他情况/补充说明：${notes.trim()}`);
    return parts.join("；");
  }

  function handleAnswer() {
    const text = buildAnswerText();
    if (!text) return;
    void analyze(lastInput, text);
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
    setError(null);
  }

  return (
    <div className="flex min-h-screen flex-col bg-zinc-50 text-zinc-900">
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto w-full max-w-3xl px-6 py-5">
          <h1 className="text-xl font-semibold">AI 保险顾问</h1>
          <p className="text-sm text-zinc-500">帮你梳理已有保障与保障缺口，分析结果仅供参考，不构成购买建议</p>
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-8">
        {phase === "idle" && (
          <section className="rounded-xl border border-zinc-200 bg-white p-6">
            <label className="text-sm font-medium" htmlFor="input">
              描述你的保障情况
            </label>
            <textarea
              id="input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="例如：我有社保，还有一份30万重疾险，想补充医疗和意外保障。"
              rows={4}
              className="mt-2 w-full rounded-lg border border-zinc-200 p-3 text-sm focus:border-zinc-400 focus:outline-none"
            />
            <button
              onClick={handleStart}
              className="mt-3 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700"
            >
              开始分析
            </button>
          </section>
        )}

        {phase === "loading" && <div className="py-16 text-center text-zinc-500">正在分析，请稍候…</div>}

        {phase === "clarification" && (
          <section className="space-y-5 rounded-xl border border-zinc-200 bg-white p-6">
            <h2 className="text-lg font-semibold">为了更准确地分析，请补充以下信息</h2>
            {questions.map((q) => (
              <div key={q.field} className="space-y-1">
                <div className="text-sm font-medium text-zinc-700">{q.question}</div>
                <QuestionControl
                  q={q}
                  value={answers[q.field]}
                  onChange={(v) => setAnswers((prev) => ({ ...prev, [q.field]: v }))}
                />
              </div>
            ))}
            <div className="space-y-1">
              <div className="text-sm font-medium text-zinc-700">其他情况 / 补充说明（可选）</div>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="还有什么想补充的，可以写在这里…"
                rows={3}
                className="mt-2 w-full rounded-lg border border-zinc-200 p-3 text-sm focus:border-zinc-400 focus:outline-none"
              />
            </div>
            <div className="flex gap-2">
              <button
                onClick={handleAnswer}
                className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700"
              >
                提交回答
              </button>
              <button
                onClick={reset}
                className="rounded-lg border border-zinc-200 px-4 py-2 text-sm text-zinc-600 hover:bg-zinc-100"
              >
                重新开始
              </button>
            </div>
          </section>
        )}

        {phase === "completed" && report && <ReportView report={report} candidates={candidates} onRestart={reset} />}

        {phase === "error" && (
          <section className="rounded-xl border border-red-200 bg-red-50 p-6">
            <h2 className="text-lg font-semibold text-red-700">出错了</h2>
            <p className="mt-2 text-sm text-red-600">{error}</p>
            <button
              onClick={reset}
              className="mt-4 rounded-lg border border-red-200 px-4 py-2 text-sm text-red-700 hover:bg-red-100"
            >
              重新开始
            </button>
          </section>
        )}
      </main>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-3 text-center">
      <div className="text-2xl font-semibold">{value}</div>
      <div className="mt-0.5 text-xs text-zinc-500">{label}</div>
    </div>
  );
}

function ReportView({
  report,
  candidates,
  onRestart,
}: {
  report: AdvisorReport;
  candidates: Candidate[];
  onRestart: () => void;
}) {
  const o = report.overview;
  return (
    <div className="space-y-6">
      <button onClick={onRestart} className="text-sm text-zinc-500 hover:text-zinc-700">
        ← 重新开始
      </button>

      <section className="rounded-xl border border-zinc-200 bg-white p-6">
        <h2 className="text-lg font-semibold">保障分析总结</h2>
        <p className="mt-2 text-zinc-700">{report.summary}</p>
      </section>

      <section className="grid grid-cols-2 gap-3">
        <Stat label="已有保障" value={String(report.existingCoverage.length)} />
        <Stat label="值得关注方向" value={String(o.gapCount)} />
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-6">
        <h2 className="text-lg font-semibold">已有保障</h2>
        {report.existingCoverage.length === 0 ? (
          <p className="mt-2 text-zinc-500">未识别到明确的已有保障</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {report.existingCoverage.map((c, i) => (
              <li key={i}>
                <div className="font-medium">{c.insuranceType ?? "其他已有保障"}</div>
                {c.insuranceType && (
                  <p className="mt-0.5 text-sm text-zinc-600">{INSURANCE_TYPE_PURPOSE[c.insuranceType]}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-6">
        <h2 className="text-lg font-semibold">值得关注的保障方向</h2>
        {report.gaps.length === 0 ? (
          <p className="mt-2 text-zinc-500">暂未发现值得关注的保障方向</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {report.gaps.map((g) => (
              <li key={g.type}>
                <div className="font-medium">{g.label}</div>
                <p className="mt-1 text-sm text-zinc-600">{gapUserReason(g)}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-zinc-200 bg-white p-6">
        <h2 className="text-lg font-semibold">可以进一步了解</h2>
        {candidates.length === 0 ? (
          <p className="mt-2 text-zinc-500">暂无可展示的候选产品</p>
        ) : (
          <ul className="mt-3 space-y-3">
            {candidates.map((c) => {
              const facts = c.relevantProductFacts;
              const detailUrl = getProductDetailUrl(c);
              const highlights = facts.coverage.slice(0, 3);
              const features = facts.differentiators.slice(0, 3);
              const risks = facts.riskNotes.slice(0, 2);
              return (
                <li key={c.productId} className="rounded-lg bg-zinc-50 p-4">
                  <div className="font-medium">{c.productName}</div>
                  <div className="mt-0.5 text-sm text-zinc-500">
                    {facts.insurer} · {c.insuranceType}
                  </div>
                  <p className="mt-1 text-sm text-zinc-600">{INSURANCE_TYPE_PURPOSE[c.insuranceType]}</p>

                  {highlights.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-zinc-500">核心保障</div>
                      <ul className="mt-1 space-y-0.5 text-sm text-zinc-700">
                        {highlights.map((h, i) => (
                          <li key={i}>• {h}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {features.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-zinc-500">产品特点</div>
                      <ul className="mt-1 space-y-0.5 text-sm text-zinc-700">
                        {features.map((f, i) => (
                          <li key={i}>• {f}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {risks.length > 0 && (
                    <div className="mt-3">
                      <div className="text-xs font-medium text-zinc-500">风险提示</div>
                      <ul className="mt-1 space-y-0.5 text-sm text-zinc-700">
                        {risks.map((r, i) => (
                          <li key={i}>• {r}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {detailUrl && (
                    <a
                      href={detailUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-3 inline-block rounded-lg border border-zinc-200 px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-100"
                    >
                      查看产品详情 →
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-2 text-xs text-zinc-400">产品信息仅供参考，不构成购买建议。</p>
      </section>

      {report.nextSteps.length > 0 && (
        <section className="rounded-xl border border-zinc-200 bg-white p-6">
          <h2 className="text-lg font-semibold">下一步</h2>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-zinc-600">
            {report.nextSteps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </section>
      )}

      <p className="text-xs text-zinc-400">以上分析基于你提供的信息，仅供参考，不构成购买建议。</p>
    </div>
  );
}
