/**
 * 前端 NDJSON 消费层（浏览器与单元测试共用，无 React 依赖）。
 *
 * 职责边界：只负责「把 HTTP 响应变成结构化结果」——分帧、解码、超时、取消、异常归类。
 * 不做任何业务判断（澄清 / 报告 / 快照都不在这里），也不决定界面文案。
 *
 * 关键约束（每一条都对应线上真实故障）：
 * - 一个网络 chunk ≠ 一条事件：必须自己缓存半行，跨 chunk 拼接；
 * - 中文是多字节：必须用 `TextDecoder` 的 `{ stream: true }` 增量解码，
 *   否则截断在字符中间会产生乱码，进而让整行 JSON 解析失败；
 * - 最后一行的 `\n` 可能缺失：流结束时要把残余缓冲区当作最后一行处理；
 * - 流结束但没有 `result` / `error`：属于**不完整响应**，绝不能当成功；
 * - 有两种响应形态：旧的一次性 JSON（400/5xx 提前返回）与 NDJSON 流，
 *   只能靠 `content-type` 区分，绝不能把 JSON 当 NDJSON 逐行解析。
 *
 * 空闲阈值语义（重要）：
 * 服务端每 5s 发心跳，但 Vercel / 中间层可能攒批，浏览器未必按时收到。
 * 「90s 没有消息」因此**不能**证明后端已经停止——所以这里只做诊断（记一次日志 + 提示用户仍在等待），
 * 不 cancel、不 abort、不判失败。真正的终止只有两条：240s 总超时、reader 真实报错。
 */
import type {
  AnalyzeErrorEvent,
  AnalyzeResultEvent,
  AnalyzeStreamEvent,
} from '@/lib/analyze-stream';
import type { WorkflowResult } from '@/lib/workflow';

/** 事件类型对外透出：调用方只需依赖本模块，不必再引服务端协议文件（type-only，不进 bundle） */
export type { AnalyzeStreamEvent };

/**
 * 空闲诊断阈值：只有收到**合法事件**才重新计时。
 *
 * 到点**只诊断**：记一次 idle 诊断并让界面提示「仍在等待」，
 * 不取消读取、不 abort、不置失败——请求继续等 result / error / 读错误 / 240s 总超时。
 */
export const IDLE_WARN_MS = 90_000;

const KNOWN_EVENT_TYPES = new Set([
  'started',
  'heartbeat',
  'stage',
  'progress',
  'result',
  'error',
]);

/** 是否为已知协议事件（未知 type 一律忽略，保证前向兼容） */
export function isStreamEvent(value: unknown): value is AnalyzeStreamEvent {
  if (typeof value !== 'object' || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && KNOWN_EVENT_TYPES.has(type);
}

/**
 * 一行的归类结果。
 *
 * 之所以把「空行 / 坏 JSON / 未知类型」分成三种而不是统一 null：
 * 前两种只是噪声（悄悄忽略即可），第三种是协议演进信号，值得计数；
 * 而三者的共同点是——都**不算**连接还在活动，都不重置空闲计时。
 */
export type ParsedLine =
  | { kind: 'event'; event: AnalyzeStreamEvent }
  | { kind: 'empty' }
  | { kind: 'malformed' }
  | { kind: 'unknown' };

/** 解析一行，永不抛异常 */
export function classifyLine(line: string): ParsedLine {
  const trimmed = line.trim();
  if (trimmed === '') return { kind: 'empty' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'malformed' };
  }
  return isStreamEvent(parsed) ? { kind: 'event', event: parsed } : { kind: 'unknown' };
}

/**
 * 解析一行。空行、非法 JSON、未知事件都返回 null（不抛异常）。
 * 刻意不用「解析失败即中断」：一行噪声不该毁掉整次分析，
 * 真正重要的是「最终有没有拿到 result / error」。
 */
export function parseEventLine(line: string): AnalyzeStreamEvent | null {
  const parsed = classifyLine(line);
  return parsed.kind === 'event' ? parsed.event : null;
}

/** 噪声计数（只用于诊断日志，不参与任何判定） */
export interface LineStats {
  /** 非空但 JSON 解析失败的行数 */
  malformedLines: number;
  /** JSON 合法但 type 不在协议白名单内的行数 */
  unknownTypeLines: number;
}

/**
 * 增量分帧器：喂字符串片段，吐出完整行对应的事件，半行留在内部缓冲区。
 *
 * 顺带统计噪声行数：调用方**只能在结束时**读取一次快照汇总输出，
 * 绝不能每行都打日志，否则一段坏流会刷出上百行噪音。
 */
export class NdjsonLineBuffer {
  private buffer = '';
  private stats: LineStats = { malformedLines: 0, unknownTypeLines: 0 };

  /** 当前噪声计数快照（副本，调用方改不到内部状态） */
  get lineStats(): LineStats {
    return { malformedLines: this.stats.malformedLines, unknownTypeLines: this.stats.unknownTypeLines };
  }

