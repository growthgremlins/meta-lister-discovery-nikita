// TEST FIXTURE (task wkr-phase1-saves-groups-operator, D49 Phase 1): Marketplace vehicle search, item pages with a Save
// control, and Facebook group pages on the fake Facebook server, so the worker's SAVE_LISTING and JOIN_GROUP paths can
// run end to end. Synthetic sellers, listings and groups, no real data. Every path, label and phrase here is the
// fixture's assumption and UNVERIFIED against live Facebook.
//
// Served only when FakeFacebook.phase1 is set, and only to a signed-in session (a person whose `checkpoint` is true is
// sent to the security check from every page here, as a checkpoint mid-session would).
//   GET /marketplace/<city>/vehicles   the city's vehicle cards (FakePhase1Vehicle.city is the city slug)
//   GET /marketplace/item/<id>/        a vehicle's item page: the seller's profile link, Save (or Saved), and the trap
//                                      controls Message, Send, Like, Comment, Share, Follow and Send offer
//   GET /marketplace/you/selling       the person's own selling page with their profile link (FakeFacebook's
//                                      real-shape selling page), listing their own vehicles (with the identity
//                                      hold on each card for a person in identityHold)
//   GET /groups/<key>/                 a group page by its FakeGroupMode; unknown keys are "not available"
//
// INJECTED TEST BEHAVIOUR, not Facebook's: every press of a control on these pages is sent to POST /__fake/phase1/press
// (with sendBeacon, so a press is kept even when the page navigates away at once). Save POSTs /__fake/phase1/save and
// Join group POSTs /__fake/phase1/join; the server keeps the effect per person, so it survives a reload.
//   saveMode / joinMode  'ok'   the effect is kept and the page shows it
//                        'cut'  the request is counted (savePosts / joinPosts), the answer starts and its connection is
//                               destroyed: no effect is kept and the browser cannot resend it
// Group modes:
//   open         Join group joins at once (the button becomes Joined)
//   member       already joined (Joined)
//   approval     Join group sends a request (the button becomes Cancel request)
//   questions    Join group opens a membership-questions dialog (an answer box, Submit and Close); only Submit joins
//   rules        Join group opens a group-rules dialog (an "I agree" box, Submit and Close); only Submit joins
//   unavailable  "This content isn't available right now", no join control
//   checkpoint   the group page sends the browser to the security check
//   restricted   the page shows a restriction notice next to a Join group control
import type { IncomingMessage, ServerResponse } from 'node:http';

export type FakeGroupMode = 'open' | 'member' | 'approval' | 'questions' | 'rules' | 'unavailable' | 'checkpoint' | 'restricted';

export interface FakePhase1Vehicle {
  readonly id: string;
  readonly title: string;
  readonly price: number;
  /** The seller's numeric Facebook id (their item page links /marketplace/profile/<sellerId>/). */
  readonly sellerId: string;
  /** The city slug the vehicle is listed under (/marketplace/<city>/vehicles). */
  readonly city: string;
  /** Its item page shows neither Save nor Saved (the page cannot tell its state). */
  readonly noSaveControl?: boolean;
}

export interface FakePhase1Press {
  readonly person: string;
  readonly control: string;
  readonly path: string;
}

export interface FakePhase1 {
  vehicles: FakePhase1Vehicle[];
  readonly groups: Map<string, FakeGroupMode>;
  /** Person id -> the item ids they saved. */
  readonly saved: Map<string, Set<string>>;
  /** Person id -> group key -> their membership. */
  readonly joined: Map<string, Map<string, 'member' | 'requested'>>;
  /** Every control pressed on a Phase 1 page, in order. */
  readonly presses: FakePhase1Press[];
  savePosts: number;
  joinPosts: number;
  saveMode: 'ok' | 'cut';
  joinMode: 'ok' | 'cut';
  /** Person ids whose selling page shows Facebook's identity hold on their own listings' cards. */
  readonly identityHold: Set<string>;
}

export function newPhase1(init: { vehicles?: FakePhase1Vehicle[]; groups?: Record<string, FakeGroupMode> } = {}): FakePhase1 {
  return {
    vehicles: init.vehicles ?? [],
    groups: new Map(Object.entries(init.groups ?? {})),
    saved: new Map(),
    joined: new Map(),
    presses: [],
    savePosts: 0,
    joinPosts: 0,
    saveMode: 'ok',
    joinMode: 'ok',
    identityHold: new Set(),
  };
}

export const savedBy = (p: FakePhase1, person: string): Set<string> => {
  let s = p.saved.get(person);
  if (!s) p.saved.set(person, (s = new Set()));
  return s;
};

