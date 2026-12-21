import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findProfileProcesses,
  ignoredUnitProcess,
  parseProcStat,
  reconcileProfileWithProcesses,
  type ProcessReconciliationOptions,
} from '../../../src/infrastructure/runtime/process_reconciliation.js';

function stat(pid: number, comm: string, ppid = 1, start = '987654321', state = 'S'): string {
  const fields = Array.from({ length: 20 }, () => '0');
  fields[0] = state;
  fields[1] = String(ppid);
  fields[19] = start;
  return `${pid} (${comm}) ${fields.join(' ')}`;
}
function mock(pid: number, cmd: string, overrides: ProcessReconciliationOptions = {}): ProcessReconciliationOptions {
  return {
    listPids: () => [pid],
    readProcStat: () => stat(pid, 'chrome-headless'),
    readProcExe: () => '/opt/chrome-headless-shell',
    readProcCmdline: () => cmd,
    ...overrides,
  };
}
const linux = process.platform === 'linux' ? describe : describe.skip;

describe('stat parsing', () => {
  it('handles names with spaces and closing parentheses', () => {
    const result = parseProcStat(stat(432, 'chrome (renderer) name) more', 42));
    expect(result.pid).toBe(432);
    expect(result.comm).toBe('chrome (renderer) name) more');
    expect(result.ppid).toBe(42);
    expect(result.starttime).toBe('987654321');
  });
  it('rejects malformed stat records', () => expect(() => parseProcStat('123 (chromium) S')).toThrow());
});

