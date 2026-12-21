import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateLockRoot } from '../src/infrastructure/runtime/profile_lock.js';
import { XvfbDisplayProvider } from '../src/infrastructure/runtime/xvfb_provider.js';
import { BrowserSupervisor } from '../src/worker/browser.js';
import { KernelProfileGuard } from '../src/worker/profile_guard.js';
import { headedDescribe } from './helpers/headed.js';
import { ProvisionedLockRoot, requirePrivilegedOrSkip } from './helpers/lock-root.js';
import type { Logger } from '../src/shared/log.js';
import { createAttemptScope, createInspectionScope, createTestScope } from '../src/worker/operator/scopes.js';
import { createVisualOperator, OperatorError, persistShot, planMovement } from '../src/worker/operator/visual_operator.js';

interface FakeState {
  origin: string;
  path: string;
  w: number;
  h: number;
  sx: number;
  sy: number;
  dpr: number;
}
function fakePage(init: Partial<FakeState> = {}) {
  const state: FakeState = { origin: 'http://127.0.0.1:1', path: '/p', w: 800, h: 600, sx: 0, sy: 0, dpr: 1, ...init };
  const moves: Array<[number, number]> = [];
  const events: string[] = [];
  const typed: string[] = [];
  let closed = false;
  const crashHandlers: Array<() => void> = [];
  const elements = new Map<string, { x: number; y: number; width: number; height: number; visible: boolean; obscured: boolean }>();
  elements.set('#btn', { x: 100, y: 100, width: 40, height: 20, visible: true, obscured: false });
  const loc = (sel: string) => {
    const el = elements.get(sel);
    const l = {
      first: () => l,
      count: async () => (el ? 1 : 0),
      boundingBox: async () => (el ? { x: el.x, y: el.y, width: el.width, height: el.height } : null),
      isVisible: async () => !!el?.visible,
      evaluate: async () => !el?.obscured,
      waitFor: async () => {
        if (!el?.visible) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      },
    };
    return l;
  };
  const page = {
    on: (ev: string, cb: () => void) => {
      if (ev === 'crash') crashHandlers.push(cb);
    },
    isClosed: () => closed,
    evaluate: async () => ({ ...state }),
    locator: (sel: string) => loc(sel),
    screenshot: async () => Buffer.from('PNGBYTES-SECRET'),
    mouse: {
      move: async (x: number, y: number) => void moves.push([x, y]),
      down: async () => void events.push('down'),
      up: async () => void events.push('up'),
      wheel: async (dx: number, dy: number) => void events.push(`wheel ${dx},${dy}`),
    },
    keyboard: { type: async (t: string) => void typed.push(t) },
  };
  return {
    page: page as unknown as Page,
    state,
    moves,
    events,
    typed,
    elements,
    close: () => {
      closed = true;
    },
    crash: () => crashHandlers.forEach((c) => c()),
  };
}
const recLogger = () => {
  const lines: string[] = [];
  const logger: Logger = {
    log: (level, msg, fields) => void lines.push(JSON.stringify({ level, msg, ...fields })),
    child: () => logger,
  };
  return { logger, lines };
};
const test = createTestScope();
const insp = createInspectionScope();
const vp = { width: 800, height: 600 };