  private consumeLine(line: string): AnalyzeStreamEvent | null {
    const parsed = classifyLine(line);
    if (parsed.kind === 'malformed') this.stats.malformedLines += 1;
    else if (parsed.kind === 'unknown') this.stats.unknownTypeLines += 1;
    return parsed.kind === 'event' ? parsed.event : null;
  }

  push(chunk: string): AnalyzeStreamEvent[] {
    this.buffer += chunk;
    const events: AnalyzeStreamEvent[] = [];
    for (;;) {
      const idx = this.buffer.indexOf('\n');
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      const event = this.consumeLine(line);
      if (event) events.push(event);
    }
    return events;
  }

  /** 流结束时处理最后一行（可能没有换行符，可能是空串） */
  flush(): AnalyzeStreamEvent[] {
    const line = this.buffer;
    this.buffer = '';
    const event = this.consumeLine(line);
    return event ? [event] : [];
  }
}

/** 响应是否为 NDJSON（大小写不敏感；`application/x-ndjson; charset=utf-8` 也算） */
export function isNdjsonResponse(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  return contentType.toLowerCase().includes('application/x-ndjson');
}

/**
 * 诊断事件（只走日志与界面提示，绝不改变请求结论）。
 * 每种诊断每次请求最多输出一次，且不含任何用户内容或原始响应片段。
 */
export type StreamDiagnostic =
  /** 空闲到点：仍在等待，不代表失败 */
  | { kind: 'idle'; idleMs: number; lastStage: string | null }
  /** 空闲诊断后重新收到合法事件（每次请求最多记一次） */
  | { kind: 'resumed'; idleMs: number }
  /** 本次响应中出现的噪声行总数（结束时汇总一次） */
  | { kind: 'noise'; malformedLines: number; unknownTypeLines: number };

/** 默认诊断输出：只打计数与时长，不打用户内容 */
function defaultDiagnosticLogger(diagnostic: StreamDiagnostic): void {
  if (typeof console === 'undefined') return;

  if (diagnostic.kind === 'idle') {
    console.warn(
      `[analyze-stream] 已 ${Math.round(diagnostic.idleMs / 1000)}s 未收到合法事件，继续等待（不取消、不判失败）${
        diagnostic.lastStage ? `；最后完成阶段 ${diagnostic.lastStage}` : ''
      }`,
    );
    return;
  }

  if (diagnostic.kind === 'resumed') {
    console.info(
      `[analyze-stream] 空闲 ${Math.round(diagnostic.idleMs / 1000)}s 后恢复收到事件`,
    );
    return;
  }

  console.warn(
    `[analyze-stream] 本次响应含噪声行：非法 JSON ${diagnostic.malformedLines} 行，未知事件类型 ${diagnostic.unknownTypeLines} 行（已忽略，不影响结果）`,
  );
}

/**
 * 消费结果。
 *
 * `legacy-json` 表示「响应不是流」：调用方必须走原有 JSON 判定逻辑
 * （`res.ok` + `data.error` + 504 文案），不能与流结果混淆。
 */
export type AnalyzeOutcome =
  /** 拿到 result 事件：`data` 与服务端 JSON 响应完全同构 */
  | { kind: 'result'; data: WorkflowResult }
  /** 旧形态：一次性 JSON（含网关 4xx/5xx、参数错误、配置错误） */
  | { kind: 'legacy-json'; resOk: boolean; status: number; data: unknown }
  /** 服务端在流内明确报错（HTTP 可能仍是 200） */
  | { kind: 'stream-error'; code: string; message: string; status: number }
  /** 流正常关闭，但既没有 result 也没有 error —— 不完整响应 */
  | { kind: 'incomplete'; lastStage: string | null }
  /** 被外部取消（240s 总超时 / 用户主动取消） */
  | { kind: 'aborted' }
  /** 读取过程中 reader / 网络报错 */
  | { kind: 'read-error' };

export interface ConsumeOptions {
  /** 总超时 / 用户取消信号；触发后立刻停止读取 */
  signal?: AbortSignal;
  /** 空闲诊断阈值，仅测试注入更短值 */
  idleWarnMs?: number;
  /** 每收到一条合法事件回调一次（用于更新等待提示） */
  onEvent?: (event: AnalyzeStreamEvent) => void;
  /**
   * 空闲阈值到点仍未收到合法事件时回调一次。
   * 仅用于界面提示「仍在等待」，**不改变请求状态**；每次请求最多一次。
   */
  onIdleWarning?: () => void;
  /** 诊断输出通道（默认 console），仅测试注入 */
  onDiagnostic?: (diagnostic: StreamDiagnostic) => void;
}

/**
 * 读取 NDJSON 流直到拿到 result / error / 结束 / 超时 / 报错。
 * 永远不抛异常——所有失败都归类成 AnalyzeOutcome，由调用方决定文案。
 *
 * 注意：本函数**没有**「空闲即失败」的出口。空闲只记诊断，请求继续读。
 */
