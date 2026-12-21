import { decodeEntities, htmlToText } from '../normalize/index.js';

/*
 * The two kinds of structured data a vehicle page can carry, read from its HTML without a browser:
 * - JSON-LD: every <script type="application/ld+json"> block, numbered in page order (json-ld[0], json-ld[1], ...).
 *   Other scripts (analytics, data layers, widgets) are never read, so a VIN inside a tracking payload is not a vehicle.
 * - Microdata: itemscope / itemtype / itemprop, turned into JSON-LD-like objects ("@type" plus properties), numbered
 *   by top-level item (microdata[0], ...). Text inside <script>, <style> and <template> is skipped.
 * Pure functions: no I/O.
 */

/** One JSON-LD block: its parsed value, or why it could not be parsed. */
export type JsonLdBlock = { index: number; value: unknown } | { index: number; error: string };

/** An HTML comment (skipped, so a commented-out block is not read) or a script element with its attributes and text. */
const COMMENT_OR_SCRIPT = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const LD_TYPE = /\btype\s*=\s*(?:"\s*application\/ld\+json\s*"|'\s*application\/ld\+json\s*'|application\/ld\+json(?=[\s>/]|$))/i;

/** Every JSON-LD block on the page, in page order. */
export function jsonLdBlocks(html: string): JsonLdBlock[] {
  const blocks: JsonLdBlock[] = [];
  for (const match of html.matchAll(COMMENT_OR_SCRIPT)) {
    if (match[1] === undefined) continue;
    if (!LD_TYPE.test(match[1] ?? '')) continue;
    const index = blocks.length;
    const text = (match[2] ?? '')
      .trim()
      .replace(/^<!--/, '')
      .replace(/-->$/, '')
      .replace(/^\s*(?:\/\/\s*)?<!\[CDATA\[/, '')
      .replace(/(?:\/\/\s*)?\]\]>\s*$/, '')
      .trim();
    if (text === '') {
      blocks.push({ index, error: `JSON-LD block ${index} is empty` });
      continue;
    }
    try {
      blocks.push({ index, value: JSON.parse(text) as unknown });
    } catch {
      blocks.push({ index, error: `JSON-LD block ${index} is not valid JSON` });
    }
  }
  return blocks;
}

// ---------------------------------------------------------------------------------------------------------------------
// Microdata

/** A microdata item as a JSON-LD-like object: "@type" (last itemtype), "@id" (itemid) and its properties. */
export type MicrodataItem = Record<string, unknown>;

interface Element {
  name: string;
  attrs: Map<string, string>;
  /** Present when the element has itemscope: the item it creates. */
  item?: MicrodataItem;
  /** Property names when the element has itemprop. */
  props: string[];
  /** Text collected inside the element, for a property whose value is its text. */
  text: string[];
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'param']);
/** Tags that separate words when an element's text is read. */
const BLOCK = /^(?:p|br|div|li|ul|ol|h[1-6]|tr|td|th|table|section|article|header|footer|aside|blockquote|hr|dd|dt|dl|figcaption)$/;
const RAW_TEXT = new Set(['script', 'style', 'template', 'textarea', 'title', 'noscript']);
const TAG = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>|<\/\s*([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of text.matchAll(ATTR)) {
    const name = m[1]!.toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ''));
  }
  return attrs;
}

function itemFor(attrs: Map<string, string>): MicrodataItem {
  const item: MicrodataItem = {};
  const types = (attrs.get('itemtype') ?? '').split(/\s+/).filter(Boolean);
  if (types.length === 1) item['@type'] = types[0];
  else if (types.length > 1) item['@type'] = types;
  const id = attrs.get('itemid');
  if (id) item['@id'] = id;
  return item;
}

