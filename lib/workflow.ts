/**
 * M1→M5 最小 Workflow（Orchestrator）。
 *
 * 职责：仅「连接模块」，不重新实现任何业务逻辑。
 *
 * 调用链：
 *   M1 extractRequirement → M2 decideClarification/merge → M3 analyzeGaps
 *   → M3.5 analyzeExistingCoverage → M4 matchProducts → M5 selectCandidates/buildCandidateSummary
 *
 * 生产路径：M1/M2/M3.5/M4 默认使用真实 LLM（Kimi-K3）；M3.5 不接 Web Search / RAG / 数据库。
 * 测试通过依赖注入替换为 mock，以便在没有 API Key 的情况下验证 M1→M5 数据流。
 */

import { extractRequirement, type ExtractRequirementOptions } from '@/lib/extraction';
import { coerceRequirementSnapshot } from '@/lib/requirement-snapshot';
import { applyAnswer, decideClarification, type ApplyAnswerOptions } from '@/lib/clarification';
import { analyzeGaps } from '@/lib/gap';
import {
  analyzeExistingCoverage,
  type CoverageResearchProvider,
} from '@/lib/coverage-research';
import {
  isDegradedMatch,
  matchProducts,
  type ProductSemanticMatchingProvider,
} from '@/lib/product-matching';
import {
  LlmCoverageResearchProvider,
  LlmProductSemanticMatchingProvider,
} from '@/lib/llm-providers';
import { LocalKnowledgeRetriever } from '@/lib/knowledge-base';
import { LlmError, WorkflowBudgetError } from '@/lib/errors';
import type { LlmCallObserver } from '@/lib/llm';
import { buildCandidateSummary, selectCandidates } from '@/lib/product-advisor';
import { buildAdvisorReport } from '@/lib/advisor-report';
import { getAllProducts } from '@/lib/catalog';
import type {
  AdvisorReport,
  Candidate,
  CandidateSummary,
  ClarificationQuestion,
  ExistingCoverageAnalysis,
  GapAnalysis,
  Product,
  ProductMatchingResult,
  StructuredRequirement,
} from '@/lib/types';

/** 澄清请求（透传 M2 的结构化 ClarificationQuestion，不拍平为文案） */
export interface WorkflowClarification {
  questions: ClarificationQuestion[];
}

/** M5 层输出（候选 + 摘要） */
export interface WorkflowAdvisor {
  candidates: Candidate[];
  summary: CandidateSummary;
}

/** Workflow 输出 */
export interface WorkflowResult {
  status: 'needs_clarification' | 'completed';
  requirement: StructuredRequirement;
  clarification?: WorkflowClarification;
  gaps?: GapAnalysis;
  existingCoverage?: ExistingCoverageAnalysis[];
  matching?: ProductMatchingResult;
  advisor?: WorkflowAdvisor;
  report?: AdvisorReport;
}

/**
 * 可注入依赖。
 * 生产默认：M1（extractRequirement）/ M2（applyAnswer）/ M3.5（LlmCoverageResearchProvider）/
 * M4（LlmProductSemanticMatchingProvider）全部走真实 LLM；测试可显式注入 Mock 替换任意一层。
 */
export interface WorkflowDependencies {
  extractRequirement?: (
    input: string,
    options?: ExtractRequirementOptions,
  ) => Promise<StructuredRequirement>;
  applyAnswer?: (
    requirement: StructuredRequirement,
    answer: string,
    options?: ApplyAnswerOptions,
  ) => Promise<StructuredRequirement>;
  coverageResearchProvider?: CoverageResearchProvider;
  semanticMatchingProvider?: ProductSemanticMatchingProvider;
  products?: Product[];
}

/** 单次运行的可选输入（与依赖注入分开：这些是请求数据，不是可替换实现） */
export interface WorkflowOptions {
  /**
   * 第 1 轮 M1 产物的需求快照（客户端回传，属不可信输入）。
   * 校验通过时跳过 M1 直接沿用，避免多轮重新抽取导致已确认事实漂移（P4）。
   * 缺省 / 校验失败 → 回退到正常的 M1 提取流程。
   */
  baseRequirement?: unknown;
  /**
   * 本次 HTTP 请求的硬截止时间（epoch ms）。
   * 到达后不再启动新阶段，抛 WorkflowBudgetError，避免函数被平台硬杀。
   */
  deadline?: number;
  /** 阶段级耗时回调（成功与失败都会调用），供路由层写结构化日志 */
  onStage?: (trace: WorkflowStageTrace) => void;
  /** 单次模型调用级回调（耗时 / 成败 / token） */
  onLlmCall?: LlmCallObserver;
}

