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

/** 可注入依赖（默认用真实 M1/M2 与 Mock M3.5/M4 provider） */
export interface WorkflowDependencies {
  extractRequirement?: (input: string) => Promise<StructuredRequirement>;
  applyAnswer?: (requirement: StructuredRequirement, answer: string) => Promise<StructuredRequirement>;
  coverageResearchProvider?: CoverageResearchProvider;
  semanticMatchingProvider?: ProductSemanticMatchingProvider;
  products?: Product[];
}

/** 默认：真实 LLM 已有保障分析（生产路径）；测试可显式注入 Mock */
const defaultResearchProvider = new LlmCoverageResearchProvider();

/** 默认：真实 LLM 语义匹配（生产路径）；测试可显式注入 Mock */
const defaultSemanticProvider = new LlmProductSemanticMatchingProvider();

/**
 * 运行 M1→M5 全链路。
 * - 若 M2 判定需要澄清且未提供澄清回答：返回 needs_clarification，停止后续。
 * - 若提供了澄清回答：merge 后继续 M3-M5。
 * 只做单轮澄清，不实现 session / 多轮 / streaming。
 */
export async function runWorkflow(
  input: string,
  clarificationAnswer?: string,
  deps: WorkflowDependencies = {},
): Promise<WorkflowResult> {
  const extract = deps.extractRequirement ?? extractRequirement;
  const merge = deps.applyAnswer ?? applyAnswer;
  const researchProvider = deps.coverageResearchProvider ?? defaultResearchProvider;
  const semanticProvider = deps.semanticMatchingProvider ?? defaultSemanticProvider;
  const products = deps.products ?? getAllProducts();

  // M1
  let requirement = await extract(input);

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
  const report = buildAdvisorReport(requirement, gaps, existingCoverage, matching);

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
