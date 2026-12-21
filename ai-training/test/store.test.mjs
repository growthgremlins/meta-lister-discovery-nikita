// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TrainingStore, TrainingError } from '../app/lib/store.mjs';
import { tempHome } from './helpers.mjs';

const open = (home) => new TrainingStore(path.join(home, 'training.db'));

test('a new training home has Free conversation first, then the seven starter categories', () => {
  const s = open(tempHome());
  assert.deepEqual(s.listCategories().map((c) => c.name), [
    'Free conversation',
    'Vehicle Availability', 'Price Objections', 'Financing Questions', 'Trade-In Questions', 'Vehicle Details', 'Appointment Requests', 'General Buyer Questions',
  ]);
  assert.match(s.getCategory('price-objections').active?.note ?? '', /not final sales policy/);
  s.close();
});

test('Free conversation is added to a training home that already has categories', () => {
  // Trainer D's Mac was set up before this existed. Opening the store must add it without re-seeding
  // the starters over the categories he already has. `seed: false` stands in for that older build.
  const home = tempHome('existing-home');
  const older = new TrainingStore(path.join(home, 'training.db'), { seed: false });
  older.createCategory({ name: 'Competitor Comparisons', goal: 'Stay positive.' }, 'dashboard');
  assert.equal(older.listCategories().some((c) => c.id === 'free-conversation'), false);
  older.close();

  const now = open(home);
  const ids = now.listCategories().map((c) => c.id);
  assert.equal(ids[0], 'free-conversation', 'it is there, and first in the picker');
  assert.deepEqual(ids, ['free-conversation', 'competitor-comparisons'], 'and the starters are not seeded over his own categories');
  now.close();
});

test('changing Price Objections leaves Financing Questions untouched', () => {
  const s = open(tempHome());
  const before = s.getCategory('financing-questions');
  s.setDraftInstructions('price-objections', { text: 'Draft price rules', note: 'try' }, 'coach');
  s.setActiveInstructions('price-objections', { text: 'New permanent price rules', note: 'approved' }, 'dashboard');
  const after = s.getCategory('financing-questions');
  assert.deepEqual(after.active, before.active);
  assert.equal(after.draft, null);
  const price = s.getCategory('price-objections');
  assert.equal(price.active?.text, 'New permanent price rules');
  assert.equal(price.draft?.text, 'Draft price rules');
  s.close();
});

test('drafts: keep promotes, discard drops, history keeps every version', () => {
  const s = open(tempHome());
  const first = s.getCategory('price-objections').active;
  s.setDraftInstructions('price-objections', { text: 'Draft A' }, 'coach');
  s.setDraftInstructions('price-objections', { text: 'Draft B' }, 'coach');
  s.promoteDraft('price-objections', 'coach');
  let c = s.getCategory('price-objections');
  assert.equal(c.active?.text, 'Draft B');
  assert.equal(c.draft, null);
  s.setDraftInstructions('price-objections', { text: 'Draft C' }, 'coach');
  s.discardDraft('price-objections', 'dashboard');
  c = s.getCategory('price-objections');
  assert.equal(c.active?.text, 'Draft B');
  const states = s.instructionHistory('price-objections').map((v) => [v.text, v.state]);
  assert.deepEqual(states, [[first?.text, 'earlier'], ['Draft A', 'discarded draft'], ['Draft B', 'permanent'], ['Draft C', 'discarded draft']]);
  assert.throws(() => s.promoteDraft('price-objections', 'coach'), (e) => e instanceof TrainingError && e.code === 'no_draft');
  s.close();
});

