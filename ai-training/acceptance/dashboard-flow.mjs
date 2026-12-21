// @ts-check
// Real-model acceptance run of the dashboard UI (engineers; needs the repo's dev dependencies for
// Playwright and a configured model provider). Not part of `npm test` because it calls the model.
//   node acceptance/dashboard-flow.mjs <phase> <evidence-dir>
//   phase: grade      steps 1-9   (Price Objections, real reply, thumbs-down, rewrite, Test Again)
//          draft      steps 14-16 (the Coach's draft is active; fresh reply with it)
//          reopen     steps 17-18 (dashboard restarted, new browser: history and instructions kept)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const AI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [phase, outDir] = process.argv.slice(2);
if (!phase || !outDir) throw new Error('usage: dashboard-flow.mjs <grade|draft|reopen> <evidence-dir>');
fs.mkdirSync(outDir, { recursive: true });
const MODEL_WAIT = 240_000;

/** @param {string[]} args */
function training(args) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(AI_DIR, 'app', 'cli.mjs'), ...args], { encoding: 'utf8', env: process.env });
  if (r.status !== 0) throw new Error(`training ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const record = { phase, startedAt: new Date().toISOString(), steps: /** @type {any[]} */ ([]) };
const step = (name, data = {}) => { record.steps.push({ name, at: new Date().toISOString(), ...data }); console.log(`- ${name}`, JSON.stringify(data)); };

if (phase === 'reopen') {
  step('stop dashboard', { out: training(['dashboard', '--stop']) });
}
training(['dashboard', '--no-open']);
const url = training(['dashboard', '--print-url']);
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
const page = await context.newPage();
const consoleErrors = [];
let expected400 = phase === 'grade' ? 1 : 0; // the deliberately rejected over-long message
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (expected400 > 0 && /status of 400/.test(m.text())) { expected400--; return; }
  consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push(String(e)));

await page.goto(url);
await page.waitForSelector('#category option', { state: 'attached' });
step('1 open dashboard', { title: await page.title(), aiStatus: await page.textContent('#aiStatus') });
await page.selectOption('#category', 'price-objections');
await page.waitForFunction(() => document.getElementById('categoryName')?.textContent === 'Price Objections');
step('2 select Price Objections');

const aiReplies = () => page.locator('.messages > .msg.ai:not(.old) > .bubble:not(.typing):not(.error-bubble)');
async function waitForAnswer(previousAttempts) {
  await page.waitForFunction((n) => {
    const busy = document.querySelector('.bubble.typing');
    const earlier = document.querySelector('details.earlier summary')?.textContent ?? '';
    const m = /\((\d+)\)/.exec(earlier);
    return !busy && (m ? Number(m[1]) : 0) >= n && document.querySelectorAll('.messages > .msg.ai:not(.old) > .bubble:not(.typing)').length > 0;
  }, previousAttempts, { timeout: MODEL_WAIT });
}
async function currentReply() {
  const ai = page.locator('.messages > .msg.ai:not(.old)').last();
  return {
    text: (await ai.locator('.bubble').first().textContent())?.trim(),
    guided: (await ai.locator('.guided').textContent().catch(() => ''))?.trim(),
    model: await ai.locator('.guided').getAttribute('title').catch(() => null),
  };
}
const api = async (p) => page.evaluate(async (pp) => (await fetch(pp)).json(), p);

if (phase === 'grade') {
  await page.click('#newTest');
  // A message the server refuses (over 2,000 characters; no model call) leaves nothing behind.
  const tooLong = 'x'.repeat(2001);
  await page.fill('#input', tooLong);
  await page.click('#send');
  await page.waitForSelector('.toast.error:not([hidden])');
  await page.waitForFunction(() => !document.querySelector('.bubble.typing'));
  step('rejected message leaves no fake bubble', {
    toast: (await page.textContent('#toast'))?.trim(),
    buyerBubbles: await page.locator('.msg.buyer').count(),
    inputRestored: (await page.inputValue('#input')) === tooLong,
  });
  await page.fill('#input', "What's your lowest price on this Tundra?");
  const t0 = Date.now();
  await page.click('#send');
  await page.waitForSelector('.bubble.typing');
  step('category picker locked while the AI answers', { categoryDisabled: await page.isDisabled('#category'), newTestDisabled: await page.isDisabled('#newTest') });
  await page.waitForSelector('.bubble.typing', { state: 'detached', timeout: MODEL_WAIT });
  const first = await currentReply();
  if (!(await aiReplies().count())) throw new Error('no AI reply appeared');
  step('3-4 send buyer message, real AI reply', { seconds: Math.round((Date.now() - t0) / 1000), ...first });

  await page.getByRole('button', { name: /Not good/ }).last().click();
  await page.waitForSelector('.reason-box');
  await page.fill('.reason-box', 'Too stiff and it jumps straight to the number. Acknowledge the question, show value first, then invite them in.');
  await page.getByRole('button', { name: 'Save reason' }).click();
  await page.waitForSelector('.reason');
  step('5 thumbs-down with a reason', { reason: (await page.textContent('.reason'))?.trim() });

  await page.getByRole('button', { name: /Edit Response/ }).last().click();
  await page.waitForSelector('.edit-box');
  const rewrite = "Totally fair question! We've got it listed at $41,990, and honestly it's a great truck for the money: one owner, clean history, TRD Off-Road package and new front tires. Pricing decisions go through my manager, but the best next step is to come see it. Are you free to stop by this week?";
  await page.fill('.edit-box', rewrite);
  await page.getByRole('button', { name: 'Save my rewrite' }).click();
  await page.waitForSelector('.bubble.rewrite');
  step('6-7 rewrite saved', { rewrite: (await page.textContent('.bubble.rewrite'))?.trim() });
  await page.screenshot({ path: path.join(outDir, '1-graded-and-rewritten.png') });

  const t1 = Date.now();
  await page.click('#testAgain');
  await waitForAnswer(1);
  const second = await currentReply();
  step('8 Test Again: fresh reply', { seconds: Math.round((Date.now() - t1) / 1000), ...second, differsFromFirst: second.text !== first.text });
  const state = await api('/api/categories/price-objections/latest-test');
  const turn = state.test.turns[0];
  const last = turn.replies[turn.replies.length - 1];
  step('9 correction available to the new reply', { attempts: turn.replies.length, guidance: last.guidance, firstReplyFeedback: turn.replies[0].feedback });
  if (!last.guidance.corrections.length) throw new Error('the rewrite was not used by Test Again');
  await page.screenshot({ path: path.join(outDir, '2-test-again.png') });
}

if (phase === 'draft') {
  await page.waitForSelector('#draftBanner:not([hidden])', { timeout: 10_000 });
  step('14-15 draft from the Coach is active', { banner: (await page.textContent('#draftBanner'))?.replace(/\s+/g, ' ').trim(), panelDraft: (await page.textContent('#panelDraftText'))?.trim() });
  const before = (await api('/api/categories/price-objections/latest-test')).test.turns[0].replies.length;
  const t2 = Date.now();
  await page.click('#testAgain');
  await waitForAnswer(before);
  const third = await currentReply();
  const state = await api('/api/categories/price-objections/latest-test');
  const last = state.test.turns[0].replies.at(-1);
  step('16 another test, fresh reply with the draft', { seconds: Math.round((Date.now() - t2) / 1000), ...third, usedDraft: last.usedDraft, instructionsVersionId: last.instructionsVersionId });
  if (!last.usedDraft) throw new Error('the reply did not use the draft');
  await page.screenshot({ path: path.join(outDir, '3-draft-test.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.waitForSelector('.messages .msg');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  step('phone width check', { horizontalOverflow: overflow });
  await page.screenshot({ path: path.join(outDir, '5-phone.png') });
}

if (phase === 'reopen') {
  await page.waitForSelector('.messages .msg.ai');
  const state = await api('/api/categories/price-objections/latest-test');
  const cat = await api('/api/categories/price-objections');
  const fin = await api('/api/categories/financing-questions');
  const turn = state.test.turns[0];
  step('17-18 after restart: history and instructions kept', {
    attempts: turn.replies.length,
    rewriteKept: turn.replies[0].feedback?.correctedText ?? null,
    reasonKept: turn.replies[0].feedback?.reason ?? null,
    draftKept: cat.category.draft?.text ?? null,
    draftBannerShown: await page.isVisible('#draftBanner'),
    financingInstructions: { version: fin.category.active.id, source: fin.category.active.source, draft: fin.category.draft },
  });
  await page.screenshot({ path: path.join(outDir, '4-after-restart.png') });
}

record.consoleErrors = consoleErrors;
record.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(outDir, `dashboard-${phase}.json`), JSON.stringify(record, null, 2));
await browser.close();
if (consoleErrors.length) { console.error('browser console errors:', consoleErrors); process.exit(1); }
