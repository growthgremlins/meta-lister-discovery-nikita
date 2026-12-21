import { createPublicKey } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { Logger } from '../shared/log.js';
import { CloudError } from './cloud-client.js';

/*
 * The worker's part in the inventory agent's sign-in (docs/ops/INVENTORY_BOX_COLLECTION.md). The agent
 * (meta-lister-inventory.service) runs as its own user with its own Ed25519 key and never sees the worker's identity.
 * It leaves the public half of its key in a world-readable file; the worker, which the cloud already trusts, reads it
 * and registers it for this device. From then on the agent can sign in by itself.
 *
 * The file is written by another user, so it is read as untrusted input: never through a symlink, a regular file only,
 * at most 4 KiB, and it must parse as an Ed25519 public key. What is sent is the key re-encoded here, never the file's
 * own bytes.
 */

/** Where the agent leaves its public key when META_LISTER_INVENTORY_AGENT_PUB does not say otherwise. */
export const DEFAULT_AGENT_PUB_FILE = '/var/lib/meta-lister-inventory/agent.pub';
/** META_LISTER_INVENTORY_AGENT_PUB, or the default. Read here, not in main.ts: the base worker unit does not set it. */
export function agentPubFileFromEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  return env['META_LISTER_INVENTORY_AGENT_PUB'] || DEFAULT_AGENT_PUB_FILE;
}
export const AGENT_PUB_MAX_BYTES = 4096;
/** How often main.ts looks at the file again. */
export const AGENT_KEY_CHECK_MS = 10 * 60_000;
/** Extra looks after the worker's start, only while no key has been accepted yet (see start()). */
export const AGENT_KEY_EARLY_CHECKS_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];
/** An unchanged key the cloud already accepted is sent again at most this often. */
export const AGENT_KEY_RESEND_MS = 60 * 60_000;

/** Why the file was refused. The message names the rule only, never the file's content. */
export class AgentKeyFileError extends Error {
  constructor(readonly code: 'NOT_A_REGULAR_FILE' | 'SYMLINK' | 'TOO_LARGE' | 'NOT_AN_ED25519_PUBLIC_KEY' | 'UNREADABLE', detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'AgentKeyFileError';
  }
}

/**
 * The agent's public key as canonical SPKI PEM, or null when the file does not exist (a box without the agent).
 * Throws AgentKeyFileError for anything else that is not a plain small file holding an Ed25519 public key.
 */
export function readAgentPublicKey(file: string): string | null {
  let fd: number;
  try {
    // O_NOFOLLOW: a symlink at the last path component is refused (ELOOP), so the other user cannot point the worker
    // at a file only the worker may read. O_NONBLOCK: opening a FIFO put there does not hang. Windows has neither.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EMLINK') throw new AgentKeyFileError('SYMLINK');
    throw new AgentKeyFileError('UNREADABLE', code ?? 'open failed');
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new AgentKeyFileError('NOT_A_REGULAR_FILE');
    if (st.size > AGENT_PUB_MAX_BYTES) throw new AgentKeyFileError('TOO_LARGE');
    // One byte more than allowed: a file that grew after fstat is still caught.
    const buf = Buffer.alloc(AGENT_PUB_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > AGENT_PUB_MAX_BYTES) throw new AgentKeyFileError('TOO_LARGE');
    }
    text = buf.subarray(0, n).toString('utf8');
  } catch (err) {
    if (err instanceof AgentKeyFileError) throw err;
    throw new AgentKeyFileError('UNREADABLE', (err as NodeJS.ErrnoException).code ?? 'read failed');
  } finally {
    closeSync(fd);
  }
  // createPublicKey would also accept a private key and derive its public half: only a public key file is taken.
  if (!text.includes('-----BEGIN PUBLIC KEY-----') || text.includes('PRIVATE')) throw new AgentKeyFileError('NOT_AN_ED25519_PUBLIC_KEY');
  try {
    const key = createPublicKey(text);
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new Error('wrong key type');
    return key.export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    throw new AgentKeyFileError('NOT_AN_ED25519_PUBLIC_KEY');
  }
}

