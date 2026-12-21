import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codeText } from '../src/cloud/dashboard/layout.js';
import { NOT_SENT_CODE_WORDS } from '../src/cloud/dashboard/words.js';

// #424: three Store stops seen on live accounts (2026-12-09) showed only their raw code on the job page and on the
// exceptions page (D53). Each now has a sentence; the photo-picker one says what the operator does.
const LIVE_STOPS = ['STORE_PHOTO_PICKER_ON', 'STORE_PICKER_NOT_OPENED', 'STORE_UI_ERROR_BEFORE_PUBLISH'] as const;

const workerStoreUi = readFileSync('src/worker/adapters/store_ui_facebook.ts', 'utf8');
const pinnedStore = 'test/fixtures/extensions/market-lister-store-1.3.0/assets';

describe('#424: words for the Store stops seen live', () => {
  it.each(LIVE_STOPS)('%s has a sentence that says nothing was posted', (code) => {
    // The code is one the box really stops with (a typo here would never match a job).
    expect(workerStoreUi).toContain(`'${code}'`);
    const words = NOT_SENT_CODE_WORDS[code];
    expect(words, code).toBeTruthy();
    expect(words).toContain('nothing was posted');
    expect(words).not.toMatch(/STORE_|pickPhotos|undefined/);
    expect(codeText(NOT_SENT_CODE_WORDS, code)).toContain(`<small>(${code})</small>`);
  });

  it('tells the operator which Store setting to untick, by the name the pinned Store build shows', () => {
    const words = NOT_SENT_CODE_WORDS['STORE_PHOTO_PICKER_ON']!;
    const label = 'Choose photos before filling';
    expect(words).toContain(`"${label}"`);
    expect(words).toContain('Take control');
    expect(words).toMatch(/untick/i);
    // The label is the pickPhotos checkbox of the pinned build, the setting the box checks (requireSettings).
    const panel = readdirSync(pinnedStore)
      .filter((f) => f.endsWith('.js'))
      .map((f) => readFileSync(join(pinnedStore, f), 'utf8'))
      .find((src) => src.includes('dataset.setting=`pickPhotos`'));
    expect(panel).toBeDefined();
    expect(panel).toContain(`dataset.setting=\`pickPhotos\`,i.append(a,\` ${label}\`)`);
    expect(workerStoreUi).toContain(`data-setting="pickPhotos"`);
  });
});
