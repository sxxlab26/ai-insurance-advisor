import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { completeText, completeJson } from '@/lib/llm';

/**
 * LLM 传输层测试（mock fetch，不真实调用芯云 API）。
 * 验证 OpenAI-compatible 请求格式与响应解析。
 */

function okResponse(content: string) {
  return {
    ok: true,
    json: async () => ({ choices: [{ message: { content } }] }),
  };
}

describe('lib/llm 传输层（芯云 OpenAI-compatible）', () => {
  beforeEach(() => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('completeText 发送 OpenAI-compatible 请求，并解析 choices[0].message.content', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse('你好'));
    vi.stubGlobal('fetch', fetchMock);

    const text = await completeText('system prompt', 'user input');

    expect(text).toBe('你好');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://xinyuntoken.com/v1/chat/completions');
    expect(init.method).toBe('POST');

    const headers = init.headers as Record<string, string>;
    expect(headers['content-type']).toBe('application/json');
    expect(headers['authorization']).toBe('Bearer test-key');

    const body = JSON.parse(init.body as string);
    expect(body.model).toBe('kimi-k3');
    expect(body.messages).toEqual([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'user input' },
    ]);
  });

  it('非 2xx 抛错', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => '{"error":{"message":"invalid token"}}',
      }),
    );
    await expect(completeText('s', 'u')).rejects.toThrow('LLM API 401');
  });

  it('缺少 XINYUN_API_KEY 时抛错', async () => {
    vi.stubEnv('XINYUN_API_KEY', '');
    await expect(completeText('s', 'u')).rejects.toThrow('XINYUN_API_KEY 未配置');
  });

  it('completeJson 解析 JSON 文本', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse('{"a":1}')));
    const obj = await completeJson<{ a: number }>('s', 'u');
    expect(obj).toEqual({ a: 1 });
  });
});
