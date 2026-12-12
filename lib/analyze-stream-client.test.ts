/**
 * 前端 NDJSON 消费层测试。
 *
 * 刻意使用**真实** `ReadableStream` + `getReader()`（而不是只测字符串切分），
 * 因为线上故障恰恰出在「一个 chunk ≠ 一条事件」与「中文跨 chunk」这类真实流行为上。
 *
 * 空闲阈值相关用例一律用真实的 `setTimeout`（把阈值缩到几十毫秒），
 * 并用轮询等待而不是固定 sleep：并行跑测试时固定 sleep 不够稳。
 */
import { describe, expect, it } from 'vitest';
import {
  IDLE_WARN_MS,
  NdjsonLineBuffer,
  classifyLine,
  consumeAnalyzeResponse,
  isNdjsonResponse,
  parseEventLine,
  readNdjsonStream,
  type AnalyzeOutcome,
  type StreamDiagnostic,
} from '@/lib/analyze-stream-client';
import { CLIENT_TIMEOUT_MS } from '@/lib/ui-feedback';
import type { AnalyzeStreamEvent } from '@/lib/analyze-stream';

const encoder = new TextEncoder();
const ndjson = (event: Record<string, unknown>) => `${JSON.stringify(event)}\n`;

const startedEvent = {
  type: 'started',
  requestId: 'abcd1234',
  round: 2,
  budgetMs: 210000,
  seq: 0,
};
const heartbeatEvent = { type: 'heartbeat', elapsedMs: 5000, seq: 1 };
const stageEvent = {
  type: 'stage',
  stage: 'm4',
  round: 2,
  ms: 93212,
  ok: true,
  llmCalls: 9,
  productsPassed: 9,
  errorKind: null,
  seq: 2,
};
const progressEvent = {
  type: 'progress',
  label: 'm4.match',
  ms: 900,
  ok: true,
  kind: null,
  status: null,
  seq: 3,
};

const completedResult = {
  status: 'completed',
  requirement: { primaryGoal: '医疗保障' },
  report: { sections: [] },
};
const clarificationResult = {
  status: 'needs_clarification',
  requirement: { primaryGoal: '医疗保障' },
  clarification: {
    round: 1,
    questions: [{ field: 'incomeBand', question: '收入区间？' }],
  },
};

/** 一次把若干片段压进流再关闭：可控且可复现 */
function streamOf(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

/**
 * 可手动驱动的流：测试自己决定什么时候推数据、什么时候结束、什么时候报错。
 * 同时暴露底层 `cancel()` 的调用次数——用来证明「空闲诊断没有取消读取」。
 */
function controllableStream(): {
  stream: ReadableStream<Uint8Array>;
  push: (chunk: string) => void;
  close: () => void;
  fail: (reason: Error) => void;
  cancelCount: () => number;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancels = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancels += 1;
    },
  });

  return {
    stream,
    push: (chunk) => controller?.enqueue(encoder.encode(chunk)),
    close: () => controller?.close(),
    fail: (reason) => controller?.error(reason),
    cancelCount: () => cancels,
  };
}

function collect(): { events: AnalyzeStreamEvent[]; onEvent: (e: AnalyzeStreamEvent) => void } {
  const events: AnalyzeStreamEvent[] = [];
  return { events, onEvent: (e) => events.push(e) };
}

/** 收集诊断；同时把控制台刷屏挡住（默认实现会打 console.warn） */
function collectDiagnostics(): {
  diagnostics: StreamDiagnostic[];
  onDiagnostic: (d: StreamDiagnostic) => void;
} {
  const diagnostics: StreamDiagnostic[] = [];
  return { diagnostics, onDiagnostic: (d) => diagnostics.push(d) };
}

/** 轮询等待条件成立（不用固定 sleep：并行负载下固定 sleep 会不够） */
async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitUntil 等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('响应类型判定', () => {
  it('只有 NDJSON 的 content-type 才走流，JSON / HTML / 缺省都不走', () => {
    expect(isNdjsonResponse('application/x-ndjson')).toBe(true);
    expect(isNdjsonResponse('application/x-ndjson; charset=utf-8')).toBe(true);
    expect(isNdjsonResponse('Application/X-NDJSON')).toBe(true);
    expect(isNdjsonResponse('application/json')).toBe(false);
    expect(isNdjsonResponse('text/html; charset=utf-8')).toBe(false);
    expect(isNdjsonResponse(null)).toBe(false);
    expect(isNdjsonResponse(undefined)).toBe(false);
  });
});

