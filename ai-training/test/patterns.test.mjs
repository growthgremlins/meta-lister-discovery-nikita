// @ts-check
// Pattern recognition: reading Trainer D's corrections back to him as rules he could adopt.
// The model's answer is untrusted text, so parsing is strict and anything odd is dropped
// rather than shown to him as something he taught.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPatternRequest, parsePatterns, PATTERN_LIMITS } from '../app/lib/patterns.mjs';

const CATEGORIES = [
  { id: 'price-objections', name: 'Price Objections' },
  { id: 'financing-questions', name: 'Financing Questions' },
];

const CORRECTIONS = [
  { id: 1, categoryId: 'price-objections', buyerText: 'lowest price?', originalText: 'A long winded answer.', correctedText: 'Short and warm.', reason: 'too long' },
  { id: 2, categoryId: 'price-objections', buyerText: 'any wiggle room?', originalText: 'Another long one.', correctedText: 'Short again.', reason: 'too long' },
];

const ok = (ids = [1, 2]) => JSON.stringify({
  patterns: [{ summary: 'You cut long openers down to one line.', suggestedRule: 'Open with one short line, never a paragraph.', categoryId: 'price-objections', evidence: ids }],
});

test('the request shows the model the corrections and asks for strict JSON', () => {
  const req = buildPatternRequest(CORRECTIONS, CATEGORIES);
  assert.match(req.system, /JSON/i);
  const asked = req.system + JSON.stringify(req.messages);
  assert.match(asked, /lowest price\?/);
  assert.match(asked, /Short and warm\./);
  assert.match(asked, /too long/);
  assert.match(asked, /price-objections/, 'the model must be able to name a real category');
});

test('a well-formed answer becomes a pattern', () => {
  const [p] = parsePatterns(ok(), { corrections: CORRECTIONS, categories: CATEGORIES });
  assert.equal(p.summary, 'You cut long openers down to one line.');
  assert.equal(p.suggestedRule, 'Open with one short line, never a paragraph.');
  assert.equal(p.categoryId, 'price-objections');
  assert.deepEqual(p.evidence, [1, 2]);
});

test('an answer wrapped in prose or a code fence is still read', () => {
  // Models like to explain themselves first; that is not a reason to show Trainer D nothing.
  const [p] = parsePatterns('Sure! Here you go:\n```json\n' + ok() + '\n```\nHope that helps.', { corrections: CORRECTIONS, categories: CATEGORIES });
  assert.equal(p.categoryId, 'price-objections');
});

test('junk, invented categories and invented evidence are dropped, not shown', () => {
  assert.deepEqual(parsePatterns('not json at all', { corrections: CORRECTIONS, categories: CATEGORIES }), []);
  assert.deepEqual(parsePatterns(JSON.stringify({ patterns: [{ summary: '', suggestedRule: 'x', evidence: [] }] }), { corrections: CORRECTIONS, categories: CATEGORIES }), []);

  const madeUpCategory = JSON.stringify({ patterns: [{ summary: 's', suggestedRule: 'r', categoryId: 'no-such-category', evidence: [1] }] });
  assert.deepEqual(parsePatterns(madeUpCategory, { corrections: CORRECTIONS, categories: CATEGORIES })[0].categoryId, null, 'an unknown category becomes "all categories", never a guess');

  const madeUpEvidence = parsePatterns(ok([1, 999]), { corrections: CORRECTIONS, categories: CATEGORIES });
  assert.deepEqual(madeUpEvidence[0].evidence, [1], 'a feedback id Trainer D never saved is dropped');

  const noEvidence = parsePatterns(ok([999]), { corrections: CORRECTIONS, categories: CATEGORIES });
  assert.deepEqual(noEvidence, [], 'a pattern with nothing real behind it is not a pattern');
});

test('a flood of patterns or an overlong rule is cut to size', () => {
  const many = JSON.stringify({
    patterns: Array.from({ length: 50 }, () => ({ summary: 's'.repeat(400), suggestedRule: 'r'.repeat(5000), categoryId: null, evidence: [1] })),
  });
  const got = parsePatterns(many, { corrections: CORRECTIONS, categories: CATEGORIES });
  assert.ok(got.length <= PATTERN_LIMITS.maxPatterns, `got ${got.length}`);
  for (const p of got) {
    assert.ok(p.summary.length <= PATTERN_LIMITS.summary);
    assert.ok(p.suggestedRule.length <= PATTERN_LIMITS.rule);
  }
});

