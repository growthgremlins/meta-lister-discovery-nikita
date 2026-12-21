/**
 * Typed bridge to the synthetic extension (spec ADR-07). Node talks to the extension only through the service worker's
 * Playwright `Worker` handle; action kinds (act) need an AttemptScope and are sent exactly once. Read kinds are retried at most once more (2
 * attempts, 500 ms apart) and only after a service-worker restart; everything else is sent exactly once.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { BrowserContext, Page, Worker } from 'playwright';
import { silentLogger, type Logger } from '../../shared/log.js';
import { consumeAttemptScope, scopeKind, type AttemptScope, type InspectionScope, type TestScope } from '../operator/scopes.js';
import { ExtensionError, extensionHost, validateLoadedExtension, type ExtensionSpec } from './spec.js';

export interface BridgeEnvelope<K extends string = string, B = unknown> {
  v: 1;
  kind: K;
  correlation_id: string;
  nonce: string;
  body: B;
  /** Epoch ms. Set by act() only: the extension refuses (STALE, performed:false) an action envelope it sees past this time. */
  not_after?: number;
}
export type IdempotentKind = 'ping' | 'version' | 'read_state' | 'key.status' | 'listing.status' | 'inbox.read' | 'listing.find' | 'listing.observe';
/** Side-effecting kinds: need an AttemptScope, are sent exactly once and are never retried. */
export type ActionKind = 'listing.run' | 'reply.send';

/** The action was sent (or may have been) and its outcome is not known: the ledger records UNKNOWN/MAYBE_SENT; reconcile, never resend. */
export class ActionOutcomeUnknownError extends Error {
  readonly code = 'UNKNOWN' as const;
  constructor(readonly reason: string) {
    super(`UNKNOWN: ${reason}`);
    this.name = 'ActionOutcomeUnknownError';
  }
}
/** The extension proved it did nothing (UNSUPPORTED, or it explicitly reported performed:false), or nothing was sent. */
export class ActionDefiniteFailureError extends Error {
  constructor(readonly reason: string, readonly detail?: string) {
    super(`DEFINITE_FAILURE: ${reason}`);
    this.name = 'ActionDefiniteFailureError';
  }
}

export interface ExtensionBridge {
  readonly id: string;
  readonly version: string;
  request<K extends IdempotentKind>(
    scope: InspectionScope | TestScope,
    kind: K,
    body: unknown,
    timeoutMs?: number,
  ): Promise<BridgeEnvelope<K>>;
  /** Exactly one send, no retry. Consumes the AttemptScope first. Resolves with the reply body; see the error classes above. */
  act(scope: AttemptScope, kind: ActionKind, body: unknown, timeoutMs?: number): Promise<BridgeEnvelope<ActionKind>>;
}

export interface BridgeOptions {
  logger?: Logger;
  /** Delay before the single retry. Default 500 ms. */
  retryDelayMs?: number;
  /** Default per-request timeout. Default 5000 ms. */
  defaultTimeoutMs?: number;
  /** Test seam: obtains the live service worker (default: validate once, then find or wake it in the context). */
  acquireWorker?: (context: BrowserContext, spec: ExtensionSpec) => Promise<Worker>;
  /**
   * Called when a request times out. A service worker stopped by the browser (observed with
   * ServiceWorker.stopAllWorkers) neither throws nor fires close: its evaluate hangs until the worker is woken. The
   * default (real worker only) is wakeExtensionWorker. The timeout is reported as SW_RESTARTED (so a read retries once) only
   * with restart evidence: the acquired Worker is a different handle, or the extension's boot id changed. Otherwise
   * BRIDGE_TIMEOUT is thrown and nothing is retried: a hung worker is never retried.
   */
  wakeOnTimeout?: (context: BrowserContext, spec: ExtensionSpec) => Promise<void>;
}

const MAX_ATTEMPTS = 2;
/**
 * act() tells the extension to refuse the action once `timeoutMs - ACT_STALE_MARGIN_MS` has passed since the send began,
 * so a run never starts after the worker has stopped waiting for the act reply. Worker and browser share one host, so
 * epoch ms are compared directly.
 */
