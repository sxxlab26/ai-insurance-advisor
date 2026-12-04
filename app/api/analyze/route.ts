import { runWorkflow } from '@/lib/workflow';

/** 服务端 Node.js 运行时（依赖 process.env.XINYUN_API_KEY，不暴露给客户端） */
export const runtime = 'nodejs';

/**
 * POST /api/analyze
 * body: { input: string, clarificationAnswer?: string, baseRequirement?: StructuredRequirement }
 *
 * - 第 1 轮：只传 input，正常执行 M1，响应里带完整 requirement（前端存为快照）。
 * - 第 2 轮：额外回传 baseRequirement。校验通过则跳过 M1，直接以快照为基线合并答案，
 *   避免重新抽取导致已确认事实漂移（P4）。
 * - baseRequirement 缺省 / 非法 / 非对象：一律忽略并回退 M1，**不因此返回 4xx/5xx**，
 *   保证旧客户端与刷新页面的场景仍然可用。
 *
 * 快照含健康 / 家庭 / 收入等敏感信息，本路由不打印请求体，也不做任何持久化。
 */
export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是合法 JSON' }, { status: 400 });
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const input = payload.input;
  const clarificationAnswer = payload.clarificationAnswer;

  if (typeof input !== 'string' || input.trim() === '') {
    return Response.json({ error: '缺少或非法 input 字段（需为非空字符串）' }, { status: 400 });
  }
  if (clarificationAnswer !== undefined && typeof clarificationAnswer !== 'string') {
    return Response.json({ error: 'clarificationAnswer 必须是字符串' }, { status: 400 });
  }

  const answer = typeof clarificationAnswer === 'string' ? clarificationAnswer : undefined;

  // 只做形状预筛（是否对象）；字段级校验与归一化在 workflow 层统一完成，
  // 避免校验逻辑出现两份。非对象直接丢弃 → 回退 M1。
  const rawSnapshot = payload.baseRequirement;
  const baseRequirement =
    typeof rawSnapshot === 'object' && rawSnapshot !== null && !Array.isArray(rawSnapshot)
      ? rawSnapshot
      : undefined;

  try {
    const result = await runWorkflow(input, answer, {}, { baseRequirement });
    return Response.json(result);
  } catch (err) {
    console.error('[/api/analyze] 处理失败:', err);
    return Response.json({ error: '内部处理失败' }, { status: 500 });
  }
}
