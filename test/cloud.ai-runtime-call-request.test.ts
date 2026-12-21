// #408 item 12: a buyer who asks to be called is put on the Leads page's "Needs action" list, so a person calls. The
// assistant keeps answering. Fake GHL, fake model, PGlite; no live account.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft } from '../src/cloud/assistant/config/index.js';
import { createModelAdapter } from '../src/cloud/assistant/runtime/adapters.js';
import { asksForCall, markCalled } from '../src/cloud/assistant/runtime/call-request.js';
import { draftConversationReply, type ConversationRuntime } from '../src/cloud/assistant/runtime/conversation.js';
import { listNeedsAction } from '../src/cloud/ghl/after-booking.js';
import { openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';
import { startFakeModel, type FakeModel } from './tools/fake-model.js';

const PASS_ON = 'Thanks! I will pass your number to our team.';
type Lead = Awaited<ReturnType<CrmHarness['lead']>>;

describe('#408 item 12: a buyer who asks for a call is on the needs-action list', () => {
  let h: CrmHarness;
  let fake: FakeModel;
  let runtime: ConversationRuntime;
  let clock = Date.now();
  const at = () => new Date((clock += 1000)).toISOString();

  beforeAll(async () => {
    h = await openCrmHarness();
    fake = await startFakeModel();
    const credentialDir = join(process.env['TEMP'] ?? tmpdir(), `call408-cred-${process.pid}-${Date.now()}`);
    mkdirSync(credentialDir, { recursive: true });
    writeFileSync(join(credentialDir, 'model.key'), 'sk-fake-408\n');
    runtime = { adapter: createModelAdapter({ api: 'anthropic', baseUrl: fake.baseUrl, credentialDir, allowLoopbackHttp: true }), runner: h.runner() };
    const g = await createConfigDraft(h.t.cloud, h.t.admin, {
      dealershipId: null,
      content: { instructions: 'Be short.', settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' }, exampleSets: [], replays: [] },
    });
    await activateConfigVersion(h.t.cloud, h.t.admin, g.version_id, { reviewNote: '#408 item 12 test configuration.' });
  });
  afterAll(async () => {
    await fake?.close();
    await h?.close();
  });

  /** The buyer writes `texts`, then the assistant answers `reply`, which is stored as sent. */
  const turn = async (lead: Lead, texts: string[], reply: string, opts: { review?: boolean } = {}) => {
    for (const t of texts) await h.message(lead, 'IN', t, at());
    fake.answerJson({ intent: 'general', confidence: 0.9, reply });
    const r = await draftConversationReply(h.t.cloud, runtime, { tenantId: lead.tenantId, dealershipId: lead.dealershipId, accountId: lead.accountId, externalThreadId: lead.threadId }, opts);
    if (r.kind === 'draft') await h.message(lead, 'OUT', reply, at());
    return r;
  };
  const calls = async (lead: Lead) =>
    (await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: lead.dealershipId })).filter((i) => i.leadId === lead.leadId && (i.reason as string) === 'CALL_REQUESTED');
  const newLead = async () => h.lead(await h.dealer());

  it('a buyer who asks for a call and gives a number: one item, and the assistant still answers', async () => {
    const lead = await newLead();
    expect(await turn(lead, ['Can someone call me? 972-555-0143'], PASS_ON)).toMatchObject({ kind: 'draft', text: PASS_ON });
    const items = await calls(lead);
    expect(items).toHaveLength(1);
    expect(items[0]!.words).toMatch(/^The buyer asked for a call about the \d{4} .+\. The number is in the chat\./);
    expect(items[0]!.buyer).not.toBe('');
    // The number itself is in neither the item nor the audit log.
    const log = await h.db.query('SELECT data FROM audit_events WHERE target = $1', [lead.leadId]);
    expect(JSON.stringify([items, log])).not.toMatch(/555.?0143/);
    const row = await h.db.one<{ status: string }>('SELECT status FROM leads WHERE lead_id = $1', [lead.leadId]);
    expect(row?.status).not.toBe('NEEDS_REVIEW');
  });

  it('a call asked for before the number: staff are told at once, and the same item says when the number is in', async () => {
    const lead = await newLead();
    await turn(lead, ['Please give me a call'], 'Sure. What is the best number to reach you?');
    expect((await calls(lead)).map((i) => i.words)).toEqual([expect.stringContaining('There is no number in the chat yet')]);
    await turn(lead, ['972-555-0143'], PASS_ON);
    expect((await calls(lead)).map((i) => i.words)).toEqual([expect.stringContaining('The number is in the chat')]);
  });

  it('the request and the number in two messages read together: one item', async () => {
    const lead = await newLead();
    await turn(lead, ['Can you call me?', '972-555-0143'], PASS_ON);
    expect(await calls(lead)).toHaveLength(1);
  });

  it('a repeated request in the same chat: still one item, one record', async () => {
    const lead = await newLead();
    await turn(lead, ['Call me at 972-555-0143'], PASS_ON);
    await turn(lead, ['Can you call me today?'], PASS_ON);
    expect(await calls(lead)).toHaveLength(1);
    expect(await h.db.query("SELECT 1 FROM audit_events WHERE target = $1 AND action = 'ASSISTANT_CALL_REQUESTED'", [lead.leadId])).toHaveLength(1);
  });

  it('in Spanish', async () => {
    const lead = await newLead();
    await turn(lead, ['¿Me pueden llamar? 972-555-0143'], 'Gracias. Le paso su número a nuestro equipo.');
    expect(await calls(lead)).toHaveLength(1);
  });

  it('a reply waiting for approval (REVIEW) is listed too', async () => {
    const lead = await newLead();
    await turn(lead, ['Can someone call me? 972-555-0143'], PASS_ON, { review: true });
    expect(await calls(lead)).toHaveLength(1);
  });

  it('the model fails on that message: staff still see the request', async () => {
    const lead = await newLead();
    await h.message(lead, 'IN', 'Can someone call me?', at());
    fake.answerJson({ reply: 42 });
    await draftConversationReply(h.t.cloud, runtime, { tenantId: lead.tenantId, dealershipId: lead.dealershipId, accountId: lead.accountId, externalThreadId: lead.threadId });
    expect(await calls(lead)).toHaveLength(1);
  });

  it('a number sent to book a visit, and our own "What is the best number to reach you?", are no call request', async () => {
    const lead = await newLead();
    await turn(lead, ['Is it still available?'], 'Yes, it is still available. What is the best number to reach you?');
    await turn(lead, ['Mike Reyes 972-555-0143'], 'Thank you, Mike.');
    expect(await calls(lead)).toEqual([]);
  });

  it('Mark as called takes it off the list; drafting the same message again does not bring it back, a new request does', async () => {
    const lead = await newLead();
    await turn(lead, ['Can someone call me? 972-555-0143'], PASS_ON, { review: true });
    expect((await calls(lead))[0]!.actions).toEqual(['mark_called']);
    await markCalled(h.t.cloud, h.t.admin, lead.leadId);
    expect(await calls(lead)).toEqual([]);
    await h.db.query("DELETE FROM messages WHERE external_thread_id = $1 AND direction = 'OUT'", [lead.threadId]);
    await turn(lead, [], PASS_ON, { review: true });
    expect(await calls(lead)).toEqual([]);
    await turn(lead, ['Please call me again tomorrow', 'call me back'], PASS_ON, { review: true });
    expect(await calls(lead)).toHaveLength(1);
  });

  it('staff of another tenant can neither see the request nor mark it as called', async () => {
    const lead = await newLead();
    await turn(lead, ['Call me please'], PASS_ON);
    const other = { ...h.t.admin, role: 'operator' as const, tenantId: 'ten_other' };
    expect((await listNeedsAction(h.t.cloud, other)).filter((i) => i.leadId === lead.leadId)).toEqual([]);
    await expect(markCalled(h.t.cloud, other, lead.leadId)).rejects.toMatchObject({ status: 404 });
    expect(await calls(lead)).toHaveLength(1);
  });
});