linux('Linux Chromium reconciliation', () => {
  let root: string;
  let profile: string;
  let other: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dreidas-proc-fixture-'));
    profile = join(root, 'profile');
    other = join(root, 'other');
    mkdirSync(profile);
    mkdirSync(other);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('is CLEAR for an empty inspected process snapshot', async () => {
    expect(await reconcileProfileWithProcesses(profile, { listPids: () => [] })).toBe('CLEAR');
  });
  it('attributes an explicit *other* profile as CLEAR', async () => {
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${other}\0`))).toBe('CLEAR');
  });
  it('detects equal-form and separated-form user-data-dir values', async () => {
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${profile}\0`))).toBe('LOCKED');
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir\0${profile}\0`))).toBe('LOCKED');
  });
  it('detects real Chromium flattened process titles', async () => {
    const title = `/opt/chrome-headless-shell --headless --no-sandbox --user-data-dir=${profile} --remote-debugging-pipe about:blank\0`;
    expect(await reconcileProfileWithProcesses(profile, mock(123, title))).toBe('LOCKED');
    expect(await reconcileProfileWithProcesses(other, mock(123, title))).toBe('CLEAR');
  });
  it('uses the LAST of multiple --user-data-dir values', async () => {
    const argv = `/opt/chrome-headless-shell\0--user-data-dir=${other}\0--user-data-dir=${profile}\0`;
    expect(await reconcileProfileWithProcesses(profile, mock(123, argv))).toBe('LOCKED');
    expect(await reconcileProfileWithProcesses(other, mock(123, argv))).toBe('CLEAR');
  });
  it('attributes Chromium helper processes to their parent browser main', async () => {
    const records: Record<number, { comm: string; ppid: number; cmd: string }> = {
      123: { comm: 'chrome-headless', ppid: 42, cmd: `/opt/chrome-headless-shell --user-data-dir=${other} --remote-debugging-pipe\0` },
      124: { comm: 'chrome-headless', ppid: 123, cmd: '/opt/chrome-headless-shell --type=zygote --no-sandbox\0' },
      125: { comm: 'chrome-headless', ppid: 124, cmd: '/opt/chrome-headless-shell --type=renderer --no-sandbox\0' },
    };
    const opts: ProcessReconciliationOptions = {
      listPids: () => [123, 124, 125],
      readProcStat: (pid) => stat(pid, records[pid].comm, records[pid].ppid),
      readProcExe: () => '/opt/chrome-headless-shell',
      readProcCmdline: (pid) => records[pid].cmd,
    };
    expect(await reconcileProfileWithProcesses(profile, opts)).toBe('CLEAR');
    expect(await reconcileProfileWithProcesses(other, opts)).toBe('LOCKED');
  });
  it('orphaned helper is UNCERTAIN', async () => {
    expect(await reconcileProfileWithProcesses(profile, mock(123, '/opt/chrome-headless-shell --type=renderer\0'))).toBe('UNCERTAIN');
  });
  it('cross-user unreadable executable with truncated comm is UNCERTAIN', async () => {
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${profile}\0`, {
      readProcExe: () => { throw Object.assign(new Error('Permission denied'), { code: 'EACCES' }); },
    }))).toBe('UNCERTAIN');
  });
  it('unreadable cmdline is UNCERTAIN', async () => {
    expect(await reconcileProfileWithProcesses(profile, mock(123, '', { readProcCmdline: () => { throw new Error('EACCES'); } }))).toBe('UNCERTAIN');
  });
  it('PID reuse is UNCERTAIN', async () => {
    let calls = 0;
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${profile}\0`, {
      readProcStat: () => stat(123, 'chrome-headless', 1, ++calls === 1 ? '111' : '222'),
    }))).toBe('UNCERTAIN');
  });
  it('missing previously used profile path fails closed after rename', async () => {
    const prior = join(root, 'prior');
    const moved = join(root, 'moved');
    mkdirSync(prior);
    renameSync(prior, moved);
    expect(await reconcileProfileWithProcesses(moved, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${prior}\0`))).toBe('UNCERTAIN');
  });
  it('recognizes actual open file handles after rename and old-path recreation (G10 R8)', async () => {
    const oldPath = join(root, 'recreated-path');
    const moved = join(root, 'renamed-live-profile');
    mkdirSync(oldPath);
    renameSync(oldPath, moved);
    mkdirSync(oldPath);
    const opts: ProcessReconciliationOptions = {
      ...mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${oldPath}\0`),
      listProcFds: () => [7, 8],
      readProcFd: (_pid, fd) => fd === 7 ? join(moved, 'Default', 'Cookies') : '/dev/null',
    };
    expect(await reconcileProfileWithProcesses(moved, opts)).toBe('LOCKED');
    expect(await reconcileProfileWithProcesses(oldPath, opts)).toBe('LOCKED');
  });
  it('cannot mark a nonexistent previously used profile path CLEAR', async () => {
    expect(await reconcileProfileWithProcesses(join(root, 'missing-during-browser'), {
      listPids: () => [],
    })).toBe('UNCERTAIN');
  });
  it('returns UNCERTAIN on unreadable browser file descriptor data', async () => {
    const opts: ProcessReconciliationOptions = {
      ...mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${other}\0`),
      listProcFds: () => [7],
      readProcFd: () => { throw Object.assign(new Error('Permission denied'), { code: 'EACCES' }); },
    };
    expect(await reconcileProfileWithProcesses(profile, opts)).toBe('UNCERTAIN');
  });
  it('symlink aliases resolve to same canonical profile', async () => {
    const alias = join(root, 'alias');
    symlinkSync(profile, alias);
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${alias}\0`))).toBe('LOCKED');
  });
  it('returns UNCERTAIN for malformed flag, enumeration failure, and bad PID', async () => {
    expect(await reconcileProfileWithProcesses(profile, mock(123, '/opt/chrome-headless-shell\0--user-data-dir\0--flag\0'))).toBe('UNCERTAIN');
    expect(await reconcileProfileWithProcesses(profile, { listPids: () => { throw new Error('EACCES'); } })).toBe('UNCERTAIN');
    expect(await reconcileProfileWithProcesses(profile, { listPids: () => [0] })).toBe('UNCERTAIN');
  });
  it('matches open files by device and inode, not by path text (an aliased mount of the profile, G10 V3 R11)', async () => {
    // A directory reachable under a second name stands in for a bind mount: same (dev, ino), different string.
    const aliased = join(root, 'aliased-mount');
    symlinkSync(profile, aliased);
    const opts: ProcessReconciliationOptions = {
      ...mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${other}\0`),
      listProcFds: () => [7, 8],
      readProcFd: (_pid, fd) => (fd === 7 ? join(aliased, 'Default', 'Cookies') : '/dev/null'),
    };
    expect(await reconcileProfileWithProcesses(profile, opts)).toBe('LOCKED');
    expect(await reconcileProfileWithProcesses(other, opts)).toBe('LOCKED');
  });
  it('matches an open file whose own name is gone but whose directory is the profile', async () => {
    const opts: ProcessReconciliationOptions = {
      ...mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${other}\0`),
      listProcFds: () => [7],
      readProcFd: () => `${join(root, 'aliased-mount', 'Default-journal')} (deleted)`,
    };
    expect(await reconcileProfileWithProcesses(profile, opts)).toBe('LOCKED');
  });
  it('treats a browser whose user-data-dir lies inside the profile as LOCKED', async () => {
    const nested = join(profile, 'nested-user-data');
    mkdirSync(nested, { recursive: true });
    expect(await reconcileProfileWithProcesses(profile, mock(123, `/opt/chrome-headless-shell\0--user-data-dir=${nested}\0`))).toBe('LOCKED');
  });
  it('lists the browser using the profile and every browser process descended from it, with start times', async () => {
    const records: Record<number, { comm: string; ppid: number; cmd: string; start: string }> = {
      200: { comm: 'chrome-headless', ppid: 1, cmd: `/opt/chrome-headless-shell --user-data-dir=${profile} --remote-debugging-pipe\0`, start: '500' },
      201: { comm: 'chrome-headless', ppid: 200, cmd: '/opt/chrome-headless-shell --type=zygote\0', start: '501' },
      202: { comm: 'chrome-headless', ppid: 201, cmd: '/opt/chrome-headless-shell --type=renderer\0', start: '502' },
      300: { comm: 'chrome-headless', ppid: 1, cmd: `/opt/chrome-headless-shell --user-data-dir=${other}\0`, start: '600' },
      301: { comm: 'chrome-headless', ppid: 300, cmd: '/opt/chrome-headless-shell --type=renderer\0', start: '601' },
    };
    const opts: ProcessReconciliationOptions = {
      listPids: () => [200, 201, 202, 300, 301],
      readProcStat: (pid) => stat(pid, records[pid].comm, records[pid].ppid, records[pid].start),
      readProcExe: () => '/opt/chrome-headless-shell',
      readProcCmdline: (pid) => records[pid].cmd,
    };
    const found = await findProfileProcesses(profile, opts);
    expect(found.result).toBe('LOCKED');
    expect(found.processes.sort((a, b) => a.pid - b.pid)).toEqual([
      { pid: 200, starttime: '500' },
      { pid: 201, starttime: '501' },
      { pid: 202, starttime: '502' },
    ]);
    expect(await findProfileProcesses(join(root, 'unused-profile-for-listing'), { listPids: () => [] })).toEqual({ result: 'UNCERTAIN', processes: [] });
  });
  it('ignores non-browser executables', async () => {
    expect(await reconcileProfileWithProcesses(profile, {
      listPids: () => [777], readProcStat: () => stat(777, 'node'), readProcExe: () => '/usr/bin/node',
    })).toBe('CLEAR');
  });
});

// The inventory agent's own browser (meta-lister-inventory.service) runs under another system user: its /proc/PID/exe
// is unreadable to the worker. With an ignore spec the scan leaves exactly that unit's processes alone; anything that
// does not match in every point is handled as if no spec were set.
const INV_UID = 991;
const INV_UNIT = 'meta-lister-inventory.service';
const IGNORE = { uid: INV_UID, unit: INV_UNIT };
const statusOf = (...uids: number[]) => `Name:\tchrome\nUmask:\t0022\nState:\tS (sleeping)\nPid:\t123\nUid:\t${uids.join('\t')}\nGid:\t991\t991\t991\t991\n`;
const cgroupOf = (path: string) => `0::${path}\n`;
const eacces = () => { throw Object.assign(new Error('Permission denied'), { code: 'EACCES' }); };
const enoent = () => { throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' }); };
/** The agent's browser as the worker sees it: a browser name, an unreadable exe, the agent's uids and cgroup. */
function foreign(overrides: ProcessReconciliationOptions = {}): ProcessReconciliationOptions {
  return {
    listPids: () => [123],
    readProcStat: () => stat(123, 'chrome'),
    readProcExe: eacces,
    readProcCmdline: eacces,
    readProcStatus: () => statusOf(INV_UID, INV_UID, INV_UID, INV_UID),
    readProcCgroup: () => cgroupOf(`/system.slice/${INV_UNIT}`),
    ignoreUnit: IGNORE,
    ...overrides,
  };
}
const first = () => parseProcStat(stat(123, 'chrome'));

describe('the ignore spec decision (any platform)', () => {
  it('IGNORED only when the four uids, the cgroup and the start time all match', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign())).toBe('IGNORED');
  });
  it('NOT_IGNORED without a spec, and with a spec that is not a plain uid and unit name', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign({ ignoreUnit: undefined }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ ignoreUnit: { uid: -1, unit: INV_UNIT } }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ ignoreUnit: { uid: 1.5, unit: INV_UNIT } }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ ignoreUnit: { uid: INV_UID, unit: '' } }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ ignoreUnit: { uid: INV_UID, unit: '../system.slice/x.service' } }))).toBe('NOT_IGNORED');
  });
  it.each([
    ['the real uid', [1000, INV_UID, INV_UID, INV_UID]],
    ['the effective uid', [INV_UID, 0, INV_UID, INV_UID]],
    ['the saved uid', [INV_UID, INV_UID, 1000, INV_UID]],
    ['the filesystem uid', [INV_UID, INV_UID, INV_UID, 1000]],
    ['every uid (the worker itself)', [1000, 1000, 1000, 1000]],
  ])('NOT_IGNORED when %s is another user', async (_name, uids) => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: () => statusOf(...uids) }))).toBe('NOT_IGNORED');
  });
  it('NOT_IGNORED for a uid that only starts with, or contains, the configured one', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: () => statusOf(9910, 9910, 9910, 9910) }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: () => statusOf(99, 99, 99, 99) }))).toBe('NOT_IGNORED');
  });
  it('NOT_IGNORED for a status without a Uid line, with two, or with fewer than four uids', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: () => 'Name:\tchrome\n' }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: () => `${statusOf(INV_UID, INV_UID, INV_UID, INV_UID)}Uid:\t0\t0\t0\t0\n` }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: () => statusOf(INV_UID, INV_UID, INV_UID) }))).toBe('NOT_IGNORED');
  });
  it.each([
    ["the worker's own unit", '/system.slice/meta-lister-worker.service'],
    ['a user session of the same user', '/user.slice/user-991.slice/session-3.scope'],
    ['a longer unit name', `/system.slice/${INV_UNIT}.evil.service`],
    ['a cgroup below the unit', `/system.slice/${INV_UNIT}/sub`],
    ['the same name in another slice', `/user.slice/${INV_UNIT}`],
    ['the root cgroup', '/'],
  ])('NOT_IGNORED in %s', async (_name, path) => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcCgroup: () => cgroupOf(path) }))).toBe('NOT_IGNORED');
  });
  it('NOT_IGNORED when the cgroup file has no unified line, two of them, or only a v1 line that names the unit', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcCgroup: () => '' }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcCgroup: () => `0::/system.slice/${INV_UNIT}\n0::/\n` }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcCgroup: () => `1:name=systemd:/system.slice/${INV_UNIT}\n` }))).toBe('NOT_IGNORED');
  });
  it('NOT_IGNORED when status or cgroup cannot be read, or the start time changed meanwhile (PID reuse)', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: eacces }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcCgroup: eacces }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStat: () => stat(123, 'chrome', 1, '222') }))).toBe('NOT_IGNORED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStat: () => 'garbage' }))).toBe('NOT_IGNORED');
  });
  it('EXITED when status, cgroup or the second stat is gone', async () => {
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStatus: enoent }))).toBe('EXITED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcCgroup: enoent }))).toBe('EXITED');
    expect(await ignoredUnitProcess(123, first(), foreign({ readProcStat: enoent }))).toBe('EXITED');
  });
  it('never reads the command line or the executable', async () => {
    const reads: string[] = [];
    const opts = foreign({
      readProcExe: () => { reads.push('exe'); return '/x'; },
      readProcCmdline: () => { reads.push('cmdline'); return ''; },
    });
    expect(await ignoredUnitProcess(123, first(), opts)).toBe('IGNORED');
    expect(await ignoredUnitProcess(123, first(), { ...opts, readProcCgroup: () => cgroupOf('/') })).toBe('NOT_IGNORED');
    expect(reads).toEqual([]);
  });
});

linux("Linux Chromium reconciliation: the inventory agent's browser", () => {
  let root: string;
  let profile: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'dreidas-proc-ignore-'));
    profile = join(root, 'profile');
    mkdirSync(profile);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('without an ignore spec the unreadable browser of another user is UNCERTAIN, as before', async () => {
    expect(await reconcileProfileWithProcesses(profile, foreign({ ignoreUnit: undefined }))).toBe('UNCERTAIN');
  });
  it('with the spec the agent browser is skipped: CLEAR, and its exe and command line are never read', async () => {
    const reads: string[] = [];
    const opts = foreign({
      readProcExe: () => { reads.push('exe'); return eacces(); },
      readProcCmdline: () => { reads.push('cmdline'); return eacces(); },
    });
    expect(await reconcileProfileWithProcesses(profile, opts)).toBe('CLEAR');
    expect(reads).toEqual([]);
  });
  it('a wrong cgroup stays UNCERTAIN', async () => {
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcCgroup: () => cgroupOf('/system.slice/meta-lister-worker.service') }))).toBe('UNCERTAIN');
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcCgroup: () => cgroupOf('/user.slice/user-991.slice/session-3.scope') }))).toBe('UNCERTAIN');
  });
  it.each([[0], [1], [2], [3]])('a wrong uid in position %i stays UNCERTAIN', async (position) => {
    const uids = [INV_UID, INV_UID, INV_UID, INV_UID];
    uids[position] = 1000;
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcStatus: () => statusOf(...uids) }))).toBe('UNCERTAIN');
  });
  it('an unreadable status or cgroup stays UNCERTAIN', async () => {
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcStatus: eacces }))).toBe('UNCERTAIN');
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcCgroup: eacces }))).toBe('UNCERTAIN');
  });
  it('a start time that changed between the two reads (PID reuse) stays UNCERTAIN', async () => {
    let calls = 0;
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcStat: () => stat(123, 'chrome', 1, ++calls === 1 ? '111' : '222') }))).toBe('UNCERTAIN');
  });
  it('a process that exited while it was looked at is skipped like any exited process', async () => {
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcStatus: enoent }))).toBe('CLEAR');
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcCgroup: enoent }))).toBe('CLEAR');
    let calls = 0;
    expect(await reconcileProfileWithProcesses(profile, foreign({ readProcStat: () => (++calls === 1 ? stat(123, 'chrome') : enoent()) }))).toBe('CLEAR');
  });
  it('the spec changes nothing for the worker own browsers: a browser on the profile is still LOCKED, and listed', async () => {
    const records: Record<number, { comm: string; ppid: number; uid: number; cgroup: string }> = {
      123: { comm: 'chrome', ppid: 1, uid: INV_UID, cgroup: `/system.slice/${INV_UNIT}` }, // the agent's browser
      124: { comm: 'chrome', ppid: 123, uid: INV_UID, cgroup: `/system.slice/${INV_UNIT}` }, // its renderer
      200: { comm: 'chrome-headless', ppid: 1, uid: 1000, cgroup: '/system.slice/meta-lister-worker.service' }, // ours
    };
    const opts: ProcessReconciliationOptions = {
      listPids: () => [123, 124, 200],
      readProcStat: (pid) => stat(pid, records[pid].comm, records[pid].ppid, String(500 + pid)),
      readProcExe: (pid) => (records[pid].uid === INV_UID ? eacces() : '/opt/chrome-headless-shell'),
      readProcCmdline: (pid) => (records[pid].uid === INV_UID ? eacces() : `/opt/chrome-headless-shell\0--user-data-dir=${profile}\0`),
      readProcStatus: (pid) => statusOf(records[pid].uid, records[pid].uid, records[pid].uid, records[pid].uid),
      readProcCgroup: (pid) => cgroupOf(records[pid].cgroup),
      ignoreUnit: IGNORE,
    };
    const found = await findProfileProcesses(profile, opts);
    expect(found).toEqual({ result: 'LOCKED', processes: [{ pid: 200, starttime: '700' }] });
    expect(await reconcileProfileWithProcesses(profile, { ...opts, ignoreUnit: undefined })).toBe('UNCERTAIN');
  });
  it('a browser of the inventory user outside the unit (same uid, another cgroup) is still UNCERTAIN beside an ignored one', async () => {
    const cgroups: Record<number, string> = { 123: `/system.slice/${INV_UNIT}`, 300: '/user.slice/user-991.slice/session-1.scope' };
    const opts = foreign({ listPids: () => [123, 300], readProcStat: (pid) => stat(pid, 'chrome'), readProcCgroup: (pid) => cgroupOf(cgroups[pid]) });
    expect(await reconcileProfileWithProcesses(profile, opts)).toBe('UNCERTAIN');
  });
});
