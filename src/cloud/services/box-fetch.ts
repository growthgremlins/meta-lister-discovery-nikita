import { randomToken } from '../../shared/crypto.js';
import type { FetchRequest, FetchResultBody } from '../../shared/inventory-protocol.js';
import type { Db } from '../db/db.js';

/*
 * The meeting point between the cloud's safe fetcher and a dealership box's inventory agent
 * (docs/ops/INVENTORY_BOX_COLLECTION.md). The fetcher asks for one page (`request`); the agent's long poll picks it up
 * (`take`) and posts the outcome (`complete`). Everything is in this process's memory: a cloud restart drops what was
 * waiting, and the runs that asked fail like any other interrupted run.
 *
 * Rules:
 * - One request at a time per device: the next one is handed out only after the previous one was answered or gave up.
 *   A request is handed to exactly one poll.
 * - A box that is not there is said so quickly. With no sign of the agent in the last 90 s a request is refused at
 *   once; a request nobody picks up within 90 s is given up (BOX_UNAVAILABLE). There is no fallback to the cloud.
 * - A request that was picked up and not answered within its own timeout plus 15 s is given up (BOX_TIMEOUT). An answer
 *   that arrives later finds nothing to answer.
 */

/** How long without any sign of a device's agent before its requests are refused, and how long one waits to be picked up. */
export const BOX_PRESENCE_MS = 90_000;
/** Added to a request's own timeout before a picked-up request is given up: the agent's answer has to travel back. */
export const BOX_RESULT_GRACE_MS = 15_000;
/** Requests waiting for one device. More than this means something upstream is not pacing itself. */
const MAX_QUEUE = 200;

export type BoxFetchErrorCode = 'BOX_UNAVAILABLE' | 'BOX_TIMEOUT';

