/**
 * LLM 传输层（服务端专用）。
 *
 * 使用原生 fetch 直连芯云 AI 聚合平台（OpenAI-compatible Chat Completions API），不引入 SDK。
 * API Key 仅从 process.env.XINYUN_API_KEY 读取，绝不进入客户端 bundle 或源码常量。
 */

const MODEL = 'kimi-k3';
const API_URL = 'https://xinyuntoken.com/v1/chat/completions';

/**
 * 调一次 LLM，返回其文本输出。
 * 网络 / 鉴权 / 非 2xx 会抛错。
 */
export async function completeText(system: string, user: string): Promise<string> {
  const apiKey = process.env.XINYUN_API_KEY;
  if (!apiKey) {
    throw new Error('XINYUN_API_KEY 未配置');
  }

  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: 16000,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`LLM API ${res.status}: ${detail.slice(0, 500)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  return data.choices?.[0]?.message?.content ?? '';
}

/**
 * 调一次 LLM 并要求其输出 JSON，解析为 T。
 * 复用 completeText 的调用机制；解析失败抛错，由调用方决定兜底。
 */
export async function completeJson<T>(system: string, user: string): Promise<T> {
  const raw = await completeText(system, user);
  return parseJsonOutput<T>(raw);
}

/** 从 LLM 文本中提取并解析 JSON 对象（剥离代码块 / 前后缀，防御式） */
function parseJsonOutput<T>(raw: string): T {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

  try {
    return JSON.parse(text) as T;
  } catch {
    // 尝试提取首个 {...} 子串
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(text.slice(start, end + 1)) as T;
    }
    throw new Error('LLM 返回内容无法解析为 JSON');
  }
}
