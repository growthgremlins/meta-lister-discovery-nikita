/*
 * The operator's AI fallback, box side (owner decision D60).
 *
 * When the scripted Location step cannot find its control on Facebook's create form (STORE_LOCATION_NOT_FOUND), the
 * operator may ask the cloud's vision model what to do next, one small action at a time, instead of stopping the job.
 * The model only ever proposes; this file decides. Every proposed action is checked here, in plain code, before it is
 * carried out (assistActionProblem):
 *
 *  - Only on Facebook's create-listing page. Never on a sign-in page, a checkpoint, a CAPTCHA or a page with a password
 *    field: there the fallback is not asked at all and the job stops (D24: no blocked access is ever worked around).
 *  - Only the Location control and its own suggestion list may be touched. Publish, Next and every other control are
 *    refused by name and by kind, whatever the model says.
 *  - The only text ever typed is the dealership's own city (whole, or the part before the comma). The model sends no
 *    text of its own.
 *  - A suggestion may be clicked only when it names the same town as the city, and the same state when the city names
 *    one (#415: "TX" and "Texas" are one state; a suggestion with no readable state is refused).
 *  - "done" is accepted only when the control the model points at really shows that town and state; the pre-publish
 *    check then reads the same control again by the same rule (checkStoreForm, sameTown) before Publish.
 *  - At most ASSIST_MAX_STEPS answers per form; any error, refusal or doubt ends the fallback and the job stops with
 *    the same STORE_LOCATION_NOT_FOUND as before the fallback existed. Only a model call that failed is asked once more.
 *
 * Every question and answer is written to the evidence folder (operator-assist-<time>/), with the picture that was
 * sent, so each use shows what Facebook really displayed. No stealth, no input disguise, no CAPTCHA solving.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ElementHandle, JSHandle, Page } from 'playwright';
import type { Logger } from '../../shared/log.js';
import { ASSIST_MAX_ELEMENTS, ASSIST_MAX_STEPS, type AssistAction, type AssistElement, type AssistRequest } from '../../shared/operator-assist.js';
import { FACEBOOK_BASE_URL } from '../../shared/protocol.js';
import { CloudError } from '../cloud-client.js';

/** The wait before a failed model call is asked again. */
const ASK_AGAIN_MS = 3_000;

/** Asks the cloud. Set once at worker start (main.ts) when META_LISTER_OPERATOR_ASSIST=enabled; null: fallback off. */
export type AssistAsker = (request: AssistRequest) => Promise<AssistAction>;
let asker: AssistAsker | null = null;
export function setOperatorAssist(fn: AssistAsker | null): void {
  asker = fn;
}
export function operatorAssistOn(): boolean {
  return asker !== null;
}

/** The Location control the fallback confirmed on a form, so the pre-publish check reads the same control again. */
const confirmed = new WeakMap<Page, ElementHandle<HTMLElement>>();

const LOCATION_WORD = /\b(location|ubicaci[oó]n)\b/i;
/** Controls the fallback never touches, by their words. Checked on every click, whatever the control's kind. */
const FORBIDDEN_WORD = /\b(publish|publicar|next|siguiente|post|save|guardar|back|close|cerrar|delete|remove|log ?out|sign ?in|log ?in|continue|boost|share|upload|photo|video|message|buy|pay)\b/i;
const TEXT_ROLES = new Set(['combobox', 'textbox', 'searchbox']);

function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
/** The town of a place label: the text before the first comma (or middle dot), folded. */
export function townOf(label: string): string {
  return fold((label.split(/[,·\n]/)[0] ?? '').trim());
}
/** US states (and DC) by folded name, for "TX" and "Texas" to count as the same state (#415). */
const US_STATES: Readonly<Record<string, string>> = {
  alabama: 'al', alaska: 'ak', arizona: 'az', arkansas: 'ar', california: 'ca', colorado: 'co', connecticut: 'ct', delaware: 'de',
  'district of columbia': 'dc', florida: 'fl', georgia: 'ga', hawaii: 'hi', idaho: 'id', illinois: 'il', indiana: 'in', iowa: 'ia',
  kansas: 'ks', kentucky: 'ky', louisiana: 'la', maine: 'me', maryland: 'md', massachusetts: 'ma', michigan: 'mi', minnesota: 'mn',
  mississippi: 'ms', missouri: 'mo', montana: 'mt', nebraska: 'ne', nevada: 'nv', 'new hampshire': 'nh', 'new jersey': 'nj',
  'new mexico': 'nm', 'new york': 'ny', 'north carolina': 'nc', 'north dakota': 'nd', ohio: 'oh', oklahoma: 'ok', oregon: 'or',
  pennsylvania: 'pa', 'rhode island': 'ri', 'south carolina': 'sc', 'south dakota': 'sd', tennessee: 'tn', texas: 'tx', utah: 'ut',
  vermont: 'vt', virginia: 'va', washington: 'wa', 'west virginia': 'wv', wisconsin: 'wi', wyoming: 'wy',
};
const US_STATE_CODES: ReadonlySet<string> = new Set(Object.values(US_STATES));
/** The region of a place label: the text between the first comma (or middle dot) and the next, folded. '' when none. */
function regionOf(label: string): string {
  return fold((label.split(/[,·\n]/)[1] ?? '').trim());
}
/**
 * The US state a region starts with, as its two-letter code: the name ("texas", "west virginia") or the code ("tx").
 * Only the first words count, because the box reads a suggestion's two lines run together ("Texas City",
 * "KY Fairview"). The longest name wins, so "west virginia" is never Virginia. Undefined when it starts with neither.
 */
