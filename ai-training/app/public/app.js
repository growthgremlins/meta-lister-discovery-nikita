// Dreidas AI Training Dashboard (browser side). Plain DOM, no framework, no innerHTML with data.
const $ = (id) => document.getElementById(id);

const FREE_CONVERSATION_ID = 'free-conversation';

const state = {
  categories: [],
  vehicles: [],
  chatStarters: [],
  provider: null,
  categoryId: null,
  category: null,
  test: null,
  busy: false,
  latestChangeId: 0,
  patterns: [],
  patternsStatus: null,
  findingPatterns: false,
  editing: null, // reply id being rewritten
  reasonFor: null, // reply id whose "what was wrong" box is open
};

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const ICONS = {
  up: 'M7 10v11H3V10h4zm2 11h8.3a2 2 0 002-1.6l1.4-7A2 2 0 0018.7 10H14l.8-4.2A1.6 1.6 0 0013.2 4L9 10v11z',
  down: 'M17 14V3h4v11h-4zm-2-11H6.7a2 2 0 00-2 1.6l-1.4 7A2 2 0 005.3 14H10l-.8 4.2a1.6 1.6 0 001.6 1.8L15 14V3z',
  edit: 'M4 20h4l10.5-10.5a2.1 2.1 0 00-4-4L4 16v4zM13.5 6.5l4 4',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  if (name === 'edit') { p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.8'); p.setAttribute('stroke-linejoin', 'round'); }
  else p.setAttribute('fill', 'currentColor');
  svg.append(p);
  return svg;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const err = new Error(data.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(message, kind = '') {
  const t = $('toast');
  t.textContent = message;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 8000 : 4500);
}

function store(key, value) {
  try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch { return null; }
  return null;
}

function useDraft() {
  return state.category?.draft ? store(`useDraft:${state.categoryId}`) !== 'no' : false;
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

const SOURCE = { starter: 'starter example', dashboard: 'saved in the dashboard', coach: 'saved by the Training Coach' };

// ---------------- loading ----------------

async function loadState() {
  const s = await api('GET', '/api/state');
  state.categories = s.categories;
  state.vehicles = s.vehicles;
  state.chatStarters = s.chatStarters ?? [];
  state.provider = s.provider;
  state.latestChangeId = s.latestChangeId;
  if (!state.categoryId || !state.categories.some((c) => c.id === state.categoryId)) {
    const saved = store('categoryId');
    state.categoryId = state.categories.some((c) => c.id === saved)
      ? saved
      : (state.categories.find((c) => c.id === FREE_CONVERSATION_ID) ?? state.categories[0])?.id;
  }
  renderTop();
}

async function loadPatterns() {
  const { patterns, status } = await api('GET', '/api/patterns');
  state.patterns = patterns;
  state.patternsStatus = status;
  renderPatterns();
}

async function loadCategory({ keepTest = false } = {}) {
  if (!state.categoryId) return;
  const { category } = await api('GET', `/api/categories/${encodeURIComponent(state.categoryId)}`);
  state.category = category;
  if (!keepTest || !state.test || state.test.categoryId !== state.categoryId) {
    const { test } = await api('GET', `/api/categories/${encodeURIComponent(state.categoryId)}/latest-test`);
    state.test = test;
  }
  renderCategory();
  renderMessages();
}

// ---------------- rendering ----------------

function renderTop() {
  const sel = $('category');
  sel.replaceChildren(...state.categories.map((c) => h('option', { value: c.id, selected: c.id === state.categoryId }, c.hasDraft ? `${c.name} (draft)` : c.name)));
  const p = state.provider;
  const pill = $('aiStatus');
  pill.textContent = p?.available ? 'AI ready' : 'AI testing unavailable';
  pill.className = `pill ${p?.available ? 'ok' : 'bad'}`;
  pill.title = p?.available ? `Model: ${p.model}` : p?.reason ?? '';
  const banner = $('unavailable');
  banner.hidden = Boolean(p?.available);
  banner.textContent = p?.available ? '' : `Testing is unavailable: ${p?.reason ?? 'no AI model is connected.'} No replies will be shown until it is fixed.`;
  const vsel = $('vehicle');
  if (!vsel.options.length) vsel.replaceChildren(...state.vehicles.map((v) => h('option', { value: v.id }, `${v.title} · $${v.price.toLocaleString()} · ${v.mileage.toLocaleString()} mi`)));
}

function renderCategory() {
  const c = state.category;
  if (!c) return;
  $('categoryName').textContent = c.name;
  $('categoryGoal').textContent = c.goal || '';
  // draft banner
  const banner = $('draftBanner');
  banner.hidden = !c.draft;
  if (c.draft) {
    const on = useDraft();
    $('draftTitle').textContent = on ? 'Tests are using DRAFT instructions.' : 'A draft exists, but tests are using the permanent instructions.';
    $('draftNote').textContent = `${SOURCE[c.draft.source] ?? c.draft.source}, ${ago(c.draft.createdAt)}${c.draft.note ? ` — ${c.draft.note}` : ''}`;
    $('draftToggle').textContent = on ? 'Test permanent instead' : 'Test the draft';
  }
  // side panel
  $('panelDraft').hidden = !c.draft;
  if (c.draft) {
    $('panelDraftMeta').textContent = `${SOURCE[c.draft.source] ?? c.draft.source}, ${ago(c.draft.createdAt)}${c.draft.note ? ` — ${c.draft.note}` : ''}`;
    $('panelDraftText').textContent = c.draft.text;
  }
  const ta = $('instructions');
  if (!ta.dataset.dirty) {
    ta.value = c.active?.text ?? '';
    ta.dataset.base = String(c.active?.id ?? '');
    $('saveInstructions').disabled = true;
    $('instructionsState').textContent = '';
  }
  $('panelActiveMeta').textContent = c.active ? `Version ${c.active.id}, ${SOURCE[c.active.source] ?? c.active.source}, ${ago(c.active.createdAt)}` : '';
  const k = c.counts;
  $('feedbackCounts').textContent = `${k.corrected} rewrite${k.corrected === 1 ? '' : 's'} and ${k.approved} approved repl${k.approved === 1 ? 'y' : 'ies'} guide new tests, plus ${k.disliked - k.dislikedWithoutReason} disliked repl${k.disliked - k.dislikedWithoutReason === 1 ? 'y' : 'ies'} with a reason.` +
    (k.dislikedWithoutReason ? ` ${k.dislikedWithoutReason} thumbs-down without a reason ${k.dislikedWithoutReason === 1 ? 'is' : 'are'} saved but not used; add a reason or a rewrite so the AI can learn from ${k.dislikedWithoutReason === 1 ? 'it' : 'them'}.` : '');
  $('documents').replaceChildren(
    ...(c.documents.length
      ? c.documents.map((d) => h('li', {}, h('span', {}, d.title, h('span', { class: 'muted small' }, ` · ${d.kind}${d.categoryId ? '' : ' · all categories'}`)), h('button', { type: 'button', class: 'link', onclick: () => removeDocument(d) }, 'Remove')))
      : [h('li', { class: 'muted small' }, 'None yet.')]),
  );
  $('togglePanel').textContent = `Instructions & documents${c.documents.length ? ` (${c.documents.length})` : ''}`;
  if (state.test) $('vehicle').value = state.test.vehicleId;
}

function guidanceLine(reply) {
  const g = reply.guidance || {};
  const bits = [g.usedDraft ? 'draft instructions' : 'permanent instructions'];
  if (g.corrections?.length) bits.push(`${g.corrections.length} rewrite${g.corrections.length === 1 ? '' : 's'} from you`);
  if (g.approved?.length) bits.push(`${g.approved.length} approved repl${g.approved.length === 1 ? 'y' : 'ies'}`);
  if (g.disliked?.length) bits.push(`${g.disliked.length} disliked repl${g.disliked.length === 1 ? 'y' : 'ies'}`);
  if (g.documents?.length) bits.push(`${g.documents.length} document${g.documents.length === 1 ? '' : 's'}`);
  return `Guided by ${bits.join(' · ')}`;
}

function renderMessages() {
  const box = $('messages');
  const t = state.test;
  const nodes = [];
  if (!t || !t.turns.length) {
    const free = state.categoryId === FREE_CONVERSATION_ID;
    nodes.push(h('div', { class: 'empty' },
      h('p', { class: 'empty-title' }, free ? 'Run a whole conversation' : 'Start a test conversation'),
      h('p', { class: 'muted' }, free
        ? 'Talk to the AI the way a buyer would, start to finish. Nothing steers it into one category, so this is where you see how the training is doing overall.'
        : 'Type a message the way a buyer would on Marketplace. The AI answers as the salesperson using this category\'s instructions and your saved feedback.'),
      state.chatStarters.length ? h('p', { class: 'muted small' }, 'Or open with one of these:') : null,
      state.chatStarters.length
        ? h('div', { class: 'starters' }, ...state.chatStarters.map((text) => h('button', {
            type: 'button',
            class: 'starter',
            disabled: !state.provider?.available,
            onclick: () => useStarter(text),
          }, text)))
        : null));
  }
  for (const [i, turn] of (t?.turns ?? []).entries()) {
    const isLast = i === t.turns.length - 1;
    nodes.push(h('div', { class: 'msg buyer' }, h('div', { class: 'who' }, 'Buyer (you)'), h('div', { class: 'bubble' }, turn.buyerText)));
    const replies = turn.replies;
    const current = replies[replies.length - 1];
    if (current) nodes.push(renderReply(current, true));
    else if (!(state.busy && isLast)) nodes.push(h('div', { class: 'msg ai' }, h('div', { class: 'bubble error-bubble' }, 'No reply yet. The AI could not answer this message. Press Test Again to retry.')));
    if (replies.length > 1) {
      nodes.push(h('details', { class: 'earlier' },
        h('summary', {}, `Earlier answers to this message (${replies.length - 1})`),
        ...replies.slice(0, -1).reverse().map((r) => renderReply(r, false))));
    }
  }
  if (state.busy) nodes.push(h('div', { class: 'msg ai' }, h('div', { class: 'who' }, 'AI salesperson'), h('div', { class: 'bubble typing', 'aria-label': 'The AI is writing' }, h('span'), h('span'), h('span'))));
  box.replaceChildren(...nodes);
  box.scrollTop = box.scrollHeight;
  const hasTurns = Boolean(t?.turns.length);
  $('testAgain').disabled = state.busy || !hasTurns || !state.provider?.available;
  $('send').disabled = state.busy || !state.provider?.available;
  $('input').disabled = !state.provider?.available;
  $('vehicle').disabled = hasTurns;
  for (const id of ['category', 'newTest', 'newCategory']) $(id).disabled = state.busy;
  $('vehicleCard').title = hasTurns ? 'Press New Test to change the vehicle' : '';
}

function renderReply(reply, interactive) {
  const fb = reply.feedback;
  const rewritten = fb?.correctedText;
  const wrap = h('div', { class: `msg ai${interactive ? '' : ' old'}` });
  wrap.append(h('div', { class: 'who' }, interactive ? 'AI salesperson' : `Answer ${reply.attempt} · ${ago(reply.createdAt)}`));
  if (state.editing === reply.id && interactive) {
    const ta = h('textarea', { class: 'edit-box', rows: 4, 'aria-label': 'Your rewrite' });
    ta.value = rewritten ?? reply.text;
    wrap.append(ta, h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn small', onclick: () => saveRewrite(reply, ta.value) }, 'Save my rewrite'),
      h('button', { type: 'button', class: 'btn small ghost', onclick: () => { state.editing = null; renderMessages(); } }, 'Cancel'),
      h('span', { class: 'muted small' }, 'Write it exactly the way you would have answered. New tests learn from it.')));
    setTimeout(() => ta.focus(), 0);
    return wrap;
  }
  wrap.append(h('div', { class: `bubble${rewritten ? ' replaced' : ''}` }, reply.text));
  if (rewritten) wrap.append(h('div', { class: 'who rewrite-label' }, 'Your rewrite'), h('div', { class: 'bubble rewrite' }, rewritten));
  if (fb?.reason) wrap.append(h('div', { class: 'reason' }, `Why: ${fb.reason}`));
  if (interactive) {
    const rating = fb?.rating ?? null;
    wrap.append(h('div', { class: 'actions' },
      h('button', { type: 'button', class: `act${rating === 'up' ? ' on up' : ''}`, 'aria-pressed': rating === 'up' ? 'true' : 'false', title: 'Good reply: save it as an approved example', onclick: () => rate(reply, rating === 'up' ? null : 'up') }, icon('up'), h('span', {}, 'Good')),
      h('button', { type: 'button', class: `act${rating === 'down' ? ' on down' : ''}`, 'aria-pressed': rating === 'down' ? 'true' : 'false', title: 'Not good: tell the AI what was wrong', onclick: () => rate(reply, rating === 'down' ? null : 'down') }, icon('down'), h('span', {}, 'Not good')),
      h('button', { type: 'button', class: 'act', title: 'Rewrite this reply the way you would answer', onclick: () => { state.editing = reply.id; renderMessages(); } }, icon('edit'), h('span', {}, rewritten ? 'Edit rewrite' : 'Edit Response')),
      h('span', { class: 'guided muted small', title: `Model: ${reply.model}` }, guidanceLine(reply))));
    if (state.reasonFor === reply.id) {
      const ta = h('textarea', { class: 'reason-box', rows: 2, placeholder: 'What was wrong? (optional) e.g. "Too pushy" or "Should have asked about their trade-in"', 'aria-label': 'What was wrong' });
      ta.value = fb?.reason ?? '';
      wrap.append(ta, h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn small', onclick: () => saveReason(reply, ta.value) }, 'Save reason'),
        h('button', { type: 'button', class: 'btn small ghost', onclick: () => { state.reasonFor = null; renderMessages(); } }, 'Skip'),
        h('button', { type: 'button', class: 'link small', onclick: () => { state.reasonFor = null; state.editing = reply.id; renderMessages(); } }, 'Or rewrite the reply')));
      setTimeout(() => ta.focus(), 0);
    }
  } else if (fb) {
    wrap.append(h('div', { class: 'muted small' }, fb.correctedText ? 'You rewrote this answer.' : fb.rating === 'up' ? 'You approved this answer.' : fb.rating === 'down' ? 'You marked this answer as not good.' : ''));
  }
  return wrap;
}

// ---------------- actions ----------------

async function refreshTest() {
  if (!state.test) return;
  const { test } = await api('GET', `/api/tests/${state.test.id}`);
  state.test = test;
  renderMessages();
}

async function ensureTest() {
  if (state.test && state.test.categoryId === state.categoryId) return state.test;
  const { test } = await api('POST', '/api/tests', { categoryId: state.categoryId, vehicleId: $('vehicle').value });
  state.test = test;
  return test;
}

// Returns 'ok', 'saved' (the buyer message was stored but no reply came) or 'failed' (nothing stored).
async function talk(path, body) {
  state.busy = true;
  renderMessages();
  let outcome = 'ok';
  try {
    const data = await api('POST', path, { ...body, useDraft: useDraft() });
    state.test = data.test;
  } catch (err) {
    toast(err.message, 'error');
    if (err.data?.test) {
      state.test = err.data.test;
      outcome = 'saved';
    } else {
      outcome = 'failed';
      await refreshTest().catch(() => {}); // drop the message shown before the server answered
    }
    if (err.status === 503) await loadState().catch(() => {});
  } finally {
    state.busy = false;
    renderMessages();
  }
  return outcome;
}

async function send(e) {
  e?.preventDefault();
  const input = $('input');
  const text = input.value.trim();
  if (!text || state.busy) return;
  const test = await ensureTest().catch((err) => { toast(err.message, 'error'); return null; });
  if (!test) return;
  input.value = '';
  autoGrow();
  // show the buyer message straight away
  state.test.turns.push({ id: -1, seq: 0, buyerText: text, replies: [] });
  if ((await talk(`/api/tests/${test.id}/messages`, { text })) === 'failed' && !input.value) {
    input.value = text; // nothing was saved: give the message back
    autoGrow();
  }
}

async function testAgain() {
  if (!state.test?.turns.length || state.busy) return;
  state.editing = null;
  state.reasonFor = null;
  await talk(`/api/tests/${state.test.id}/retry`, {});
}

async function rate(reply, rating) {
  try {
    await api('POST', `/api/replies/${reply.id}/feedback`, { rating });
    state.reasonFor = rating === 'down' ? reply.id : null;
    if (rating === 'up') toast('Saved as an approved example. New tests in this category will learn from it.');
    await refreshTest();
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

async function saveReason(reply, reason) {
  try {
    await api('POST', `/api/replies/${reply.id}/feedback`, { reason });
    state.reasonFor = null;
    toast(reason.trim() ? 'Saved. New tests will avoid that problem.' : 'Saved without a reason. Add a reason or a rewrite so the AI can learn from it.');
    await refreshTest();
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

async function saveRewrite(reply, text) {
  if (!text.trim()) return toast('The rewrite is empty.', 'error');
  try {
    await api('POST', `/api/replies/${reply.id}/feedback`, { correctedText: text });
    state.editing = null;
    toast('Rewrite saved. Press Test Again to see the AI answer with it.');
    await refreshTest();
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

async function newTest() {
  if (state.busy) return;
  try {
    const { test } = await api('POST', '/api/tests', { categoryId: state.categoryId, vehicleId: $('vehicle').value });
    state.test = test;
    state.editing = null;
    state.reasonFor = null;
    renderMessages();
    $('input').focus();
  } catch (err) { toast(err.message, 'error'); }
}

async function switchCategory() {
  if (state.busy) return;
  state.categoryId = $('category').value;
  store('categoryId', state.categoryId);
  $('instructions').dataset.dirty = '';
  state.editing = null;
  state.reasonFor = null;
  await loadCategory().catch((err) => toast(err.message, 'error'));
}

async function saveInstructions() {
  try {
    const base = $('instructions').dataset.base;
    await api('PUT', `/api/categories/${encodeURIComponent(state.categoryId)}/instructions`, { text: $('instructions').value, baseVersionId: base ? Number(base) : null });
    $('instructions').dataset.dirty = '';
    toast('Instructions saved. Press Test Again to try them.');
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

async function draftAction(kind) {
  try {
    if (kind === 'toggle') {
      store(`useDraft:${state.categoryId}`, useDraft() ? 'no' : 'yes');
      renderCategory();
      toast(useDraft() ? 'Tests now use the draft.' : 'Tests now use the permanent instructions.');
      return;
    }
    await api('POST', `/api/categories/${encodeURIComponent(state.categoryId)}/draft/${kind}`, {});
    toast(kind === 'keep' ? 'The draft is now the permanent instructions.' : 'Draft discarded. Tests use the permanent instructions.');
    await loadState();
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

async function uploadFile(file) {
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) return toast('That file is larger than 10 MB.', 'error');
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  try {
    const r = await api('POST', `/api/categories/${encodeURIComponent(state.categoryId)}/documents`, { fileName: file.name, contentBase64: btoa(bin) });
    toast(`Added "${file.name}" (${r.chars.toLocaleString()} characters) as reference material for ${state.category.name}.`);
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

async function removeDocument(d) {
  try {
    await api('POST', `/api/documents/${d.id}/remove`, {});
    toast(`Removed "${d.title}".`);
    await loadCategory({ keepTest: true });
  } catch (err) { toast(err.message, 'error'); }
}

function renderPatterns() {
  const list = state.patterns;
  const status = state.patternsStatus;
  const banner = $('patternsBanner');
  // The banner is the "it comes to you" half: Trainer D should not have to think to ask.
  const show = list.length > 0;
  banner.hidden = !show;
  if (show) {
    $('patternsTitle').textContent = list.length === 1
      ? 'I noticed something in your rewrites.'
      : `I noticed ${list.length} things in your rewrites.`;
    $('patternsSub').textContent = 'Each one can become a rule you test.';
  }

  const intro = $('patternsIntro');
  if (list.length) intro.textContent = 'Habits I keep seeing in the replies you rewrite. Adding one loads it as a draft, so nothing changes until you press Keep.';
  else if (status?.worthLooking) intro.textContent = `You've rewritten ${status.corrections} replies since I last looked. Want me to see what keeps coming up?`;
  else if ((status?.corrections ?? 0) < 2) intro.textContent = 'Rewrite a few replies first. Once there are a couple, I can tell you what keeps coming up and turn it into a rule.';
  else intro.textContent = 'Nothing new since I last looked. Keep rewriting and I will check again.';

  const btn = $('findPatterns');
  btn.textContent = state.findingPatterns ? 'Looking…' : list.length ? 'Look again' : 'Look for patterns';
  btn.disabled = state.findingPatterns || !state.provider?.available || (status?.corrections ?? 0) < 2;

  $('patternsList').replaceChildren(...list.map((p) => {
    const pickers = p.categoryId
      ? null
      : h('select', { 'aria-label': 'Category to add this rule to' },
          ...state.categories.map((c) => h('option', { value: c.id, selected: c.id === state.categoryId }, c.name)));
    const where = p.categoryId
      ? (state.categories.find((c) => c.id === p.categoryId)?.name ?? p.categoryId)
      : null;
    return h('li', { class: 'pattern' },
      h('p', { class: 'pattern-summary' }, p.summary),
      h('p', { class: 'pattern-rule' }, p.suggestedRule),
      h('p', { class: 'muted small' }, where ? `For ${where} · from ${p.evidence.length} of your rewrites` : `From ${p.evidence.length} of your rewrites`),
      h('div', { class: 'pattern-actions' },
        pickers,
        h('button', { type: 'button', class: 'btn small', onclick: () => applyPattern(p, pickers) }, 'Add as a draft'),
        h('button', { type: 'button', class: 'link small', onclick: () => dismissPattern(p) }, 'Not a pattern')));
  }));
}

async function findPatterns() {
  state.findingPatterns = true;
  renderPatterns();
  try {
    const { patterns, status } = await api('POST', '/api/patterns/find', {});
    state.patterns = patterns;
    state.patternsStatus = status;
    toast(patterns.length ? `Found ${patterns.length === 1 ? 'one habit' : `${patterns.length} habits`} in your rewrites.` : 'Nothing repeats clearly yet. Keep rewriting and I will look again.');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.findingPatterns = false;
    renderPatterns();
  }
}

async function applyPattern(pattern, picker) {
  try {
    const categoryId = pattern.categoryId ?? picker?.value;
    await api('POST', `/api/patterns/${pattern.id}/draft`, categoryId ? { categoryId } : {});
    await loadState();
    await loadCategory({ keepTest: true });
    await loadPatterns();
    setPanel(true);
    toast('Added as a draft. Press Test Again to see the difference, then Keep as permanent if you like it.');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function dismissPattern(pattern) {
  try {
    const { patterns, status } = await api('POST', `/api/patterns/${pattern.id}/dismiss`, {});
    state.patterns = patterns;
    state.patternsStatus = status;
    renderPatterns();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function setPanel(open) {
  $('panel').hidden = !open;
  $('layout').classList.toggle('with-panel', open);
  $('togglePanel').setAttribute('aria-expanded', String(open));
  store('panelOpen', open ? 'yes' : 'no');
}

/** Puts a canned opener in the message box, like tapping one on Marketplace. It is not sent:
 *  Trainer D often tweaks it first, and a stray click should never cost a model call. */
function useStarter(text) {
  const input = $('input');
  input.value = text;
  autoGrow();
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

function autoGrow() {
  const ta = $('input');
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
}

// Picks up changes the Training Coach (or another window) saved.
async function poll() {
  try {
    const { latestChangeId, changes } = await api('GET', `/api/changes?since=${state.latestChangeId}`);
    if (latestChangeId !== state.latestChangeId) {
      state.latestChangeId = latestChangeId;
      const fromCoach = changes.filter((c) => c.actor === 'coach');
      if (fromCoach.length) toast(`Training Coach: ${fromCoach[0].summary}`);
      await loadState();
      if (!state.busy && state.editing === null) await loadCategory({ keepTest: true });
    }
  } catch { /* the next poll retries */ }
}

// ---------------- wiring ----------------

$('composer').addEventListener('submit', send);
$('input').addEventListener('input', autoGrow);
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
$('testAgain').addEventListener('click', testAgain);
$('newTest').addEventListener('click', newTest);
$('category').addEventListener('change', switchCategory);
$('vehicle').addEventListener('change', () => { if (state.test && !state.test.turns.length) newTest(); });
$('togglePanel').addEventListener('click', () => setPanel($('panel').hidden));
$('findPatterns').addEventListener('click', findPatterns);
$('patternsShow').addEventListener('click', () => { setPanel(true); $('patternsBlock').scrollIntoView({ block: 'nearest' }); });
$('closePanel').addEventListener('click', () => setPanel(false));
$('instructions').addEventListener('input', () => { $('instructions').dataset.dirty = '1'; $('saveInstructions').disabled = false; $('instructionsState').textContent = 'Not saved yet'; });
$('saveInstructions').addEventListener('click', saveInstructions);
$('draftToggle').addEventListener('click', () => draftAction('toggle'));
$('draftKeep').addEventListener('click', () => draftAction('keep'));
$('draftDiscard').addEventListener('click', () => draftAction('discard'));
for (const id of ['attach', 'addDocument']) $(id).addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (e) => { uploadFile(e.target.files[0]); e.target.value = ''; });
$('newCategory').addEventListener('click', () => { $('categoryError').hidden = true; $('newCategoryName').value = ''; $('newCategoryGoal').value = ''; $('categoryDialog').showModal(); });
$('cancelCategory').addEventListener('click', () => $('categoryDialog').close());
$('categoryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { category } = await api('POST', '/api/categories', { name: $('newCategoryName').value, goal: $('newCategoryGoal').value });
    $('categoryDialog').close();
    state.categoryId = category.id;
    store('categoryId', category.id);
    await loadState();
    await loadCategory();
    toast(`Created "${category.name}". Start a test, or open Instructions to refine it.`);
  } catch (err) {
    $('categoryError').textContent = err.message;
    $('categoryError').hidden = false;
  }
});

(async () => {
  try {
    await loadState();
    setPanel(store('panelOpen') ? store('panelOpen') === 'yes' : window.innerWidth >= 1100);
    await loadCategory();
    await loadPatterns();
  } catch (err) {
    toast(err.message, 'error');
    $('messages').replaceChildren(h('div', { class: 'empty' }, h('p', { class: 'empty-title' }, 'The training data could not be loaded'), h('p', { class: 'muted' }, err.message)));
  }
  setInterval(poll, 4000);
})();