export const ACT_STALE_MARGIN_MS = 1000;
/**
 * Real function evaluated in the service worker (Playwright serialises it and calls it with the argument; a string would
 * be evaluated as an expression and never called). The envelope travels as the argument, never interpolated. No inner
 * named functions or helpers: a bundler may inject a `__name` helper that does not exist in the service worker.
 */
const HANDLE_FN = (env: BridgeEnvelope): unknown =>
  (globalThis as unknown as { __dreidasHandle: (e: unknown) => unknown }).__dreidasHandle(env);
const READ_KINDS: readonly string[] = ['ping', 'version', 'read_state', 'key.status', 'listing.status', 'inbox.read', 'listing.find', 'listing.observe'];
const ACTION_KINDS: readonly string[] = ['listing.run', 'reply.send'];
const RESTART_PATTERN =
  /target closed|has been closed|execution context was destroyed|session closed|worker.*(closed|terminated|stopped)|connection closed|detached/i;

/**
 * Starts the extension's service worker with CDP ServiceWorker.startWorker on its scope, over a session on a short-lived
 * blank page (Playwright's own pipe: no debugging port is opened). The real extension ships no wake page, so loading a
 * page cannot wake it. Resolves once CDP reports one of the extension's worker versions running, or after `timeoutMs`;
 * it never throws. The caller's own check (find the worker, probe its boot id) decides whether the worker is usable.
 */