function stateOf(region: string): string | undefined {
  const words = region.split(' ');
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    const head = words.slice(0, n).join(' ');
    const code = US_STATES[head] ?? (n === 1 && US_STATE_CODES.has(head) ? head : undefined);
    if (code !== undefined) return code;
  }
  return undefined;
}
/**
 * Whether a shown text names the city: the same town, and, when the city names a state ("Fairview, Texas"), the same
 * state too (#415: Facebook offers Fairview, KY and Fairview, PA in the same list). "TX" and "Texas" are one state. A
 * shown text with no state, or one this cannot read, never matches such a city. A region that is no US state is
 * compared by its own words. A city saved without a state is matched by the town alone, as before. Empty never matches.
 */
export function sameTown(shown: string, city: string): boolean {
  const t = townOf(shown);
  if (t === '' || t !== townOf(city)) return false;
  const want = regionOf(city);
  if (want === '') return true;
  const got = regionOf(shown);
  const state = stateOf(want);
  if (state !== undefined) return stateOf(got) === state;
  return got === want || got.startsWith(`${want} `);
}

function isLocationControl(e: AssistElement): boolean {
  return LOCATION_WORD.test(e.label);
}
function isTextControl(e: AssistElement): boolean {
  return e.tag === 'input' || e.tag === 'textarea' || TEXT_ROLES.has(e.role);
}

/**
 * Why a proposed action may not be carried out, or null when it may. `touched` is the control the fallback last
 * clicked, cleared or typed into on this form (its number in the current list), if any. `picked`: whether a suggestion
 * that names the city's town was already clicked on this form at the fallback's word.
 */
export function assistActionProblem(action: AssistAction, elements: readonly AssistElement[], city: string, touched: number | undefined, picked = false): string | null {
  const needsElement = action.action === 'click' || action.action === 'type_city' || action.action === 'clear' || action.action === 'done';
  const el = action.element === undefined ? undefined : elements.find((e) => e.i === action.element);
  if (needsElement && !el) return 'names no control from the list';
  const words = el ? `${el.label} ${el.text}` : '';
  switch (action.action) {
    case 'click':
      if (FORBIDDEN_WORD.test(words)) return 'names a control the fallback never touches';
      if (el!.role === 'option') return sameTown(el!.text, city) ? null : 'names a suggestion for another town or state';
      // The Location field itself, or an entry of its list that names the city (sameTown; lists differ in markup).
      return isLocationControl(el!) || sameTown(el!.text, city) ? null : 'names a control that is neither the Location field nor the city';
    case 'type_city':
    case 'clear':
      if (!isTextControl(el!)) return 'names a control that takes no text';
      return isLocationControl(el!) || el!.i === touched ? null : 'names a text field that is not the Location field';
    case 'press_enter':
    case 'press_arrow_down':
      return touched === undefined ? 'presses a key before the Location field was touched' : null;
    case 'done':
      // Typed text alone is not a chosen place: done counts only after a suggestion naming the town was clicked.
      if (!picked) return 'says done before any suggestion was picked';
      if (!isLocationControl(el!) && el!.i !== touched) return 'points at a control that is not the Location field';
      return sameTown(el!.value || el!.text, city) ? null : 'says done but the control does not show the city';
    case 'give_up':
      return null;
  }
}

/** Whether the page is Facebook's create-listing form and nothing on it asks for a password. */
async function onCreateForm(tab: Page): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(tab.url());
  } catch {
    return false;
  }
  if (url.origin !== FACEBOOK_BASE_URL || !url.pathname.startsWith('/marketplace/create')) return false;
  return (await tab.locator('input[type="password"]').count()) === 0;
}

