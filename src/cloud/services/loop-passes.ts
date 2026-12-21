import type { Cloud } from '../context.js';

/*
 * The passes of the cloud's background loops (#453), for the readiness report (services/readiness.ts). In this process's
 * memory, like the inventory scheduler's registry: the server watches each loop it starts and the loop calls began() and
 * ended(ok) around every pass. Nothing is stored; a restart starts again from "no pass yet".
 */

export type LoopName = 'listing_planner' | 'inventory_scheduler';

export interface LoopPassRecorder {
  readonly name: LoopName;
  /** A pass starts (milliseconds since the epoch; default now). */
  began(at?: number): void;
  /** The pass ends; ok false when it threw or part of it failed. */
  ended(ok: boolean, at?: number): void;
}

export interface LoopState {
  /** How often the loop runs a periodic pass; 0: no periodic pass (the planner after inventory runs only). */
  intervalMs: number;
  /** When the server started watching it. */
  watchedSince: number;
  /** The start of the pass in progress; null between passes. */
  passStartedAt: number | null;
  lastFinishedAt: number | null;
  lastOk: boolean | null;
}

const registry = new WeakMap<Cloud, Map<LoopName, LoopState>>();
const states = new WeakMap<LoopPassRecorder, LoopState>();

/** Starts watching a loop of this cloud (replacing an earlier watch of the same name). */
export function watchLoop(cloud: Cloud, name: LoopName, intervalMs: number, now = Date.now()): LoopPassRecorder {
  const state: LoopState = { intervalMs, watchedSince: now, passStartedAt: null, lastFinishedAt: null, lastOk: null };
  let loops = registry.get(cloud);
  if (!loops) registry.set(cloud, (loops = new Map()));
  loops.set(name, state);
  const recorder: LoopPassRecorder = {
    name,
    began(at = Date.now()) {
      state.passStartedAt = at;
    },
    ended(ok, at = Date.now()) {
      state.passStartedAt = null;
      state.lastFinishedAt = at;
      state.lastOk = ok;
    },
  };
  states.set(recorder, state);
  return recorder;
}

/** Stops watching, unless another watch of the same name replaced this one. */
export function unwatchLoop(cloud: Cloud, recorder: LoopPassRecorder): void {
  const loops = registry.get(cloud);
  if (loops && loops.get(recorder.name) === states.get(recorder)) loops.delete(recorder.name);
}

/** The loops this cloud watches, by name. */
export function loopStates(cloud: Cloud): ReadonlyMap<LoopName, Readonly<LoopState>> {
  return registry.get(cloud) ?? new Map();
}
