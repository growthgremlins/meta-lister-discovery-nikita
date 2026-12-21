// @ts-check
// Pattern recognition: reads Trainer D's corrections back to him as rules he could adopt.
//
// This is the half of the training loop that does not happen by itself. A rewrite only helps when
// the retrieval happens to pull it in; a written rule applies every time. So the system looks over
// what he has corrected, says what it keeps seeing, and offers wording he can put in a category's
// instructions. It never writes a rule itself: everything it finds is a suggestion he accepts as a
// draft, so the existing "nothing permanent without his yes" rule still holds.
//
// The model's answer is untrusted text. Everything is validated against what Trainer D actually
// saved; anything invented is dropped rather than shown to him as his own teaching.

export const PATTERN_LIMITS = Object.freeze({
  maxPatterns: 5,
  summary: 200,
  rule: 600,
  maxCorrections: 40,
  exampleChars: 600,
});

/** @typedef {{id: number, categoryId: string, buyerText: string, originalText: string, correctedText: string|null, reason: string}} Correction */
/** @typedef {{summary: string, suggestedRule: string, categoryId: string|null, evidence: number[]}} Pattern */

/** @param {string} s @param {number} max */
const clip = (s, max) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/**
 * What the model is asked: look across the rewrites and name what keeps happening.
 * @param {Correction[]} corrections newest first
 * @param {{id: string, name: string}[]} categories
 */
export function buildPatternRequest(corrections, categories) {
  const recent = corrections.slice(0, PATTERN_LIMITS.maxCorrections);
  const list = categories.map((c) => `- ${c.id}: ${c.name}`).join('\n');
  const body = recent
    .map(
      (c) => `<correction id="${c.id}" category="${c.categoryId}">
Buyer: ${clip(c.buyerText, PATTERN_LIMITS.exampleChars)}
AI wrote: ${clip(c.originalText, PATTERN_LIMITS.exampleChars)}
Trainer D rewrote it to: ${clip(c.correctedText ?? '', PATTERN_LIMITS.exampleChars)}${c.reason ? `\nHis reason: ${clip(c.reason, 300)}` : ''}
</correction>`,
    )
    .join('\n');

  const system = `You are reviewing how a car dealership's sales director, Trainer D, corrects an AI salesperson, so he can turn what he keeps fixing into written rules.

Below are his corrections: the buyer's message, what the AI wrote, and what he changed it to. Find the habits that repeat across several corrections. Look at tone, length, what he adds, what he removes, what he always asks the buyer, and what he refuses to promise.

Rules for your answer:
- Only report a pattern you can see in at least two different corrections. One correction is not a pattern.
- Describe it as something he does, in his terms, in one sentence.
- Give wording he could paste into a category's instructions: plain, direct, one or two sentences, phrased as an instruction to the AI.
- Say which category it belongs to using one of these ids, or null if it applies to every conversation:
${list}
- Cite the correction ids it came from.
- If nothing repeats, return an empty list. Do not invent a pattern to have something to say.

Answer with JSON only, in this exact shape:
{"patterns":[{"summary":"...","suggestedRule":"...","categoryId":"<id or null>","evidence":[1,2]}]}`;

  return {
    system,
    /** @type {{role: 'user'|'assistant', content: string}[]} */
    messages: [{ role: 'user', content: `<corrections>\n${body}\n</corrections>` }],
  };
}

/** Pulls the JSON object out of an answer that may be wrapped in prose or a code fence. */
function extractJson(text) {
  const trimmed = String(text ?? '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], trimmed];
  for (const c of candidates) {
    if (!c) continue;
    try {
      return JSON.parse(c.trim());
    } catch { /* try the next shape */ }
  }
  // Last resort: the outermost {...} in the text.
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch { /* give up */ }
  }
  return null;
}

/**
 * Turns the model's answer into patterns, keeping only what matches Trainer D's real data.
 * @param {string} text
 * @param {{corrections: Correction[], categories: {id: string, name: string}[]}} known
 * @returns {Pattern[]}
 */
export function parsePatterns(text, known) {
  const parsed = extractJson(text);
  const raw = Array.isArray(parsed?.patterns) ? parsed.patterns : null;
  if (!raw) return [];

  const ids = new Set(known.corrections.map((c) => c.id));
  const categoryIds = new Set(known.categories.map((c) => c.id));
  /** @type {Pattern[]} */
  const out = [];

  for (const p of raw) {
    if (out.length >= PATTERN_LIMITS.maxPatterns) break;
    const summary = typeof p?.summary === 'string' ? p.summary.trim() : '';
    const suggestedRule = typeof p?.suggestedRule === 'string' ? p.suggestedRule.trim() : '';
    if (!summary || !suggestedRule) continue;
    // Evidence is what makes this his pattern rather than the model's opinion, so an id he never
    // saved is dropped, and a pattern left with none is not shown at all.
    const evidence = Array.isArray(p?.evidence) ? [...new Set(p.evidence.filter((/** @type {unknown} */ n) => typeof n === 'number' && ids.has(n)))] : [];
    if (!evidence.length) continue;
    const categoryId = typeof p?.categoryId === 'string' && categoryIds.has(p.categoryId) ? p.categoryId : null;
    out.push({ summary: clip(summary, PATTERN_LIMITS.summary), suggestedRule: clip(suggestedRule, PATTERN_LIMITS.rule), categoryId, evidence });
  }
  return out;
}
