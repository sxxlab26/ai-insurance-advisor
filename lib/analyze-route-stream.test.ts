/**
 * `/api/analyze` 路由层集成测试（JSON 兼容性 + NDJSON 流式两条路径）。
 *
 * 放在 lib/ 下是因为 vitest 只收集 `lib/**\/*.test.ts`；
 * 这条测试断言的是路由行为，不新增配置、不改动构建产出。
 *
 * 只 mock `runWorkflow`（业务执行），协议层、错误映射、日志都走真实实现。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmError, toApiError } from '@/lib/errors';
import type { WorkflowResult } from '@/lib/workflow';
import type { AnalyzeStreamEvent } from '@/lib/analyze-stream';

vi.mock('@/lib/workflow', () => ({ runWorkflow: vi.fn() }));

import { runWorkflow } from '@/lib/workflow';
import { POST } from '@/app/api/analyze/route';

const runWorkflowMock = vi.mocked(runWorkflow);

const sampleResult = {
  status: 'completed',
  requirement: { primaryGoal: '医疗保障', rawInput: '28岁，上海，有社保' },
  gaps: { gaps: [] },
  report: { sections: [{ title: '已有保障', body: '社保 + 公司补充医疗' }] },
} as unknown as WorkflowResult;

const clarificationResult = {
  status: 'needs_clarification',
  requirement: { primaryGoal: '医疗保障' },
  clarification: {
    round: 1,
    questions: [
      { field: 'incomeBand', question: '收入区间？', kind: 'single', options: ['10万以下'] },
    ],
  },
} as unknown as WorkflowResult;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询等待条件成立（避免固定 sleep 在并行跑测试时因调度抖动而偶发失败） */
async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error('waitFor 超时');
}

function makeRequest(body: unknown, accept?: string): Request {
  return new Request('http://localhost/api/analyze', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(accept ? { accept } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const streamRequest = (body: unknown = { input: '28岁，上海，稳定工作，有社保' }) =>
  makeRequest(body, 'application/x-ndjson');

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
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AnalyzeStreamEvent);
}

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
        if (done) throw new Error('流已结束');
        buffer += decoder.decode(value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

/** 让 mock 的 runWorkflow 在给定行为下执行；会转发 onStage / onLlmCall */
function mockWorkflow(behaviour: (options: unknown) => Promise<WorkflowResult>) {
  runWorkflowMock.mockImplementation(((
    _input: string,
    _answer: string | undefined,
    _deps: unknown,
    options: unknown,
  ) => behaviour(options)) as unknown as typeof runWorkflow);
}

let logs: Array<Record<string, unknown>> = [];
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logs = [];
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    const first = args[0];
    if (typeof first !== 'string') return;
    try {
      const parsed = JSON.parse(first) as Record<string, unknown>;
      if (parsed && parsed.tag === 'analyze') logs.push(parsed);
    } catch {
      /* 非结构化日志忽略 */
    }
  });
});

afterEach(() => {
  logSpy.mockRestore();
  runWorkflowMock.mockReset();
});

