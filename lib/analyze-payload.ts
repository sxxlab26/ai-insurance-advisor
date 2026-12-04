/**
 * /api/analyze 请求体组装（P4-S1）
 *
 * 抽成纯函数的原因：快照的传递契约（何时带、何时不带）是 P4 的关键行为，
 * 但组件层测试需要 DOM 环境（项目未安装 testing-library，本轮也不允许加依赖）。
 * 放在这里可以让「没有快照 → 请求不带 baseRequirement」被真正测到，
 * 而不是只靠静态审查。
 */

import type { StructuredRequirement } from '@/lib/types';

/** POST /api/analyze 的请求体 */
export interface AnalyzeRequestBody {
  input: string;
  /** 澄清回答；第 1 轮不传 */
  clarificationAnswer?: string;
  /** 第 1 轮 M1 产物的快照；仅在澄清轮携带 */
  baseRequirement?: StructuredRequirement;
}

/**
 * 组装请求体。
 * - 快照为空（未产生 / 已 reset / 校验后清空）→ 不带该字段，服务端据此回退 M1；
 * - 快照存在 → 原样携带，由服务端做校验与归一化。
 */
export function buildAnalyzeBody(
  input: string,
  clarificationAnswer?: string,
  baseRequirement?: StructuredRequirement | null,
): AnalyzeRequestBody {
  const body: AnalyzeRequestBody = { input };
  if (clarificationAnswer !== undefined) body.clarificationAnswer = clarificationAnswer;
  if (baseRequirement) body.baseRequirement = baseRequirement;
  return body;
}