describe('逐行解析（1–7）', () => {
  it('1. 单行完整事件可以被读出', async () => {
    const body = streamOf([ndjson({ type: 'result', data: completedResult, seq: 1 })]);
    const outcome = await readNdjsonStream(body);

    expect(outcome.kind).toBe('result');
  });

  it('2. 一个 chunk 里有多行事件时全部解析', async () => {
    const chunk =
      ndjson(startedEvent) + ndjson(heartbeatEvent) + ndjson({ type: 'result', data: completedResult, seq: 9 });
    const { events, onEvent } = collect();

    const outcome = await readNdjsonStream(streamOf([chunk]), { onEvent });

    expect(events.map((e) => e.type)).toEqual(['started', 'heartbeat', 'result']);
    expect(outcome.kind).toBe('result');
  });

  it('3. 一行 JSON 被拆到多个 chunk 里仍能还原', async () => {
    const line = ndjson({ type: 'result', data: completedResult, seq: 1 });
    const parts = [line.slice(0, 7), line.slice(7, 23), line.slice(23, 40), line.slice(40)];

    const { events, onEvent } = collect();
    const outcome = await readNdjsonStream(streamOf(parts), { onEvent });

    expect(events.map((e) => e.type)).toEqual(['result']);
    expect(outcome).toEqual({ kind: 'result', data: completedResult });
  });

  it('4. 中文 UTF-8 字符被 chunk 边界劈开时不出现乱码', async () => {
    const line = ndjson({
      type: 'error',
      code: 'upstream_timeout',
      message: '模型响应超时，本次分析没有完成。',
      status: 504,
      seq: 1,
    });
    const bytes = encoder.encode(line);
    // 找个非 ASCII 字节的位置切开，确保劈在汉字中间
    const cut = bytes.findIndex((b) => b > 0x7f) + 1;

    const { events, onEvent } = collect();
    const outcome = await readNdjsonStream(
      streamOf([bytes.slice(0, cut), bytes.slice(cut)]),
      { onEvent },
    );

    expect(events).toHaveLength(1);
    expect(outcome).toEqual({
      kind: 'stream-error',
      code: 'upstream_timeout',
      message: '模型响应超时，本次分析没有完成。',
      status: 504,
    });
  });

  it('5. 最后一行没有换行符也要解析', async () => {
    const body = streamOf([
      ndjson(startedEvent),
      JSON.stringify({ type: 'result', data: completedResult, seq: 1 }), // 无 \n
    ]);

    const outcome = await readNdjsonStream(body);

    expect(outcome).toEqual({ kind: 'result', data: completedResult });
  });

  it('6. 空行被忽略，不影响前后事件', async () => {
    const { events, onEvent } = collect();
    const outcome = await readNdjsonStream(
      streamOf([`\n\n${ndjson(startedEvent)}\n\n${ndjson({ type: 'result', data: completedResult, seq: 1 })}\n\n`]),
      { onEvent },
    );

    expect(events.map((e) => e.type)).toEqual(['started', 'result']);
    expect(outcome.kind).toBe('result');
  });

  it('7. 非法 JSON / 未知类型行被跳过，不毁掉整次读取', async () => {
    const { events, onEvent } = collect();
    const outcome = await readNdjsonStream(
      streamOf([
        ndjson(startedEvent),
        '{ 这不是 JSON\n',
        'null\n',
        '[1,2,3]\n',
        ndjson({ type: 'result', data: completedResult, seq: 4 }),
      ]),
      { onEvent, onDiagnostic: () => {} },
    );

    expect(events.map((e) => e.type)).toEqual(['started', 'result']);
    expect(outcome.kind).toBe('result');
  });

  it('parseEventLine 对空行 / 非法 JSON / 未知事件都返回 null', () => {
    expect(parseEventLine('')).toBeNull();
    expect(parseEventLine('   ')).toBeNull();
    expect(parseEventLine('{oops')).toBeNull();
    expect(parseEventLine('{"type":"unknown-event"}')).toBeNull();
    expect(parseEventLine('{"no":"type"}')).toBeNull();
    expect(parseEventLine('{"type":"heartbeat","elapsedMs":1,"seq":0}')).toEqual({
      type: 'heartbeat',
      elapsedMs: 1,
      seq: 0,
    });
  });

  it('classifyLine 区分空行 / 坏 JSON / 未知类型三种情况', () => {
    expect(classifyLine('\n').kind).toBe('empty');
    expect(classifyLine('   ').kind).toBe('empty');
    expect(classifyLine('{oops').kind).toBe('malformed');
    expect(classifyLine('{"type":"future-event"}').kind).toBe('unknown');
    expect(classifyLine('null').kind).toBe('unknown');
    expect(classifyLine('{"type":"heartbeat","elapsedMs":1,"seq":0}').kind).toBe('event');
  });

  it('NdjsonLineBuffer.flush 只吐出最后一行，且不重复', () => {
    const buffer = new NdjsonLineBuffer();
    expect(buffer.push(ndjson(heartbeatEvent))).toHaveLength(1);
    expect(buffer.push('{"type":"heartbeat"')).toHaveLength(0);
    expect(buffer.flush()).toEqual([]);
    expect(buffer.flush()).toEqual([]);
  });
});

