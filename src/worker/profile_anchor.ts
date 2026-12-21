import { lstatSync, readdirSync } from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { profileAnchorName } from '../infrastructure/runtime/profile_lock.js';
import { isSafeId } from '../shared/ids.js';
import { ProfileOwnershipError } from './profile_guard.js';

/**
 * Worker side of lock-anchor provisioning (Cycle 1 deployment). Only enrollment may create a profile; before it does,
 * root must have provisioned the profile's anchor. The worker cannot do that itself (it must not be able to write the
 * lock root), so it asks root through the socket unit meta-lister-profile-anchor.socket, sending only the account id
 * and the cloud's profile grant. Root computes the path, checks the grant, and creates the anchor (src/ops/
 * profile-anchor.ts). Anything short of a valid anchor afterwards fails closed: no profile, no browser.
 */

export const DEFAULT_ANCHOR_SOCKET = '/run/meta-lister-profile-anchor.sock';
const DOCS = 'docs/ops/PROFILE_LOCKS.md';

export type AnchorState = { state: 'PROVISIONED' } | { state: 'MISSING' } | { state: 'UNSAFE'; reason: string };

/** The anchor of one profile, by the checks profile_lock.ts makes before it locks it (read-only). */
export function anchorState(lockRoot: string, profileDir: string): AnchorState {
  const anchor = path.join(lockRoot, profileAnchorName(profileDir));
  try {
    const st = lstatSync(anchor);
    if (!st.isFile()) return { state: 'UNSAFE', reason: `${anchor} is not a regular file` };
    if (st.uid !== 0) return { state: 'UNSAFE', reason: `${anchor} is owned by uid ${st.uid}, not root` };
    if ((st.mode & 0o022) !== 0) return { state: 'UNSAFE', reason: `${anchor} is writable by group or other` };
    return { state: 'PROVISIONED' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'MISSING' };
    return { state: 'UNSAFE', reason: `${anchor} cannot be checked (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
  }
}

export interface AnchorProvisioner {
  /** Makes sure the profile's anchor exists before enrollment creates the profile. Throws ProfileOwnershipError. */
  ensure(accountId: string, profileDir: string, grant: string | undefined): Promise<'EXISTS' | 'CREATED'>;
}

export type HelperAnswer =
  | { v: 1; ok: true; op: 'ping' }
  | { v: 1; ok: true; op: 'provision'; result: 'CREATED' | 'EXISTS'; anchor: string; profile: string }
  | { v: 1; ok: false; code: string; message: string };

/** Why the socket could not be used, in words an operator can act on. */
function connectProblem(socketPath: string, error: NodeJS.ErrnoException): string {
  switch (error.code) {
    case 'ENOENT':
      return `the provisioning socket ${socketPath} does not exist: the lock provisioning units are not installed or not started (install-worker.sh installs them; sudo systemctl enable --now meta-lister-profile-anchor.socket; ${DOCS})`;
    case 'ECONNREFUSED':
      return `nothing listens on ${socketPath}: sudo systemctl enable --now meta-lister-profile-anchor.socket (${DOCS})`;
    case 'EACCES':
    case 'EPERM':
      return `this worker user may not use ${socketPath} (the socket must be group meta-lister-worker, mode 0660; ${DOCS})`;
    case 'EPIPE':
    case 'ECONNRESET':
      return `the provisioning service closed the connection before answering (more requests at once than it accepts, or it failed to start: journalctl -u 'meta-lister-profile-anchor@*' -n 50 -o cat)`;
    default:
      return `cannot reach ${socketPath} (${error.code ?? error.message})`;
  }
}

/** One request, one answer line. Rejects with a plain-words reason on any failure. */
export function askAnchorHelper(socketPath: string, request: object, timeoutMs = 15_000): Promise<HelperAnswer> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    let done = false;
    const socket = createConnection(socketPath);
    const finish = (outcome: HelperAnswer | Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const timer = setTimeout(
      () => finish(new Error(`no answer from the provisioning service within ${timeoutMs} ms (journalctl -u 'meta-lister-profile-anchor@*' -n 50 -o cat)`)),
      timeoutMs,
    );
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline === -1) {
        if (buffered.length > 16_384) finish(new Error('the provisioning service sent an over-long answer'));
        return;
      }
      try {
        const answer = JSON.parse(buffered.slice(0, newline)) as HelperAnswer;
        if (answer?.v !== 1 || typeof answer.ok !== 'boolean') throw new Error('unknown answer');
        finish(answer);
      } catch {
        finish(new Error('the provisioning service sent an answer this worker does not understand'));
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => finish(new Error(connectProblem(socketPath, error))));
    socket.on('close', () =>
      finish(new Error(`the provisioning service closed the connection without an answer (it may have failed to start: journalctl -u 'meta-lister-profile-anchor@*' -n 50 -o cat; ${DOCS})`)),
    );
  });
}

export class SocketAnchorProvisioner implements AnchorProvisioner {
  constructor(private readonly opts: { socketPath: string; lockRoot: string; timeoutMs?: number }) {}

  get socketPath(): string {
    return this.opts.socketPath;
  }

  async ensure(accountId: string, profileDir: string, grant: string | undefined): Promise<'EXISTS' | 'CREATED'> {
    const fail = (message: string): never => {
      throw new ProfileOwnershipError('LOCK_PROVISIONING', `${accountId}: ${message}`);
    };
    const before = anchorState(this.opts.lockRoot, profileDir);
    if (before.state === 'PROVISIONED') return 'EXISTS'; // re-sign-in of a provisioned profile needs nothing from root
    if (before.state === 'UNSAFE') fail(`the lock anchor is unsafe and is left as it is: ${before.reason} (${DOCS})`);
    if (!grant) fail(`no profile grant came with this sign-in request, so root cannot provision the lock anchor (the cloud is older than this worker, or the account is not assigned to this device; ${DOCS})`);
    let answer: HelperAnswer;
    try {
      answer = await askAnchorHelper(this.opts.socketPath, { v: 1, op: 'provision', account_id: accountId, grant }, this.opts.timeoutMs);
    } catch (error) {
      return fail(`lock-anchor provisioning is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!answer.ok) return fail(`root refused to provision the lock anchor: ${answer.code}: ${answer.message}`);
    if (answer.op !== 'provision') return fail('the provisioning service answered a different request');
    if (answer.profile !== profileDir) {
      fail(`root provisioned the anchor for ${answer.profile}, but this worker's profile is ${profileDir} (the worker's data folder must match the provisioning configuration; ${DOCS})`);
    }
    const after = anchorState(this.opts.lockRoot, profileDir);
    if (after.state !== 'PROVISIONED') fail(`root answered ${answer.result} but the anchor is ${after.state === 'UNSAFE' ? `unsafe: ${after.reason}` : 'missing'}`);
    return answer.result;
  }

  async ping(): Promise<void> {
    const answer = await askAnchorHelper(this.opts.socketPath, { v: 1, op: 'ping' }, this.opts.timeoutMs);
    if (!answer.ok) throw new Error(`the provisioning service is not ready: ${answer.code}: ${answer.message}`);
  }
}

/** Startup and install preflight: every profile on disk and the state of its anchor (read-only). */
export function profileAnchorReport(profilesDir: string, lockRoot: string): { accountId: string; anchor: AnchorState }[] {
  let names: string[];
  try {
    names = readdirSync(profilesDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => isSafeId(name))
    .sort()
    .map((accountId) => ({ accountId, anchor: anchorState(lockRoot, path.join(path.resolve(profilesDir), accountId)) }));
}
