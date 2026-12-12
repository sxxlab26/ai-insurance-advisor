import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HEARTBEAT_INTERVAL_MS,
  NDJSON_CONTENT_TYPE,
  NDJSON_MEDIA_TYPE,
  NdjsonChannel,
  acceptsNdjson,
  createAnalyzeStreamResponse,
  encodeNdjsonEvent,
  type AnalyzeStreamEvent,
} from '@/lib/analyze-stream';
import type { WorkflowResult } from '@/lib/workflow';

/** 最小可用的 WorkflowResult（流只做透传，不解释字段） */
const sampleResult = {
  status: 'completed',
  requirement: { primaryGoal: '医疗保障' },
  report: { sections: [] },
} as unknown as WorkflowResult;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeRequest(accept?: string): Request {
  return new Request('http://localhost/api/analyze', {
    method: 'POST',
    headers: accept ? { accept } : {},
    body: '{}',
  });
}

/** 把整条流读成事件数组（末尾半行也算，用于覆盖"最后一条不吞"） */
async function readAllEvents(response: Response): Promise<AnalyzeStreamEvent[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  buffer += decoder.decode();
  return buffer
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as AnalyzeStreamEvent);
}

/** 逐条读取：便于断言"run 还没结束时已经能读到 started" */
function openReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(): Promise<AnalyzeStreamEvent> {
      for (;;) {
        const idx = buffer.indexOf('\n');
        if (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line.length === 0) continue;
          return JSON.parse(line) as AnalyzeStreamEvent;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error('流已结束，但没有更多事件');
        buffer += decoder.decode(value, { stream: true });
      }
    },
    async rest(): Promise<AnalyzeStreamEvent[]> {
      const events: AnalyzeStreamEvent[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      buffer += decoder.decode();
      for (const line of buffer.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length > 0) events.push(JSON.parse(trimmed) as AnalyzeStreamEvent);
      }
      return events;
    },
    cancel: () => reader.cancel(),
  };
}

describe('NDJSON 编码', () => {
  it('每条事件都是合法 JSON，且以单个 \\n 结尾（无 \\r）', () => {
    const line = encodeNdjsonEvent({ type: 'heartbeat', elapsedMs: 5000 }, 7);

    expect(line.endsWith('\n')).toBe(true);
    expect(line.endsWith('\r\n')).toBe(false);
    expect(line.includes('\r')).toBe(false);

    const parsed = JSON.parse(line) as AnalyzeStreamEvent;
    expect(parsed).toEqual({ type: 'heartbeat', elapsedMs: 5000, seq: 7 });
  });

  it('多行拼接后可按行独立解析，seq 与内容一一对应', () => {
    const lines =
      encodeNdjsonEvent({ type: 'started', requestId: 'abc12345', round: 1, budgetMs: 190000 }, 0) +
      encodeNdjsonEvent({ type: 'heartbeat', elapsedMs: 5000 }, 1) +
      encodeNdjsonEvent({ type: 'result', data: sampleResult }, 2);

    const events = lines
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as AnalyzeStreamEvent);

    expect(events.map((e) => e.type)).toEqual(['started', 'heartbeat', 'result']);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(events[2]).toEqual({ type: 'result', data: sampleResult, seq: 2 });
  });
});

describe('Accept 协商', () => {
  it('只有显式声明 application/x-ndjson 才走流', () => {
    expect(acceptsNdjson(makeRequest(NDJSON_MEDIA_TYPE))).toBe(true);
    expect(acceptsNdjson(makeRequest('application/x-ndjson; charset=utf-8'))).toBe(true);
    expect(acceptsNdjson(makeRequest('text/html, Application/X-NDJSON'))).toBe(true);
  });

  it('缺省 / 通配 / 普通 JSON 一律走原有 JSON 路径', () => {
    expect(acceptsNdjson(makeRequest(undefined))).toBe(false);
    expect(acceptsNdjson(makeRequest('*/*'))).toBe(false);
    expect(acceptsNdjson(makeRequest('application/json'))).toBe(false);
    // 相似但不同的媒体类型不能被误判
    expect(acceptsNdjson(makeRequest('application/x-ndjson-seq'))).toBe(false);
  });
});

