/**
 * 受控并发工具（纯函数，无依赖）。
 *
 * 目的：把「逐个 await」的串行模型调用改为「有并发上限的并行」，
 * 同时保证**结果顺序与输入顺序严格一致**——展示顺序永远由输入顺序决定，
 * 与任务完成先后无关。
 *
 * 语义：
 * - 任意时刻正在执行的任务数 ≤ limit；
 * - 返回数组与 items 等长、同序；
 * - 某个任务抛错不会被静默吞掉：其余任务仍会跑完（避免悬挂请求），
 *   全部结束后抛出第一个错误。需要「单项失败降级」的调用方应在 fn 内部处理。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const total = items.length;
  const results = new Array<R>(total);
  if (total === 0) return results;

  const width = Math.max(1, Math.min(Math.floor(limit) || 1, total));
  let next = 0;
  let firstError: unknown;
  let failed = false;

  async function worker(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= total) return;
      try {
        results[index] = await fn(items[index], index);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
      }
    }
  }

  await Promise.all(Array.from({ length: width }, () => worker()));

  if (failed) throw firstError;
  return results;
}