/** The value of a non-item property element, per its tag (the content attribute wins, as common parsers allow). */
function attributeValue(el: Element): string | undefined {
  const a = el.attrs;
  if (a.has('content')) return a.get('content');
  switch (el.name) {
    case 'a':
    case 'area':
    case 'link':
      return a.get('href') ?? '';
    case 'img':
    case 'source':
    case 'audio':
    case 'video':
    case 'embed':
    case 'iframe':
    case 'track':
      return a.get('src') ?? '';
    case 'object':
      return a.get('data') ?? '';
    case 'time':
      return a.get('datetime');
    case 'data':
    case 'meter':
      return a.get('value');
    default:
      return undefined;
  }
}

function addProperty(target: MicrodataItem, name: string, value: unknown): void {
  const existing = target[name];
  if (existing === undefined) target[name] = value;
  else if (Array.isArray(existing)) existing.push(value);
  else target[name] = [existing, value];
}

/**
 * Top-level microdata items in document order. `itemref` is not followed. Malformed markup is read leniently: an
 * unclosed element ends with its parent.
 */
export function microdataItems(html: string): MicrodataItem[] {
  const top: MicrodataItem[] = [];
  const stack: Element[] = [];
  let skipUntil: string | null = null;
  let last = 0;

  const pushText = (text: string) => {
    if (text === '') return;
    for (const el of stack) if (el.props.length > 0 && !el.item) el.text.push(text);
  };
  /** The nearest open item an itemprop on a new element belongs to. */
  const ownerItem = (): MicrodataItem | undefined => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i]!.item) return stack[i]!.item;
    return undefined;
  };
  const close = (el: Element, owner: MicrodataItem | undefined) => {
    if (el.props.length === 0 || el.item) return;
    const value = attributeValue(el) ?? htmlToText(el.text.join(''));
    if (owner) for (const p of el.props) addProperty(owner, p, value);
  };
  /** Pops elements down to (and including) the innermost one named `name`; nothing when none is open. */
  const popTo = (name: string) => {
    const at = stack.map((e) => e.name).lastIndexOf(name);
    if (at < 0) return;
    while (stack.length > at) {
      const el = stack.pop()!;
      close(el, ownerItemBelow(stack.length));
    }
  };
  const ownerItemBelow = (depth: number): MicrodataItem | undefined => {
    for (let i = depth - 1; i >= 0; i--) if (stack[i]!.item) return stack[i]!.item;
    return undefined;
  };

  for (const m of html.matchAll(TAG)) {
    const at = m.index!;
    const raw = m[0];
    if (skipUntil !== null) {
      if (m[1] !== undefined && m[1].toLowerCase() === skipUntil) {
        skipUntil = null;
        last = at + raw.length;
      }
      continue;
    }
    pushText(html.slice(last, at));
    last = at + raw.length;
    if (raw.startsWith('<!') || raw.startsWith('<?')) continue;
    if (BLOCK.test((m[1] ?? m[2] ?? '').toLowerCase())) pushText(' ');
    if (m[1] !== undefined) {
      popTo(m[1].toLowerCase());
      continue;
    }
    const name = m[2]!.toLowerCase();
    const attrs = parseAttrs(m[3] ?? '');
    const props = (attrs.get('itemprop') ?? '').split(/\s+/).filter(Boolean);
    const el: Element = { name, attrs, props, text: [] };
    if (attrs.has('itemscope')) {
      el.item = itemFor(attrs);
      const owner = ownerItem();
      if (props.length > 0 && owner) for (const p of props) addProperty(owner, p, el.item);
      else top.push(el.item);
    }
    const selfClosing = VOID.has(name) || m[4] === '/';
    if (selfClosing) {
      close(el, ownerItem());
      continue;
    }
    if (RAW_TEXT.has(name)) {
      // Script and style text is never a property value; a title or textarea is rare enough to skip too.
      close(el, ownerItem());
      skipUntil = name;
      continue;
    }
    stack.push(el);
  }
  while (stack.length > 0) {
    const el = stack.pop()!;
    close(el, ownerItemBelow(stack.length));
  }
  return top;
}