async function startExtensionWorker(context: BrowserContext, spec: WorkerSpec, timeoutMs: number): Promise<void> {
  let page: Page | undefined;
  try {
    page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    try {
      const status = new Map<string, string>();
      let notify = (): void => undefined;
      cdp.on('ServiceWorker.workerVersionUpdated', (e) => {
        for (const v of e.versions) if (extensionHost(v.scriptURL) === spec.expectedId) status.set(v.versionId, v.runningStatus);
        notify();
      });
      const running = (): boolean => [...status.values()].includes('running');
      await cdp.send('ServiceWorker.enable');
      const sent = await cdp.send('ServiceWorker.startWorker', { scopeURL: `chrome-extension://${spec.expectedId}/` }).then(
        () => true,
        () => false,
      );
      if (sent && !running()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          notify = () => {
            if (!running()) return;
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      await cdp.detach().catch(() => undefined);
    }
  } catch {
    // Best effort: the caller fails closed when the worker still does not answer.
  } finally {
    await page?.close().catch(() => undefined);
  }
}

/** What finding or starting a service worker needs from an ExtensionSpec (the Store-UI operator has no bridge spec). */
export type WorkerSpec = Pick<ExtensionSpec, 'expectedId' | 'serviceWorkerTimeoutMs'>;

/** Finds the extension's service worker; if none is listed, starts it (startExtensionWorker) and waits for it to appear. */
export async function acquireExtensionWorker(context: BrowserContext, spec: WorkerSpec): Promise<Worker> {
  const find = () => context.serviceWorkers().find((w) => extensionHost(w.url()) === spec.expectedId);
  const existing = find();
  if (existing) return existing;
  const timeout = spec.serviceWorkerTimeoutMs ?? 10_000;
  const arrived = context.waitForEvent('serviceworker', { timeout, predicate: (w) => extensionHost(w.url()) === spec.expectedId });
  arrived.catch(() => undefined);
  try {
    await startExtensionWorker(context, spec, timeout);
    return find() ?? (await arrived);
  } catch {
    throw new ExtensionError('EXTENSION_NOT_LOADED', 'service worker did not restart');
  }
}

/**
 * Wakes a stopped service worker whose (stale) handle is still listed. Observed: after ServiceWorker.stopAllWorkers the
 * same Playwright Worker handle answers again once the worker is started.
 */
export async function wakeExtensionWorker(context: BrowserContext, spec: ExtensionSpec): Promise<void> {
  await startExtensionWorker(context, spec, spec.serviceWorkerTimeoutMs ?? 10_000);
}

/** Validates the extension is loaded (fail closed) and returns the bridge. `context` must already be launched. */
export async function createExtensionBridge(
  context: BrowserContext,
  spec: ExtensionSpec,
  opts: BridgeOptions = {},
): Promise<ExtensionBridge> {
  const logger = opts.logger ?? silentLogger;
  const retryDelayMs = opts.retryDelayMs ?? 500;
  const defaultTimeoutMs = opts.defaultTimeoutMs ?? 5000;
  const acquire = opts.acquireWorker ?? acquireExtensionWorker;
  const wakeOnTimeout = opts.wakeOnTimeout ?? (opts.acquireWorker ? undefined : wakeExtensionWorker);
  let worker: Worker | undefined = opts.acquireWorker ? undefined : await validateLoadedExtension(context, spec, { wake: wakeExtensionWorker });
  let workerClosed = false;
  const track = (w: Worker) => {
    workerClosed = false;
    w.on('close', () => {
      if (worker === w) workerClosed = true;
    });
  };
  if (worker) track(worker);

  // Boot id of the extension as last seen; the baseline for restart evidence after a timeout.
  let lastBoot: string | undefined;
  const probeBoot = async (w: Worker, ms: number): Promise<string | undefined> => {
    const probe: BridgeEnvelope = { v: 1, kind: 'read_state', correlation_id: randomUUID(), nonce: randomBytes(8).toString('hex'), body: {} };
    let timer: NodeJS.Timeout | undefined;
    try {
      const gone = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)));
      const r = (await Promise.race([w.evaluate(HANDLE_FN, probe), gone])) as BridgeEnvelope | undefined;
      const id = (r?.body as { boot_id?: unknown } | undefined)?.boot_id;
      return r && r.correlation_id === probe.correlation_id && typeof id === 'string' ? id : undefined;
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const attempt = async (envelope: BridgeEnvelope, timeoutMs: number, stampNotAfter = false): Promise<BridgeEnvelope> => {
    if (!worker || workerClosed) {
      worker = await acquire(context, spec);
      track(worker);
    }
    const w = worker;
    if (wakeOnTimeout && lastBoot === undefined) lastBoot = await probeBoot(w, Math.min(timeoutMs, 2000));
    // Stamped after any worker acquire or boot probe, right before the timer starts: not_after is always earlier than the timeout.
    if (stampNotAfter) envelope.not_after = Date.now() + timeoutMs - ACT_STALE_MARGIN_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ExtensionError('BRIDGE_TIMEOUT', `no reply within ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      const result = (await Promise.race([w.evaluate(HANDLE_FN, envelope), timeout])) as BridgeEnvelope;
      const boot = (result?.body as { boot_id?: unknown } | null | undefined)?.boot_id;
      if (typeof boot === 'string') lastBoot = boot;
      return result;
    } catch (err) {
      if (err instanceof ExtensionError && err.code === 'BRIDGE_TIMEOUT' && wakeOnTimeout) {
        const before = lastBoot;
        await wakeOnTimeout(context, spec).catch(() => undefined);
        let woken: Worker | undefined;
        try {
          woken = await acquire(context, spec);
        } catch {
          woken = undefined;
        }
        if (!woken) throw err;
        let evidence = woken !== w;
        if (woken !== w) {
          worker = woken;
          track(woken);
        }
        const after = await probeBoot(woken, 2000);
        if (after !== undefined) {
          if (before !== undefined && after !== before) evidence = true;
          lastBoot = after;
        }
        if (!evidence) throw err;
        throw new ExtensionError('SW_RESTARTED', 'request timed out; service worker restarted');
      }
      if (err instanceof ExtensionError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (workerClosed || RESTART_PATTERN.test(msg)) {
        throw new ExtensionError('SW_RESTARTED', 'service worker restarted during the request');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return {
    id: spec.expectedId,
    version: spec.expectedVersion,
    async act(scope, kind, body, timeoutMs = defaultTimeoutMs) {
      if (scopeKind(scope) !== 'attempt') throw new ExtensionError('UNSUPPORTED', 'act requires an AttemptScope');
      if (!ACTION_KINDS.includes(kind)) throw new ExtensionError('UNSUPPORTED', `bridge kind ${String(kind)} is not an action kind`);
      if (!(timeoutMs > ACT_STALE_MARGIN_MS)) throw new ExtensionError('UNSUPPORTED', `act timeout must exceed ${ACT_STALE_MARGIN_MS} ms; nothing was sent`);
      if (!consumeAttemptScope(scope)) throw new ActionDefiniteFailureError('SCOPE_CONSUMED', 'this attempt scope was already used; nothing was sent');
      const envelope: BridgeEnvelope = { v: 1, kind, correlation_id: randomUUID(), nonce: randomBytes(8).toString('hex'), body };
      let reply: BridgeEnvelope;
      try {
        reply = await attempt(envelope, timeoutMs, true);
      } catch (err) {
        const code = err instanceof ExtensionError ? err.code : 'ERROR';
        logger.log('warn', 'extension action did not complete', { kind, code });
        // EXTENSION_NOT_LOADED comes only from acquiring the worker, before anything was sent.
        if (err instanceof ExtensionError && err.code === 'EXTENSION_NOT_LOADED') {
          throw new ActionDefiniteFailureError('EXTENSION_NOT_LOADED', 'the extension worker was unavailable before the send');
        }
        throw new ActionOutcomeUnknownError(`${code} while the action was in flight`);
      }
      if (!reply || reply.v !== 1 || reply.correlation_id !== envelope.correlation_id || reply.nonce !== envelope.nonce || reply.kind !== kind) {
        throw new ActionOutcomeUnknownError('reply envelope did not match the request');
      }
      const b = reply.body as { error?: unknown; performed?: unknown } | null | undefined;
      if (b && typeof b === 'object' && b.error !== undefined) {
        if (b.error === 'UNSUPPORTED' || b.performed === false) {
          throw new ActionDefiniteFailureError(typeof b.error === 'string' ? b.error : 'ERROR', 'the extension reported that nothing was done');
        }
        throw new ActionOutcomeUnknownError('the extension reported an error without proving that nothing was done');
      }
      return reply as BridgeEnvelope<ActionKind>;
    },
    async request(scope, kind, body, timeoutMs = defaultTimeoutMs) {
      const sk = scopeKind(scope);
      if (sk !== 'inspection' && sk !== 'test') {
        throw new ExtensionError('UNSUPPORTED', 'bridge requires an InspectionScope or TestScope');
      }
      // Runtime guard behind the type system: only the read kinds may be sent, and they are the only retryable ones.
      if (!(READ_KINDS as readonly string[]).includes(kind)) {
        throw new ExtensionError('UNSUPPORTED', `bridge kind ${String(kind)} is not a read kind`);
      }
      const envelope: BridgeEnvelope = { v: 1, kind, correlation_id: randomUUID(), nonce: randomBytes(8).toString('hex'), body };
      let lastErr: unknown;
      for (let n = 1; n <= MAX_ATTEMPTS; n += 1) {
        try {
          const reply = await attempt(envelope, timeoutMs);
          if (!reply || reply.v !== 1 || reply.correlation_id !== envelope.correlation_id || reply.nonce !== envelope.nonce) {
            throw new ExtensionError('UNSUPPORTED', 'reply envelope did not match the request');
          }
          const errCode = (reply.body as { error?: unknown } | null)?.error;
          if (errCode === 'UNSUPPORTED' || reply.kind !== kind) throw new ExtensionError('UNSUPPORTED', 'kind not supported');
          return reply as BridgeEnvelope<typeof kind>;
        } catch (err) {
          lastErr = err;
          const restart = err instanceof ExtensionError && err.code === 'SW_RESTARTED';
          logger.log('warn', 'extension bridge request failed', {
            kind,
            attempt: n,
            code: err instanceof ExtensionError ? err.code : 'ERROR',
          });
          if (!restart || n >= MAX_ATTEMPTS) break;
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }
      throw lastErr;
    },
  };
}
