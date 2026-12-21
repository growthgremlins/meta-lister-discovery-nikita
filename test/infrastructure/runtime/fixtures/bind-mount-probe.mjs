// TEST FIXTURE (G10 V3 R11): runs inside a private mount namespace in which <profile> is bind-mounted at <alias>.
// Launches real Chromium on the ALIAS, then reconciles the ORIGINAL path. Prints one JSON line.
//   node --import tsx bind-mount-probe.mjs <profile> <alias> <rounds>
import { readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { reconcileProfileWithProcesses } from '../../../../src/infrastructure/runtime/process_reconciliation.ts';

const [profile, alias, roundsText] = process.argv.slice(2);
const rounds = Number(roundsText ?? '10');
// PROBE_CHANNEL=chromium runs full Chromium instead of the headless shell (G10 harness).
const channel = process.env.PROBE_CHANNEL || undefined;
const context = await chromium.launchPersistentContext(alias, { headless: true, ...(channel ? { channel } : {}) });
const results = [];
let filesUnderAlias = 0;
try {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto('data:text/html,<p>bind mount probe</p>');
  await page.evaluate(() => localStorage.setItem('probe', '1')).catch(() => undefined);
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          if (readlinkSync(`/proc/${pid}/fd/${fd}`).startsWith(`${alias}/`)) filesUnderAlias++;
        } catch { /* closed meanwhile */ }
      }
    } catch { /* not ours */ }
  }
  for (let i = 0; i < rounds; i++) {
    results.push(await reconcileProfileWithProcesses(profile));
    await page.goto(`data:text/html,<p>round ${i}</p>`);
  }
} finally {
  await context.close();
}
const afterClose = await reconcileProfileWithProcesses(profile);
writeFileSync(1, `${JSON.stringify({ results, filesUnderAlias, afterClose })}\n`);
