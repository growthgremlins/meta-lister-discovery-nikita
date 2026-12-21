import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commandLine, descendants, isAlive, parseStat, readStat } from './helpers/proc-tree.js';
import { sleep, Stack } from './helpers/stack.js';

/**
 * Stack.killWorker() is the process crash in the fault tests (SIGKILL of the worker and every browser it started): the
 * worker AND every Chromium process must die at once, with no chance to shut down cleanly. Playwright starts each
 * browser as the leader of its own process group, so killing the worker's group alone would miss them. To prove that
 * killTree itself kills the browsers (and that they do not merely exit on their own once the worker is gone), the test
 * first freezes them with SIGSTOP: a frozen process cannot exit by itself; only SIGKILL removes it.
 * This is not a power cut: the page cache and the disk cache survive a SIGKILL. On the G10, whether the journal's
 * writes reach the disk through the VM's disk cache is checked by a VM reset during a send (rest-of-build roadmap,
 * Task 12 Step 3), and whether the BIOS powers the box back on by the day-1 power-cut check.
 */

describe('reading a /proc/<pid>/stat line', () => {
  it('takes state, parent and process group from after the last ")", even when the name has spaces and brackets', () => {
    expect(parseStat(4321, '4321 (Web Content (1)) S 4000 3999 3999 0 -1 4194560 2093 0 0 0')).toEqual({
      pid: 4321,
      state: 'S',
      ppid: 4000,
      pgid: 3999,
    });
  });
});

const frozen: number[] = [];
let s: Stack | undefined;

describe.runIf(process.platform === 'linux')('worker crash on Linux', () => {
  beforeAll(async () => {
    s = await Stack.start('killtree');
    await s.startWorker();
  });

  afterAll(async () => {
    for (const pid of frozen) {
      try {
        process.kill(pid, 'SIGKILL'); // clean up whatever a failed run left frozen
      } catch {
        // already gone
      }
    }
    if (!s) return;
    s.evidence.writeSummary(['Flow: worker opens the account browser (inbox sync) -> its processes are frozen -> killWorker -> every process gone. Linux only.']);
    await s.close();
  });

  it('kills the worker and every Chromium process it started, at once', async () => {
    const stack = s!;
    const sync = await stack.admin('POST', `/v1/admin/accounts/${stack.accountId}/sync-inbox`);
    await stack.waitForJob(sync.job.job_id, ['VERIFIED']); // the account's browser is now open inside the worker
    const workerPid = stack.worker!.pid!;
    const tree = descendants(workerPid);
    const isAccountBrowser = (pid: number) => {
      const cmd = commandLine(pid);
      return cmd.includes('--user-data-dir=') && cmd.includes(`/profiles/${stack.accountId}`);
    };
    expect(tree.filter(isAccountBrowser).length).toBeGreaterThan(0);

    for (const pid of tree) {
      try {
        process.kill(pid, 'SIGSTOP');
        frozen.push(pid);
      } catch {
        // exited in the meantime
      }
    }
    stack.evidence.record('killtree.before', {
      worker: { pid: workerPid, pgid: readStat(workerPid)?.pgid },
      processes: tree.map((pid) => ({ pid, pgid: readStat(pid)?.pgid, cmd: commandLine(pid).slice(0, 160) })),
    });

    await stack.killWorker();

    const everyone = [workerPid, ...tree];
    const deadline = Date.now() + 5_000;
    let survivors = everyone.filter(isAlive);
    while (survivors.length > 0 && Date.now() < deadline) {
      await sleep(100);
      survivors = everyone.filter(isAlive);
    }
    stack.evidence.record('killtree.after', { survivors: survivors.map((pid) => ({ pid, cmd: commandLine(pid).slice(0, 160) })) });
    expect(survivors).toEqual([]);
    stack.evidence.gate('E-crash-kill', 'killWorker kills the worker and all of its Chromium processes at once (Linux)', true, {
      worker_pid: workerPid,
      processes_killed: everyone.length,
    });
  });
});