describe('事件语义（8–14）', () => {
  it('8. started 事件带 requestId / round / budgetMs，且不改业务结果', async () => {
    const { events, onEvent } = collect();
    const outcome = await readNdjsonStream(
      streamOf([ndjson(startedEvent), ndjson({ type: 'result', data: completedResult, seq: 1 })]),
      { onEvent },
    );

    expect(events[0]).toMatchObject({
      type: 'started',
      requestId: 'abcd1234',
      round: 2,
      budgetMs: 210000,
    });
    expect(outcome.kind).toBe('result');
  });

  it('9. heartbeat 只表示连接存活，不影响结果判定', async () => {
    const { events, onEvent } = collect();
    const outcome = await readNdjsonStream(
      streamOf([
        ndjson(startedEvent),
        ndjson(heartbeatEvent),
        ndjson({ type: 'heartbeat', elapsedMs: 10000, seq: 2 }),
        ndjson({ type: 'result', data: completedResult, seq: 3 }),
      ]),
      { onEvent },
    );

    expect(events.filter((e) => e.type === 'heartbeat')).toHaveLength(2);
    expect(outcome.kind).toBe('result');
  });

  it('10. stage 事件（阶段已完成）被如实传递', async () => {
    const { events, onEvent } = collect();
    await readNdjsonStream(
      streamOf([ndjson(stageEvent), ndjson({ type: 'result', data: completedResult, seq: 5 })]),
      { onEvent },
    );

    expect(events[0]).toMatchObject({ type: 'stage', stage: 'm4', ms: 93212, ok: true });
  });

  it('11. progress 事件（单次调用完成）被如实传递', async () => {
    const { events, onEvent } = collect();
    await readNdjsonStream(
      streamOf([ndjson(progressEvent), ndjson({ type: 'result', data: completedResult, seq: 4 })]),
      { onEvent },
    );

    expect(events[0]).toMatchObject({ type: 'progress', label: 'm4.match', ms: 900 });
  });

  it('12. needs_clarification 结果原样透传（含 questions）', async () => {
    const outcome = await readNdjsonStream(
      streamOf([ndjson({ type: 'result', data: clarificationResult, seq: 1 })]),
    );

    expect(outcome.kind).toBe('result');
    if (outcome.kind !== 'result') return;
    expect(outcome.data).toEqual(clarificationResult);
    expect(outcome.data.clarification?.questions).toHaveLength(1);
  });

  it('13. completed 结果与 WorkflowResult 深度相等', async () => {
    const outcome = await readNdjsonStream(
      streamOf([ndjson({ type: 'result', data: completedResult, seq: 1 })]),
    );

    expect(outcome).toEqual({ kind: 'result', data: completedResult });
  });

  it('14. error 事件带 code / message / status，并立即停止等待 result', async () => {
    const outcome = await readNdjsonStream(
      streamOf([
        ndjson(startedEvent),
        ndjson({
          type: 'error',
          code: 'upstream_timeout',
          message: '模型响应超时，本次分析没有完成。可以稍后重试。',
          status: 504,
          seq: 1,
        }),
        // 故意再塞一个 result：收到 error 后不应再采纳
        ndjson({ type: 'result', data: completedResult, seq: 2 }),
      ]),
    );

    expect(outcome).toEqual({
      kind: 'stream-error',
      code: 'upstream_timeout',
      message: '模型响应超时，本次分析没有完成。可以稍后重试。',
      status: 504,
    });
  });
});

