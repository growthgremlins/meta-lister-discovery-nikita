/**
 * Fail-closed network isolation for every browser that test code starts (owner, 2026-11-19, after a builder's test
 * runs for inb-1 reached the real www.facebook.com through a route-fulfilled 302 that Chromium followed on the real
 * network). In every test process, chromium.launch, chromium.launchServer and chromium.launchPersistentContext:
 * - resolve no host name except localhost: `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE
 *   127.0.0.1` is added. A test that maps its own fake hosts keeps its rules, and the catch-all is appended when they
 *   have none, so any name the test did not map fails to resolve. A test's own rules may only MAP a name to a loopback
 *   address or ~NOTFOUND and EXCLUDE localhost: Chromium applies EXCLUDE before any MAP, so excluding a real host, or
 *   mapping one to a remote address, would let it resolve for real; such a launch is refused;
 * - use no proxy at all: `--no-proxy-server` is added, and any proxy (also one on this machine), PAC file or proxy
 *   auto-detection is refused, because a proxy looks the name up itself, past these rules.
 * The switches are recognised with a `--`, `-` or `/` prefix.
 * Requests a test fulfills with page.route / context.route need no name lookup and are unaffected.
 * Not covered here: a URL with a remote IP literal, and browsers started by child processes. Worker processes meant
 * for the fake Facebook load test/fixtures/facebook-fake/worker-preload.ts, which applies the same mapping or refuses
 * to start.
 */
import { chromium } from 'playwright';

export const CATCH_ALL = 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1';
const RULES = '--host-resolver-rules=';
const MARK = Symbol.for('dreidas.test.networkIsolation');
const HAS_CATCH_ALL = /(^|,)\s*MAP\s+\*\s+~NOTFOUND\s*(,|$)/i;
const LOOPBACK_NAME = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;
const MAP_TARGET = /^(?:~NOTFOUND|(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?)$/i;
const PROXY_SWITCH = /^--(?:proxy-server|proxy-pac-url)=|^--proxy-auto-detect$/;
// Chromium's command line also reads -switch and, on Windows, /switch: read all three as the -- form.
const SWITCH_PREFIX = /^(?:--?|\/)(?=(?:proxy-server=|proxy-pac-url=|proxy-auto-detect$|host-resolver-rules=))/;

interface LaunchOptions {
  args?: string[];
  proxy?: { server?: string };
}

function lastIndex(args: readonly string[], prefix: string): number {
  for (let i = args.length - 1; i >= 0; i--) if (args[i]!.startsWith(prefix)) return i;
  return -1;
}

const refuse = (why: string): never => {
  throw new Error(`test network isolation: ${why}`);
};

/** Each rule may only MAP a name to loopback or ~NOTFOUND, or EXCLUDE localhost. */
function checkRules(rules: string): void {
  for (const raw of rules.split(',')) {
    const rule = raw.trim();
    if (!rule) continue;
    const m = /^(MAP|EXCLUDE)\s+(\S+)(?:\s+(\S+))?$/i.exec(rule);
    if (!m) refuse(`the resolver rule "${rule}" is not one this guard understands`);
    const [, kind, pattern, target] = m!;
    if (kind!.toUpperCase() === 'EXCLUDE') {
      if (target !== undefined || !LOOPBACK_NAME.test(pattern!)) refuse(`"${rule}" would let a real host resolve; only localhost may be excluded`);
    } else if (target === undefined || !MAP_TARGET.test(target)) {
      refuse(`"${rule}" maps a name somewhere other than this machine or ~NOTFOUND`);
    }
  }
}

/** The launch arguments with the isolation applied. Throws for any proxy and for a rule that lets a real host resolve. */
export function isolatedArgs(args: readonly string[] = [], options: Pick<LaunchOptions, 'proxy'> = {}): string[] {
  const out = args.map((a) => a.replace(SWITCH_PREFIX, '--'));
  if (options.proxy?.server || out.some((a) => PROXY_SWITCH.test(a))) {
    refuse('a test browser may not use a proxy: a proxy looks the name up itself, past the resolver rules');
  }

  const i = lastIndex(out, RULES);
  if (i < 0) out.push(RULES + CATCH_ALL);
  else {
    const rules = out[i]!.slice(RULES.length);
    checkRules(rules);
    if (!HAS_CATCH_ALL.test(rules)) out[i] = `${out[i]}, ${CATCH_ALL}`;
  }

  if (!out.includes('--no-proxy-server')) out.push('--no-proxy-server');
  return out;
}

export const isIsolated = (browserType: object): boolean => (browserType as Record<symbol, unknown>)[MARK] === true;

type Launcher = (...a: unknown[]) => Promise<unknown>;

function wrap(name: 'launch' | 'launchServer' | 'launchPersistentContext', optionsAt: number): void {
  const target = chromium as unknown as Record<string, Launcher>;
  const original = target[name]!.bind(chromium);
  target[name] = async (...a: unknown[]) => {
    const options = { ...((a[optionsAt] as LaunchOptions | undefined) ?? {}) };
    options.args = isolatedArgs(options.args, options);
    const next = [...a];
    next[optionsAt] = options;
    return original(...next);
  };
}

if (!isIsolated(chromium)) {
  wrap('launch', 0);
  wrap('launchServer', 0);
  wrap('launchPersistentContext', 1);
  Object.defineProperty(chromium, MARK, { value: true });
}