test('category names are checked: empty, duplicate, too long', () => {
  const s = open(tempHome());
  assert.throws(() => s.createCategory({ name: '  ' }, 'dashboard'), /can't be empty/);
  assert.throws(() => s.createCategory({ name: 'price objections' }, 'dashboard'), (e) => e instanceof TrainingError && e.status === 409);
  assert.throws(() => s.createCategory({ name: 'x'.repeat(61) }, 'dashboard'), /too long/);
  const id = s.createCategory({ name: 'Competitor Comparisons', goal: 'Stay positive when buyers compare dealers.' }, 'coach');
  assert.equal(id, 'competitor-comparisons');
  assert.match(s.getCategory(id).active?.text ?? '', /Stay positive/);
  assert.equal(s.resolveCategory('competitor'), id);
  assert.throws(() => s.resolveCategory('questions'), (e) => e instanceof TrainingError && e.code === 'ambiguous_category');
  s.close();
});

test('feedback saves the buyer message, context, original, rewrite, reason and time', () => {
  const s = open(tempHome());
  const testId = s.createTest('price-objections', 'tundra-2021');
  const t1 = s.addTurn(testId, 'Hi, is the Tundra still there?');
  s.addReply(t1, { text: 'Yes it is!', provider: 'p', model: 'm', instructionsVersionId: null, usedDraft: false, guidance: {} });
  const t2 = s.addTurn(testId, "What's your lowest price?");
  const replyId = s.addReply(t2, { text: 'It is $41,990.', provider: 'p', model: 'm', instructionsVersionId: null, usedDraft: false, guidance: {} });
  s.saveFeedback(replyId, { rating: 'down' }, 'dashboard');
  s.saveFeedback(replyId, { reason: 'Too blunt' }, 'dashboard');
  s.saveFeedback(replyId, { correctedText: 'Great question! It is listed at $41,990 ...' }, 'dashboard');
  const [f] = s.listFeedback('price-objections');
  assert.equal(f.rating, 'down');
  assert.equal(f.reason, 'Too blunt');
  assert.equal(f.buyerText, "What's your lowest price?");
  assert.equal(f.originalText, 'It is $41,990.');
  assert.equal(f.correctedText, 'Great question! It is listed at $41,990 ...');
  assert.deepEqual(f.context, [{ role: 'buyer', text: 'Hi, is the Tundra still there?' }, { role: 'salesperson', text: 'Yes it is!' }]);
  assert.ok(Date.parse(f.createdAt) > 0);
  // the conversation now carries Trainer D's rewrite for that turn
  const conv = TrainingStore.conversation(s.getTest(testId));
  assert.equal(conv.at(-1)?.text, 'Great question! It is listed at $41,990 ...');
  assert.throws(() => s.saveFeedback(replyId, { rating: /** @type {any} */ ('meh') }, 'dashboard'), /thumbs up or thumbs down/);
  s.close();
});

test('training data survives closing and reopening', () => {
  const home = tempHome();
  let s = open(home);
  s.setDraftInstructions('price-objections', { text: 'Persisted draft' }, 'coach');
  const testId = s.createTest('price-objections', 'tundra-2021');
  s.addTurn(testId, 'Lowest price?');
  s.close();
  s = open(home);
  assert.equal(s.getCategory('price-objections').draft?.text, 'Persisted draft');
  assert.equal(s.getTest(testId).turns[0].buyerText, 'Lowest price?');
  assert.equal(s.listCategories().length, 8, 'reopening does not seed again');
  s.close();
});

test('a damaged data file gives a plain-English error and is not overwritten', () => {
  const home = tempHome();
  const file = path.join(home, 'training.db');
  fs.writeFileSync(file, 'this is not a database'.repeat(100));
  assert.throws(() => new TrainingStore(file), (e) => e instanceof TrainingError && e.code === 'storage_unavailable' && /could not be opened/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8').slice(0, 22), 'this is not a database');
});

test('a failed save rolls back completely', () => {
  const s = open(tempHome());
  const before = s.latestChangeId();
  assert.throws(() => s.tx(() => {
    s.db.prepare("INSERT INTO changes (at, actor, action, category_id, summary) VALUES ('x', 'coach', 'a', NULL, 'half-done')").run();
    throw new Error('disk full');
  }), (e) => e instanceof TrainingError && e.code === 'storage_failed' && /nothing was changed/.test(e.message));
  assert.equal(s.latestChangeId(), before);
  s.close();
});

test('switching a thumbs-down to thumbs-up drops the old reason', () => {
  const s = open(tempHome());
  const testId = s.createTest('price-objections', 'tundra-2021');
  const turnId = s.addTurn(testId, 'Lowest price?');
  const replyId = s.addReply(turnId, { text: 'It is $41,990.', provider: 'p', model: 'm', instructionsVersionId: null, usedDraft: false, guidance: {} });
  s.saveFeedback(replyId, { rating: 'down', reason: 'Too pushy' }, 'dashboard');
  s.saveFeedback(replyId, { rating: 'up' }, 'dashboard');
  const [f] = s.listFeedback('price-objections');
  assert.equal(f.rating, 'up');
  assert.equal(f.reason, '');
  s.close();
});

test('saving instructions based on an older version is refused, not silently overwritten', () => {
  const s = open(tempHome());
  const base = s.getCategory('price-objections').active?.id;
  s.setActiveInstructions('price-objections', { text: 'Coach version' }, 'coach');
  assert.throws(() => s.setActiveInstructions('price-objections', { text: 'Trainer D edit', expectedVersionId: base }, 'dashboard'), (e) => e instanceof TrainingError && e.status === 409);
  assert.equal(s.getCategory('price-objections').active?.text, 'Coach version');
  const current = s.getCategory('price-objections').active?.id;
  s.setActiveInstructions('price-objections', { text: 'Trainer D edit', expectedVersionId: current }, 'dashboard');
  assert.equal(s.getCategory('price-objections').active?.text, 'Trainer D edit');
  s.close();
});

test('a removed document can be restored', () => {
  const s = open(tempHome());
  const id = s.addDocument({ categoryId: 'price-objections', title: 'Script', fileName: 's.txt', kind: 'txt', text: 'Always thank the buyer.' }, 'coach');
  s.removeDocument(id, 'coach');
  assert.equal(s.listDocuments('price-objections').length, 0);
  s.restoreDocument(id, 'coach');
  assert.equal(s.listDocuments('price-objections')[0].title, 'Script');
  assert.throws(() => s.restoreDocument(id, 'coach'), /no removed reference document/);
  s.close();
});

test('a thumbs-up on a rewritten reply keeps the reason that explains the rewrite', () => {
  const s = open(tempHome());
  const testId = s.createTest('price-objections', 'tundra-2021');
  const turnId = s.addTurn(testId, 'Lowest price?');
  const replyId = s.addReply(turnId, { text: 'It is $41,990.', provider: 'p', model: 'm', instructionsVersionId: null, usedDraft: false, guidance: {} });
  s.saveFeedback(replyId, { rating: 'down', reason: 'Too blunt', correctedText: 'Great question! It is listed at $41,990.' }, 'dashboard');
  s.saveFeedback(replyId, { rating: 'up' }, 'dashboard');
  const [f] = s.listFeedback('price-objections');
  assert.equal(f.reason, 'Too blunt');
  assert.equal(f.correctedText, 'Great question! It is listed at $41,990.');
  s.close();
});
