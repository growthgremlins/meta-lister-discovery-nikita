import { describe, it, expect } from 'vitest';
import {
  collectProcessMetrics,
  ProcessMetricsProvider,
} from '../../../src/infrastructure/runtime/health_monitor.js';
import { ResourceMetrics } from '../../../src/infrastructure/runtime/types.js';

class MockProvider implements ProcessMetricsProvider {
  async getProcessMetrics(
    pids: number[],
    observationIntervalMs?: number,
  ): Promise<ResourceMetrics[]> {
    return pids.map((pid) => ({
      pid,
      cpuUsagePercentage: 12.5,
      memoryResidentSetSizeBytes: 1024 * 1024,
      activeThreadsCount: 4,
      isProcessAlive: true,
      elapsedRuntimeSeconds: 123,
    }));
  }
}

class EmptyProvider implements ProcessMetricsProvider {
  async getProcessMetrics(
    pids: number[],
    observationIntervalMs?: number,
  ): Promise<ResourceMetrics[]> {
    return [];
  }
}

describe('collectProcessMetrics', () => {
  it('uses injected provider', async () => {
    const metrics = await collectProcessMetrics([123], {
      provider: new MockProvider(),
    });
    expect(metrics).toHaveLength(1);
    expect(metrics[0].pid).toBe(123);
    expect(metrics[0].cpuUsagePercentage).toBe(12.5);
  });

  it('returns empty array when provider returns empty', async () => {
    const metrics = await collectProcessMetrics([999], {
      provider: new EmptyProvider(),
    });
    expect(metrics).toHaveLength(0);
  });
});
