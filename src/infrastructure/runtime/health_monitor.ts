import { ResourceMetrics } from './types.js';
import * as fs from 'node:fs';
import * as os from 'node:os';

export interface ProcessMetricsProvider {
  getProcessMetrics(pids: number[], observationIntervalMs?: number): Promise<ResourceMetrics[]>;
}

interface ProcSample {
  utime: number;
  stime: number;
  rssBytes: number;
  threads: number;
  elapsedSeconds: number;
  totalTime: number;
  starttime: number;
}

class LinuxProcProvider implements ProcessMetricsProvider {
  async getProcessMetrics(pids: number[], observationIntervalMs = 100): Promise<ResourceMetrics[]> {
    const firstSamples = await this.sample(pids);
    if (observationIntervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, observationIntervalMs));
    }
    const secondSamples = await this.sample(pids);

    const metrics: ResourceMetrics[] = [];
    for (const pid of pids) {
      const first = firstSamples.get(pid);
      const second = secondSamples.get(pid);
      if (!first || !second || first.starttime !== second.starttime) {
        metrics.push({
          pid,
          cpuUsagePercentage: 0,
          memoryResidentSetSizeBytes: 0,
          activeThreadsCount: 0,
          isProcessAlive: false,
          elapsedRuntimeSeconds: 0,
        });
        continue;
      }

      const cpuDelta = second.utime + second.stime - (first.utime + first.stime);
      const totalTimeDelta = second.totalTime - first.totalTime;
      const cpuUsagePercentage = totalTimeDelta > 0 ? (cpuDelta / totalTimeDelta) * 100 : 0;

      metrics.push({
        pid,
        cpuUsagePercentage,
        memoryResidentSetSizeBytes: second.rssBytes,
        activeThreadsCount: second.threads,
        isProcessAlive: true,
        elapsedRuntimeSeconds: second.elapsedSeconds,
      });
    }
    return metrics;
  }

  private async sample(pids: number[]): Promise<Map<number, ProcSample>> {
    const map = new Map<number, ProcSample>();
    for (const pid of pids) {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');

        const commEnd = stat.lastIndexOf(')');
        const afterComm = stat.slice(commEnd + 2).trim().split(/\s+/);
        // afterComm indices:
        // 0 state, 1 ppid, 2 pgrp, 3 session, 4 tty_nr, 5 tpgid, 6 flags,
        // 7 minflt, 8 cminflt, 9 majflt, 10 cmajflt, 11 utime, 12 stime,
        // 13 cutime, 14 cstime, 15 priority, 16 nice, 17 num_threads,
        // 18 itrealvalue, 19 starttime
        const utime = Number(afterComm[11]);
        const stime = Number(afterComm[12]);
        const numThreads = Number(afterComm[17]);
        const starttime = Number(afterComm[19]);

        const rssLine = status.split('\n').find((line) => line.startsWith('VmRSS:'));
        const rssKb = rssLine ? parseInt(rssLine.split(/\s+/)[1], 10) : 0;
        const rssBytes = rssKb * 1024;

        const uptime = this.getSystemUptimeSeconds();
        const elapsedSeconds = uptime - starttime / 100; // assume 100 Hz clock ticks

        const totalTime = this.getTotalCpuTime();

        map.set(pid, {
          utime,
          stime,
          rssBytes,
          threads: numThreads,
          elapsedSeconds,
          totalTime,
          starttime,
        });
      } catch {
        // ignore missing /proc entries
      }
    }
    return map;
  }

  private getSystemUptimeSeconds(): number {
    try {
      const uptime = fs.readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/)[0];
      return parseFloat(uptime);
    } catch {
      return 0;
    }
  }

  private getTotalCpuTime(): number {
    try {
      const cpuLine = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
      const parts = cpuLine.trim().split(/\s+/).slice(1).map(Number);
      return parts.reduce((sum, val) => sum + val, 0);
    } catch {
      return 0;
    }
  }
}

export const defaultProcessMetricsProvider: ProcessMetricsProvider = new LinuxProcProvider();

export async function collectProcessMetrics(
  pids: number[],
  options: { observationIntervalMs?: number; provider?: ProcessMetricsProvider } = {},
): Promise<ResourceMetrics[]> {
  if (process.platform !== 'linux' && !options.provider) {
    return [];
  }
  const provider = options.provider ?? defaultProcessMetricsProvider;
  return provider.getProcessMetrics(pids, options.observationIntervalMs);
}
