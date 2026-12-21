import { parseArgs } from 'node:util';
import { describe, expect, it } from 'vitest';
import { BrowserModeConfigError, resolveBrowserMode } from '../src/worker/browser_mode.js';

// Same options and strictness as src/worker/main.ts parseArgs.
const flagOf = (argv: string[]): string | undefined =>
  parseArgs({
    args: argv,
    allowPositionals: true,
    options: { 'data-dir': { type: 'string' }, cloud: { type: 'string' }, code: { type: 'string' }, name: { type: 'string' }, headless: { type: 'string' } },
  }).values.headless;
const before = (flag: string | undefined, env: NodeJS.ProcessEnv): boolean => (flag ?? env['META_LISTER_HEADLESS'] ?? 'true') !== 'false';
const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof BrowserModeConfigError ? e.code : 'OTHER';
  }
  return undefined;
};
// main.ts reads META_LISTER_HEADLESS itself and passes it as headlessEnv.
const R = (headlessFlag: string | undefined, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  resolveBrowserMode({ headlessFlag, headlessEnv: env['META_LISTER_HEADLESS'] }, env, platform);
const M = (v: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ META_LISTER_BROWSER_MODE: v, ...extra });

describe('resolveBrowserMode (ADR-02 table)', () => {
  it('unset or empty variable, h not false: headless', () => {
    expect(R(undefined, {}, 'linux')).toEqual({ mode: 'headless', source: 'default' });
    expect(R(undefined, M(''), 'linux').mode).toBe('headless');
    expect(R('true', {}, 'linux')).toEqual({ mode: 'headless', source: 'flag' });
    expect(R(undefined, { META_LISTER_HEADLESS: 'true' }, 'linux').source).toBe('META_LISTER_HEADLESS');
  });
  it('unset variable, h false: legacy-headed (also on win32)', () => {
    expect(R('false', {}, 'linux')).toEqual({ mode: 'legacy-headed', source: 'flag' });
    expect(R(undefined, { META_LISTER_HEADLESS: 'false' }, 'win32')).toEqual({ mode: 'legacy-headed', source: 'META_LISTER_HEADLESS' });
  });
  it('headless: h not false is headless, h false conflicts', () => {
    expect(R(undefined, M('headless'), 'linux')).toEqual({ mode: 'headless', source: 'META_LISTER_BROWSER_MODE' });
    expect(codeOf(() => R('false', M('headless'), 'linux'))).toBe('BROWSER_MODE_CONFLICT');
    expect(codeOf(() => R(undefined, M('headless', { META_LISTER_HEADLESS: 'false' }), 'linux'))).toBe('BROWSER_MODE_CONFLICT');
  });
  it('headed: no flag and META_LISTER_HEADLESS unset or false gives headed', () => {
    expect(R(undefined, M('headed'), 'linux')).toEqual({ mode: 'headed', source: 'META_LISTER_BROWSER_MODE' });
    expect(R(undefined, M('headed', { META_LISTER_HEADLESS: 'false' }), 'linux').mode).toBe('headed');
  });
  it('headed: a flag of any value, or META_LISTER_HEADLESS not false, conflicts', () => {
    for (const flag of ['false', 'true', '']) {
      expect(codeOf(() => R(flag, M('headed'), 'linux'))).toBe('BROWSER_MODE_CONFLICT');
    }
    expect(codeOf(() => R(undefined, M('headed', { META_LISTER_HEADLESS: 'true' }), 'linux'))).toBe('BROWSER_MODE_CONFLICT');
    expect(codeOf(() => R(undefined, M('headed', { META_LISTER_HEADLESS: '' }), 'linux'))).toBe('BROWSER_MODE_CONFLICT');
  });
  it('any other value is BROWSER_MODE_INVALID', () => {
    expect(codeOf(() => R(undefined, M('Headed'), 'linux'))).toBe('BROWSER_MODE_INVALID');
    expect(codeOf(() => R(undefined, M('xvfb'), 'linux'))).toBe('BROWSER_MODE_INVALID');
  });
  it('NOT_LINUX applies to headed only', () => {
    for (const p of ['win32', 'darwin'] as const) {
      expect(codeOf(() => R(undefined, M('headed'), p))).toBe('NOT_LINUX');
      expect(R(undefined, M('headless'), p).mode).toBe('headless');
      expect(R('false', {}, p).mode).toBe('legacy-headed');
    }
  });
});

describe('argv parsing gives the same answer as the old main.ts expression (variable unset)', () => {
  const cases: Array<[string[], NodeJS.ProcessEnv]> = [
    [['run', '--data-dir', 'X', '--headless=false'], {}],
    [['run', '--data-dir', 'X', '--headless', 'false'], {}],
    [['run', '--data-dir', 'X', '--headless=true'], {}],
    [['run', '--data-dir', 'X', '--headless='], {}],
    [['run', '--data-dir', 'X'], {}],
    [['run', '--data-dir', 'X'], { META_LISTER_HEADLESS: 'false' }],
    [['run', '--headless=true'], { META_LISTER_HEADLESS: 'false' }],
  ];
  for (const [argv, env] of cases) {
    it(`${argv.join(' ')} env=${JSON.stringify(env)}`, () => {
      const flag = flagOf(argv);
      const r = R(flag, env, 'linux');
      expect(r.mode !== 'legacy-headed').toBe(before(flag, env));
      expect(r.mode).not.toBe('headed');
    });
  }
});