describe('空闲诊断（15–20）', () => {
  it('15. 空闲到点只记一次诊断，请求继续等待、不结束', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();
    let warnings = 0;

    const pending = readNdjsonStream(stream.stream, {
      idleWarnMs: 25,
      onDiagnostic,
      onIdleWarning: () => {
        warnings += 1;
      },
    });

    await waitUntil(() => diagnostics.some((d) => d.kind === 'idle'));

    expect(diagnostics.filter((d) => d.kind === 'idle')).toHaveLength(1);
    expect(warnings).toBe(1);
    expect(IDLE_WARN_MS).toBe(90_000);

    // 诊断之后请求必须仍然挂在那里（没有被判失败、也没有被结束）
    const raced = await Promise.race([
      pending.then(() => 'settled' as const),
      sleep(80).then(() => 'pending' as const),
    ]);
    expect(raced).toBe('pending');

    // 补一条 result：证明「诊断后继续读取」是有效的等待，不是濒死状态
    stream.push(ndjson({ type: 'result', data: completedResult, seq: 1 }));
    expect(await pending).toEqual({ kind: 'result', data: completedResult });
  });

  it('16. 诊断之后仍能继续解析后续事件', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();
    const { events, onEvent } = collect();

    const pending = readNdjsonStream(stream.stream, {
      idleWarnMs: 20,
      onDiagnostic,
      onEvent,
    });

    await waitUntil(() => diagnostics.some((d) => d.kind === 'idle'));

    stream.push(ndjson(heartbeatEvent) + ndjson(stageEvent) + ndjson({ type: 'result', data: completedResult, seq: 9 }));

    expect(await pending).toEqual({ kind: 'result', data: completedResult });
    expect(events.map((e) => e.type)).toEqual(['heartbeat', 'stage', 'result']);
  });

  it('17. 诊断不取消读取，也不 abort（两件事都不能做）', async () => {
    const controller = new AbortController();
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    const pending = readNdjsonStream(stream.stream, {
      signal: controller.signal,
      idleWarnMs: 20,
      onDiagnostic,
    });

    await waitUntil(() => diagnostics.some((d) => d.kind === 'idle'));

    expect(stream.cancelCount()).toBe(0);
    expect(controller.signal.aborted).toBe(false);

    // 让请求自然收尾（流结束且没有 result/error → incomplete，而不是失败）
    stream.close();
    expect(await pending).toEqual({ kind: 'incomplete', lastStage: null });
    expect(stream.cancelCount()).toBe(0);
  });

  it('18. 诊断之后收到 heartbeat：重新计时，且恢复日志只记一次', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    const pending = readNdjsonStream(stream.stream, { idleWarnMs: 25, onDiagnostic });

    await waitUntil(() => diagnostics.some((d) => d.kind === 'idle'));
    stream.push(ndjson(heartbeatEvent));
    await waitUntil(() => diagnostics.some((d) => d.kind === 'resumed'));

    // 再静默两个阈值周期：既不重复诊断，也不重复恢复日志
    await sleep(120);

    expect(diagnostics.filter((d) => d.kind === 'idle')).toHaveLength(1);
    expect(diagnostics.filter((d) => d.kind === 'resumed')).toHaveLength(1);

    stream.close();
    expect((await pending).kind).toBe('incomplete');
  });

  it('19. 诊断每次请求最多一次（长时间静默也只记一条）', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();
    let warnings = 0;

    const pending = readNdjsonStream(stream.stream, {
      idleWarnMs: 20,
      onDiagnostic,
      onIdleWarning: () => {
        warnings += 1;
      },
    });

    await waitUntil(() => warnings > 0);
    await sleep(100);

    expect(warnings).toBe(1);
    expect(diagnostics.filter((d) => d.kind === 'idle')).toHaveLength(1);

    stream.close();
    expect((await pending).kind).toBe('incomplete');
  });

  it('20. 非法 JSON 不重置空闲计时，也不会被当成事件', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();
    const { events, onEvent } = collect();

    const pending = readNdjsonStream(stream.stream, {
      idleWarnMs: 60,
      onDiagnostic,
      onEvent,
    });

    stream.push(ndjson(startedEvent));
    const noise = setInterval(() => stream.push('not-json\n'), 12);

    await waitUntil(() => diagnostics.some((d) => d.kind === 'idle'));
    clearInterval(noise);

    expect(diagnostics.filter((d) => d.kind === 'idle')).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(['started']);

    stream.close();
    expect((await pending).kind).toBe('incomplete');
  });
});