describe('#408 item 12: what asks for a call', () => {
  it.each([
    'Can you call me?', 'call me', 'Call me at 972-555-0143', 'Please have someone call me ASAP', 'Give me a call', 'can i get a call back',
    'My number is 972-555-0143 call anytime', 'Can someone call?', 'call 972-555-0143', 'Call or text me', 'Can we talk over the phone?',
    "I don't text, call me", "I'm not home now so call me later", "Can't you call me?", "I'd like a phone call", 'Call me, Mike 972-555-0143',
    'Llámame al 972-555-0143', 'llamame por favor', '¿Me puedes llamar?', 'Pueden llamarme hoy?', 'Quiero que me llamen',
    // Found in the review of PR #553.
    'Can they call me?', 'Would you mind calling me?', 'Would you mind giving me a call?', 'Can you call?', 'Just call', '972-555-0143 call',
    'Call my cell', 'call my cell phone 972-555-0143', 'Me llaman por favor', 'Me llaman al 972-555-0143', 'Márcame al 972-555-0143',
  ])('%s', (text) => expect(asksForCall(text)).toBe(true));

  it.each([
    'What is the best number to reach you?', 'Mike Reyes 972-555-0143', 'You can reach me at 972-555-0143', 'Thursday at 1 works. 972-555-0143',
    "Please don't call me", 'Do not call me', "I'd rather you not call me", 'No calls please', 'Call me Mike', 'They call me Mike', 'Nobody did call me',
    "I'll call you tomorrow", 'Can I call you?', 'I have a call at 3', 'Text me at 972-555-0143', 'Me llamo Juan 972-555-0143', 'No me llamen', 'Is it still available?',
    // Found in the review of PR #553.
    "I'll call my cell provider", 'Gotta call my phone company', "I'll call 972-555-0143 tomorrow", 'Can I call 972-555-0143?', 'Should I just call?',
    "Don't call me", "I'll give you a call", 'What number can I call?', 'You called me yesterday', 'Stop calling me', 'I missed your call',
    'I need to call my bank first', 'Text me, do not call', 'No me llames', 'Me llamo Juan', 'Me llaman Pepe', '¿Por qué me llaman?',
    // They also answer "What is the best number to reach you?" while a visit is booked, so they are no call request.
    'Reach me at 972-555-0143', 'Hit me up at 972-555-0143',
  ])('not: %s', (text) => expect(asksForCall(text)).toBe(false));
});
