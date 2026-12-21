import { describe, expect, it } from 'vitest';
import { EVENT_LOOP_BLOCKED_MS, startEventLoopWatchdog } from '../src/cloud/event-loop-watchdog.js';

/*
 * fix-cloud-freeze-planner-bloat: the cloud logs when its event loop was held longer than 5 s. Here the threshold is
 * scaled down (500 ms) and the loop is held by a busy wait. Local only; testmarket only.
 */

const busyWait = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // hold the event loop
  }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('event-loop watchdog (fix-cloud-freeze-planner-bloat)', () => {
  it('is set to 5 s in the cloud', () => {
    expect(EVENT_LOOP_BLOCKED_MS).toBe(5_000);
  });

  it('logs a block longer than the threshold, with how long, and stays quiet otherwise', async () => {
    const logs: { message: string; data: Record<string, unknown> }[] = [];
    const watchdog = startEventLoopWatchdog((message, data) => void logs.push({ message, data }), { thresholdMs: 500, checkEveryMs: 50 });
    try {
      await sleep(200);
      busyWait(50);
      await sleep(200);
      expect(logs).toEqual([]);

      busyWait(1_200);
      await expect.poll(() => logs.length, { timeout: 5_000 }).toBe(1);
      expect(logs[0]!.message).toBe('event loop blocked');
      expect(logs[0]!.data['thresholdMs']).toBe(500);
      expect(Number(logs[0]!.data['blockedMs'])).toBeGreaterThan(500);

      // Reported once: the next checks start from a fresh histogram.
      await sleep(300);
      expect(logs).toHaveLength(1);
    } finally {
      watchdog.stop();
    }
  });

  it('logs a block that ends right before a check, before the histogram has recorded it', async () => {
    // The block runs in a timer of the check's own period, made after the watchdog: the check is due right after the
    // block, ahead of the histogram's own timer. Measured by the histogram alone, this block was lost every time.
    const logs: { message: string; data: Record<string, unknown> }[] = [];
    const watchdog = startEventLoopWatchdog((message, data) => void logs.push({ message, data }), { thresholdMs: 500, checkEveryMs: 50 });
    try {
      await new Promise<void>((resolve) => {
        let ticks = 0;
        const t = setInterval(() => {
          if (++ticks < 3) return;
          clearInterval(t);
          busyWait(1_200);
          resolve();
        }, 50);
      });
      await expect.poll(() => logs.length, { timeout: 5_000 }).toBe(1);
      expect(Number(logs[0]!.data['blockedMs'])).toBeGreaterThan(500);
      await sleep(300);
      expect(logs).toHaveLength(1);
    } finally {
      watchdog.stop();
    }
  });
});