/** 阶段标识（与 M1–M5 对齐；m35 表示 M3.5） */
export type WorkflowStageName = 'm1' | 'm2' | 'm3' | 'm35' | 'm4' | 'm5';

/** 一个阶段的耗时与结果摘要（不含任何用户数据，可安全写入日志） */
export interface WorkflowStageTrace {
  stage: WorkflowStageName;
  /** 1 = 首次需求识别；2 = 澄清后完整分析 */
  round: 1 | 2;
  durationMs: number;
  ok: boolean;
  /** 本阶段实际发生的模型调用次数 */
  llmCalls?: number;
  /** M4：通过硬过滤、进入语义匹配的产品数 */
  productsPassed?: number;
  /**
   * M4：**传输层**调用失败次数（`LlmCallRecord.ok === false`）。
   *
   * 只覆盖「请求没有拿到可用响应」：超时 / 网络 / 上游非 2xx / 空内容 / 截断 / 预算耗尽。
   * 它**不等于**「语义处理失败数」——上游返回 200 但正文不是合法 JSON 时，
   * 传输层已经记 `ok=true`（`completeJson` 随后的解析失败不会再上报一次），
   * 这种结果只体现在 `degradedCalls` 里。
   * 因此 `failedCalls === 0` 只能读成「传输层没有失败」，**不能**读成「所有结果都拿到了模型判断」。
   * 与 llmCalls 口径不同：llmCalls 记「发起过几次」，failedCalls 记「传输层失败过几次」。
   * 仅 M4 写入，其他阶段该字段不出现（保持既有日志形状）。
   */
  failedCalls?: number;
  /** M4：`failedCalls` 中因超时（含预算耗尽）失败的次数，恒为 failedCalls 的子集 */
  timeoutCalls?: number;
  /**
   * M4：最终使用降级兜底的产品数量（口径是**结果**，不是调用）。
   *
   * 判定条件与报告层共用 `isDegradedMatch`：matchedNeeds 为空 + unknownAreas 带
   * 「未完成匹配」标记。这些产品仍完整保留在 matches 中（不丢记录、不判 not_matched）。
   * 与 failedCalls 无等式关系：`degradedCalls` 可能大于 `llmCalls - failedCalls`。
   */
  degradedCalls?: number;
  /** 失败分类（ok=false 时）：model 侧用 LlmErrorKind，预算用 budget_exceeded */
  errorKind?: string;
}

/** 默认共享的本地知识检索器（文档懒加载，跨请求复用同一份缓存） */
const defaultKnowledgeRetriever = new LocalKnowledgeRetriever();

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * 运行 M1→M5 全链路。
 * - 若 M2 判定需要澄清且未提供澄清回答：返回 needs_clarification，停止后续。
 * - 若提供了澄清回答：merge 后继续 M3-M5。
 * - 若传入了有效的需求快照（第 2 轮）：跳过 M1，直接以快照为基线做增量合并。
 * 只做单轮澄清，不实现 session / 多轮 / streaming。
 */