/** In the page: the visible controls, in document order, capped. Returns the elements; read with CONTROL_FACTS_SRC. */
const CONTROLS_SRC = `(function (max) {
  var sel = 'input, textarea, select, button, [role="button"], [role="combobox"], [role="textbox"], [role="searchbox"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="listitem"], [role="gridcell"], [role="listbox"] li, [aria-selected]';
  var all = [].slice.call(document.querySelectorAll(sel));
  var out = [];
  for (var i = 0; i < all.length && out.length < max; i++) {
    var e = all[i];
    if (e.type === 'hidden' || e.type === 'file' || e.type === 'password') continue;
    var r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    var st = getComputedStyle(e);
    if (st.visibility === 'hidden' || st.display === 'none') continue;
    out.push(e);
  }
  return out;
})(${ASSIST_MAX_ELEMENTS})`;

const CONTROL_FACTS_SRC = `(function (els) {
  function clip(s) { return String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 120); }
  function labelOf(e) {
    var a = e.getAttribute('aria-label');
    if (a) return a;
    var by = e.getAttribute('aria-labelledby');
    if (by) {
      var t = by.split(/\\s+/).map(function (id) { var n = document.getElementById(id); return n ? n.textContent : ''; }).join(' ');
      if (t.trim()) return t;
    }
    var l = e.closest('label');
    if (l) return l.textContent;
    var ph = e.getAttribute('placeholder');
    if (ph) return ph;
    // A text field with no label of its own: the short caption of the nearest box around it, if there is one.
    if (e.tagName === 'INPUT' || e.getAttribute('role') === 'combobox') {
      var p = e.parentElement;
      for (var d = 0; d < 4 && p; d++, p = p.parentElement) {
        var first = String(p.innerText || '').split('\\n').map(function (x) { return x.trim(); }).filter(Boolean)[0] || '';
        if (first && first.length <= 40) return first;
      }
    }
    return '';
  }
  return els.map(function (e, i) {
    var r = e.getBoundingClientRect();
    return {
      i: i,
      tag: e.tagName.toLowerCase(),
      role: e.getAttribute('role') || '',
      label: clip(labelOf(e)),
      text: clip(e.innerText),
      value: clip(typeof e.value === 'string' ? e.value : ''),
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height)
    };
  });
})`;

interface Snapshot {
  handles: JSHandle;
  elements: AssistElement[];
}
async function snapshot(tab: Page): Promise<Snapshot> {
  const handles = await tab.evaluateHandle(CONTROLS_SRC);
  // Built from the source text (not a compiled closure) so nothing but this code reaches the page.
  const elements = await handles.evaluate(new Function('els', `return ${CONTROL_FACTS_SRC}(els)`) as (els: unknown) => AssistElement[]);
  return { handles, elements };
}
async function handleAt(snap: Snapshot, i: number): Promise<ElementHandle<HTMLElement> | null> {
  return (await snap.handles.evaluateHandle((els, n) => (els as HTMLElement[])[n as number], i)).asElement() as ElementHandle<HTMLElement> | null;
}

export interface AssistDeps {
  accountId: string;
  evidenceDir: string;
  logger: Logger;
  /** How long one click, fill or screenshot may take. */
  uiMs: number;
}

/**
 * Tries to set the Location with the model's help. true: the model said done and the control it named shows the city's
 * town (remembered for the pre-publish check). false: off, refused, out of steps, or anything went wrong: the caller
 * stops the job exactly as before. Never throws.
 */
