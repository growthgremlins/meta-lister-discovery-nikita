/**
 * Bounded visual operator (spec ADR-09). Bound to one `Page`. Locators first; coordinates only with a fresh frameToken.
 * Movement is a deterministic ease-in-out plan (no randomness). Input is never retried; reads retry at most once more.
 * Redaction: logs carry origin+path at most, plan numbers and typed-text length only; never typed text, page text or bytes.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Locator, Page } from 'playwright';
import { silentLogger, type Logger } from '../../shared/log.js';
import { consumeAttemptScope, scopeKind, type AttemptScope, type InspectionScope, type TestScope } from './scopes.js';

export type OperatorErrorCode =
  | 'WRONG_PAGE'
  | 'PAGE_CRASHED'
  | 'PAGE_CLOSED'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_NOT_VISIBLE'
  | 'TARGET_OBSCURED'
  | 'STALE_COORDINATES'
  | 'VIEWPORT_CHANGED'
  | 'NAVIGATED'
  | 'TIMEOUT'
  | 'SCOPE_REQUIRED'
  | 'SCOPE_CONSUMED'
  | 'SENSITIVE_CAPTURE_BLOCKED';

export class OperatorError extends Error {
  constructor(readonly code: OperatorErrorCode, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'OperatorError';
  }
}

export interface Shot {
  png: Buffer;
  sha256: string;
  takenAt: string;
  viewport: { width: number; height: number };
  dpr: 1;
  origin: string;
  frameToken: string;
  sensitive: boolean;
}
export type Target = { locator: string } | { x: number; y: number; frameToken: string };

export interface VisualOperator {
  screenshot(scope: InspectionScope | TestScope | AttemptScope, opts?: { sensitive?: boolean }): Promise<Shot>;
  locate(scope: InspectionScope | TestScope | AttemptScope, locator: string): Promise<{ x: number; y: number; width: number; height: number }>;
  click(scope: TestScope | AttemptScope, target: Target, opts?: { replayId?: string; commit?: boolean }): Promise<void>;
  drag(scope: TestScope | AttemptScope, from: Target, to: Target, opts?: { replayId?: string }): Promise<void>;
  scroll(scope: TestScope | AttemptScope, dx: number, dy: number): Promise<void>;
  type(scope: TestScope | AttemptScope, target: Target, text: string, opts?: { delayMs?: number; secret?: boolean }): Promise<void>;
  expectVisible(scope: InspectionScope | TestScope | AttemptScope, locator: string, timeoutMs?: number): Promise<void>;
}

/** The operator plus observability used by tests and replay evidence. */
export interface VisualOperatorHandle extends VisualOperator {
  /** Number of mouse-button or key presses issued so far (input is never retried). */
  readonly inputCount: number;
  /** Every movement plan issued so far, in order. */
  readonly plans: readonly MovementPlan[];
}

export interface Point {
  x: number;
  y: number;
}
export interface MovementPlan {
  replayId: string | null;
  from: Point;
  to: Point;
  viewport: { width: number; height: number };
  steps: number;
  points: Point[];
  sha256: string;
}