export async function runWorkflow(
  input: string,
  clarificationAnswer?: string,
  deps: WorkflowDependencies = {},
  options: WorkflowOptions = {},
): Promise<WorkflowResult> {
  const deadline = typeof options.deadline === 'number' ? options.deadline : undefined;
  const requestStartedAt = Date.now();
  const baseRequirement = coerceRequirementSnapshot(options.baseRequirement);
  const round: 1 | 2 = baseRequirement ? 2 : 1;

  // 维度一：模型调用计数与观测（不改变任何业务结果）
  let stageCalls = 0;
  let stageFailedCalls = 0;
  let stageTimeoutCalls = 0;
  const observe: LlmCallObserver = (record) => {
    stageCalls += 1;
    if (!record.ok) {
      stageFailedCalls += 1;
      if (record.kind === 'timeout') stageTimeoutCalls += 1;
    }
    try {
      options.onLlmCall?.(record);
    } catch {
      // 观测回调异常绝不影响分析主流程
    }
  };

  const emit = (trace: WorkflowStageTrace): void => {
    try {
      options.onStage?.(trace);
    } catch {
      // 同上：日志失败不影响分析
    }
  };

  /**
   * 阶段包装：统一计时、计数、失败归类，并在启动前检查整体预算。
   * 只做观测与预算控制，不改变任何阶段的输入输出。
   */
  async function stage<T>(
    name: WorkflowStageName,
    fn: () => Promise<T> | T,
    detail?: (out: T) => Pick<WorkflowStageTrace, 'productsPassed' | 'degradedCalls'>,
  ): Promise<T> {
    if (deadline !== undefined && Date.now() >= deadline) {
      emit({ stage: name, round, durationMs: 0, ok: false, llmCalls: 0, errorKind: 'budget_exceeded' });
      throw new WorkflowBudgetError(name, Date.now() - requestStartedAt);
    }
    stageCalls = 0;
    stageFailedCalls = 0;
    stageTimeoutCalls = 0;
    const startedAt = now();
    // 失败 / 超时调用计数只对 M4 输出：`ok`（阶段没抛错）、`failedCalls`（传输层失败数）、
    // `degradedCalls`（没拿到真实模型判断的结果数）是三个不同口径，M4 需要能分别看到；
    // 其他阶段维持原有日志字段不变。
    // 注意：必须在 emit 时（而不是 fn() 之前）读取计数，否则会拿到初始值 0。
    const callHealth = (): Pick<WorkflowStageTrace, 'failedCalls' | 'timeoutCalls'> =>
      name === 'm4'
        ? { failedCalls: stageFailedCalls, timeoutCalls: stageTimeoutCalls }
        : {};
    try {
      const out = await fn();
      emit({
        stage: name,
        round,
        durationMs: Math.round(now() - startedAt),
        ok: true,
        llmCalls: stageCalls,
        ...callHealth(),
        ...(detail ? detail(out) : {}),
      });
      return out;
    } catch (err) {
      emit({
        stage: name,
        round,
        durationMs: Math.round(now() - startedAt),
        ok: false,
        llmCalls: stageCalls,
        ...callHealth(),
        errorKind:
          err instanceof LlmError
            ? err.kind
            : err instanceof WorkflowBudgetError
              ? 'budget_exceeded'
              : 'internal',
      });
      throw err;
    }
  }

  const extract = deps.extractRequirement ?? extractRequirement;
  const merge = deps.applyAnswer ?? applyAnswer;
  // provider 按请求构造：把「整体预算」与「调用观测」注入模型层，
  // 业务逻辑（提示词 / 归一化 / 降级规则）完全不变。
  const researchProvider =
    deps.coverageResearchProvider ?? new LlmCoverageResearchProvider({ deadline, observer: observe });
  const semanticProvider =
    deps.semanticMatchingProvider ??
    new LlmProductSemanticMatchingProvider(defaultKnowledgeRetriever, { deadline, observer: observe });
  const products = deps.products ?? getAllProducts();

  // M1：第 1 轮（或快照不可用时）才执行真实提取。
  // 快照路径下不再调用 M1 —— 这是 P4 的核心修复：已确认事实不因重新抽取而漂移。
  let requirement: StructuredRequirement =
    baseRequirement ??
    (await stage('m1', () => extract(input, { deadline, observer: observe })));

  // M2：判定是否需要澄清（纯确定性，不调用模型）
  const { questions, merged } = await stage('m2', async () => {
    const qs = decideClarification(requirement);
    if (qs.length > 0 && clarificationAnswer !== undefined && clarificationAnswer.trim() !== '') {
      return {
        questions: qs,
        merged: await merge(requirement, clarificationAnswer, { deadline, observer: observe }),
      };
    }
    return { questions: qs, merged: null as StructuredRequirement | null };
  });

  if (questions.length > 0) {
    if (merged === null) {
      return {
        status: 'needs_clarification',
        requirement,
        clarification: { questions },
      };
    }
    requirement = merged;
  }

  // M3（纯确定性）
  const gaps = await stage('m3', () => analyzeGaps(requirement));

  // M3.5（受控并发）
  const existingCoverage = await stage('m35', () =>
    analyzeExistingCoverage(requirement, gaps, researchProvider),
  );

  // M4（硬过滤确定性 + 语义匹配受控并发）
  // productsPassed = 通过硬过滤、进入语义匹配的产品数（不是「模型判定匹配成功」的产品数）；
  // degradedCalls = 其中使用了降级兜底（未获得真实模型判断）的数量。
  const matching = await stage(
    'm4',
    () => matchProducts(requirement, gaps, existingCoverage, products, semanticProvider),
    (out) => ({
      productsPassed: out.matches.length,
      degradedCalls: out.matches.filter((m) => isDegradedMatch(m)).length,
    }),
  );

  // M5（纯确定性装配，不调用模型）
  const advisor = await stage('m5', () => {
    const candidates = selectCandidates(matching, products);
    const summary = buildCandidateSummary(matching, candidates);
    // 把实际候选传给报告层：下一步建议必须与页面展示的候选产品一致
    const report = buildAdvisorReport(requirement, gaps, existingCoverage, matching, candidates);
    return { candidates, summary, report };
  });

  return {
    status: 'completed',
    requirement,
    gaps,
    existingCoverage,
    matching,
    advisor: { candidates: advisor.candidates, summary: advisor.summary },
    report: advisor.report,
  };
}
