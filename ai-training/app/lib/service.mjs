// @ts-check
// One test reply: pick the guidance for the category, call the configured model, save the
// reply with a record of exactly which instructions and examples it was given.
import { TrainingStore, TrainingError } from './store.mjs';
import { buildGuidance } from './guidance.mjs';
import { buildPatternRequest, parsePatterns } from './patterns.mjs';
import { ProviderError } from './provider.mjs';
import { getVehicle } from './vehicles.mjs';
import { FREE_CONVERSATION } from './seed.mjs';

/**
 * @param {TrainingStore} store
 * @param {string} categoryId
 * @param {string} vehicleId
 * @param {{role: 'buyer'|'salesperson', text: string}[]} conversation
 * @param {boolean} useDraft
 */
export function guidanceFor(store, categoryId, vehicleId, conversation, useDraft) {
  const category = store.getCategory(categoryId);
  // Corrections are one pool across every category; written instructions and reference documents
  // stay with their own category (owner decision 2026-11-12).
  const feedback = store.listFeedback(null);
  const categoryNames = new Map(store.listCategories().map((c) => [c.id, c.name]));
  const documents = store.listDocuments(categoryId).map((d) => ({ ...d, text: store.getDocument(d.id).text }));
  // Free conversation has no lane of its own, so every category's rules come along: a real chat
  // wanders through all of them, and this is also how Trainer D reads where the training stands.
  const categoryRules =
    categoryId === FREE_CONVERSATION.id
      ? store
          .listCategories()
          .filter((c) => c.id !== FREE_CONVERSATION.id)
          .map((c) => ({ name: c.name, text: (store.getCategory(c.id).active?.text ?? '').trim() }))
          .filter((c) => c.text)
      : [];
  return buildGuidance({ category, useDraft, feedback, categoryNames, categoryRules, documents, vehicleId: getVehicle(vehicleId).id, conversation });
}

/**
 * Generates and saves a fresh reply for one turn of a test (a first answer or a Test Again).
 * @param {TrainingStore} store
 * @param {import('./provider.mjs').Provider} provider
 * @param {number} testId
 * @param {number} turnId
 * @param {boolean} useDraft
 */
export async function replyToTurn(store, provider, testId, turnId, useDraft) {
  if (!provider.available) throw new ProviderError(provider.reason ?? 'The AI model is not available.', 'unavailable');
  const test = store.getTest(testId);
  const turn = test.turns.find((t) => t.id === turnId);
  if (!turn) throw new TrainingError('That message is not part of this test.', 404, 'no_turn');
  const conversation = [...TrainingStore.conversation(test, turn.seq - 1), { role: /** @type {const} */ ('buyer'), text: turn.buyerText }];
  const g = guidanceFor(store, test.categoryId, test.vehicleId, conversation, useDraft);
  const result = await provider.generate({ system: g.system, messages: g.messages });
  const replyId = store.addReply(turnId, {
    text: result.text,
    provider: provider.name,
    model: result.model,
    instructionsVersionId: g.summary.instructionsVersionId,
    usedDraft: g.summary.usedDraft,
    guidance: g.summary,
  });
  return replyId;
}

/**
 * The last turn of a test, for Test Again.
 * @param {ReturnType<TrainingStore['getTest']>} test
 */
export function lastTurn(test) {
  const turn = test.turns[test.turns.length - 1];
  if (!turn) throw new TrainingError('Send a buyer message first, then use Test Again.', 409, 'nothing_to_retest');
  return turn;
}

/**
 * Looks over every correction Trainer D has saved and reports the habits that repeat, as rules he
 * could adopt. Replaces the standing suggestions; nothing is applied by itself.
 * @param {TrainingStore} store
 * @param {import('./provider.mjs').Provider} provider
 */
export async function findPatterns(store, provider) {
  if (!provider.available) throw new ProviderError(provider.reason ?? 'The AI model is not available.', 'unavailable');
  const corrections = store.listCorrections();
  // One correction is not a pattern, and asking the model to find one in it invites an invention.
  if (corrections.length < 2) {
    store.savePatterns([], corrections.length);
    return store.listPatterns();
  }
  const categories = store.listCategories().map((c) => ({ id: c.id, name: c.name }));
  const req = buildPatternRequest(
    corrections.map((c) => ({ id: c.id, categoryId: c.categoryId, buyerText: c.buyerText, originalText: c.originalText, correctedText: c.correctedText, reason: c.reason })),
    categories,
  );
  const result = await provider.generate({ system: req.system, messages: req.messages });
  store.savePatterns(parsePatterns(result.text, { corrections, categories }), corrections.length);
  return store.listPatterns();
}

/**
 * Accepts a suggestion by adding its rule to a category's instructions as a draft, so Trainer D
 * tests it before anything becomes permanent.
 * @param {TrainingStore} store
 * @param {number} patternId
 * @param {string | undefined} categoryIdOverride
 * @param {'dashboard'|'coach'} actor
 */
export function applyPatternAsDraft(store, patternId, categoryIdOverride, actor) {
  const pattern = store.getPattern(patternId);
  const categoryId = categoryIdOverride || pattern.categoryId;
  if (!categoryId) {
    throw new TrainingError('This one fits every kind of conversation, so pick the category to add it to.', 400, 'needs_category');
  }
  const category = store.getCategory(categoryId);
  const current = (category.draft?.text ?? category.active?.text ?? '').trimEnd();
  // Added to what is already there: it is one more rule, not a replacement for his instructions.
  const text = current ? `${current}\n${pattern.suggestedRule}` : pattern.suggestedRule;
  store.setDraftInstructions(categoryId, { text, note: `From a pattern in your rewrites: ${pattern.summary}` }, actor);
  store.markPatternApplied(patternId, actor);
  return store.getCategory(categoryId);
}