describe('planMovement', () => {
  it('uses steps = clamp(ceil(dist/40), 5, 25)', () => {
    expect(planMovement({ x: 0, y: 0 }, { x: 10, y: 0 }, vp).steps).toBe(5);
    expect(planMovement({ x: 0, y: 0 }, { x: 400, y: 0 }, vp).steps).toBe(10);
    expect(planMovement({ x: 0, y: 0 }, { x: 401, y: 0 }, vp).steps).toBe(11);
    expect(planMovement({ x: 0, y: 0 }, { x: 5000, y: 0 }, vp).steps).toBe(25);
  });
  it('is ease-in-out, ends exactly on the target, and replays identically', () => {
    const a = planMovement({ x: 0, y: 0 }, { x: 400, y: 200 }, vp, 'r1');
    const b = planMovement({ x: 0, y: 0 }, { x: 400, y: 200 }, vp, 'r1');
    expect(a).toEqual(b);
    expect(a.sha256).toBe(b.sha256);
    expect(a.points.at(-1)).toEqual({ x: 400, y: 200 });
    const dx = a.points.map((p, i) => p.x - (i === 0 ? 0 : a.points[i - 1]!.x));
    const first = dx[0]!;
    const mid = dx[Math.floor(dx.length / 2)]!;
    expect(first).toBeLessThan(mid);
    expect(dx.at(-1)!).toBeLessThan(mid);
    expect(planMovement({ x: 0, y: 0 }, { x: 400, y: 201 }, vp).sha256).not.toBe(a.sha256);
  });
});

