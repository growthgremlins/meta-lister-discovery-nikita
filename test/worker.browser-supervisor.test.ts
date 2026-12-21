import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext } from 'playwright';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { OwnershipCheck } from '../src/infrastructure/runtime/profile_lock.js';
import { findProfileProcesses } from '../src/infrastructure/runtime/process_reconciliation.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import type { AnchorProvisioner } from '../src/worker/profile_anchor.js';
import { ProfileOwnershipError, type ProfileGuard, type ProfileLease } from '../src/worker/profile_guard.js';

/**
 * The launch sequence as the supervisor runs it (Cycle 1 integration), with a recording stand-in guard and a real
 * Chromium. The kernel guard itself is tested in worker.profile-guard.test.ts and, wired in, in
 * worker.browser-supervisor.kernel.test.ts (Linux).
 */
type Event = string;

class RecordingGuard implements ProfileGuard {
  readonly kind = 'kernel' as const;
  readonly events: Event[] = [];
  claimGate: Promise<void> = Promise.resolve();
  refuse: ProfileOwnershipError | null = null;
  check: OwnershipCheck = { ok: true };
  freeAnswers: boolean[] = [];
  private lostListeners: Array<(reason: string) => void> = [];
  claims = 0;
  /** Runs inside noteBrowserStarted (the post-launch process scan), to stage events during it. */
  startedHook: (() => Promise<void>) | null = null;
  /** Per-lease ownership checks (default: the shared `check`). */
  readonly leaseChecks: Array<{ check: OwnershipCheck | null }> = [];

  async claim(profileDir: string): Promise<ProfileLease> {
    this.claims++;
    this.events.push(`claim:${path.basename(profileDir)}`);
    await this.claimGate;
    if (this.refuse) throw this.refuse;
    this.events.push('claimed');
    const own: { check: OwnershipCheck | null } = { check: null };
    this.leaseChecks.push(own);
    return {
      profileDir,
      ownerPid: undefined,
      verify: () => own.check ?? this.check,
      onLost: (listener) => {
        this.lostListeners.push(listener);
      },
      noteBrowserStarted: async () => {
        await this.startedHook?.();
      },
      waitUntilProfileFree: async (opts) => {
        const answer = this.freeAnswers.length ? this.freeAnswers.shift()! : true;
        this.events.push(`free?${opts.killAfterMs === undefined ? '' : ':kill'}=${answer}`);
        return answer;
      },
      release: async () => {
        this.events.push('release');
      },
    };
  }

  loseOwnership(reason: string): void {
    for (const l of this.lostListeners.splice(0)) l(reason);
  }
}

/** Stands in for root's lock-anchor provisioning; records each request into the guard's event list. */
class RecordingAnchors implements AnchorProvisioner {
  refuse: Error | null = null;
  constructor(private readonly events: Event[]) {}
  async ensure(accountId: string, profileDir: string, grant: string | undefined): Promise<'CREATED'> {
    this.events.push(`anchor:${accountId}:${grant ?? 'no-grant'}:${existsSync(profileDir) ? 'profile-exists' : 'no-profile'}`);
    if (this.refuse) throw this.refuse;
    return 'CREATED';
  }
}

const browserFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n !== '.keep') : []);

