import type { FieldEvidence } from '../model.js';

/** Evidence snippets are short excerpts, never whole pages. */
export const MAX_SNIPPET_LENGTH = 200;

/** Where a raw value was read: the page address and the selector, JSON path or structured-data property. */
export interface Where {
  url?: string;
  locator?: string;
}

/** Half of a UTF-16 surrogate pair standing alone. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `text` with every lone surrogate replaced by U+FFFD, the replacement character. A JSON-LD "\ud83d" escape is the way
 * one gets into a page's data; it is not text, and it would not survive being stored or sent as UTF-8.
 */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, '\uFFFD');
}

/** At most `max` UTF-16 code units of `text`, without the first half of a surrogate pair at the cut. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Collapses whitespace and cuts to at most MAX_SNIPPET_LENGTH code units, never leaving half a surrogate pair. */
export function snippetOf(value: unknown): string {
  const text = (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)).replace(/\s+/g, ' ').trim();
  return cutText(wellFormed(text), MAX_SNIPPET_LENGTH);
}

/** Evidence for a field: where it was read, a snippet of the raw value when there was one, and the rule applied. */
export function evidenceAt(where: Where, raw?: unknown, rule?: string): FieldEvidence {
  const evidence: FieldEvidence = {};
  if (where.url !== undefined) evidence.url = where.url;
  if (where.locator !== undefined) evidence.locator = where.locator;
  if (raw !== undefined && raw !== null) {
    const snippet = snippetOf(raw);
    if (snippet !== '') evidence.snippet = snippet;
  }
  if (rule !== undefined) evidence.rule = rule;
  return evidence;
}