describe('NdjsonChannel 写入健壮性', () => {
  it('正常写入时按序递增 seq', () => {
    const written: string[] = [];
    const controller = {
      enqueue: (chunk: Uint8Array) => written.push(new TextDecoder().decode(chunk)),
      close: () => written.push('<close>'),
    } as unknown as ReadableStreamDefaultController<Uint8Array>;

    const channel = new NdjsonChannel(controller);
    expect(channel.write({ type: 'heartbeat', elapsedMs: 0 })).toBe(true);
    expect(channel.write({ type: 'heartbeat', elapsedMs: 1 })).toBe(true);
    channel.close();

    expect(written).toHaveLength(3);
    expect(JSON.parse(written[0]).seq).toBe(0);
    expect(JSON.parse(written[1]).seq).toBe(1);
    expect(written[2]).toBe('<close>');
  });

  it('enqueue 抛错时不向调用方冒泡，且后续写入短路', () => {
    const controller = {
      enqueue: () => {
        throw new TypeError('Invalid state: Controller is already closed');
      },
      close: () => {
        throw new TypeError('Invalid state');
      },
    } as unknown as ReadableStreamDefaultController<Uint8Array>;

    const channel = new NdjsonChannel(controller);

    expect(() => channel.write({ type: 'heartbeat', elapsedMs: 0 })).not.toThrow();
    expect(channel.write({ type: 'heartbeat', elapsedMs: 0 })).toBe(false);
    expect(channel.isClosed).toBe(true);
    expect(() => channel.close()).not.toThrow();
  });

  it('close 之后再写入返回 false，不抛异常', () => {
    const controller = {
      enqueue: () => undefined,
      close: () => undefined,
    } as unknown as ReadableStreamDefaultController<Uint8Array>;

    const channel = new NdjsonChannel(controller);
    channel.close();

    expect(channel.write({ type: 'result', data: sampleResult })).toBe(false);
    expect(() => channel.close()).not.toThrow();
  });
});

describe('createAnalyzeStreamResponse 时序', () => {
  it('started 在 run 完成前即可被读出', async () => {
    let release!: (value: WorkflowResult) => void;
    const gate = new Promise<WorkflowResult>((resolve) => {
      release = resolve;
    });

    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 1,
      budgetMs: 190000,
      startedAt: Date.now(),
      run: async () => ({ ok: true, result: await gate }),
    });

    const reader = openReader(response);
    const first = await reader.next();

    // run 仍挂起，但 started 已经到了
    expect(first).toEqual({
      type: 'started',
      requestId: 'abcd1234',
      round: 1,
      budgetMs: 190000,
      seq: 0,
    });

    release(sampleResult);
    const rest = await reader.rest();
    expect(rest.map((e) => e.type)).toEqual(['result']);
  });

  it('多个事件可连续读取，seq 单调递增', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 2,
      budgetMs: 210000,
      startedAt: Date.now(),
      run: async (hooks) => {
        hooks.stage?.({ stage: 'm3', round: 2, durationMs: 12, ok: true, llmCalls: 0 });
        hooks.llm?.({ label: 'm4.match', durationMs: 1000, ok: true });
        return { ok: true, result: sampleResult };
      },
    });

    const events = await readAllEvents(response);

    expect(events.map((e) => e.type)).toEqual(['started', 'stage', 'progress', 'result']);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
  });

  it('stage 事件如实反映"阶段已完成"，不伪装成开始', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 2,
      budgetMs: 210000,
      startedAt: Date.now(),
      run: async (hooks) => {
        hooks.stage?.({
          stage: 'm4',
          round: 2,
          durationMs: 93212,
          ok: true,
          llmCalls: 9,
          productsPassed: 9,
        });
        return { ok: true, result: sampleResult };
      },
    });

    const events = await readAllEvents(response);
    const stageEvent = events.find((e) => e.type === 'stage');

    expect(stageEvent).toMatchObject({
      type: 'stage',
      stage: 'm4',
      round: 2,
      ms: 93212,
      ok: true,
      llmCalls: 9,
      productsPassed: 9,
      errorKind: null,
    });
  });

  it('result 事件原样承载 WorkflowResult（深度相等，无裁剪）', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 1,
      budgetMs: 190000,
      startedAt: Date.now(),
      run: async () => ({ ok: true, result: sampleResult }),
    });

    const events = await readAllEvents(response);
    const resultEvent = events.find((e) => e.type === 'result');

    expect(resultEvent).toBeDefined();
    expect(resultEvent).toEqual({ type: 'result', data: sampleResult, seq: 1 });
  });

  it('run 返回错误时写 error 事件，且不写 result', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 2,
      budgetMs: 210000,
      startedAt: Date.now(),
      run: async () => ({
        ok: false,
        code: 'upstream_timeout',
        message: '模型响应超时，本次分析没有完成。可以稍后重试。',
        status: 504,
      }),
    });

    const events = await readAllEvents(response);

    expect(events.map((e) => e.type)).toEqual(['started', 'error']);
    expect(events[1]).toMatchObject({ code: 'upstream_timeout', status: 504 });
    expect(events.some((e) => e.type === 'result')).toBe(false);
  });

  it('run 意外抛异常时按统一映射收尾，不静默截断', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 1,
      budgetMs: 190000,
      startedAt: Date.now(),
      run: async () => {
        throw new Error('boom');
      },
    });

    const events = await readAllEvents(response);

    expect(events.map((e) => e.type)).toEqual(['started', 'error']);
    expect(events[1]).toMatchObject({ code: 'internal_error', status: 500 });
  });

  it('响应头：NDJSON 类型 + no-store/no-transform + 保留 x-request-id', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 1,
      budgetMs: 190000,
      startedAt: Date.now(),
      run: async () => ({ ok: true, result: sampleResult }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(NDJSON_CONTENT_TYPE);
    expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(response.headers.get('x-request-id')).toBe('abcd1234');

    await readAllEvents(response);
  });
});

