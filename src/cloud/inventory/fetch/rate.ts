/** Time as the fetcher sees it. Tests pass a fake clock whose sleep advances time at once. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** A counting semaphore: at most `limit` holders at once, waiters served in arrival order. */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) this.active++;
    else await new Promise<void>((resolve) => this.waiters.push(resolve)); // the slot is handed over, not re-counted
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    };
  }
}

interface HostState {
  tail: Promise<void>;
  lastEnd: number | null;
  notBefore: number;
}

/**
 * Politeness per host name: one request in flight, a gap of at least `intervalMs` between the end of one request and
 * the start of the next, and no request before a time the host asked for (Retry-After). The global semaphore is
 * taken only after the wait, so a host that is sleeping does not hold a slot other hosts could use.
 */
export class HostGate {
  private readonly hosts = new Map<string, HostState>();

  constructor(
    private readonly clock: Clock,
    private readonly global: Semaphore,
  ) {}

  private state(host: string): HostState {
    let state = this.hosts.get(host);
    if (!state) {
      state = { tail: Promise.resolve(), lastEnd: null, notBefore: 0 };
      this.hosts.set(host, state);
    }
    return state;
  }

  /** No request to this host before `at` (epoch ms). */
  deferUntil(host: string, at: number): void {
    const state = this.state(host);
    state.notBefore = Math.max(state.notBefore, at);
  }

  async run<T>(host: string, intervalMs: number, task: () => Promise<T>): Promise<T> {
    const state = this.state(host);
    const previous = state.tail;
    let unlock!: () => void;
    state.tail = new Promise<void>((resolve) => (unlock = resolve));
    await previous;
    try {
      const due = Math.max(state.lastEnd === null ? 0 : state.lastEnd + intervalMs, state.notBefore);
      const wait = due - this.clock.now();
      if (wait > 0) await this.clock.sleep(wait);
      const release = await this.global.acquire();
      try {
        return await task();
      } finally {
        release();
        state.lastEnd = this.clock.now();
      }
    } finally {
      unlock();
    }
  }
}