describe('visual operator with a fake page', () => {
  it('requires a recognised scope and rejects forged objects', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page);
    await expect(op.screenshot({} as never)).rejects.toMatchObject({ code: 'SCOPE_REQUIRED' });
    await expect(op.click({} as never, { locator: '#btn' })).rejects.toMatchObject({ code: 'SCOPE_REQUIRED' });
    await expect(op.click(insp as never, { locator: '#btn' })).rejects.toMatchObject({ code: 'SCOPE_REQUIRED' });
    expect(f.events).toEqual([]);
  });

  it('commit click needs an AttemptScope, and an AttemptScope is consumed once', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page);
    await expect(op.click(test, { locator: '#btn' }, { commit: true })).rejects.toMatchObject({ code: 'SCOPE_REQUIRED' });
    const a = createAttemptScope('job', 1);
    await op.click(a, { locator: '#btn' }, { commit: true });
    await expect(op.click(a, { locator: '#btn' }, { commit: true })).rejects.toMatchObject({ code: 'SCOPE_CONSUMED' });
    expect(op.inputCount).toBe(1);
  });

  it('clicks a locator via a deterministic plan and logs the plan and replay id', async () => {
    const f = fakePage();
    const { logger, lines } = recLogger();
    const op = createVisualOperator(f.page, { logger });
    await op.click(test, { locator: '#btn' }, { replayId: 'rp-1' });
    expect(f.events).toEqual(['down', 'up']);
    expect(f.moves.at(-1)).toEqual([120, 110]);
    expect(op.plans).toHaveLength(1);
    expect(op.plans[0]!.replayId).toBe('rp-1');
    expect(lines.join('\n')).toContain('rp-1');
    // replay on a fresh page gives the same plan
    const g = fakePage();
    const op2 = createVisualOperator(g.page);
    await op2.click(test, { locator: '#btn' }, { replayId: 'rp-1' });
    expect(op2.plans[0]!.sha256).toBe(op.plans[0]!.sha256);
    expect(g.moves).toEqual(f.moves);
  });

  it('reports locator errors', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page, { readRetryDelayMs: 1 });
    await expect(op.click(test, { locator: '#missing' })).rejects.toMatchObject({ code: 'TARGET_NOT_FOUND' });
    f.elements.set('#hid', { x: 0, y: 0, width: 10, height: 10, visible: false, obscured: false });
    await expect(op.click(test, { locator: '#hid' })).rejects.toMatchObject({ code: 'TARGET_NOT_VISIBLE' });
    f.elements.set('#cov', { x: 0, y: 0, width: 10, height: 10, visible: true, obscured: true });
    await expect(op.click(test, { locator: '#cov' })).rejects.toMatchObject({ code: 'TARGET_OBSCURED' });
    await expect(op.expectVisible(insp, '#hid', 5)).rejects.toMatchObject({ code: 'TARGET_NOT_VISIBLE' });
    await expect(op.expectVisible(insp, '#btn', 5)).resolves.toBeUndefined();
    expect(op.inputCount).toBe(0);
  });

  it('locate retries a read at most once more (2 attempts)', async () => {
    const f = fakePage();
    let counts = 0;
    const orig = f.page.locator.bind(f.page);
    (f.page as unknown as { locator: (s: string) => unknown }).locator = (s: string) => {
      const l = orig(s) as { count: () => Promise<number> };
      const c = l.count;
      l.count = async () => {
        counts += 1;
        return c();
      };
      return l;
    };
    const op = createVisualOperator(f.page, { readRetryDelayMs: 1 });
    await expect(op.locate(insp, '#missing')).rejects.toMatchObject({ code: 'TARGET_NOT_FOUND' });
    expect(counts).toBe(2);
  });

  it('coordinate targets need a fresh frameToken from a screenshot', async () => {
    const f = fakePage();
    let t = 1000;
    const op = createVisualOperator(f.page, { now: () => t });
    await expect(op.click(test, { x: 5, y: 5, frameToken: 'nope' })).rejects.toMatchObject({ code: 'STALE_COORDINATES' });
    const shot = await op.screenshot(insp);
    expect(shot.dpr).toBe(1);
    expect(shot.viewport).toEqual(vp);
    await op.click(test, { x: 5, y: 5, frameToken: shot.frameToken });
    expect(f.moves.at(-1)).toEqual([5, 5]);
    t += 5001;
    await expect(op.click(test, { x: 5, y: 5, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'STALE_COORDINATES' });
    const s2 = await op.screenshot(insp);
    await expect(op.click(test, { x: 5, y: 5, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'STALE_COORDINATES' });
    await op.click(test, { x: 6, y: 6, frameToken: s2.frameToken });
  });

  it('detects a viewport or scroll change and a navigation after the screenshot', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page);
    let shot = await op.screenshot(insp);
    f.state.w = 640;
    await expect(op.click(test, { x: 1, y: 1, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'VIEWPORT_CHANGED' });
    f.state.w = 800;
    shot = await op.screenshot(insp);
    f.state.sy = 50;
    await expect(op.click(test, { x: 1, y: 1, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'VIEWPORT_CHANGED' });
    f.state.sy = 0;
    shot = await op.screenshot(insp);
    f.state.path = '/other';
    await expect(op.click(test, { x: 1, y: 1, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'NAVIGATED' });
    expect(op.inputCount).toBe(0);
  });

  it('rejects a page on another origin when expectedOrigin is set', async () => {
    const f = fakePage({ origin: 'http://evil.test' });
    const op = createVisualOperator(f.page, { expectedOrigin: 'http://127.0.0.1:1' });
    await expect(op.screenshot(insp)).rejects.toMatchObject({ code: 'WRONG_PAGE' });
  });

  it('maps a crashed or closed page', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page);
    f.close();
    await expect(op.screenshot(insp)).rejects.toMatchObject({ code: 'PAGE_CLOSED' });
    const g = fakePage();
    const op2 = createVisualOperator(g.page);
    g.crash();
    await expect(op2.screenshot(insp)).rejects.toMatchObject({ code: 'PAGE_CRASHED' });
  });

  it('never retries input: a timeout issues the press once', async () => {
    const f = fakePage();
    (f.page as unknown as { mouse: { down: () => Promise<void> } }).mouse.down = () => new Promise(() => undefined);
    const op = createVisualOperator(f.page, { inputTimeoutMs: 20 });
    await expect(op.click(test, { locator: '#btn' })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(op.inputCount).toBe(1);
  });

  it('types text, and a secret is logged by length only', async () => {
    const f = fakePage();
    const { logger, lines } = recLogger();
    const op = createVisualOperator(f.page, { logger });
    await op.type(test, { locator: '#btn' }, 'hunter2-SECRET', { secret: true });
    expect(f.typed).toEqual(['hunter2-SECRET']);
    const all = lines.join('\n');
    expect(all).not.toContain('hunter2');
    expect(all).toContain('"length":14');
  });

  it('scroll sends one wheel event and logs never contain screenshot bytes or URL query', async () => {
    const f = fakePage();
    const { logger, lines } = recLogger();
    const op = createVisualOperator(f.page, { logger });
    await op.scroll(test, 0, 300);
    expect(f.events).toEqual(['wheel 0,300']);
    await op.screenshot(insp);
    const all = lines.join('\n');
    expect(all).not.toContain('PNGBYTES');
    expect(all).not.toContain('?');
  });

  it('drag moves, presses, moves, releases', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page);
    f.elements.set('#dst', { x: 300, y: 300, width: 20, height: 20, visible: true, obscured: false });
    await op.drag(test, { locator: '#btn' }, { locator: '#dst' }, { replayId: 'd1' });
    expect(f.events).toEqual(['down', 'up']);
    expect(op.plans).toHaveLength(2);
    expect(f.moves.at(-1)).toEqual([310, 310]);
  });
});

