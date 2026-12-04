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

import { extractRequirement } from '@/lib/extraction';
import { coerceRequirementSnapshot } from '@/lib/requirement-snapshot';
import { applyAnswer, decideClarification } from '@/lib/clarification';
import { analyzeGaps } from '@/lib/gap';
import {
  analyzeExistingCoverage,
  type CoverageResearchProvider,
} from '@/lib/coverage-research';
import {
  matchProducts,
  type ProductSemanticMatchingProvider,
} from '@/lib/product-matching';
import {
  LlmCoverageResearchProvider,
  LlmProductSemanticMatchingProvider,
} from '@/lib/llm-providers';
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
  extractRequirement?: (input: string) => Promise<StructuredRequirement>;
  applyAnswer?: (requirement: StructuredRequirement, answer: string) => Promise<StructuredRequirement>;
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
}

/** 默认：真实 LLM 已有保障分析（生产路径）；测试可显式注入 Mock */
const defaultResearchProvider = new LlmCoverageResearchProvider();

/** 默认：真实 LLM 语义匹配（生产路径）；测试可显式注入 Mock */
const defaultSemanticProvider = new LlmProductSemanticMatchingProvider();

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
  const extract = deps.extractRequirement ?? extractRequirement;
  const merge = deps.applyAnswer ?? applyAnswer;
  const researchProvider = deps.coverageResearchProvider ?? defaultResearchProvider;
  const semanticProvider = deps.semanticMatchingProvider ?? defaultSemanticProvider;
  const products = deps.products ?? getAllProducts();

  // M1：第 1 轮（或快照不可用时）才执行真实提取。
  // 快照路径下不再调用 M1 —— 这是 P4 的核心修复：已确认事实不因重新抽取而漂移。
  const baseRequirement = coerceRequirementSnapshot(options.baseRequirement);
  let requirement: StructuredRequirement = baseRequirement ?? (await extract(input));

  // M2：判定是否需要澄清
  const questions = decideClarification(requirement);
  if (questions.length > 0) {
    if (clarificationAnswer === undefined || clarificationAnswer.trim() === '') {
      return {
        status: 'needs_clarification',
        requirement,
        clarification: { questions },
      };
    }
    requirement = await merge(requirement, clarificationAnswer);
  }

  // M3
  const gaps = analyzeGaps(requirement);

  // M3.5
  const existingCoverage = await analyzeExistingCoverage(requirement, gaps, researchProvider);

  // M4
  const matching = await matchProducts(requirement, gaps, existingCoverage, products, semanticProvider);

  // M5
  const candidates = selectCandidates(matching, products);
  const summary = buildCandidateSummary(matching, candidates);
  // 把实际候选传给报告层：下一步建议必须与页面展示的候选产品一致
  const report = buildAdvisorReport(requirement, gaps, existingCoverage, matching, candidates);

  return {
    status: 'completed',
    requirement,
    gaps,
    existingCoverage,
    matching,
    advisor: { candidates, summary },
    report,
  };
}