export class BoxFetchError extends Error {
  override readonly name = 'BoxFetchError';
  constructor(
    readonly code: BoxFetchErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Time and timers as the broker sees them. Tests pass a clock they move by hand. */
export interface BrokerClock {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemBrokerClock: BrokerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

interface Pending {
  request: FetchRequest;
  resolve(body: FetchResultBody): void;
  reject(error: Error): void;
  timer: unknown;
  /** Removes the caller's abort listener. */
  release(): void;
}

interface Waiter {
  resolve(request: FetchRequest | null): void;
  timer: unknown;
  release(): void;
}

interface DeviceState {
  /** When a poll of this device last arrived. */
  lastPollAt: number | null;
  /** The last sign of life: a poll arriving or a result posted. */
  lastSeenAt: number | null;
  queue: Pending[];
  /** Handed to a poll and not answered yet. */
  inFlight: Pending | null;
  /** Polls waiting for a request, oldest first. */
  waiters: Waiter[];
}

export class BoxFetchBroker {
  private readonly devices = new Map<string, DeviceState>();
  private readonly clock: BrokerClock;
  private closed = false;

  constructor(options: { clock?: BrokerClock } = {}) {
    this.clock = options.clock ?? systemBrokerClock;
  }

  private state(deviceId: string): DeviceState {
    let state = this.devices.get(deviceId);
    if (!state) {
      state = { lastPollAt: null, lastSeenAt: null, queue: [], inFlight: null, waiters: [] };
      this.devices.set(deviceId, state);
    }
    return state;
  }

  /** When this device's agent last polled (epoch ms), or null when it never has in this cloud process. */
  lastPollAt(deviceId: string): number | null {
    return this.devices.get(deviceId)?.lastPollAt ?? null;
  }

  /** The agent is there: a poll is waiting, it is working on a request, or it showed up in the last 90 s. */
  private present(state: DeviceState): boolean {
    if (state.waiters.length > 0 || state.inFlight !== null) return true;
    return state.lastSeenAt !== null && this.clock.now() - state.lastSeenAt <= BOX_PRESENCE_MS;
  }

  /**
   * Queues one request for a device's agent and resolves with the agent's answer. Rejects with BoxFetchError:
   * BOX_UNAVAILABLE (no agent, or none picked it up within 90 s) or BOX_TIMEOUT (picked up, never answered).
   * `signal` withdraws the request.
   */
  request(deviceId: string, request: Omit<FetchRequest, 'id'>, signal?: AbortSignal): Promise<FetchResultBody> {
    if (this.closed) return Promise.reject(new BoxFetchError('BOX_UNAVAILABLE', 'the cloud is shutting down'));
    if (signal?.aborted) return Promise.reject(new BoxFetchError('BOX_UNAVAILABLE', 'the request was withdrawn before it was sent'));
    const state = this.state(deviceId);
    if (!this.present(state)) {
      return Promise.reject(
        new BoxFetchError('BOX_UNAVAILABLE', `the dealership box's inventory agent has not asked for work in the last ${BOX_PRESENCE_MS / 1000} s (box offline or agent not running)`),
      );
    }
    if (state.queue.length >= MAX_QUEUE) return Promise.reject(new BoxFetchError('BOX_UNAVAILABLE', 'too many requests are already waiting for this dealership box'));
    return new Promise<FetchResultBody>((resolve, reject) => {
      const pending: Pending = {
        request: { ...request, id: `fr_${randomToken(12)}` },
        resolve,
        reject,
        timer: undefined,
        release: () => {},
      };
      pending.timer = this.clock.setTimeout(() => {
        this.drop(state, pending);
        reject(new BoxFetchError('BOX_UNAVAILABLE', `the dealership box's inventory agent did not pick the request up within ${BOX_PRESENCE_MS / 1000} s`));
        this.pump(state);
      }, BOX_PRESENCE_MS);
      if (signal) {
        const onAbort = () => {
          this.clock.clearTimeout(pending.timer);
          this.drop(state, pending);
          reject(new BoxFetchError('BOX_UNAVAILABLE', 'the request was withdrawn'));
          this.pump(state);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        pending.release = () => signal.removeEventListener('abort', onAbort);
      }
      state.queue.push(pending);
      this.pump(state);
    });
  }

  /** Takes a request out of wherever it is, without settling it. */
  private drop(state: DeviceState, pending: Pending): void {
    pending.release();
    if (state.inFlight === pending) state.inFlight = null;
    const at = state.queue.indexOf(pending);
    if (at >= 0) state.queue.splice(at, 1);
  }

  /** Hands the oldest waiting request to the oldest waiting poll, when the device is free. */
  private pump(state: DeviceState): void {
    if (state.inFlight !== null) return;
    const pending = state.queue[0];
    const waiter = state.waiters[0];
    if (!pending || !waiter) return;
    state.queue.shift();
    state.waiters.shift();
    this.clock.clearTimeout(waiter.timer);
    waiter.release();
    this.handOut(state, pending);
    waiter.resolve(pending.request);
  }

  private handOut(state: DeviceState, pending: Pending): void {
    this.clock.clearTimeout(pending.timer);
    state.inFlight = pending;
    const wait = pending.request.timeout_ms + BOX_RESULT_GRACE_MS;
    pending.timer = this.clock.setTimeout(() => {
      this.drop(state, pending);
      pending.reject(new BoxFetchError('BOX_TIMEOUT', `the dealership box took the request and returned nothing within ${Math.round(wait / 1000)} s`));
      this.pump(state);
    }, wait);
  }

  /**
   * The agent's long poll: one request for this device, or null after `waitMs` without one. While a request this
   * device took is still unanswered, nothing else is handed out. `signal` (the poll's connection closing) withdraws a
   * poll that is still waiting, so no request is handed to a connection that is gone.
   */
  take(deviceId: string, waitMs: number, signal?: AbortSignal): Promise<FetchRequest | null> {
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    const state = this.state(deviceId);
    const now = this.clock.now();
    state.lastPollAt = now;
    state.lastSeenAt = now;
    if (state.inFlight === null && state.waiters.length === 0) {
      const pending = state.queue.shift();
      if (pending) {
        this.handOut(state, pending);
        return Promise.resolve(pending.request);
      }
    }
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise<FetchRequest | null>((resolve) => {
      const waiter: Waiter = { resolve, timer: undefined, release: () => {} };
      const leave = () => {
        this.clock.clearTimeout(waiter.timer);
        waiter.release();
        const at = state.waiters.indexOf(waiter);
        if (at >= 0) state.waiters.splice(at, 1);
        // The agent was here until now: requests arriving in the next 90 s still wait for its next poll.
        state.lastSeenAt = this.clock.now();
        resolve(null);
      };
      waiter.timer = this.clock.setTimeout(leave, waitMs);
      if (signal) {
        signal.addEventListener('abort', leave, { once: true });
        waiter.release = () => signal.removeEventListener('abort', leave);
      }
      state.waiters.push(waiter);
    });
  }

  /** The agent's answer to a request it took. False for an id this device has not got in hand (unknown, given up, or another device's). */
  complete(deviceId: string, id: string, body: FetchResultBody): boolean {
    const state = this.devices.get(deviceId);
    const pending = state?.inFlight;
    if (!state || !pending || pending.request.id !== id) return false;
    this.clock.clearTimeout(pending.timer);
    this.drop(state, pending);
    state.lastSeenAt = this.clock.now();
    pending.resolve(body);
    this.pump(state);
    return true;
  }

  /** Ends everything that is waiting. Used when the cloud server closes. */
  close(): void {
    this.closed = true;
    for (const state of this.devices.values()) {
      for (const pending of [...(state.inFlight ? [state.inFlight] : []), ...state.queue]) {
        this.clock.clearTimeout(pending.timer);
        pending.release();
        pending.reject(new BoxFetchError('BOX_UNAVAILABLE', 'the cloud is shutting down'));
      }
      state.inFlight = null;
      state.queue = [];
      for (const waiter of state.waiters) {
        this.clock.clearTimeout(waiter.timer);
        waiter.release();
        waiter.resolve(null);
      }
      state.waiters = [];
    }
  }
}

// The broker of the cloud process that serves a database, so code that is handed only the database (the dashboard's
// agent status) can still say when a box last polled. Set by the server at start, removed when it closes.
const brokers = new WeakMap<Db, BoxFetchBroker>();

export function attachBoxFetch(db: Db, broker: BoxFetchBroker): void {
  brokers.set(db, broker);
}

export function detachBoxFetch(db: Db, broker: BoxFetchBroker): void {
  if (brokers.get(db) === broker) brokers.delete(db);
}

export function boxFetchFor(db: Db): BoxFetchBroker | undefined {
  return brokers.get(db);
}
