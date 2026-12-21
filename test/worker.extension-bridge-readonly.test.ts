import type { BrowserContext, Worker } from 'playwright';
import { describe, expect, it } from 'vitest';
import { createExtensionBridge } from '../src/worker/extension/bridge.js';
import { createTestScope } from '../src/worker/operator/scopes.js';
import { fixtureSpec } from './fixtures/extensions/cycle2-synthetic-constants.js';

describe('extension bridge: runtime read-only guard', () => {
  it('a kind outside READ_KINDS is rejected before anything is evaluated or sent', async () => {
    let evaluated = 0;
    const w = {
      url: () => 'chrome-extension://x/sw.js',
      on: () => w,
      evaluate: async () => void (evaluated += 1),
    };
    const bridge = await createExtensionBridge({} as BrowserContext, fixtureSpec(), { acquireWorker: async () => w as unknown as Worker });
    await expect(bridge.request(createTestScope(), 'click_everything' as never, {} as never)).rejects.toMatchObject({
      name: 'ExtensionError',
      code: 'UNSUPPORTED',
    });
    expect(evaluated).toBe(0);
  });
});