export async function readNdjsonStream(
  body: ReadableStream<Uint8Array>,
  options: ConsumeOptions = {},
): Promise<AnalyzeOutcome> {
  const idleWarnMs = options.idleWarnMs ?? IDLE_WARN_MS;
  const { signal, onEvent, onIdleWarning } = options;

  /** 诊断与界面回调一律吞掉异常：日志或渲染问题不该影响读取 */
  const emitDiagnostic = (diagnostic: StreamDiagnostic): void => {
    try {
      (options.onDiagnostic ?? defaultDiagnosticLogger)(diagnostic);
    } catch {
      // 诊断输出失败不影响读取
    }
  };

  if (signal?.aborted) return { kind: 'aborted' };

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const buffer = new NdjsonLineBuffer();

  // 用对象持有可变状态：闭包里赋值后仍保留完整类型
  const state: {
    result: AnalyzeResultEvent | null;
    error: AnalyzeErrorEvent | null;
    lastStage: string | null;
  } = { result: null, error: null, lastStage: null };

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** 空闲诊断是否已输出过：每次请求最多一次 */
  let idleWarned = false;
  /** 恢复诊断是否已输出过：避免心跳恢复后反复刷日志 */
  let resumedLogged = false;
  /** 最近一次收到合法事件的时间，用于「空闲了多久」的诊断 */
  let lastEventAt = Date.now();
  let aborted = false;
  let readFailed = false;

  const stopIdle = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const cancelReader = (): void => {
    // 取消失败（已关闭）不需要处理
    void reader.cancel().catch(() => undefined);
  };

  /**
   * 重新计时。到点只做两件事：记一次诊断、通知界面「仍在等待」。
   * 刻意不 cancel、不 abort、不改 state —— 没有消息不等于后端已经停止。
   */
  const armIdle = (): void => {
    stopIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (idleWarned) return; // 每次请求最多一次
      idleWarned = true;
      emitDiagnostic({ kind: 'idle', idleMs: idleWarnMs, lastStage: state.lastStage });
      try {
        onIdleWarning?.();
      } catch {
        // 界面回调异常不影响读取
      }
    }, idleWarnMs);
  };

  const handleAbort = (): void => {
    aborted = true;
    cancelReader();
  };

  const dispatch = (events: AnalyzeStreamEvent[]): void => {
    for (const event of events) {
      if (event.type === 'result') state.result = event;
      else if (event.type === 'error') state.error = event;
      else if (event.type === 'stage') state.lastStage = event.stage;
      try {
        onEvent?.(event);
      } catch {
        // 界面回调异常绝不影响读取
      }
    }
  };

  armIdle();
  signal?.addEventListener('abort', handleAbort, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const events = buffer.push(decoder.decode(value, { stream: true }));
      dispatch(events);
      // 只有合法事件才算「连接仍在活动」：噪声行不重置看门狗
      if (events.length > 0) {
        const now = Date.now();
        const gap = now - lastEventAt;
        lastEventAt = now;
        if (idleWarned && !resumedLogged) {
          resumedLogged = true;
          emitDiagnostic({ kind: 'resumed', idleMs: gap });
        }
        armIdle();
      }
      if (state.result || state.error) break;
    }

    // 正常结束才补最后一行；中断（取消 / 报错）时残余缓冲是半行，不予采纳
    if (!state.result && !state.error && !aborted && !readFailed) {
      dispatch(buffer.push(decoder.decode()));
      dispatch(buffer.flush());
    }
  } catch {
    readFailed = true;
  } finally {
    stopIdle();
    signal?.removeEventListener('abort', handleAbort);
    if (state.result || state.error) cancelReader();

    // 噪声只在结束时汇总一次：不逐行打日志，也不含原始内容
    const stats = buffer.lineStats;
    if (stats.malformedLines > 0 || stats.unknownTypeLines > 0) {
      emitDiagnostic({ kind: 'noise', ...stats });
    }
  }

  if (state.result) return { kind: 'result', data: state.result.data };
  if (state.error) {
    return {
      kind: 'stream-error',
      code: state.error.code,
      message: state.error.message,
      status: state.error.status,
    };
  }
  if (aborted) return { kind: 'aborted' };
  if (readFailed) return { kind: 'read-error' };
  return { kind: 'incomplete', lastStage: state.lastStage };
}

/**
 * 统一入口：按 `content-type` 决定走 NDJSON 还是原有 JSON 逻辑。
 *
 * 这样调用方只有一处分支，且「非 NDJSON 的 4xx/5xx JSON」永远不会进 JSON.parse 之外的路径。
 */
export async function consumeAnalyzeResponse(
  response: Response,
  options: ConsumeOptions = {},
): Promise<AnalyzeOutcome> {
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!isNdjsonResponse(contentType) || !response.body) {
    // 网关可能返回 HTML（如平台 504），解析失败得到 null，不能当成成功
    const data: unknown = await response.json().catch(() => null);
    return { kind: 'legacy-json', resOk: response.ok, status: response.status, data };
  }
  return readNdjsonStream(response.body, options);
}