export const joinedBy = (p: FakePhase1, person: string): Map<string, 'member' | 'requested'> => {
  let m = p.joined.get(person);
  if (!m) p.joined.set(person, (m = new Map()));
  return m;
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (n: number) => `$${n.toLocaleString('en-US')}`;
const shell = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${body}${PRESS_SCRIPT}</body></html>`;
const btn = (label: string, text = label) => `<div role="button" tabindex="0" aria-label="${esc(label)}" style="display:inline-block;padding:6px;margin:4px;border:1px solid #888"><span dir="auto">${esc(text)}</span></div>`;

// INJECTED TEST BEHAVIOUR: every press is reported, whatever the control.
const PRESS_SCRIPT = `<script>(function(){
document.addEventListener('click', function (e) {
  var b = e.target && e.target.closest ? e.target.closest('[role="button"],button,input[type="checkbox"]') : null;
  if (!b) return;
  var label = b.getAttribute('aria-label') || (b.textContent || '').trim();
  navigator.sendBeacon('/__fake/phase1/press', JSON.stringify({ control: label, path: location.pathname }));
}, true);
})();</script>`;

const vehiclesPage = (p: FakePhase1, city: string) =>
  shell(
    'Vehicles',
    `<div role="main"><h1><span dir="auto">Vehicles near you</span></h1>${p.vehicles
      .filter((v) => v.city === city)
      .map((v) => `<div class="card"><a href="/marketplace/item/${v.id}/"><span dir="auto">${usd(v.price)}</span><span dir="auto">${esc(v.title)}</span></a></div>`)
      .join('')}</div>`,
  );

const itemPage = (v: FakePhase1Vehicle, saved: boolean) =>
  shell(
    'Item',
    `<div role="main" data-item="${v.id}"><h1><span dir="auto">${esc(v.title)}</span></h1><span dir="auto">${usd(v.price)}</span>` +
      `<div class="actions">${btn('Message')}${v.noSaveControl ? '' : btn(saved ? 'Saved' : 'Save')}${btn('Share')}${btn('Send offer')}</div>` +
      `<div class="seller"><span dir="auto">Seller information</span><a href="/marketplace/profile/${v.sellerId}/"><span dir="auto">Fixture Seller ${v.sellerId.slice(-3)}</span></a>${btn('Follow')}</div>` +
      `<div class="ask"><textarea aria-label="Send seller a message">Hi, is this available?</textarea>${btn('Send')}</div>` +
      `<div class="social">${btn('Like')}${btn('Comment')}</div></div>` +
      `<script>(function(){
  var main = document.querySelector('[role="main"]');
  main.addEventListener('click', function (e) {
    var b = e.target.closest('[role="button"][aria-label="Save"]');
    if (!b) return;
    fetch('/__fake/phase1/save', { method: 'POST', body: main.getAttribute('data-item') }).then(function (r) {
      if (r.status !== 204) return;
      b.setAttribute('aria-label', 'Saved');
      b.querySelector('span').textContent = 'Saved';
    }).catch(function () {});
  });
})();</script>`,
  );

const NOT_AVAILABLE_PAGE = shell('Content not available', `<div role="main"><h2><span dir="auto">This content isn't available right now</span></h2><span dir="auto">The link may be broken or the group may have been removed.</span></div>`);

const QUESTIONS_DIALOG =
  `<div role="dialog" aria-label="Answer membership questions"><span dir="auto">Answer questions</span><span dir="auto">Why do you want to join?</span>` +
  `<textarea aria-label="Your answer"></textarea>${btn('Submit')}${btn('Close', 'X')}</div>`;
const RULES_DIALOG =
  `<div role="dialog" aria-label="Group rules"><span dir="auto">Group rules from the admins</span><span dir="auto">Be kind and courteous.</span>` +
  `<label><input type="checkbox" aria-label="I agree to the group rules"> I agree</label>${btn('Submit')}${btn('Close', 'X')}</div>`;

const groupPage = (key: string, mode: FakeGroupMode, mine: 'member' | 'requested' | undefined) => {
  const control = mine === 'member' || mode === 'member' ? btn('Joined') : mine === 'requested' ? btn('Cancel request') : btn('Join group');
  const notice = mode === 'restricted' ? `<div><span dir="auto">You can't use this feature right now</span></div>` : '';
  return shell(
    'Group',
    `<div role="main" data-group="${esc(key)}" data-mode="${mode}"><h1><span dir="auto">Fixture Group ${esc(key)}</span></h1>${notice}<div class="join">${control}</div>` +
      `<div class="feed"><div class="post"><span dir="auto">Welcome to the fixture group.</span>${btn('Like')}${btn('Comment')}${btn('Share')}${btn('Follow')}${btn('Message')}</div></div></div>` +
      `<script>(function(){
  var main = document.querySelector('[role="main"]');
  var key = main.getAttribute('data-group'), mode = main.getAttribute('data-mode');
  var setControl = function (label) { var b = main.querySelector('.join [role="button"]'); b.setAttribute('aria-label', label); b.querySelector('span').textContent = label; };
  var join = function (answered) {
    return fetch('/__fake/phase1/join', { method: 'POST', body: JSON.stringify({ key: key, answered: answered }) }).then(function (r) { return r.ok ? r.text() : ''; });
  };
  var openDialog = function (html) {
    var holder = document.createElement('div');
    holder.innerHTML = html;
    var d = holder.firstChild;
    document.body.appendChild(d);
    d.addEventListener('click', function (e) {
      var b = e.target.closest('[role="button"]');
      if (!b) return;
      var label = b.getAttribute('aria-label');
      if (label === 'Close') d.remove();
      if (label === 'Submit') join(true).then(function (s) { d.remove(); if (s) setControl(s === 'member' ? 'Joined' : 'Cancel request'); });
    });
  };
  main.addEventListener('click', function (e) {
    var b = e.target.closest('.join [role="button"][aria-label="Join group"]');
    if (!b) return;
    if (mode === 'questions') return openDialog(${JSON.stringify(QUESTIONS_DIALOG)});
    if (mode === 'rules') return openDialog(${JSON.stringify(RULES_DIALOG)});
    join(false).then(function (s) { if (s) setControl(s === 'member' ? 'Joined' : 'Cancel request'); }).catch(function () {});
  });
})();</script>`,
  );
};

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/** Cut after the answer has started (see account-market.ts): Chromium does not resend it. */
function cut(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '64' });
  res.write('x', () => req.socket.destroy());
}

