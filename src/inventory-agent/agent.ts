import { randomUUID } from 'node:crypto';
import { INVENTORY_AGENT_CAPABILITY, type FetchRequest, type FetchResultBody } from '../shared/inventory-protocol.js';
import { silentLogger, type Logger } from '../shared/log.js';
import { AuthRefused, CloudRefused } from './cloud.js';

/*
 * The agent's main loop: report health, wait for one fetch request, serve it, hand the outcome back, repeat. One
 * request at a time. The agent keeps no inventory and makes no decision; whatever goes wrong with the cloud is waited
 * out with a growing pause (5 s up to 5 min) and one log line per change of state, never a crash loop.
 */

export interface AgentCloud {
  poll(body: { instance_id: string; version: string; capabilities: string[]; stats?: Record<string, unknown> }, signal?: AbortSignal): Promise<FetchRequest | null>;
  postResult(id: string, result: FetchResultBody, signal?: AbortSignal): Promise<'accepted' | 'dropped'>;
}

export interface AgentFetcher {
  fetch(request: FetchRequest): Promise<FetchResultBody>;
  readonly browserOpen: boolean;
  readonly fetchesDone: number;
  readonly lastError: string | undefined;
}

export interface AgentOptions {
  cloud: AgentCloud;
  fetcher: AgentFetcher;
  /** The release this code came from, as the worker reports it. */
  version: string;
  logger?: Logger;
  /** Memory readings for the health report; a reading that is unknown is left out. */
  readMemoryMib?: () => number;
  readMachineAvailableMib?: () => number | null;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  /** Pauses between tries to hand one result back when the cloud cannot be reached. */
  resultRetryMs?: readonly number[];
}

export type AgentState = 'starting' | 'connected' | 'waiting-for-key-registration' | 'cloud-refused' | 'cloud-unreachable';

export class InventoryAgent {
  readonly instanceId = randomUUID();
  private stateNow: AgentState = 'starting';
  private stopping = false;
  private readonly abort = new AbortController();
  private loop: Promise<void> | undefined;
  private lastCloudError: string | undefined;
  private readonly logger: Logger;
  private readonly backoffMinMs: number;
  private readonly backoffMaxMs: number;
  private readonly resultRetryMs: readonly number[];

  constructor(private readonly opts: AgentOptions) {
    this.logger = opts.logger ?? silentLogger;
    this.backoffMinMs = opts.backoffMinMs ?? 5000;
    this.backoffMaxMs = opts.backoffMaxMs ?? 300_000;
    this.resultRetryMs = opts.resultRetryMs ?? [2000, 5000];
  }

  get state(): AgentState {
    return this.stateNow;
  }

  start(): void {
    this.loop ??= this.run();
  }

  /** Ends the loop: the waiting poll is cancelled, a fetch in flight is not waited for (the caller closes the browser). */
  async stop(): Promise<void> {
    this.stopping = true;
    this.abort.abort();
    // The loop may be inside a fetch; that ends when the caller closes the browser. Do not hold the shutdown on it.
    await Promise.race([this.loop, new Promise<void>((resolve) => setTimeout(resolve, 500).unref())]);
  }

  private setState(next: AgentState, fields: Record<string, unknown> = {}): void {
    if (next === this.stateNow) return;
    this.stateNow = next;
    this.logger.log(next === 'connected' ? 'info' : 'warn', `inventory agent: ${next}`, fields);
  }

  private pause(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.abort.signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        this.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.abort.signal.addEventListener('abort', done);
    });
  }

  private stats(): Record<string, unknown> {
    const { fetcher } = this.opts;
    const available = this.opts.readMachineAvailableMib?.() ?? null;
    const lastError = fetcher.lastError ?? this.lastCloudError;
    return {
      ...(this.opts.readMemoryMib ? { memory_mib: this.opts.readMemoryMib() } : {}),
      ...(available !== null ? { machine_available_mib: available } : {}),
      browser_open: fetcher.browserOpen,
      fetches_done: fetcher.fetchesDone,
      ...(lastError ? { last_error: lastError.slice(0, 500) } : {}),
    };
  }

  private async run(): Promise<void> {
    let backoff = this.backoffMinMs;
    while (!this.stopping) {
      try {
        const request = await this.opts.cloud.poll(
          { instance_id: this.instanceId, version: this.opts.version, capabilities: [INVENTORY_AGENT_CAPABILITY], stats: this.stats() },
          this.abort.signal,
        );
        this.setState('connected');
        backoff = this.backoffMinMs;
        if (request) await this.serve(request);
      } catch (err) {
        if (this.stopping) break;
        if (err instanceof AuthRefused) {
          // Normal until the worker has registered this agent's public key with the cloud.
          this.setState('waiting-for-key-registration', { status: err.status, error: err.code });
          this.lastCloudError = `sign-in refused: ${err.status} ${err.code}`;
        } else if (err instanceof CloudRefused) {
          this.setState('cloud-refused', { status: err.status, error: err.code });
          this.lastCloudError = `cloud refused: ${err.status} ${err.code}`;
        } else {
          const detail = (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 200);
          this.setState('cloud-unreachable', { error: detail });
          this.lastCloudError = `cloud unreachable: ${detail}`;
        }
        await this.pause(backoff);
        backoff = Math.min(backoff * 2, this.backoffMaxMs);
      }
    }
  }

  private async serve(request: FetchRequest): Promise<void> {
    const result = await this.opts.fetcher.fetch(request);
    if (this.stopping) return;
    for (let attempt = 0; ; attempt++) {
      try {
        const outcome = await this.opts.cloud.postResult(request.id, result, this.abort.signal);
        if (outcome === 'dropped') this.logger.log('info', 'inventory result dropped: the cloud no longer waits for it', { request_id: request.id });
        return;
      } catch (err) {
        if (this.stopping) return;
        const wait = this.resultRetryMs[attempt];
        // A refusal is an answer: repeating it changes nothing. Only "no answer" is tried again, a few times.
        if (err instanceof CloudRefused || wait === undefined) {
          this.logger.log('warn', 'inventory result not delivered', {
            request_id: request.id,
            error: err instanceof CloudRefused ? `${err.status} ${err.code}` : (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 200),
          });
          if (err instanceof AuthRefused) throw err;
          return;
        }
        await this.pause(wait);
      }
    }
  }
}