describe('默认 JSON 路径（不带 Accept）', () => {
  it('成功时返回与改造前一致的 JSON，并保留 x-request-id', async () => {
    mockWorkflow(async () => sampleResult);

    const response = await POST(makeRequest({ input: '28岁，上海' }));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('x-request-id')).toMatch(/^[a-z0-9]{8}$/i);
    await expect(response.json()).resolves.toEqual(sampleResult);

    // 结构化日志口径不变
    const evt = logs.map((l) => l.evt);
    expect(evt).toContain('done');
    expect(evt).not.toContain('fail');
  });

  it('workflow 抛错时仍返回原有状态码与错误结构', async () => {
    mockWorkflow(async () => {
      throw new LlmError('timeout', 'upstream timeout');
    });

    const response = await POST(makeRequest({ input: '28岁' }));
    const body = (await response.json()) as { error: string; code: string };

    expect(response.status).toBe(504);
    expect(body.code).toBe('upstream_timeout');
    expect(body.error).toBe(toApiError(new LlmError('timeout', 'x')).message);
    expect(logs.map((l) => l.evt)).toContain('fail');
  });

  it('请求体非法时仍是 400 JSON，且不执行业务', async () => {
    const response = await POST(makeRequest('not-json'));

    expect(response.status).toBe(400);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe('invalid_request');
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it('缺少 input 时仍是 400 JSON', async () => {
    const response = await POST(makeRequest({ input: '   ' }));

    expect(response.status).toBe(400);
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });
});

describe('NDJSON 流式路径（带 Accept）', () => {
  it('响应头为 NDJSON + 禁缓存，并保留 x-request-id', async () => {
    mockWorkflow(async () => sampleResult);

    const response = await POST(streamRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(response.headers.get('x-request-id')).toMatch(/^[a-z0-9]{8}$/i);

    await readAllEvents(response);
  });

  it('started 在 runWorkflow 完成之前就已经可读', async () => {
    let release!: (value: WorkflowResult) => void;
    mockWorkflow(() =>
      new Promise<WorkflowResult>((resolve) => {
        release = resolve;
      }),
    );

    const response = await POST(streamRequest());
    const reader = openReader(response);

    const first = await reader.next();
    expect(first.type).toBe('started');
    expect(first.seq).toBe(0);
    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    // 业务仍未返回，但 started 已经到达浏览器侧
    expect(logs.map((l) => l.evt)).not.toContain('done');

    release(sampleResult);
    await sleep(10);
  });
  it('stage / progress 事件来自真实回调，顺序与 seq 单调', async () => {
    mockWorkflow(async (options) => {
      const opts = options as {
        onStage?: (t: Record<string, unknown>) => void;
        onLlmCall?: (r: Record<string, unknown>) => void;
      };
      opts.onStage?.({ stage: 'm3', round: 2, durationMs: 5, ok: true, llmCalls: 0 });
      opts.onLlmCall?.({ label: 'm4.match', durationMs: 900, ok: true });
      opts.onStage?.({ stage: 'm4', round: 2, durationMs: 93212, ok: true, llmCalls: 9, productsPassed: 9 });
      return sampleResult;
    });

    const response = await POST(streamRequest({ input: 'x', baseRequirement: { a: 1 } }));
    const events = await readAllEvents(response);

    expect(events.map((e) => e.type)).toEqual([
      'started',
      'stage',
      'progress',
      'stage',
      'result',
    ]);
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(events[0]).toMatchObject({ type: 'started', round: 2, budgetMs: 210000 });
    expect(events[3]).toMatchObject({ type: 'stage', stage: 'm4', ms: 93212, llmCalls: 9 });
    expect(events[2]).toMatchObject({ type: 'progress', label: 'm4.match', ms: 900 });
  });

  it('completed 结果经流传输后与原 WorkflowResult 深度相等', async () => {
    mockWorkflow(async () => sampleResult);

    const response = await POST(streamRequest());
    const events = await readAllEvents(response);
    const resultEvent = events.find((e) => e.type === 'result');

    expect(resultEvent).toBeDefined();
    expect(resultEvent).toEqual({ type: 'result', data: sampleResult, seq: 1 });
    // 与 JSON 路径返回同一份数据
    expect((resultEvent as { data: unknown }).data).toEqual(sampleResult);
  });

  it('needs_clarification 结果原样传输（快照字段不丢）', async () => {
    mockWorkflow(async () => clarificationResult);

    const response = await POST(streamRequest());
    const events = await readAllEvents(response);
    const resultEvent = events.find((e) => e.type === 'result') as Extract<
      AnalyzeStreamEvent,
      { type: 'result' }
    >;

    expect(resultEvent.data).toEqual(clarificationResult);
    expect(resultEvent.data.status).toBe('needs_clarification');
    expect(resultEvent.data.clarification?.questions).toHaveLength(1);
  });

  it('workflow 错误映射为 error 事件，code/message/status 与 toApiError 一致', async () => {
    mockWorkflow(async () => {
      throw new LlmError('timeout', 'upstream timeout');
    });

    const response = await POST(streamRequest());
    const events = await readAllEvents(response);

    expect(events.map((e) => e.type)).toEqual(['started', 'error']);
    expect(events[1]).toMatchObject({
      type: 'error',
      code: 'upstream_timeout',
      message: toApiError(new LlmError('timeout', 'x')).message,
      status: 504,
    });
    // 错误路径仍然写 evt=fail，与 JSON 路径口径一致
    expect(logs.map((l) => l.evt)).toContain('fail');
    expect(logs.map((l) => l.evt)).not.toContain('done');
  });

  it('客户端取消流后，业务仍正常完成，且不会被误记为 evt=fail', async () => {
    let release!: (value: WorkflowResult) => void;
    mockWorkflow(() =>
      new Promise<WorkflowResult>((resolve) => {
        release = resolve;
      }),
    );

    const response = await POST(streamRequest());
    const reader = openReader(response);
    await reader.next(); // started
    await reader.cancel(); // 模拟客户端断开

    release(sampleResult);
    await waitFor(() => logs.some((l) => l.evt === 'done'));

    const evt = logs.map((l) => l.evt);
    expect(evt).toContain('done');
    expect(evt).not.toContain('fail');
    // 日志里的 done 仍记录完整业务状态
    const done = logs.find((l) => l.evt === 'done');
    expect(done).toMatchObject({ status: 'completed', llmCalls: 0 });
  });

  it('业务成功但客户端早已断开时，不产生任何未捕获异常', async () => {
    mockWorkflow(async () => sampleResult);

    const response = await POST(streamRequest());
    const reader = response.body!.getReader();
    await reader.cancel();

    await waitFor(() => logs.some((l) => l.evt === 'done'));
    expect(logs.some((l) => l.evt === 'fail')).toBe(false);
  });
});

describe('M4 可观测性日志（P0-1 / P0-2）', () => {
  it('m4.match 日志带 productId / poolIndex；其他阶段日志不带', async () => {
    mockWorkflow(async (options) => {
      const opts = options as {
        onStage?: (t: Record<string, unknown>) => void;
        onLlmCall?: (r: Record<string, unknown>) => void;
      };
      opts.onLlmCall?.({
        label: 'm4.match',
        durationMs: 90006,
        ok: false,
        kind: 'timeout',
        productId: 'demo-medical-a',
        poolIndex: 3,
      });
      opts.onLlmCall?.({ label: 'm35.research', durationMs: 12021, ok: true });
      opts.onStage?.({
        stage: 'm4',
        round: 2,
        durationMs: 90015,
        ok: true,
        llmCalls: 6,
        productsPassed: 6,
        failedCalls: 1,
        timeoutCalls: 1,
        degradedCalls: 1,
      });
      opts.onStage?.({ stage: 'm3', round: 2, durationMs: 0, ok: true, llmCalls: 0 });
      return sampleResult;
    });

    const response = await POST(makeRequest({ input: '28岁，上海' }));
    expect(response.status).toBe(200);

    const m4Llm = logs.find((l) => l.evt === 'llm' && l.label === 'm4.match');
    expect(m4Llm).toBeDefined();
    expect(m4Llm!.productId).toBe('demo-medical-a');
    expect(m4Llm!.poolIndex).toBe(3);
    expect(m4Llm!.kind).toBe('timeout');
    // 不含用户敏感信息 / Prompt / 凭据
    expect(JSON.stringify(m4Llm)).not.toContain('Bearer');
    // 字段集合固定（本次 mock 未提供 usage / status，故序列化后不存在这些键）
    expect(Object.keys(m4Llm!).sort()).toEqual(
      ['evt', 'kind', 'label', 'ms', 'ok', 'poolIndex', 'productId', 'requestId', 'tag'].sort(),
    );

    // 其他阶段的 llm 日志不带 M4 字段（JSON 序列化后连键都不存在）
    const m35Llm = logs.find((l) => l.evt === 'llm' && l.label === 'm35.research');
    expect(m35Llm).toBeDefined();
    expect('productId' in m35Llm!).toBe(false);
    expect('poolIndex' in m35Llm!).toBe(false);
  });

  it('m4 stage 日志带 failedCalls / timeoutCalls / degradedCalls；其他阶段不带', async () => {
    mockWorkflow(async (options) => {
      const opts = options as { onStage?: (t: Record<string, unknown>) => void };
      opts.onStage?.({
        stage: 'm4',
        round: 2,
        durationMs: 90015,
        ok: true,
        llmCalls: 6,
        productsPassed: 6,
        failedCalls: 1,
        timeoutCalls: 1,
        degradedCalls: 1,
      });
      opts.onStage?.({ stage: 'm3', round: 2, durationMs: 0, ok: true, llmCalls: 0 });
      return sampleResult;
    });

    await POST(makeRequest({ input: '28岁，上海' }));

    const m4 = logs.find((l) => l.evt === 'stage' && l.stage === 'm4');
    expect(m4).toBeDefined();
    expect(m4).toMatchObject({
      calls: 6,
      productsPassed: 6,
      failedCalls: 1,
      timeoutCalls: 1,
      degradedCalls: 1,
      ok: true,
    });

    const m3 = logs.find((l) => l.evt === 'stage' && l.stage === 'm3');
    expect(m3).toBeDefined();
    expect('failedCalls' in m3!).toBe(false);
    expect('timeoutCalls' in m3!).toBe(false);
    expect('degradedCalls' in m3!).toBe(false);
  });
});
