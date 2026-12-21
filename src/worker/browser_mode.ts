/**
 * Browser mode resolution (Cycle 2, spec ADR-02). Pure: it parses no argv; main.ts passes the `--headless` value it
 * already parsed and the META_LISTER_HEADLESS value it read. `env` supplies META_LISTER_BROWSER_MODE only. With META_LISTER_BROWSER_MODE unset the result is exactly the old `headless !== 'false'` decision.
 */
export type BrowserMode = 'headless' | 'headed' | 'legacy-headed';

export interface BrowserModeConfig {
  mode: BrowserMode;
  source: 'flag' | 'META_LISTER_BROWSER_MODE' | 'META_LISTER_HEADLESS' | 'default';
}

export class BrowserModeConfigError extends Error {
  constructor(
    readonly code: 'BROWSER_MODE_CONFLICT' | 'BROWSER_MODE_INVALID' | 'NOT_LINUX',
    message?: string,
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'BrowserModeConfigError';
  }
}

export function resolveBrowserMode(
  input: { headlessFlag: string | undefined; headlessEnv: string | undefined },
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): BrowserModeConfig {
  const requested = env['META_LISTER_BROWSER_MODE'];
  const envHeadless = input.headlessEnv;
  const h = input.headlessFlag ?? envHeadless ?? 'true'; // the expression main.ts used before Cycle 2
  const hSource: BrowserModeConfig['source'] =
    input.headlessFlag !== undefined ? 'flag' : envHeadless !== undefined ? 'META_LISTER_HEADLESS' : 'default';

  if (requested === undefined || requested === '') {
    return { mode: h === 'false' ? 'legacy-headed' : 'headless', source: hSource };
  }
  if (requested === 'headless') {
    if (h === 'false') throw new BrowserModeConfigError('BROWSER_MODE_CONFLICT', 'META_LISTER_BROWSER_MODE=headless with headless=false');
    return { mode: 'headless', source: 'META_LISTER_BROWSER_MODE' };
  }
  if (requested === 'headed') {
    if (input.headlessFlag !== undefined) {
      throw new BrowserModeConfigError('BROWSER_MODE_CONFLICT', 'META_LISTER_BROWSER_MODE=headed with a --headless flag');
    }
    if (envHeadless !== undefined && envHeadless !== 'false') {
      throw new BrowserModeConfigError('BROWSER_MODE_CONFLICT', 'META_LISTER_BROWSER_MODE=headed with META_LISTER_HEADLESS not false');
    }
    if (platform !== 'linux') throw new BrowserModeConfigError('NOT_LINUX', `headed mode needs Linux, this is ${platform}`);
    return { mode: 'headed', source: 'META_LISTER_BROWSER_MODE' };
  }
  throw new BrowserModeConfigError('BROWSER_MODE_INVALID', 'META_LISTER_BROWSER_MODE must be headless or headed');
}