describe('噪声统计（21–22）', () => {
  it('21. 未知事件类型与坏 JSON 的计数正确，且只在结束时汇总一次', async () => {
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    const outcome = await readNdjsonStream(
      streamOf([
        ndjson(startedEvent),
        '{"type":"future-event"}\n', // 未知类型 1
        '{oops\n', // 坏 JSON 1
        'null\n', // 合法 JSON 但无 type → 未知 2
        '[1,2,3]\n', // 合法 JSON 但非事件对象 → 未知 3
        ndjson({ type: 'result', data: completedResult, seq: 8 }),
      ]),
      { onDiagnostic },
    );

    const noise = diagnostics.filter((d) => d.kind === 'noise');
    expect(noise).toHaveLength(1);
    expect(noise[0]).toMatchObject({ kind: 'noise', malformedLines: 1, unknownTypeLines: 3 });
    expect(outcome).toEqual({ kind: 'result', data: completedResult });
  });

  it('22. 全程合法事件不产生噪声诊断', async () => {
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    await readNdjsonStream(
      streamOf([ndjson(startedEvent), ndjson(heartbeatEvent), ndjson({ type: 'result', data: completedResult, seq: 2 })]),
      { onDiagnostic },
    );

    expect(diagnostics).toEqual([]);
  });
});

describe('终止条件（23–27）', () => {
  it('23. 诊断之后，240s 总超时仍然可以终止请求', async () => {
    const controller = new AbortController();
    const stream = controllableStream();
    let warnings = 0;

    const pending = readNdjsonStream(stream.stream, {
      signal: controller.signal,
      idleWarnMs: 20,
      onDiagnostic: () => {},
      onIdleWarning: () => {
        warnings += 1;
      },
    });

    await waitUntil(() => warnings > 0);
    expect(controller.signal.aborted).toBe(false);

    controller.abort();

    expect(await pending).toEqual({ kind: 'aborted' });
    expect(CLIENT_TIMEOUT_MS).toBe(240_000);
  });

  it('24. result 正常结束并清理空闲计时（之后不再有任何诊断）', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    const pending = readNdjsonStream(stream.stream, { idleWarnMs: 20, onDiagnostic });
    stream.push(ndjson(startedEvent));
    stream.push(ndjson({ type: 'result', data: completedResult, seq: 1 }));

    expect(await pending).toEqual({ kind: 'result', data: completedResult });

    await sleep(100);
    expect(diagnostics).toEqual([]);
  });

  it('25. error 正常结束并清理空闲计时（之后不再有任何诊断）', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    const pending = readNdjsonStream(stream.stream, { idleWarnMs: 20, onDiagnostic });
    stream.push(
      ndjson({ type: 'error', code: 'internal_error', message: '分析过程中出现内部错误。', status: 500, seq: 1 }),
    );

    expect((await pending).kind).toBe('stream-error');

    await sleep(100);
    expect(diagnostics).toEqual([]);
  });

  it('26. reader 真实报错仍走 read-error，不冒充 incomplete', async () => {
    const stream = controllableStream();
    const { diagnostics, onDiagnostic } = collectDiagnostics();

    const pending = readNdjsonStream(stream.stream, { idleWarnMs: 60, onDiagnostic });
    stream.push(ndjson(startedEvent));
    stream.fail(new Error('network reset'));

    expect(await pending).toEqual({ kind: 'read-error' });
    expect(diagnostics.filter((d) => d.kind === 'idle')).toHaveLength(0);
  });

  it('27. 重试不继承上一请求的诊断状态', async () => {
    const firstStream = controllableStream();
    const first = collectDiagnostics();
    const firstPending = readNdjsonStream(firstStream.stream, {
      idleWarnMs: 20,
      onDiagnostic: first.onDiagnostic,
    });
    await waitUntil(() => first.diagnostics.some((d) => d.kind === 'idle'));
    firstStream.close();
    expect((await firstPending).kind).toBe('incomplete');

    const secondStream = controllableStream();
    const second = collectDiagnostics();
    let secondWarnings = 0;
    const secondPending = readNdjsonStream(secondStream.stream, {
      idleWarnMs: 20,
      onDiagnostic: second.onDiagnostic,
      onIdleWarning: () => {
        secondWarnings += 1;
      },
    });

    await waitUntil(() => secondWarnings > 0);
    expect(second.diagnostics.filter((d) => d.kind === 'idle')).toHaveLength(1);

    // 新请求用自己的 reader / controller：能正常拿到 result
    secondStream.push(ndjson({ type: 'result', data: completedResult, seq: 1 }));
    expect(await secondPending).toEqual({ kind: 'result', data: completedResult });
  });
});