describe('BrowserSupervisor launch sequence (real Chromium, stand-in guard)', () => {
  let root: string;
  let profiles: string;
  let guard: RecordingGuard;
  let anchors: RecordingAnchors;
  let supervisor: BrowserSupervisor;
  const make = (extra: Partial<ConstructorParameters<typeof BrowserSupervisor>[1]> = {}) =>
    new BrowserSupervisor(profiles, { headless: true, guard, anchors, monitorMs: 50, closeTimeoutMs: 5_000, killAfterMs: 2_000, ...extra });

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'meta-lister-supervisor-'));
    profiles = path.join(root, 'profiles');
    guard = new RecordingGuard();
    anchors = new RecordingAnchors(guard.events);
    supervisor = make();
  });
  afterEach(async () => {
    await supervisor.closeAll();
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses an account the device is not authorized for before claiming anything', async () => {
    supervisor = make({ authorize: (id) => id === 'acc_allowed' });
    await expect(supervisor.context('acc_other', { provision: true })).rejects.toMatchObject({ reason: 'NOT_AUTHORIZED' });
    expect(guard.events).toEqual([]);
    expect(existsSync(path.join(profiles, 'acc_other'))).toBe(false);
  });

  it('refuses a profile that was never provisioned and creates one only when enrollment asks', async () => {
    await expect(supervisor.page('acc_new')).rejects.toMatchObject({ reason: 'PROFILE_NOT_PROVISIONED' });
    expect(existsSync(path.join(profiles, 'acc_new'))).toBe(false);
    expect(guard.events).toEqual([]);
    await supervisor.context('acc_new', { provision: true, grant: 'g1' });
    expect(supervisor.state('acc_new')).toBe('RUNNING');
  });

  it('under the kernel guard, has root provision the anchor (with the grant) before it creates the profile', async () => {
    await supervisor.context('acc_new', { provision: true, grant: 'g1' });
    expect(guard.events).toEqual(['anchor:acc_new:g1:no-profile', 'claim:acc_new', 'claimed']);
    await supervisor.close('acc_new');
    // A job later (no provision) asks root for nothing.
    guard.events.length = 0;
    await supervisor.page('acc_new');
    expect(guard.events).toEqual(['claim:acc_new', 'claimed']);
  });

  it('creates no profile and launches nothing when anchor provisioning fails', async () => {
    anchors.refuse = new ProfileOwnershipError('LOCK_PROVISIONING', 'acc_new: lock-anchor provisioning is unavailable: socket missing');
    await expect(supervisor.context('acc_new', { provision: true, grant: 'g1' })).rejects.toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(existsSync(path.join(profiles, 'acc_new'))).toBe(false);
    expect(guard.claims).toBe(0);
    // Any other failure of the provisioner is LOCK_PROVISIONING as well.
    anchors.refuse = new Error('boom');
    await expect(supervisor.context('acc_new', { provision: true, grant: 'g1' })).rejects.toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(existsSync(path.join(profiles, 'acc_new'))).toBe(false);
    expect(supervisor.state('acc_new')).toBe('STOPPED');
  });

  it('refuses to create a profile under the kernel guard when no provisioning is configured', async () => {
    supervisor = make({ anchors: undefined });
    await expect(supervisor.context('acc_new', { provision: true, grant: 'g1' })).rejects.toMatchObject({ reason: 'LOCK_PROVISIONING' });
    expect(existsSync(path.join(profiles, 'acc_new'))).toBe(false);
    expect(guard.claims).toBe(0);
  });

  it('launches Chromium only after the guard granted ownership, and holds it for the browser lifetime', async () => {
    mkdirSync(path.join(profiles, 'acc_seq'), { recursive: true });
    let open!: () => void;
    guard.claimGate = new Promise((resolve) => (open = resolve));
    const launching = supervisor.page('acc_seq');
    await new Promise((r) => setTimeout(r, 300));
    expect(guard.events).toEqual(['claim:acc_seq']);
    expect(browserFiles(path.join(profiles, 'acc_seq')), 'Chromium wrote into the profile before ownership').toEqual([]);
    open();
    const page = await launching;
    await page.goto('data:text/html,owned');
    expect(browserFiles(path.join(profiles, 'acc_seq')).length).toBeGreaterThan(0);
    expect(guard.events).toEqual(['claim:acc_seq', 'claimed']);
    await supervisor.close('acc_seq');
    expect(guard.events).toEqual(['claim:acc_seq', 'claimed', 'free?:kill=true', 'release']);
    expect(supervisor.state('acc_seq')).toBe('STOPPED');
  });

  it('launches nothing when ownership is lost between the claim and the launch, and gives the lease back at once', async () => {
    mkdirSync(path.join(profiles, 'acc_gap'), { recursive: true });
    let open!: () => void;
    guard.claimGate = new Promise((resolve) => (open = resolve));
    const launching = supervisor.page('acc_gap');
    await vi.waitFor(() => expect(guard.events).toEqual(['claim:acc_gap']));
    // The lock helper dies right after the claim succeeded: another worker may own the profile by the launch.
    guard.check = { ok: false, reason: 'lock holder exited unexpectedly (code=null, signal=SIGKILL)' };
    open();
    await expect(launching).rejects.toMatchObject({ reason: 'OWNERSHIP_LOST' });
    expect(browserFiles(path.join(profiles, 'acc_gap')), 'Chromium started on a profile whose ownership was lost').toEqual([]);
    expect(guard.events).toEqual(['claim:acc_gap', 'claimed', 'release']);
    expect(supervisor.state('acc_gap')).toBe('STOPPED');
  });

  it('does not miss a browser that exits while its processes are being recorded after the launch', async () => {
    mkdirSync(path.join(profiles, 'acc_early'), { recursive: true });
    const contexts = (supervisor as unknown as { contexts: Map<string, { context: BrowserContext }> }).contexts;
    guard.startedHook = async () => {
      await contexts.get('acc_early')!.context.close(); // Chromium goes away during the post-launch scan
    };
    await expect(supervisor.page('acc_early')).rejects.toThrow(/exited while it was starting/);
    await vi.waitFor(() => expect(guard.events.at(-1)).toBe('release'), { timeout: 10_000 });
    expect(guard.events).toEqual(['claim:acc_early', 'claimed', 'free?:kill=true', 'release']);
    expect(supervisor.state('acc_early'), 'a browser that is gone must not be reported as running').toBe('STOPPED');
    guard.startedHook = null;
    await supervisor.page('acc_early'); // and the account launches normally afterwards, with a fresh claim
    expect(guard.claims).toBe(2);
  });

  it('does not launch when the guard refuses (LOCKED or UNCERTAIN profile)', async () => {
    mkdirSync(path.join(profiles, 'acc_busy'), { recursive: true });
    guard.refuse = new ProfileOwnershipError('PROCESSES_ACTIVE', 'old browser still running');
    await expect(supervisor.page('acc_busy')).rejects.toMatchObject({ reason: 'PROCESSES_ACTIVE' });
    guard.refuse = new ProfileOwnershipError('RECONCILIATION_UNCERTAIN', 'cannot tell');
    await expect(supervisor.page('acc_busy')).rejects.toMatchObject({ reason: 'RECONCILIATION_UNCERTAIN' });
    expect(browserFiles(path.join(profiles, 'acc_busy'))).toEqual([]);
    expect(supervisor.state('acc_busy')).toBe('STOPPED');
  });

  it('keeps ownership when the browser processes are not confirmed gone, and reuses it once they are', async () => {
    mkdirSync(path.join(profiles, 'acc_slow'), { recursive: true });
    await supervisor.page('acc_slow');
    guard.freeAnswers = [false, false, true];
    await supervisor.close('acc_slow');
    expect(guard.events).toEqual(['claim:acc_slow', 'claimed', 'free?:kill=false']);
    await expect(supervisor.page('acc_slow')).rejects.toMatchObject({ reason: 'BROWSER_NOT_EXITED' });
    await supervisor.page('acc_slow');
    expect(guard.claims).toBe(1);
    expect(guard.events.filter((e) => e === 'release')).toEqual([]);
  });

  it('stops new operations and closes the browser when ownership is lost, releasing only after its processes are gone', async () => {
    mkdirSync(path.join(profiles, 'acc_lost'), { recursive: true });
    const page = await supervisor.page('acc_lost');
    const closed = new Promise<void>((resolve) => page.context().once('close', () => resolve()));
    guard.loseOwnership('lock holder exited unexpectedly');
    expect(() => supervisor.assertOwnership('acc_lost')).toThrow(ProfileOwnershipError);
    await expect(supervisor.page('acc_lost')).rejects.toMatchObject({ reason: 'OWNERSHIP_LOST' });
    await closed;
    await vi.waitFor(() => expect(guard.events.at(-1)).toBe('release'));
    expect(guard.events.slice(-2)).toEqual(['free?:kill=true', 'release']);
    // Afterwards the account goes through the whole sequence again (a fresh claim), never a silent reuse.
    await supervisor.page('acc_lost');
    expect(guard.claims).toBe(2);
  });

  it('notices a failed periodic ownership check (profile identity changed) and fences the account', async () => {
    mkdirSync(path.join(profiles, 'acc_moved'), { recursive: true });
    await supervisor.page('acc_moved');
    expect(() => supervisor.assertOwnership('acc_moved')).not.toThrow();
    guard.check = { ok: false, reason: 'profile directory path now names a different inode' };
    await vi.waitFor(() => expect(() => supervisor.assertOwnership('acc_moved')).toThrow(/OWNERSHIP_LOST/), { timeout: 2_000 });
    await vi.waitFor(() => expect(guard.events.at(-1)).toBe('release'), { timeout: 10_000 });
    expect(supervisor.state('acc_moved')).toBe('STOPPED');
  });

  it.runIf(process.platform === 'linux')('after an unexpected browser exit keeps ownership until the processes are gone, then allows a relaunch', async () => {
    mkdirSync(path.join(profiles, 'acc_crash'), { recursive: true });
    const page = await supervisor.page('acc_crash');
    await page.goto('data:text/html,crash');
    const closed = new Promise<void>((resolve) => page.context().once('close', () => resolve()));
    const { processes } = await findProfileProcesses(path.join(profiles, 'acc_crash'));
    expect(processes.length).toBeGreaterThan(0);
    for (const p of processes) process.kill(p.pid, 'SIGKILL'); // the browser crashes: no clean shutdown
    await closed;
    await vi.waitFor(() => expect(guard.events.at(-1)).toBe('release'), { timeout: 10_000 });
    expect(guard.events).toEqual(['claim:acc_crash', 'claimed', 'free?:kill=true', 'release']);
    expect(supervisor.state('acc_crash')).toBe('STOPPED');
    await supervisor.page('acc_crash');
    expect(guard.claims).toBe(2);
  });

  it('never drops a kept lease that failed its ownership check: it is released only once its processes are gone', async () => {
    mkdirSync(path.join(profiles, 'acc_kept'), { recursive: true });
    await supervisor.page('acc_kept');
    guard.freeAnswers = [false];
    await supervisor.close('acc_kept'); // processes not confirmed gone: lease kept
    guard.leaseChecks[0]!.check = { ok: false, reason: 'profile directory path now names a different inode' };
    guard.freeAnswers = [false, true];
    await expect(supervisor.page('acc_kept')).rejects.toMatchObject({ reason: 'BROWSER_NOT_EXITED' });
    expect(guard.events.filter((e) => e === 'release')).toEqual([]);
    expect(guard.claims).toBe(1);
    await supervisor.page('acc_kept');
    // The old lease was released (after its processes were gone) BEFORE the fresh claim.
    expect(guard.events.slice(-4)).toEqual(['free?:kill=true', 'release', 'claim:acc_kept', 'claimed']);
    expect(guard.claims).toBe(2);
  });

  it('closeAll waits for a launch in flight, refuses it, and releases its ownership', async () => {
    mkdirSync(path.join(profiles, 'acc_flight'), { recursive: true });
    let open!: () => void;
    guard.claimGate = new Promise((resolve) => (open = resolve));
    const launching = supervisor.page('acc_flight');
    await vi.waitFor(() => expect(guard.events).toEqual(['claim:acc_flight']));
    const stopping = supervisor.closeAll();
    open();
    await expect(launching).rejects.toMatchObject({ reason: 'WORKER_STOPPING' });
    await stopping;
    expect(guard.events).toEqual(['claim:acc_flight', 'claimed', 'release']);
    expect(supervisor.state('acc_flight')).toBe('STOPPED');
    expect(browserFiles(path.join(profiles, 'acc_flight'))).toEqual([]);
    await expect(supervisor.page('acc_flight')).rejects.toMatchObject({ reason: 'WORKER_STOPPING' });
  });

  it('closeAll gives back a kept lease once its processes are gone', async () => {
    mkdirSync(path.join(profiles, 'acc_tail'), { recursive: true });
    await supervisor.page('acc_tail');
    guard.freeAnswers = [false, true];
    await supervisor.close('acc_tail');
    expect(guard.events.at(-1)).toBe('free?:kill=false');
    await supervisor.closeAll();
    expect(guard.events.slice(-2)).toEqual(['free?:kill=true', 'release']);
  });

  it('assertOwnership refuses an account with no open browser', () => {
    expect(() => supervisor.assertOwnership('acc_none')).toThrow(/OWNERSHIP_LOST/);
  });
});
