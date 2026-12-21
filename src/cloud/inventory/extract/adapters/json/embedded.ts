/*
 * Inventory data a site embeds in its listing pages: the page's own script assigns a JSON value to a variable
 * ("state['inventory'] = {...};") and the site's JavaScript renders the cards from it. The adapter reads that value
 * as text, the way it reads an endpoint's answer. The script is never run: the value is found by a marker staff
 * wrote into the config and cut out by counting brackets, then handed to JSON.parse.
 */

export type Embedded = { ok: true; doc: unknown } | { ok: false; problem: string };

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

/**
 * The first complete JSON object or list that starts at the first "{" or "[" after the first occurrence of `after`
 * in `body`. One pass over the text: brackets inside JSON strings do not count, and an escaped quote does not end a
 * string. Whether the cut-out text really is JSON is JSON.parse's decision, not this scanner's.
 */
export function embeddedJson(body: string, after: string): Embedded {
  const marker = body.indexOf(after);
  if (marker === -1) return { ok: false, problem: `the marker ${JSON.stringify(after)} is not in the page` };

  let start = -1;
  for (let i = marker + after.length; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (c === OPEN_BRACE || c === OPEN_BRACKET) {
      start = i;
      break;
    }
  }
  if (start === -1) return { ok: false, problem: `no JSON value follows the marker ${JSON.stringify(after)}` };

  let depth = 0;
  let inString = false;
  let end = -1;
  for (let i = start; i < body.length; i++) {
    const c = body.charCodeAt(i);
    if (inString) {
      if (c === BACKSLASH) i++;
      else if (c === QUOTE) inString = false;
    } else if (c === QUOTE) {
      inString = true;
    } else if (c === OPEN_BRACE || c === OPEN_BRACKET) {
      depth++;
    } else if (c === CLOSE_BRACE || c === CLOSE_BRACKET) {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) {
    return { ok: false, problem: `the JSON value after the marker ${JSON.stringify(after)} does not end (the page may be cut short)` };
  }
  try {
    return { ok: true, doc: JSON.parse(body.slice(start, end + 1)) };
  } catch (error) {
    return { ok: false, problem: `the text after the marker ${JSON.stringify(after)} is not JSON (${(error as Error).message})` };
  }
}
