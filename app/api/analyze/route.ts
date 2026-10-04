import { runWorkflow } from '@/lib/workflow';

/** 服务端 Node.js 运行时（依赖 process.env.ANTHROPIC_API_KEY，不暴露给客户端） */
export const runtime = 'nodejs';

/**
 * POST /api/analyze
 * body: { input: string, clarificationAnswer?: string }
 * 调 runWorkflow 跑 M1→M5，返回 WorkflowResult JSON。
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

  try {
    const result = await runWorkflow(input, answer);
    return Response.json(result);
  } catch (err) {
    console.error('[/api/analyze] 处理失败:', err);
    return Response.json({ error: '内部处理失败' }, { status: 500 });
  }
}