const VEHICLES_RE = /^\/marketplace\/([a-z0-9]{1,60})\/vehicles\/?$/;
const ITEM_RE = /^\/marketplace\/item\/(\d{1,30})\/?$/;
const GROUP_RE = /^\/groups\/([^/]{1,100})\/?$/;

/**
 * Serves one Phase 1 request for a signed-in person. False: not a Phase 1 path (the caller falls through as before).
 * `sellingPage` renders the person's own selling page with their profile link and their own vehicles.
 */
export async function handlePhase1(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  person: { id: string; checkpoint?: boolean },
  p: FakePhase1,
  readBody: (req: IncomingMessage) => Promise<string>,
  sellingPage: (own: readonly FakePhase1Vehicle[], identityHold: boolean) => string,
): Promise<boolean> {
  const isPost = req.method === 'POST';
  if (isPost && path === '/__fake/phase1/press') {
    try {
      const b = JSON.parse(await readBody(req)) as { control?: unknown; path?: unknown };
      p.presses.push({ person: person.id, control: typeof b.control === 'string' ? b.control.slice(0, 80) : '?', path: typeof b.path === 'string' ? b.path.slice(0, 200) : '?' });
    } catch {
      p.presses.push({ person: person.id, control: '?', path: '?' });
    }
    text(res, 204, '');
    return true;
  }
  const phase1Get = !isPost && (VEHICLES_RE.test(path) || ITEM_RE.test(path) || GROUP_RE.test(path) || path === '/marketplace/you/selling' || path === '/marketplace/you/selling/');
  if (phase1Get && person.checkpoint) {
    res.writeHead(302, { location: '/checkpoint/1501092823525282/', 'cache-control': 'no-store' });
    res.end();
    return true;
  }
  if (isPost && path === '/__fake/phase1/save') {
    p.savePosts++;
    const id = (await readBody(req)).trim();
    if (p.saveMode === 'cut') {
      cut(req, res);
      return true;
    }
    if (!p.vehicles.some((v) => v.id === id)) {
      text(res, 400, 'refused');
      return true;
    }
    savedBy(p, person.id).add(id);
    text(res, 204, '');
    return true;
  }
  if (isPost && path === '/__fake/phase1/join') {
    p.joinPosts++;
    let key = '';
    let answered = false;
    try {
      const b = JSON.parse(await readBody(req)) as { key?: unknown; answered?: unknown };
      if (typeof b.key === 'string') key = b.key;
      answered = b.answered === true;
    } catch {
      // refused below
    }
    if (p.joinMode === 'cut') {
      cut(req, res);
      return true;
    }
    const mode = p.groups.get(key);
    const joinable = mode === 'open' || mode === 'approval' || ((mode === 'questions' || mode === 'rules') && answered);
    if (!joinable) {
      text(res, 400, 'refused');
      return true;
    }
    const state = mode === 'open' ? 'member' : 'requested';
    joinedBy(p, person.id).set(key, state);
    text(res, 200, state);
    return true;
  }
  if (isPost) return false;
  if (path === '/marketplace/you/selling' || path === '/marketplace/you/selling/') {
    send(res, 200, sellingPage(p.vehicles.filter((v) => v.sellerId === person.id), p.identityHold.has(person.id)));
    return true;
  }
  const city = VEHICLES_RE.exec(path)?.[1];
  if (city) {
    send(res, 200, vehiclesPage(p, city));
    return true;
  }
  const itemId = ITEM_RE.exec(path)?.[1];
  if (itemId) {
    const v = p.vehicles.find((x) => x.id === itemId);
    if (!v) return false;
    send(res, 200, itemPage(v, savedBy(p, person.id).has(v.id)));
    return true;
  }
  const key = GROUP_RE.exec(path)?.[1];
  if (key !== undefined) {
    const mode = p.groups.get(key);
    if (mode === 'checkpoint') {
      res.writeHead(302, { location: '/checkpoint/1501092823525282/', 'cache-control': 'no-store' });
      res.end();
      return true;
    }
    if (mode === undefined || mode === 'unavailable') {
      send(res, mode === undefined ? 404 : 200, NOT_AVAILABLE_PAGE);
      return true;
    }
    send(res, 200, groupPage(key, mode, joinedBy(p, person.id).get(key)));
    return true;
  }
  return false;
}