export async function assistSetLocation(tab: Page, city: string, deps: AssistDeps): Promise<boolean> {
  const ask = asker;
  if (!ask) return false;
  const at = new Date().toISOString().replace(/[:.]/g, '');
  const dir = path.join(deps.evidenceDir, `operator-assist-${at}`);
  const note = (name: string, value: unknown): void => {
    try {
      mkdirSync(deps.evidenceDir, { recursive: true, mode: 0o700 });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      if (Buffer.isBuffer(value)) writeFileSync(path.join(dir, name), value, { mode: 0o600 });
      else writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // Evidence is best effort; the decision never depends on it.
    }
  };
  const end = (ok: boolean, why: string, steps: number): boolean => {
    deps.logger.log(ok ? 'info' : 'warn', 'operator AI fallback finished', { goal: 'SET_LOCATION', outcome: ok ? 'DONE' : 'STOPPED', why, steps, folder: dir });
    note('result.json', { goal: 'SET_LOCATION', ok, why, steps });
    return ok;
  };

  const history: AssistRequest['history'] = [];
  let touched: ElementHandle<HTMLElement> | null = null;
  let picked = false;
  let askedAgain = false;
  try {
    for (let step = 1; step <= ASSIST_MAX_STEPS; step++) {
      if (!(await onCreateForm(tab))) return end(false, 'not on the create form, or a password is asked', step - 1);
      let snap = await snapshot(tab);
      // Bring the Location control into view so the picture shows it, then read the controls again.
      const loc = snap.elements.find(isLocationControl);
      if (loc) {
        await (await handleAt(snap, loc.i))?.scrollIntoViewIfNeeded({ timeout: deps.uiMs }).catch(() => undefined);
        snap = await snapshot(tab);
      }
      if (snap.elements.length === 0) return end(false, 'no controls on the page', step - 1);
      const jpeg = await tab.screenshot({ type: 'jpeg', quality: 60, timeout: deps.uiMs });
      // Which number the last-touched control has in this fresh list, if it is still there.
      let touchedIndex: number | undefined;
      if (touched) {
        const n = await snap.handles.evaluate((els, t) => (els as unknown[]).indexOf(t), touched).catch(() => -1);
        touchedIndex = n >= 0 ? n : undefined;
      }
      note(`step-${step}.jpg`, jpeg);
      note(`step-${step}-controls.json`, snap.elements);

      let action: AssistAction;
      try {
        const question: AssistRequest = { account_id: deps.accountId, goal: 'SET_LOCATION', city, step, elements: snap.elements, screenshot_jpeg_base64: jpeg.toString('base64'), history };
        action = await ask(question).catch(async (err: unknown) => {
          // #413 (live 2026-12-10): one failed model call (HTTP 503) stopped a create. It is asked once more per form;
          // the cloud counts both calls toward its limit. Any other refusal is an answer.
          if (askedAgain || !(err instanceof CloudError) || err.code !== 'ASSIST_FAILED') throw err;
          askedAgain = true;
          await tab.waitForTimeout(ASK_AGAIN_MS);
          return ask(question);
        });
      } catch (err) {
        return end(false, `the cloud did not answer (${err instanceof Error ? err.message.slice(0, 120) : 'error'})`, step - 1);
      }
      const problem = assistActionProblem(action, snap.elements, city, touchedIndex, picked);
      note(`step-${step}-answer.json`, { action, refused: problem });
      if (problem) return end(false, `the answer ${problem}`, step);
      if (action.action === 'give_up') return end(false, `the model gave up: ${action.reason ?? ''}`.slice(0, 200), step);

      const el = action.element === undefined ? null : await handleAt(snap, action.element);
      if (action.action === 'done') {
        if (!el) return end(false, 'the control is gone', step);
        confirmed.set(tab, el);
        return end(true, 'the Location control shows the city', step);
      }
      let outcome = 'ok';
      try {
        if (action.action === 'click') {
          await el!.click({ timeout: deps.uiMs });
          const facts = snap.elements.find((e) => e.i === action.element)!;
          if (isLocationControl(facts)) touched = el;
          else picked = true; // the only other click the rules allow: an entry that names the city's town
        } else if (action.action === 'clear') {
          await el!.fill('', { timeout: deps.uiMs });
          touched = el;
        } else if (action.action === 'type_city') {
          const text = action.part === 'before_comma' ? (city.split(',')[0] ?? city).trim() : city.trim();
          await el!.click({ timeout: deps.uiMs });
          // Key by key, so the field's own suggestion search runs (as the scripted step types).
          await el!.type(text, { delay: 40, timeout: deps.uiMs });
          touched = el;
        } else if (action.action === 'press_enter') {
          await tab.keyboard.press('Enter');
          // Enter takes the highlighted suggestion, so it counts as a pick only when the list on screen offered the
          // city's town at that moment. Enter on typed text alone chooses nothing.
          if (snap.elements.some((e) => !isLocationControl(e) && sameTown(e.text, city))) picked = true;
        }
        else await tab.keyboard.press('ArrowDown');
      } catch (err) {
        outcome = `failed: ${err instanceof Error ? err.message.split('\n')[0]!.slice(0, 150) : 'error'}`;
      }
      history.push({ action, outcome });
      // A moment for the form to react (a suggestion list opening, a pick being written back).
      await tab.waitForTimeout(1200);
    }
    return end(false, 'out of steps', ASSIST_MAX_STEPS);
  } catch (err) {
    return end(false, `error: ${err instanceof Error ? err.message.split('\n')[0]!.slice(0, 150) : 'unknown'}`, history.length);
  }
}

/**
 * For the pre-publish check: what the control the fallback confirmed shows now (its value, else its text), or
 * undefined when the fallback confirmed none on this form or it is gone.
 */
export async function confirmedLocationValue(tab: Page): Promise<string | undefined> {
  const el = confirmed.get(tab);
  if (!el) return undefined;
  try {
    return await el.evaluate((e) => {
      const v = (e as HTMLInputElement).value;
      return typeof v === 'string' && v.trim() !== '' ? v : (e.innerText || '').split('\n')[0] ?? '';
    });
  } catch {
    return undefined;
  }
}
