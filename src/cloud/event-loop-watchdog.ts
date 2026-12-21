import { monitorEventLoopDelay } from 'node:perf_hooks';

/*
 * fix-cloud-freeze-planner-bloat: on PGlite every query runs on the cloud's own event loop, so a slow one stops every
 * request, timer and heartbeat with it (live 2026-12-03: the dashboard and the boxes' connections froze for minutes
 * while the planner scanned bloated tables). The watchdog samples the loop's delay and logs a warning when it was held
 * for longer than the threshold (5 s), with how long, so a freeze shows in the log instead of only as timeouts outside.
 */

export const EVENT_LOOP_BLOCKED_MS = 5_000;

export interface EventLoopWatchdog {
  stop(): void;
}

export function startEventLoopWatchdog(
  log: (message: string, data: Record<string, unknown>) => void,
  options: { thresholdMs?: number; checkEveryMs?: number } = {},
): EventLoopWatchdog {
  const thresholdMs = options.thresholdMs ?? EVENT_LOOP_BLOCKED_MS;
  const checkEveryMs = options.checkEveryMs ?? 1_000;
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  // The check is itself a timer, so after a freeze it runs late. Two measures, the larger counts: the histogram's longest
  // delay since the last check, and how late this check itself ran. The second is needed when the check runs right after
  // a block, before the histogram's own timer has recorded it: reset() then also forgets the histogram's last tick, so
  // the block is never recorded (seen on GitHub's Linux runners, CI run 47473212654: a 1.2 s block went unreported).
  let lastCheck = performance.now();
  const timer = setInterval(() => {
    const at = performance.now();
    const lateMs = at - lastCheck - checkEveryMs;
    lastCheck = at;
    const blockedMs = Math.round(Math.max(histogram.max / 1e6, lateMs));
    histogram.reset();
    if (blockedMs > thresholdMs) log('event loop blocked', { blockedMs, thresholdMs });
  }, checkEveryMs);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      histogram.disable();
    },
  };
}