describe('sensitive shots', () => {
  it('blocks persisting a sensitive shot outside a TestScope and allows it under one', async () => {
    const f = fakePage();
    const op = createVisualOperator(f.page);
    const shot = await op.screenshot(insp, { sensitive: true });
    expect(shot.sensitive).toBe(true);
    const dir = await mkdtemp(path.join(tmpdir(), 'dreidas-shot-'));
    try {
      await expect(persistShot(insp, shot, dir, 's')).rejects.toBeInstanceOf(OperatorError);
      await expect(persistShot(insp, shot, dir, 's')).rejects.toMatchObject({ code: 'SENSITIVE_CAPTURE_BLOCKED' });
      const file = await persistShot(test, shot, dir, 's');
      expect((await readFile(file)).toString()).toBe('PNGBYTES-SECRET');
      const plain = await op.screenshot(insp);
      await expect(persistShot(insp, plain, dir, 'plain')).resolves.toContain('plain.png');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// Headed evidence (spec ADR-10): the operator against a real headed page on a real Xvfb under the kernel profile guard.
// Prints `HEADED TESTS: NOT RUN (...)` where impossible (W); a failed launch fails every test here.
headedDescribe('headed visual operator evidence (real Xvfb, kernel guard)', () => {
  const PAGE = `<!doctype html><title>t</title><body style="margin:0;height:3000px">
<button id="b" style="position:absolute;left:100px;top:100px;width:80px;height:30px" onclick="document.title='clicked'">go</button>
<input id="i" style="position:absolute;left:100px;top:200px">
<div id="src" draggable="false" style="position:absolute;left:100px;top:600px;width:40px;height:40px;background:#c00"></div>
<div id="dst" style="position:absolute;left:300px;top:600px;width:60px;height:60px;background:#0c0"></div>
<button id="under" style="position:absolute;left:100px;top:400px;width:80px;height:30px">under</button>
<div id="cov" style="position:absolute;left:90px;top:390px;width:120px;height:60px;background:rgba(0,0,0,.4)"></div>
<script>
let down=false;document.getElementById('src').addEventListener('mousedown',()=>{down=true});
document.addEventListener('mouseup',e=>{if(down&&e.pageX>=300&&e.pageY>=600){document.body.dataset.dropped='1'}down=false});
</script></body>`;
  let locks: ProvisionedLockRoot;
  let root: string;
  let profiles: string;
  let display: XvfbDisplayProvider;
  let sup: BrowserSupervisor;
  let server: http.Server;
  let origin: string;
  const ACC = 'acc_op';

  beforeAll(async () => {
    if (!requirePrivilegedOrSkip()) throw new Error('headed operator tests need passwordless sudo for the lock root (failing, not skipping)');
    locks = ProvisionedLockRoot.create();
    root = mkdtempSync(path.join(tmpdir(), 'dreidas-headed-op-'));
    const runtimeDir = path.join(root, 'run');
    profiles = path.join(root, 'profiles');
    mkdirSync(runtimeDir, { mode: 0o700 });
    mkdirSync(profiles);
    const dir = path.join(profiles, ACC);
    mkdirSync(dir, { mode: 0o700 });
    locks.provision(dir);
    display = new XvfbDisplayProvider({ runtimeDir });
    await display.reconcileOrphans();
    server = http.createServer((_q, r) => r.end(PAGE));
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    sup = new BrowserSupervisor(profiles, {
      headless: false,
      mode: 'headed',
      display,
      guard: new KernelProfileGuard({ lockRoot: validateLockRoot(locks.path), pollMs: 50, reconcileTimeoutMs: 20_000 }),
      monitorMs: 200,
      closeTimeoutMs: 15_000,
      killAfterMs: 3_000,
    });
  }, 60_000);
  afterAll(async () => {
    await sup?.closeAll().catch(() => undefined);
    await new Promise((r) => server?.close(() => r(undefined)));
    await display?.reconcileOrphans().catch(() => undefined);
    locks?.remove();
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  const freshPage = async (): Promise<Page> => {
    const ctx = await sup.context(ACC);
    const page = await ctx.newPage();
    await page.goto(`${origin}/`);
    return page;
  };

  it('replay: click, type, scroll and drag with the same replayId give identical plans and outcomes', async () => {
    const outcomes: unknown[] = [];
    const plans: string[] = [];
    for (let run = 0; run < 2; run += 1) {
      const page = await freshPage();
      try {
        const op = createVisualOperator(page, { expectedOrigin: origin });
        await op.click(test, { locator: '#b' }, { replayId: 'rp' });
        await op.type(test, { locator: '#i' }, 'abc');
        await op.scroll(test, 0, 400);
        // Wheel scrolling is asynchronous: wait for the real scroll position before targeting (#src/#dst sit at page y=600,
        // viewport y=200 after the scroll; the page is 3000px tall so a 400px scroll is not clamped).
        await page.waitForFunction(() => window.scrollY === 400, undefined, { timeout: 10_000 });
        await op.drag(test, { locator: '#src' }, { locator: '#dst' }, { replayId: 'rp-d' });
        outcomes.push(await page.evaluate(() => ({ title: document.title, typed: (document.getElementById('i') as HTMLInputElement).value, dropped: document.body.dataset['dropped'] ?? null })));
        plans.push(JSON.stringify(op.plans.map((p) => p.sha256)));
      } finally {
        await page.close();
      }
    }
    expect(outcomes[0]).toEqual({ title: 'clicked', typed: 'abc', dropped: '1' });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(plans[1]).toBe(plans[0]);
  }, 90_000);

  it('errors on a real page: TARGET_OBSCURED, NAVIGATED and PAGE_CLOSED', async () => {
    const page = await freshPage();
    const op = createVisualOperator(page, { expectedOrigin: origin });
    await expect(op.click(test, { locator: '#under' })).rejects.toMatchObject({ code: 'TARGET_OBSCURED' });
    const shot = await op.screenshot(insp);
    await page.goto(`${origin}/other`);
    await expect(op.click(test, { x: 10, y: 10, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'NAVIGATED' });
    expect(op.inputCount).toBe(0);
    await page.close();
    await expect(op.screenshot(insp)).rejects.toMatchObject({ code: 'PAGE_CLOSED' });
  }, 60_000);

  it('F13: a coordinate click after a real viewport resize returns VIEWPORT_CHANGED and sends no input', async () => {
    const page = await freshPage();
    try {
      const op = createVisualOperator(page, { expectedOrigin: origin });
      const shot = await op.screenshot(insp);
      const vp = page.viewportSize()!;
      await page.setViewportSize({ width: vp.width - 120, height: vp.height });
      await expect(op.click(test, { x: 120, y: 110, frameToken: shot.frameToken })).rejects.toMatchObject({ code: 'VIEWPORT_CHANGED' });
      expect(op.inputCount).toBe(0);
      expect(await page.title()).toBe('t');
    } finally {
      await page.close();
    }
  }, 60_000);
});
