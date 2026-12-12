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

/**
 * 超时与错误分类（P0-3）。
 * 用 mock fetch 模拟「永不返回」「非 2xx」「响应体非 JSON」，不真实调用上游。
 */
describe('lib/llm 超时与错误分类', () => {
  beforeEach(() => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** 模拟一个只会在 abort 时 reject 的挂起请求 */
  function hangingFetch() {
    return vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
  }

  it('超过 timeoutMs 时中止请求，抛 kind=timeout', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    const started = Date.now();
    await expect(completeText('s', 'u', { timeoutMs: 40 })).rejects.toMatchObject({
      name: 'LlmError',
      kind: 'timeout',
    });
    // 确实是超时触发，而不是别的分支（留一点调度余量）
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('请求传入 AbortSignal，超时后释放连接', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    await expect(completeText('s', 'u', { timeoutMs: 30 })).rejects.toBeTruthy();
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.signal as AbortSignal).aborted).toBe(true);
  });

  it('deadline 已过期时不再发起上游请求（预算耗尽保护）', async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      completeText('s', 'u', { deadline: Date.now() - 1000 }),
    ).rejects.toMatchObject({ kind: 'timeout' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('非 2xx 抛 kind=http 并保留状态码', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => 'rate limited',
      }),
    );
    await expect(completeText('s', 'u')).rejects.toMatchObject({
      kind: 'http',
      status: 429,
    });
  });

  it('响应体不是 JSON（如网关 HTML）→ kind=parse', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    );
    await expect(completeText('s', 'u')).rejects.toMatchObject({ kind: 'parse' });
  });

  it('网络层异常 → kind=network', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    await expect(completeText('s', 'u')).rejects.toMatchObject({ kind: 'network' });
  });

  it('模型返回空文本 → completeJson 抛 kind=parse（不静默返回空对象）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse('   ')));
    await expect(completeJson('s', 'u')).rejects.toMatchObject({ kind: 'parse' });
  });

  it('观测回调上报 label / 耗时 / token 用量', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"a":1}' } }],
          usage: { prompt_tokens: 1200, completion_tokens: 88, total_tokens: 1288 },
        }),
      }),
    );

    const records: Array<Record<string, unknown>> = [];
    await completeJson('s', 'u', { label: 'm1.extract', observer: (r) => records.push({ ...r }) });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      label: 'm1.extract',
      ok: true,
      usage: { promptTokens: 1200, completionTokens: 88, totalTokens: 1288 },
    });
    expect(records[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('失败时观测回调记录 kind，便于日志归因', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'oops' }),
    );
    const records: Array<Record<string, unknown>> = [];
    await expect(
      completeText('s', 'u', { label: 'm4.match', observer: (r) => records.push({ ...r }) }),
    ).rejects.toBeTruthy();
    expect(records).toEqual([
      expect.objectContaining({ label: 'm4.match', ok: false, kind: 'http', status: 500 }),
    ]);
  });

  it('观测回调自身抛错不影响主流程', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okResponse('你好')));
    const text = await completeText('s', 'u', {
      observer: () => {
        throw new Error('observer boom');
      },
    });
    expect(text).toBe('你好');
  });
});

/**
 * 输出完整性校验（M1 静默降级修复）。
 *
 * 修复前：`choices[0].message.content` 为 null / 空 / 半截 JSON 时一律 ok:true 并返回空串，
 * 上层 parse 兜底成 emptyOutput → 前端把一次模型失败展示成正常的澄清页（8 个空白问题），
 * 用户既看不到失败、也不会重试。这里固定「什么算成功、什么必须失败」。
 */
describe('lib/llm 输出完整性校验', () => {
  beforeEach(() => {
    vi.stubEnv('XINYUN_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  /** 带 finish_reason 的响应（缺省时不写该字段，模拟网关不返回） */
  function chatResponse(content: string | null, finishReason?: string | null) {
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            message: { content },
            ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
          },
        ],
      }),
    };
  }

  it('finish_reason=stop + 合法内容 → 正常返回（不把正常结束当失败）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse('{"a":1}', 'stop')));
    await expect(completeText('s', 'u')).resolves.toBe('{"a":1}');
  });

  it('finish_reason 缺省 / null / 其它正常取值（eos、end_turn）→ 仍视为成功', async () => {
    for (const reason of [undefined, null, 'eos', 'end_turn']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse('正常文本', reason)));
      await expect(completeText('s', 'u')).resolves.toBe('正常文本');
    }
  });

  it('finish_reason=length（输出被截断）→ 抛 kind=parse，绝不把半截 JSON 当成功', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse('{"profile":{"age":', 'length')));
    await expect(completeText('s', 'u')).rejects.toMatchObject({
      name: 'LlmError',
      kind: 'parse',
      detail: 'finish_reason=length',
    });
  });

  it('finish_reason=max_tokens（网关别名）→ 同样按截断失败', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse('{"a":1}', 'max_tokens')));
    await expect(completeText('s', 'u')).rejects.toMatchObject({ kind: 'parse' });
  });

  it('finish_reason=content_filter（内容被拦截）→ 抛 kind=parse', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse('', 'content_filter')));
    await expect(completeText('s', 'u')).rejects.toMatchObject({ kind: 'parse' });
  });

  it('content 为 null → 抛 kind=parse（不返回空字符串）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse(null, 'stop')));
    await expect(completeText('s', 'u')).rejects.toThrow('LLM 返回内容为空');
  });

  it('content 为空字符串 / 纯空白 → 抛 kind=parse', async () => {
    for (const content of ['', '   ', '\n\t ']) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(chatResponse(content, 'stop')));
      await expect(completeText('s', 'u')).rejects.toMatchObject({ kind: 'parse' });
    }
  });

  it('截断失败时观测记录 ok=false / kind=parse / usage（日志可归因）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"a":' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 1200, completion_tokens: 16000, total_tokens: 17200 },
        }),
      }),
    );
    const records: Array<Record<string, unknown>> = [];
    await expect(
      completeText('s', 'u', { label: 'm1.extract', observer: (r) => records.push({ ...r }) }),
    ).rejects.toBeTruthy();
    expect(records).toEqual([
      expect.objectContaining({
        label: 'm1.extract',
        ok: false,
        kind: 'parse',
        usage: { promptTokens: 1200, completionTokens: 16000, totalTokens: 17200 },
      }),
    ]);
  });
});