export interface OperatorOptions {
  logger?: Logger;
  /** When set, the page's origin must equal it for every call, else WRONG_PAGE. */
  expectedOrigin?: string;
  /** Deadline for one input operation. Default 10 s. A timeout is never retried. */
  inputTimeoutMs?: number;
  /** frameToken lifetime. Default 5000 ms. */
  tokenTtlMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
  /** Delay between the two read attempts. Default 250 ms. */
  readRetryDelayMs?: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const round2 = (n: number) => Math.round(n * 100) / 100;
const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** Deterministic movement plan: the same start, target and viewport always give the same plan. */
export function planMovement(
  from: Point,
  to: Point,
  viewport: { width: number; height: number },
  replayId: string | null = null,
): MovementPlan {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = clamp(Math.ceil(dist / 40), 5, 25);
  const points: Point[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const e = i === steps ? 1 : easeInOut(i / steps);
    points.push({ x: round2(from.x + (to.x - from.x) * e), y: round2(from.y + (to.y - from.y) * e) });
  }
  const body = { from, to, viewport, steps, points };
  return { replayId, ...body, sha256: sha(JSON.stringify(body)) };
}

/** Writes a screenshot PNG for test evidence. A sensitive capture is refused unless the caller holds a TestScope. */
export async function persistShot(scope: unknown, shot: Shot, dir: string, name: string): Promise<string> {
  if (shot.sensitive && scopeKind(scope) !== 'test') throw new OperatorError('SENSITIVE_CAPTURE_BLOCKED');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name.replace(/[^A-Za-z0-9._-]/g, '_')}.png`);
  await writeFile(file, shot.png);
  return file;
}

interface FrameState {
  origin: string;
  path: string;
  w: number;
  h: number;
  sx: number;
  sy: number;
  dpr: number;
}

const FRAME_EXPR =
  '({ origin: location.origin, path: location.pathname, w: innerWidth, h: innerHeight, sx: Math.round(scrollX), sy: Math.round(scrollY), dpr: devicePixelRatio })';

export function createVisualOperator(page: Page, opts: OperatorOptions = {}): VisualOperatorHandle {
  const logger = opts.logger ?? silentLogger;
  const now = opts.now ?? Date.now;
  const inputTimeoutMs = opts.inputTimeoutMs ?? 10_000;
  const tokenTtlMs = opts.tokenTtlMs ?? 5000;
  const readRetryDelayMs = opts.readRetryDelayMs ?? 250;
  let crashed = false;
  let counter = 0;
  let inputCount = 0;
  let last: { token: string; at: number; state: FrameState; counter: number } | null = null;
  let pos: Point = { x: 0, y: 0 };
  const plans: MovementPlan[] = [];
  page.on('crash', () => {
    crashed = true;
  });

  const tokenOf = (s: FrameState, n: number) => sha(`${s.origin}${s.path}|${s.w}x${s.h}|${s.sx},${s.sy}|${s.dpr}|${n}`);

  const mapError = (err: unknown): unknown => {
    if (err instanceof OperatorError) return err;
    const msg = err instanceof Error ? err.message : String(err);
    if (crashed || /crashed/i.test(msg)) return new OperatorError('PAGE_CRASHED');
    if (page.isClosed() || /has been closed|target closed|closed/i.test(msg)) return new OperatorError('PAGE_CLOSED');
    if ((err as { name?: string })?.name === 'TimeoutError' || /timeout/i.test(msg)) return new OperatorError('TIMEOUT');
    return err;
  };

  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (crashed) throw new OperatorError('PAGE_CRASHED');
    if (page.isClosed()) throw new OperatorError('PAGE_CLOSED');
    try {
      return await fn();
    } catch (err) {
      throw mapError(err);
    }
  };

  const frame = async (): Promise<FrameState> => {
    const s = (await page.evaluate(FRAME_EXPR)) as FrameState;
    if (opts.expectedOrigin && s.origin !== opts.expectedOrigin) throw new OperatorError('WRONG_PAGE');
    return s;
  };

  const withDeadline = async <T>(fn: () => Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const t = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new OperatorError('TIMEOUT', `input exceeded ${inputTimeoutMs} ms`)), inputTimeoutMs);
    });
    try {
      return await Promise.race([fn(), t]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const requireScope = (scope: unknown, allowed: readonly string[]) => {
    const k = scopeKind(scope);
    if (!k || !allowed.includes(k)) throw new OperatorError('SCOPE_REQUIRED');
    return k;
  };

  const readRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof OperatorError) || (err.code !== 'TARGET_NOT_FOUND' && err.code !== 'TARGET_NOT_VISIBLE')) throw err;
      await new Promise((r) => setTimeout(r, readRetryDelayMs));
      return fn();
    }
  };

  const box = async (selector: string, checkObscured: boolean) => {
    const loc: Locator = page.locator(selector).first();
    if ((await page.locator(selector).count()) === 0) throw new OperatorError('TARGET_NOT_FOUND');
    const b = await loc.boundingBox();
    if (!b || b.width === 0 || b.height === 0 || !(await loc.isVisible())) throw new OperatorError('TARGET_NOT_VISIBLE');
    if (checkObscured) {
      const ok = await loc.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return !!top && (top === el || el.contains(top));
      });
      if (!ok) throw new OperatorError('TARGET_OBSCURED');
    }
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  };

  const resolve = async (target: Target): Promise<Point> => {
    if ('locator' in target) {
      const before = await frame();
      const b = await box(target.locator, true);
      const after = await frame();
      if (after.origin !== before.origin || after.path !== before.path) throw new OperatorError('NAVIGATED');
      return { x: round2(b.x + b.width / 2), y: round2(b.y + b.height / 2) };
    }
    const cur = await frame();
    if (!last || last.token !== target.frameToken || now() - last.at > tokenTtlMs) throw new OperatorError('STALE_COORDINATES');
    if (cur.origin !== last.state.origin || cur.path !== last.state.path) throw new OperatorError('NAVIGATED');
    if (tokenOf(cur, last.counter) !== last.token) throw new OperatorError('VIEWPORT_CHANGED');
    return { x: target.x, y: target.y };
  };

  const move = async (to: Point, replayId: string | null) => {
    const s = await frame();
    const plan = planMovement(pos, to, { width: s.w, height: s.h }, replayId);
    plans.push(plan);
    logger.log('info', 'operator movement plan', {
      replay_id: replayId,
      steps: plan.steps,
      from: plan.from,
      to: plan.to,
      plan_sha256: plan.sha256,
      origin: s.origin,
    });
    for (const p of plan.points) await page.mouse.move(p.x, p.y);
    pos = to;
  };

  const press = async () => {
    inputCount += 1;
    await page.mouse.down();
    await page.mouse.up();
  };

  const clickAt = async (target: Target, replayId: string | null) => {
    const p = await resolve(target);
    await move(p, replayId);
    await press();
  };

  return {
    get inputCount() {
      return inputCount;
    },
    get plans() {
      return plans;
    },

    screenshot: (scope, o) =>
      guard(async () => {
        requireScope(scope, ['inspection', 'test', 'attempt']);
        const s = await frame();
        counter += 1;
        const png = await page.screenshot({ type: 'png' });
        const token = tokenOf(s, counter);
        const takenAt = now();
        last = { token, at: takenAt, state: s, counter };
        logger.log('info', 'operator screenshot', { origin: s.origin, sha256: sha(png), bytes: png.length, sensitive: o?.sensitive === true });
        return {
          png,
          sha256: sha(png),
          takenAt: new Date(takenAt).toISOString(),
          viewport: { width: s.w, height: s.h },
          dpr: 1,
          origin: s.origin,
          frameToken: token,
          sensitive: o?.sensitive === true,
        };
      }),

    locate: (scope, locator) =>
      guard(async () => {
        requireScope(scope, ['inspection', 'test', 'attempt']);
        await frame();
        return readRetry(() => box(locator, false));
      }),

    click: (scope, target, o) =>
      guard(async () => {
        if (o?.commit) {
          if (requireScope(scope, ['attempt']) !== 'attempt') throw new OperatorError('SCOPE_REQUIRED');
          if (!consumeAttemptScope(scope as AttemptScope)) throw new OperatorError('SCOPE_CONSUMED');
        } else {
          requireScope(scope, ['test', 'attempt']);
        }
        await withDeadline(() => clickAt(target, o?.replayId ?? null));
      }),

    drag: (scope, from, to, o) =>
      guard(async () => {
        requireScope(scope, ['test', 'attempt']);
        await withDeadline(async () => {
          const a = await resolve(from);
          const b = await resolve(to);
          await move(a, o?.replayId ?? null);
          inputCount += 1;
          await page.mouse.down();
          await move(b, o?.replayId ?? null);
          await page.mouse.up();
        });
      }),

    scroll: (scope, dx, dy) =>
      guard(async () => {
        requireScope(scope, ['test', 'attempt']);
        await frame();
        await withDeadline(async () => {
          inputCount += 1;
          await page.mouse.wheel(dx, dy);
        });
      }),

    type: (scope, target, text, o) =>
      guard(async () => {
        requireScope(scope, ['test', 'attempt']);
        await withDeadline(async () => {
          await clickAt(target, null);
          inputCount += 1;
          logger.log('info', 'operator type', { length: text.length, secret: o?.secret === true });
          await page.keyboard.type(text, { delay: o?.delayMs ?? 0 });
        });
      }),

    expectVisible: (scope, locator, timeoutMs = 5000) =>
      guard(async () => {
        requireScope(scope, ['inspection', 'test', 'attempt']);
        await frame();
        try {
          await page.locator(locator).first().waitFor({ state: 'visible', timeout: timeoutMs });
        } catch (err) {
          if ((err as { name?: string })?.name === 'TimeoutError') throw new OperatorError('TARGET_NOT_VISIBLE');
          throw err;
        }
      }),
  };
}