describe('旧路径与取消（28–32）', () => {
  it('28. 流结束但没有 result / error → incomplete（不能当成功）', async () => {
    const outcome = await readNdjsonStream(
      streamOf([ndjson(startedEvent), ndjson(stageEvent), ndjson({ type: 'heartbeat', elapsedMs: 5000, seq: 3 })]),
    );

    expect(outcome).toEqual({ kind: 'incomplete', lastStage: 'm4' });
  });

  it('29. 240s 总超时由 AbortSignal 触发 → aborted', async () => {
    const controller = new AbortController();
    const stream = controllableStream();
    const pending = readNdjsonStream(stream.stream, {
      signal: controller.signal,
      idleWarnMs: 5_000,
    });
    stream.push(ndjson(startedEvent));
    setTimeout(() => controller.abort(), 20);

    const outcome = await pending;

    expect(outcome).toEqual({ kind: 'aborted' });
    expect(CLIENT_TIMEOUT_MS).toBe(240_000);
  });

  it('30. 传入的信号已经 abort 时不再读取', async () => {
    const controller = new AbortController();
    controller.abort();

    const outcome = await readNdjsonStream(streamOf([ndjson(startedEvent)]), {
      signal: controller.signal,
    });

    expect(outcome).toEqual({ kind: 'aborted' });
  });

  it('31. 读取过程中被取消（模拟用户离开）→ aborted', async () => {
    const controller = new AbortController();
    const stream = controllableStream();
    const pending: Promise<AnalyzeOutcome> = readNdjsonStream(stream.stream, {
      signal: controller.signal,
      idleWarnMs: 5_000,
    });
    stream.push(ndjson(startedEvent));
    controller.abort();

    expect(await pending).toEqual({ kind: 'aborted' });
  });

  it('32. 非 NDJSON 的 4xx JSON 仍走旧解析逻辑', async () => {
    const response = new Response(
      JSON.stringify({ error: '请求体必须是合法 JSON', code: 'invalid_request' }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );

    const outcome = await consumeAnalyzeResponse(response);

    expect(outcome.kind).toBe('legacy-json');
    if (outcome.kind !== 'legacy-json') return;
    expect(outcome.resOk).toBe(false);
    expect(outcome.status).toBe(400);
    expect(outcome.data).toEqual({ error: '请求体必须是合法 JSON', code: 'invalid_request' });
  });

  it('33. 非 NDJSON 的 200 JSON 也不进流解析', async () => {
    const response = new Response(JSON.stringify(completedResult), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    const outcome = await consumeAnalyzeResponse(response);

    expect(outcome).toMatchObject({ kind: 'legacy-json', resOk: true, status: 200 });
  });

  it('34. NDJSON 响应走流解析', async () => {
    const response = new Response(
      streamOf([ndjson(startedEvent), ndjson({ type: 'result', data: completedResult, seq: 1 })]),
      { status: 200, headers: { 'content-type': 'application/x-ndjson; charset=utf-8' } },
    );

    const outcome = await consumeAnalyzeResponse(response);

    expect(outcome).toEqual({ kind: 'result', data: completedResult });
  });
});