export interface AgentKeyRegistrarDeps {
  /** The agent's public key file. */
  file: string;
  /** CloudClient.registerInventoryAgentKey: the worker's own device authentication. */
  client: { registerInventoryAgentKey(publicKeyPem: string): Promise<unknown> };
  logger: Logger;
  now?: () => number;
  read?: (file: string) => string | null;
}

export type AgentKeyCheck = 'MISSING' | 'SENT' | 'UNCHANGED' | 'CLOUD_TOO_OLD' | 'ERROR';

/**
 * Looks at the key file and registers what it finds. Nothing here can stop or slow the worker: every failure is caught,
 * logged once per distinct error and tried again at the next check.
 */
export class InventoryAgentKeyRegistrar {
  private accepted: { pem: string; atMs: number } | undefined;
  private saidMissing = false;
  private saidTooOld = false;
  private readonly logged = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private early: NodeJS.Timeout[] = [];

  constructor(private readonly deps: AgentKeyRegistrarDeps) {}

  private errorOnce(error: string): void {
    // Bounded: a cloud that answers with ever new error codes cannot grow this without limit.
    if (this.logged.has(error) || this.logged.size >= 50) return;
    this.logged.add(error);
    this.deps.logger.log('warn', 'inventory agent key not registered', { error });
  }

  async check(): Promise<AgentKeyCheck> {
    const now = (this.deps.now ?? Date.now)();
    let pem: string | null;
    try {
      pem = (this.deps.read ?? readAgentPublicKey)(this.deps.file);
    } catch (err) {
      this.errorOnce(err instanceof AgentKeyFileError ? `file: ${err.message}` : 'file: unreadable');
      return 'ERROR';
    }
    if (pem === null) {
      // Normal on a box without the agent: said once, at debug level, and never again.
      if (!this.saidMissing) this.deps.logger.log('debug', 'no inventory agent key file: nothing to register', { file: this.deps.file });
      this.saidMissing = true;
      return 'MISSING';
    }
    if (this.accepted && this.accepted.pem === pem && now - this.accepted.atMs < AGENT_KEY_RESEND_MS) return 'UNCHANGED';
    try {
      await this.deps.client.registerInventoryAgentKey(pem);
    } catch (err) {
      if (err instanceof CloudError && err.status === 404) {
        // A cloud from before the inventory agent has no such route. Quiet: one debug line, then nothing.
        if (!this.saidTooOld) this.deps.logger.log('debug', 'the cloud has no inventory agent key route yet');
        this.saidTooOld = true;
        return 'CLOUD_TOO_OLD';
      }
      this.errorOnce(err instanceof CloudError ? `cloud: ${err.status} ${err.code}` : `network: ${err instanceof Error ? err.name : 'error'}`);
      return 'ERROR';
    }
    if (this.accepted?.pem !== pem) this.deps.logger.log('info', 'inventory agent key registered');
    this.accepted = { pem, atMs: now };
    return 'SENT';
  }

  /**
   * Checks now and then every AGENT_KEY_CHECK_MS. An install starts the worker first and the agent after it, and the
   * agent writes its key at its first start: so until a key has been accepted, a few early looks follow the first one
   * (AGENT_KEY_EARLY_CHECKS_MS), or a new box would wait ten minutes for its agent. The timers never keep the process
   * alive.
   */
  start(everyMs = AGENT_KEY_CHECK_MS, earlyMs: readonly number[] = AGENT_KEY_EARLY_CHECKS_MS): void {
    if (this.timer) return;
    const run = () => void this.check().catch(() => undefined);
    run();
    this.timer = setInterval(run, everyMs);
    this.timer.unref();
    this.early = earlyMs.map((ms) => {
      const t = setTimeout(() => {
        if (!this.accepted) run();
      }, ms);
      t.unref();
      return t;
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.early) clearTimeout(t);
    this.early = [];
  }
}
