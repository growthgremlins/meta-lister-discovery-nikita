import { defineConfig } from 'vitest/config';
import { DurationShardSequencer } from './test/setup/duration-shard.js';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    pool: 'forks',
    // End-to-end files launch real browsers and child processes; run files one at a time for clean evidence.
    fileParallelism: false,
    // CI runs the suites on several machines at once with --shard=<i>/<n>; this split balances the shards by measured
    // seconds per file (test/setup/test-durations.json) instead of by file count. Without --shard it changes nothing.
    sequence: { sequencer: DurationShardSequencer },
    // Each run gets its own temp folder (mlp-run-*), so two runs on one PC cannot delete each other's files (#19).
    globalSetup: ['test/setup/private-temp.ts'],
    // temp-cleanup.ts points the temp folder at the run's own, and removes the meta-lister-* scratch folders each test
    // file leaves. profile-guard-env.ts: spawned workers get the explicit development profile guard unless
    // DREIDAS_LOCK_ROOT is set. network-isolation.ts: every browser that test code starts resolves no host name but
    // localhost and uses no remote proxy, so a simulated test can never reach production Facebook (fail closed).
    setupFiles: ['test/setup/temp-cleanup.ts', 'test/setup/profile-guard-env.ts', 'test/setup/network-isolation.ts'],
    // node:sqlite (worker journal) is stable enough for us but prints an ExperimentalWarning on every load.
    execArgv: ['--disable-warning=ExperimentalWarning'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
