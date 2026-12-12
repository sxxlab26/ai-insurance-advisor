import { describe, it, expect } from 'vitest';
import { mapWithConcurrency } from '@/lib/concurrency';

/**
 * 受控并发工具测试。
 * 关注三件事：并发上限生效、结果顺序与输入一致、错误不被静默吞掉。
 */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('mapWithConcurrency', () => {
  it('空数组直接返回空结果', async () => {
    const out = await mapWithConcurrency([], 3, async (x: number) => x);
    expect(out).toEqual([]);
  });

  it('并发上限生效：同时在跑的任务数不超过 limit', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = Array.from({ length: 9 }, (_, i) => i);

    await mapWithConcurrency(items, 3, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(10);
      inFlight -= 1;
      return null;
    });

    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1); // 确实并行，而不是退化为串行
  });

  it('结果顺序与输入顺序一致（与完成先后无关）', async () => {
    const items = ['slow', 'fast', 'medium'];
    const delays: Record<string, number> = { slow: 30, fast: 5, medium: 15 };

    const out = await mapWithConcurrency(items, 3, async (item) => {
      await sleep(delays[item]);
      return `${item}-done`;
    });

    expect(out).toEqual(['slow-done', 'fast-done', 'medium-done']);
  });

  it('limit 大于任务数时不会超额执行', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    await mapWithConcurrency([1, 2], 8, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(5);
      inFlight -= 1;
      return null;
    });
    expect(maxInFlight).toBe(2);
  });

  it('某个任务抛错：其余任务仍会跑完，最后抛出第一个错误', async () => {
    const finished: number[] = [];
    await expect(
      mapWithConcurrency([0, 1, 2, 3], 2, async (i) => {
        await sleep(5);
        if (i === 1) throw new Error('boom');
        finished.push(i);
        return i;
      }),
    ).rejects.toThrow('boom');

    // 失败任务之外的其余任务都执行了（不会因为一个失败就丢弃其他产品）
    expect(finished.sort()).toEqual([0, 2, 3]);
  });
});