describe('心跳', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('默认间隔为 5 秒', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBe(5000);
  });

  it('按间隔持续发送 heartbeat，并带递增的 elapsedMs', async () => {
    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 2,
      budgetMs: 210000,
      startedAt: Date.now(),
      heartbeatMs: 15,
      run: async () => {
        await sleep(150);
        return { ok: true, result: sampleResult };
      },
    });

    const events = await readAllEvents(response);
    const beats = events.filter((e) => e.type === 'heartbeat') as Array<{
      type: 'heartbeat';
      elapsedMs: number;
      seq: number;
    }>;

    expect(beats.length).toBeGreaterThanOrEqual(3);
    expect(beats[0].elapsedMs).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < beats.length; i += 1) {
      expect(beats[i].elapsedMs).toBeGreaterThanOrEqual(beats[i - 1].elapsedMs);
    }
    // 最后一条一定是 result，心跳在收尾前就停止
    expect(events[events.length - 1].type).toBe('result');
  });

  it('流结束后清理定时器，不再产生事件', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');

    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 1,
      budgetMs: 190000,
      startedAt: Date.now(),
      heartbeatMs: 10,
      run: async () => ({ ok: true, result: sampleResult }),
    });

    const events = await readAllEvents(response);
    expect(events[events.length - 1].type).toBe('result');
    expect(clearSpy).toHaveBeenCalled();

    // 关闭后再等几个心跳周期，不应有任何写入后的异常，也不应该有新事件
    await sleep(40);
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });
});

describe('客户端取消流', () => {
  it('取消后写入变 no-op，run 仍能正常完成（不抛异常）', async () => {
    let release!: (value: WorkflowResult) => void;
    const gate = new Promise<WorkflowResult>((resolve) => {
      release = resolve;
    });

    const response = createAnalyzeStreamResponse({
      requestId: 'abcd1234',
      round: 2,
      budgetMs: 210000,
      startedAt: Date.now(),
      heartbeatMs: 10,
      run: async (hooks) => {
        const result = await gate;
        // 取消之后业务仍会调用这两个 hook：必须安全无副作用
        hooks.stage?.({ stage: 'm4', round: 2, durationMs: 1, ok: true, llmCalls: 1 });
        hooks.llm?.({ label: 'm4.match', durationMs: 1, ok: true });
        return { ok: true, result };
      },
    });

    const reader = openReader(response);
    await reader.next(); // started
    await reader.cancel();

    release(sampleResult);
    await expect(gate).resolves.toBe(sampleResult);

    // 给异步收尾一点时间：任何 enqueue/close 异常都会在这里表现为 unhandled rejection
    await sleep(40);
  });
});