// ---------------------------------------------------------------- the store side
import path from 'node:path';
import { TrainingStore } from '../app/lib/store.mjs';
import { tempHome } from './helpers.mjs';
import { PATTERN_NUDGE } from '../app/lib/store.mjs';

const fresh = () => new TrainingStore(path.join(tempHome(), 'training.db'));

/** @param {TrainingStore} s */
function correction(s, buyer, reply, rewrite, category = 'price-objections') {
  const testId = s.createTest(category, 'tundra-2021');
  const turnId = s.addTurn(testId, buyer);
  const replyId = s.addReply(turnId, { text: reply, provider: 'p', model: 'm', instructionsVersionId: null, usedDraft: false, guidance: {} });
  s.saveFeedback(replyId, { correctedText: rewrite }, 'dashboard');
  return replyId;
}

test('patterns are saved, listed and dismissed without touching the corrections behind them', () => {
  const s = fresh();
  correction(s, 'lowest price?', 'A long answer.', 'Short one.');
  const [one] = s.listFeedback('price-objections');

  s.savePatterns([{ summary: 'You cut long openers.', suggestedRule: 'Open with one short line.', categoryId: 'price-objections', evidence: [one.id] }], 1);
  const found = s.listPatterns();
  assert.equal(found.length, 1);
  assert.equal(found[0].summary, 'You cut long openers.');
  assert.deepEqual(found[0].evidence, [one.id]);

  s.dismissPattern(found[0].id, 'dashboard');
  assert.deepEqual(s.listPatterns(), [], 'a dismissed pattern stops being offered');
  assert.equal(s.listFeedback('price-objections').length, 1, 'the correction itself is untouched');
  s.close();
});

test('a fresh look replaces the standing suggestions rather than piling them up', () => {
  const s = fresh();
  correction(s, 'lowest price?', 'A long answer.', 'Short one.');
  const [one] = s.listFeedback('price-objections');
  s.savePatterns([{ summary: 'First look.', suggestedRule: 'r1', categoryId: null, evidence: [one.id] }], 1);
  s.savePatterns([{ summary: 'Second look.', suggestedRule: 'r2', categoryId: null, evidence: [one.id] }], 2);
  assert.deepEqual(s.listPatterns().map((p) => p.summary), ['Second look.']);
  s.close();
});

test('it only asks to look again once Trainer D has corrected a few more replies', () => {
  const s = fresh();
  assert.equal(s.patternsStatus().worthLooking, false, 'nothing to look at yet');

  for (let i = 0; i < PATTERN_NUDGE; i++) correction(s, `question ${i}`, 'A long answer.', 'Short one.');
  const ready = s.patternsStatus();
  assert.equal(ready.corrections, PATTERN_NUDGE);
  assert.equal(ready.worthLooking, true);

  s.savePatterns([], PATTERN_NUDGE);
  assert.equal(s.patternsStatus().worthLooking, false, 'just looked, so stop asking');

  for (let i = 0; i < PATTERN_NUDGE; i++) correction(s, `later question ${i}`, 'A long answer.', 'Short one.');
  assert.equal(s.patternsStatus().worthLooking, true, 'enough new corrections to be worth another look');
  s.close();
});

test('a suggestion stops being offered once the rewrites behind it are retired', () => {
  // Same rule parsePatterns applies when the model answers: a pattern with nothing real behind it
  // is not a pattern. Retiring a correction is Trainer D withdrawing that teaching, so a suggestion
  // built on it has to go too, or he is offered a rule drawn from something he took back.
  const s = fresh();
  correction(s, 'lowest price?', 'A long answer.', 'Short one.');
  correction(s, 'any wiggle room?', 'Another long one.', 'Short again.');
  const live = s.listFeedback('price-objections');
  assert.equal(live.length, 2);

  s.savePatterns([
    { summary: 'Both still stand.', suggestedRule: 'r1', categoryId: null, evidence: [live[0].id, live[1].id] },
    { summary: 'Only one of these stands.', suggestedRule: 'r2', categoryId: null, evidence: [live[0].id] },
  ], 2);
  assert.equal(s.listPatterns().length, 2);

  s.setFeedbackRetired(live[0].id, true, 'dashboard');
  const left = s.listPatterns();
  assert.deepEqual(left.map((p) => p.summary), ['Both still stand.'], 'the one with no live evidence is gone');
  assert.deepEqual(left[0].evidence, [live[1].id], 'and the retired rewrite is no longer cited');
  s.close();
});
