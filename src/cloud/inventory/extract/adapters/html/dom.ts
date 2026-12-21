import { decodeEntities } from '../../../normalize/index.js';

/*
 * The HTML reader of the website_html adapter and the source probe: a lenient HTML parser and a CSS selector engine,
 * written here so the cloud reads dealership pages with no third-party package and the selector set staff may use is
 * exactly the one documented below and tested (test/inventory.extract-html.test.ts). Pure functions: no I/O, never
 * runs a page's scripts.
 *
 * Parsing follows what a browser shows in its developer tools, closely enough for selectors staff write there:
 * - tag and attribute names are lower-cased; the first of a repeated attribute wins; entities decode as everywhere in
 *   inventory (normalize decodeEntities); comments, doctypes and processing instructions are dropped;
 * - script, style, noscript, template, iframe, xmp, noembed and noframes hold raw text, textarea and title hold text
 *   with entities decoded: nothing inside them is an element a selector can match;
 * - void elements (img, br, ...) are empty; "/>" closes an element only inside svg or math, as in browsers;
 * - the end tags HTML leaves out are implied: a new li, dt/dd, tr, td/th, option, a or heading closes the open one, a
 *   block element closes an open p, body closes head;
 * - an end tag with no open element of its name, or one that would close across a table cell, is ignored, and
 *   </body> and </html> close nothing; an unterminated comment or tag runs to the end of the page and is dropped;
 * - elements nest at most MAX_DEPTH (512) deep, as in Chrome: past that an element goes beside the deepest open one.
 *
 * Three repairs a browser makes to markup a page got wrong are left out, so the tree keeps what the page wrote:
 * - no tbody is added around rows written straight inside a table: developer tools show "table > tbody > tr" for
 *   them, and a selector for this reader says "table tr" or "table > tr";
 * - content written inside a table but outside a cell stays there instead of moving before the table (foster
 *   parenting);
 * - misnested formatting is not rebuilt (the adoption agency): in "<b><i>x</b>y</i>", </b> closes both b and i, so y
 *   sits outside both and </i> is ignored, where a browser puts y in a second i.
 *
 * Selectors (CSS Selectors level 4, this subset): type and *, #id, .class, [attr], [attr=v], ~=, |=, ^=, $=, *= with
 * an optional i flag; the combinators descendant, >, + and ~; selector lists with ","; :first-child, :last-child,
 * :only-child, :first-of-type, :last-of-type, :only-of-type, :nth-child(), :nth-last-child(), :nth-of-type(),
 * :nth-last-of-type() (An+B, odd, even), :not(), :is(), :where(), :has() (relative, ":has(> img)"), :empty, :scope,
 * and :contains(text) (the element's text includes text, case-sensitive; quoted or not). Anything else, pseudo-elements
 * and namespaces included, is refused with a SelectorError naming the problem. As in the DOM, el.querySelectorAll(s)
 * returns el's descendants that match s in the whole page (so ".results .price" works inside a card); ":scope > p"
 * anchors a selector to el.
 */

export type HtmlNode = HtmlElement | string;

/** An element of a parsed page, or the page itself (tagName "#document", no parent). Never changes once parsed. */
export class HtmlElement {
  /** Elements and text, in page order. Text is decoded, except inside raw-text elements (script, style, ...). */
  readonly children: HtmlNode[] = [];
  /** The element children alone, in page order. */
  readonly elements: HtmlElement[] = [];
  /** Where this element sits in its parent's `elements`. */
  readonly index: number;
  /** End of the element's content in the page source: set by the parser when the element closes. */
  contentEnd: number;
  private text: string | undefined;
  private classList: readonly string[] | undefined;

  constructor(
    readonly tagName: string,
    private readonly attributes: ReadonlyMap<string, string>,
    readonly parent: HtmlElement | null,
    private readonly source: string,
    private readonly contentStart: number,
  ) {
    this.contentEnd = contentStart;
    this.index = parent === null ? 0 : parent.elements.length;
    if (parent !== null) {
      parent.children.push(this);
      parent.elements.push(this);
    }
  }

  getAttribute(name: string): string | undefined {
    return this.attributes.get(name.toLowerCase());
  }

  /** The element's content as written in the page (an implicitly closed element ends where it was closed). */
  get innerHTML(): string {
    return this.source.slice(this.contentStart, this.contentEnd);
  }

  /** The text of every descendant, as the DOM's textContent (raw-text elements' text included). */
  get textContent(): string {
    this.text ??= this.textWithout(NO_TAGS);
    return this.text;
  }

  /** The text of every descendant outside the elements named in `tags` (script and style, say). */
  textWithout(tags: ReadonlySet<string>): string {
    let out = '';
    const pending: HtmlNode[] = [];
    for (let k = this.children.length - 1; k >= 0; k--) pending.push(this.children[k]!);
    while (pending.length > 0) {
      const node = pending.pop()!;
      if (typeof node === 'string') out += node;
      else if (!tags.has(node.tagName)) for (let k = node.children.length - 1; k >= 0; k--) pending.push(node.children[k]!);
    }
    return out;
  }

  /** The words of the class attribute. */
  get classes(): readonly string[] {
    this.classList ??= (this.getAttribute('class') ?? '').split(/[\t\n\f\r ]+/).filter((c) => c !== '');
    return this.classList;
  }

  /** The first descendant, in page order, that matches the selector; throws SelectorError for a selector it cannot read. */
  querySelector(selector: string | CompiledSelector): HtmlElement | null {
    const compiled = typeof selector === 'string' ? compileSelector(selector) : selector;
    const ctx: MatchContext = { scope: this };
    for (const el of descendantsOf(this)) if (matchesList(el, compiled.list, ctx)) return el;
    return null;
  }

  /** Every descendant, in page order and each once, that matches the selector. */
  querySelectorAll(selector: string | CompiledSelector): HtmlElement[] {
    const compiled = typeof selector === 'string' ? compileSelector(selector) : selector;
    const ctx: MatchContext = { scope: this };
    const out: HtmlElement[] = [];
    for (const el of descendantsOf(this)) if (matchesList(el, compiled.list, ctx)) out.push(el);
    return out;
  }
}

const NO_TAGS: ReadonlySet<string> = new Set();

function* descendantsOf(root: HtmlElement): Generator<HtmlElement> {
  const pending: HtmlElement[] = [];
  for (let k = root.elements.length - 1; k >= 0; k--) pending.push(root.elements[k]!);
  while (pending.length > 0) {
    const el = pending.pop()!;
    yield el;
    for (let k = el.elements.length - 1; k >= 0; k--) pending.push(el.elements[k]!);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing

/**
 * The deepest an element nests, counted from the page: Chrome's parser has the same limit (512). Past it an element
 * goes beside the deepest open element instead of inside it (see open() in parseHtml), so no element is lost.
 */
export const MAX_DEPTH = 512;

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'noscript', 'template', 'iframe', 'xmp', 'noembed', 'noframes']);
const ESCAPABLE_RAW_TEXT = new Set(['textarea', 'title']);
const FOREIGN = new Set(['svg', 'math']);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
/** A start tag of one of these closes an open p. */
const CLOSES_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'dd', 'dt', 'listing',
  'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul', 'xmp',
]);
/** Where a search for an open element to close stops (HTML's "scope"). */
const SCOPE = new Set(['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template']);
const BUTTON_SCOPE = new Set([...SCOPE, 'button']);
const LIST_ITEM_SCOPE = new Set([...SCOPE, 'ol', 'ul']);
const DEFINITION_SCOPE = new Set([...SCOPE, 'dl', 'ol', 'ul']);
const TABLE_SCOPE = new Set(['html', 'table', 'template']);
const ROW_SCOPE = new Set([...TABLE_SCOPE, 'tbody', 'thead', 'tfoot']);
const CELL_SCOPE = new Set([...ROW_SCOPE, 'tr']);
const TABLE_PARTS = new Set(['table', 'caption', 'colgroup', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th']);
const SELECT_SCOPE = new Set([...SCOPE, 'select', 'datalist']);
const IGNORED_END_TAGS = new Set(['body', 'html']);

const isSpace = (code: number) => code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
const isAsciiLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

interface StartTag {
  name: string;
  attrs: Map<string, string>;
  /** Just after the tag's ">". */
  end: number;
  selfClosing: boolean;
}

const rawEndTags = new Map<string, RegExp>();
function rawEndTag(name: string): RegExp {
  let re = rawEndTags.get(name);
  if (re === undefined) {
    re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
    rawEndTags.set(name, re);
  }
  return re;
}

/** Parses a page leniently (see the header); never throws. */
export function parseHtml(html: string): HtmlElement {
  const n = html.length;
  const doc = new HtmlElement('#document', new Map(), null, html, 0);
  const stack: HtmlElement[] = [doc];
  let foreignDepth = 0;

  const top = () => stack[stack.length - 1]!;
  const addText = (from: number, to: number) => {
    if (to <= from) return;
    const parent = top();
    const text = decodeEntities(html.slice(from, to));
    const last = parent.children.length - 1;
    if (last >= 0 && typeof parent.children[last] === 'string') parent.children[last] += text;
    else parent.children.push(text);
  };
  /** Closes the elements from the top of the stack down to stack[at], ending their content at `end`. */
  const popTo = (at: number, end: number) => {
    while (stack.length > at) {
      const el = stack.pop()!;
      el.contentEnd = end;
      if (FOREIGN.has(el.tagName)) foreignDepth--;
    }
  };
  /** Closes the nearest open element named in `names`, unless an element in `boundary` is open above it. */
  const closeInScope = (names: ReadonlySet<string> | string, boundary: ReadonlySet<string>, end: number): boolean => {
    for (let at = stack.length - 1; at >= 1; at--) {
      const tag = stack[at]!.tagName;
      if (typeof names === 'string' ? tag === names : names.has(tag)) {
        popTo(at, end);
        return true;
      }
      if (boundary.has(tag)) return false;
    }
    return false;
  };

  const readStartTag = (lt: number): StartTag | null => {
    let j = lt + 1;
    while (j < n && !isSpace(html.charCodeAt(j)) && html[j] !== '/' && html[j] !== '>') j++;
    const name = html.slice(lt + 1, j).toLowerCase();
    const attrs = new Map<string, string>();
    for (;;) {
      while (j < n && (isSpace(html.charCodeAt(j)) || (html[j] === '/' && html[j + 1] !== '>'))) j++;
      if (j >= n) return null;
      if (html[j] === '>') return { name, attrs, end: j + 1, selfClosing: false };
      if (html[j] === '/') return { name, attrs, end: j + 2, selfClosing: true };
      const nameStart = j++;
      while (j < n && !isSpace(html.charCodeAt(j)) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
      const attr = html.slice(nameStart, j).toLowerCase();
      let k = j;
      while (k < n && isSpace(html.charCodeAt(k))) k++;
      let value = '';
      if (html[k] === '=') {
        k++;
        while (k < n && isSpace(html.charCodeAt(k))) k++;
        if (k >= n) return null;
        const quote = html[k];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, k + 1);
          if (close < 0) return null;
          value = html.slice(k + 1, close);
          j = close + 1;
        } else {
          const valueStart = k;
          while (k < n && !isSpace(html.charCodeAt(k)) && html[k] !== '>') k++;
          value = html.slice(valueStart, k);
          j = k;
        }
      }
      if (!attrs.has(attr)) attrs.set(attr, decodeEntities(value));
    }
  };

  /** The end tags HTML leaves out, implied by a new start tag. */
  const implyEnds = (name: string, at: number) => {
    if (CLOSES_P.has(name)) closeInScope('p', BUTTON_SCOPE, at);
    if (name === 'li') closeInScope('li', LIST_ITEM_SCOPE, at);
    else if (name === 'dd' || name === 'dt') closeInScope(DD_DT, DEFINITION_SCOPE, at);
    else if (HEADINGS.has(name) && HEADINGS.has(top().tagName)) popTo(stack.length - 1, at);
    else if (name === 'tr') closeInScope('tr', ROW_SCOPE, at);
    else if (name === 'td' || name === 'th') closeInScope(TD_TH, CELL_SCOPE, at);
    else if (name === 'tbody' || name === 'thead' || name === 'tfoot') {
      closeInScope(SECTIONS, TABLE_SCOPE, at);
      closeInScope('tr', TABLE_SCOPE, at);
    } else if (name === 'option') closeInScope('option', SELECT_SCOPE, at);
    else if (name === 'optgroup') closeInScope(OPTIONS, SELECT_SCOPE, at);
    else if (name === 'a') closeInScope('a', SCOPE, at);
    else if (name === 'button') closeInScope('button', SCOPE, at);
    else if (name === 'body') closeInScope('head', TABLE_SCOPE, at);
  };

  /** Opens an element for a start tag; returns where reading goes on. */
  const open = (tag: StartTag, lt: number): number => {
    if (foreignDepth === 0) implyEnds(tag.name, lt);
    // An element that would sit deeper than MAX_DEPTH goes beside the deepest open element instead, as in Chrome.
    const full = stack.length > MAX_DEPTH;
    const el = new HtmlElement(tag.name, tag.attrs, full ? stack[stack.length - 2]! : top(), html, tag.end);
    if (VOID.has(tag.name) || (tag.selfClosing && (foreignDepth > 0 || FOREIGN.has(tag.name)))) return tag.end;
    if (RAW_TEXT.has(tag.name) || ESCAPABLE_RAW_TEXT.has(tag.name)) {
      const re = rawEndTag(tag.name);
      re.lastIndex = tag.end;
      const close = re.exec(html)?.index ?? n;
      if (close > tag.end) {
        const body = html.slice(tag.end, close);
        el.children.push(ESCAPABLE_RAW_TEXT.has(tag.name) ? decodeEntities(body) : body);
      }
      el.contentEnd = close;
      if (close >= n) return n;
      const gt = html.indexOf('>', close);
      return gt < 0 ? n : gt + 1;
    }
    // One that holds content closes that deepest element first, so no more than MAX_DEPTH elements are ever open and
    // every walk up the open elements (closeInScope) or up an element's ancestors (selectors) stops within MAX_DEPTH.
    if (full) popTo(MAX_DEPTH, lt);
    stack.push(el);
    if (FOREIGN.has(tag.name)) foreignDepth++;
    return tag.end;
  };

  /** Closes the element an end tag names, when one is open in scope. */
  const close = (name: string, lt: number) => {
    if (VOID.has(name) || IGNORED_END_TAGS.has(name)) return;
    let boundary: ReadonlySet<string> = SCOPE;
    if (TABLE_PARTS.has(name)) boundary = TABLE_SCOPE;
    else if (name === 'li') boundary = LIST_ITEM_SCOPE;
    else if (name === 'p' || name === 'button') boundary = BUTTON_SCOPE;
    else if (name === 'option' || name === 'optgroup') boundary = SELECT_SCOPE;
    if (HEADINGS.has(name)) closeInScope(HEADINGS, boundary, lt);
    else closeInScope(name, boundary, lt);
  };

  let i = 0;
  let textStart = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const next = html.charCodeAt(lt + 1);
    let resume: number;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      resume = end < 0 ? n : end + 3;
    } else if (next === 33 || next === 63) {
      // <!DOCTYPE ...>, <![CDATA[ ... ]]> outside svg, <? ... >: dropped
      const end = html.indexOf('>', lt + 2);
      resume = end < 0 ? n : end + 1;
    } else if (next === 47) {
      const after = html.charCodeAt(lt + 2);
      if (isAsciiLetter(after)) {
        let j = lt + 2;
        while (j < n && !isSpace(html.charCodeAt(j)) && html[j] !== '/' && html[j] !== '>') j++;
        const end = html.indexOf('>', j);
        if (end < 0) {
          resume = n;
        } else {
          addText(textStart, lt);
          textStart = end + 1;
          close(html.slice(lt + 2, j).toLowerCase(), lt);
          i = end + 1;
          continue;
        }
      } else {
        // "</>" or "</ ...>": dropped
        const end = html.indexOf('>', lt + 2);
        resume = end < 0 ? n : end + 1;
      }
    } else if (isAsciiLetter(next)) {
      const tag = readStartTag(lt);
      if (tag === null) {
        resume = n;
      } else {
        addText(textStart, lt);
        i = textStart = open(tag, lt);
        continue;
      }
    } else {
      // A "<" that starts no tag is text.
      i = lt + 1;
      continue;
    }
    addText(textStart, lt);
    i = textStart = resume;
  }
  addText(textStart, n);
  popTo(1, n);
  doc.contentEnd = n;
  return doc;
}

const DD_DT = new Set(['dd', 'dt']);
const TD_TH = new Set(['td', 'th']);
const SECTIONS = new Set(['tbody', 'thead', 'tfoot']);
const OPTIONS = new Set(['option', 'optgroup']);

// ---------------------------------------------------------------------------------------------------------------------
// Selectors

/** A selector the reader cannot read: the message names the problem. */
export class SelectorError extends Error {
  override readonly name = 'SelectorError';
}

type Combinator = ' ' | '>' | '+' | '~';
type AttrOp = '=' | '~=' | '|=' | '^=' | '$=' | '*=';

type Test =
  | { kind: 'id'; value: string }
  | { kind: 'class'; value: string }
  | { kind: 'attr'; name: string; op: AttrOp | null; value: string; insensitive: boolean }
  | { kind: 'nth'; a: number; b: number; last: boolean; ofType: boolean }
  | { kind: 'only'; ofType: boolean }
  | { kind: 'not' | 'is'; list: Complex[] }
  | { kind: 'has'; list: Complex[]; cache: WeakMap<HtmlElement, boolean> }
  | { kind: 'contains'; text: string }
  | { kind: 'empty' }
  | { kind: 'scope' };

interface Compound {
  /** Lower-case tag name; null for * or none. */
  tag: string | null;
  tests: Test[];
}

/** Compounds joined by combinators: combinators[i] joins compounds[i] and compounds[i + 1]. */
interface Complex {
  compounds: Compound[];
  combinators: Combinator[];
}

export interface CompiledSelector {
  readonly source: string;
  readonly list: readonly Complex[];
}

interface MatchContext {
  /** The element a query runs on, or the :has() anchor: what :scope matches. */
  scope: HtmlElement;
}

/** The anchor of a relative selector in :has(): the element :has() is tested on. */
const ANCHOR: Compound = { tag: null, tests: [{ kind: 'scope' }] };
const PSEUDO_LISTS = new Set(['not', 'is', 'where']);
const NTH = new Set(['nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type']);
const CACHE_LIMIT = 500;
const compiledCache = new Map<string, CompiledSelector>();

/** Compiles a selector once (cached); throws SelectorError for one outside the supported set (see the header). */
export function compileSelector(selector: string): CompiledSelector {
  const cached = compiledCache.get(selector);
  if (cached !== undefined) return cached;
  const parser = new SelectorParser(selector);
  const compiled: CompiledSelector = { source: selector, list: parser.parseTop() };
  if (compiledCache.size >= CACHE_LIMIT) compiledCache.clear();
  compiledCache.set(selector, compiled);
  return compiled;
}

const isHex = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c);
const isNameChar = (c: string | undefined) => c !== undefined && (/^[A-Za-z0-9_-]$/.test(c) || c.charCodeAt(0) >= 0x80);

class SelectorParser {
  private pos = 0;

  constructor(private readonly src: string) {}

  private fail(problem: string): never {
    throw new SelectorError(`${problem} (at character ${Math.min(this.pos, this.src.length) + 1} of ${JSON.stringify(this.src)})`);
  }

  private peek(offset = 0): string | undefined {
    return this.src[this.pos + offset];
  }

  private skipSpace(): boolean {
    const start = this.pos;
    while (this.pos < this.src.length && isSpace(this.src.charCodeAt(this.pos))) this.pos++;
    return this.pos > start;
  }

  parseTop(): Complex[] {
    const list = this.parseList(false);
    if (this.pos < this.src.length) this.fail(`unexpected ${JSON.stringify(this.peek())}`);
    return list;
  }

  /** A comma-separated list; inside a pseudo-class it ends at its ")" (consumed). */
  private parseList(relative: boolean, inParens = false): Complex[] {
    const list: Complex[] = [];
    for (;;) {
      this.skipSpace();
      list.push(this.parseComplex(relative));
      this.skipSpace();
      if (this.peek() !== ',') break;
      this.pos++;
    }
    if (inParens) {
      if (this.peek() !== ')') this.fail(this.pos >= this.src.length ? 'a ( is never closed' : `unexpected ${JSON.stringify(this.peek())}`);
      this.pos++;
    }
    return list;
  }

  private combinator(): Combinator | null {
    const c = this.peek();
    if (c === '>' || c === '+' || c === '~') {
      this.pos++;
      this.skipSpace();
      return c;
    }
    return null;
  }

  private parseComplex(relative: boolean): Complex {
    const compounds: Compound[] = [];
    const combinators: Combinator[] = [];
    if (relative) {
      compounds.push(ANCHOR);
      combinators.push(this.combinator() ?? ' ');
    } else if (this.peek() === '>' || this.peek() === '+' || this.peek() === '~') {
      this.fail('a selector cannot start with a combinator');
    }
    compounds.push(this.parseCompound());
    for (;;) {
      const spaced = this.skipSpace();
      const explicit = this.combinator();
      if (explicit !== null) {
        combinators.push(explicit);
        compounds.push(this.parseCompound());
        continue;
      }
      const c = this.peek();
      if (spaced && c !== undefined && c !== ',' && c !== ')') {
        combinators.push(' ');
        compounds.push(this.parseCompound());
        continue;
      }
      return { compounds, combinators };
    }
  }

  private parseCompound(): Compound {
    const start = this.pos;
    let tag: string | null = null;
    if (this.peek() === '*') this.pos++;
    else if (this.identStarts()) tag = this.ident().toLowerCase();
    if (this.peek() === '|') this.fail('namespaces are not supported');
    const tests: Test[] = [];
    for (;;) {
      const c = this.peek();
      if (c === '#') {
        this.pos++;
        tests.push({ kind: 'id', value: this.requiredIdent('an id after #', true) });
      } else if (c === '.') {
        this.pos++;
        tests.push({ kind: 'class', value: this.requiredIdent('a class name after .') });
      } else if (c === '[') {
        tests.push(this.attribute());
      } else if (c === ':') {
        tests.push(...this.pseudo());
      } else break;
    }
    if (this.pos === start) this.fail(this.pos >= this.src.length ? 'a selector is missing' : `unexpected ${JSON.stringify(this.peek())}`);
    return { tag, tests };
  }

  /** True when an identifier starts here: not a digit, nor "-" and a digit. */
  private identStarts(): boolean {
    const c = this.peek();
    if (c === '\\') return true;
    if (c === '-') return this.peek(1) === '-' || this.peek(1) === '\\' || (isNameChar(this.peek(1)) && !/[0-9]/.test(this.peek(1)!));
    return isNameChar(c) && !/[0-9]/.test(c!);
  }

  private requiredIdent(what: string, digitsFirst = false): string {
    if (!digitsFirst && !this.identStarts()) this.fail(`expected ${what}`);
    const value = this.ident();
    if (value === '') this.fail(`expected ${what}`);
    return value;
  }

  /** Name characters and escapes ("\:" or "\31 "). */
  private ident(): string {
    let out = '';
    for (;;) {
      const c = this.peek();
      if (c === '\\') out += this.escape();
      else if (isNameChar(c)) {
        out += c;
        this.pos++;
      } else return out;
    }
  }

  private escape(): string {
    this.pos++;
    const c = this.peek();
    if (c === undefined || c === '\n' || c === '\r' || c === '\f') this.fail('a \\ escapes nothing');
    if (!isHex(c)) {
      this.pos++;
      return c;
    }
    let hex = '';
    while (hex.length < 6 && isHex(this.peek())) hex += this.src[this.pos++];
    if (isSpace(this.src.charCodeAt(this.pos))) this.pos++;
    const code = parseInt(hex, 16);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code);
  }

  private string(): string {
    const quote = this.peek()!;
    this.pos++;
    let out = '';
    for (;;) {
      const c = this.peek();
      if (c === undefined) this.fail('a quoted string is never closed');
      if (c === quote) {
        this.pos++;
        return out;
      }
      if (c === '\\') {
        if (this.peek(1) === '\n') {
          this.pos += 2;
          continue;
        }
        out += this.escape();
        continue;
      }
      out += c;
      this.pos++;
    }
  }

  private attribute(): Test {
    this.pos++;
    this.skipSpace();
    const name = this.requiredIdent('an attribute name after [').toLowerCase();
    if (this.peek() === '|' && this.peek(1) !== '=') this.fail('namespaces are not supported');
    this.skipSpace();
    if (this.peek() === ']') {
      this.pos++;
      return { kind: 'attr', name, op: null, value: '', insensitive: false };
    }
    const two = this.src.slice(this.pos, this.pos + 2);
    let op: AttrOp;
    if (this.peek() === '=') op = '=';
    else if (two === '~=' || two === '|=' || two === '^=' || two === '$=' || two === '*=') op = two;
    else this.fail(this.pos >= this.src.length ? 'a [ is never closed' : `expected ] or an operator such as = in [${name}`);
    this.pos += op.length;
    this.skipSpace();
    const c = this.peek();
    let value: string;
    if (c === '"' || c === "'") value = this.string();
    else {
      value = this.ident();
      if (value === '') this.fail(`expected a value after [${name}${op}`);
    }
    this.skipSpace();
    let insensitive = false;
    const flag = this.peek();
    if ((flag === 'i' || flag === 'I' || flag === 's' || flag === 'S') && !isNameChar(this.peek(1))) {
      insensitive = flag === 'i' || flag === 'I';
      this.pos++;
      this.skipSpace();
    }
    if (this.peek() !== ']') this.fail(this.pos >= this.src.length ? 'a [ is never closed' : `expected ] in [${name}${op}`);
    this.pos++;
    return { kind: 'attr', name, op, value: insensitive ? value.toLowerCase() : value, insensitive };
  }

  private pseudo(): Test[] {
    this.pos++;
    if (this.peek() === ':') this.fail('pseudo-elements such as ::before are not supported');
    const name = this.requiredIdent('a pseudo-class name after :').toLowerCase();
    if (this.peek() !== '(') {
      switch (name) {
        case 'first-child':
          return [{ kind: 'nth', a: 0, b: 1, last: false, ofType: false }];
        case 'last-child':
          return [{ kind: 'nth', a: 0, b: 1, last: true, ofType: false }];
        case 'only-child':
          return [{ kind: 'only', ofType: false }];
        case 'first-of-type':
          return [{ kind: 'nth', a: 0, b: 1, last: false, ofType: true }];
        case 'last-of-type':
          return [{ kind: 'nth', a: 0, b: 1, last: true, ofType: true }];
        case 'only-of-type':
          return [{ kind: 'only', ofType: true }];
        case 'empty':
          return [{ kind: 'empty' }];
        case 'scope':
          return [{ kind: 'scope' }];
        default:
          return this.fail(`:${name} is not a supported pseudo-class`);
      }
    }
    this.pos++;
    if (PSEUDO_LISTS.has(name)) return [{ kind: name === 'not' ? 'not' : 'is', list: this.parseList(false, true) }];
    if (name === 'has') return [{ kind: 'has', list: this.parseList(true, true), cache: new WeakMap() }];
    if (NTH.has(name)) {
      const end = this.src.indexOf(')', this.pos);
      if (end < 0) this.fail('a ( is never closed');
      const [a, b] = this.anPlusB(this.src.slice(this.pos, end), name);
      this.pos = end + 1;
      return [{ kind: 'nth', a, b, last: name.includes('last'), ofType: name.endsWith('of-type') }];
    }
    if (name === 'contains') {
      this.skipSpace();
      let text: string;
      const c = this.peek();
      if (c === '"' || c === "'") {
        text = this.string();
        this.skipSpace();
        if (this.peek() !== ')') this.fail('expected ) after the text of :contains()');
      } else {
        const end = this.src.indexOf(')', this.pos);
        if (end < 0) this.fail('a ( is never closed');
        text = this.src.slice(this.pos, end).trim();
        this.pos = end;
      }
      if (text === '') this.fail(':contains() needs the text to look for');
      this.pos++;
      return [{ kind: 'contains', text }];
    }
    return this.fail(`:${name}() is not a supported pseudo-class`);
  }

  private anPlusB(raw: string, name: string): [number, number] {
    const arg = raw.trim().toLowerCase();
    if (arg === 'odd') return [2, 1];
    if (arg === 'even') return [2, 0];
    const whole = /^[+-]?\d+$/.exec(arg);
    if (whole !== null) return [0, Number(arg)];
    const m = /^([+-]?)(\d*)n(?:\s*([+-])\s*(\d+))?$/.exec(arg);
    if (m === null) this.fail(`:${name}(${raw.trim()}) is not An+B, odd or even`);
    const a = (m[1] === '-' ? -1 : 1) * (m[2] === '' ? 1 : Number(m[2]));
    const b = m[3] === undefined ? 0 : (m[3] === '-' ? -1 : 1) * Number(m[4]);
    return [a, b];
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Matching

function matchesList(el: HtmlElement, list: readonly Complex[], ctx: MatchContext): boolean {
  for (const complex of list) if (matchFrom(el, complex, complex.compounds.length - 1, ctx)) return true;
  return false;
}

/** Right to left: el matches compounds[i], and what is left of it matches through the combinator. */
function matchFrom(el: HtmlElement, complex: Complex, i: number, ctx: MatchContext): boolean {
  if (!matchCompound(el, complex.compounds[i]!, ctx)) return false;
  if (i === 0) return true;
  switch (complex.combinators[i - 1]!) {
    case '>':
      return el.parent !== null && matchFrom(el.parent, complex, i - 1, ctx);
    case ' ':
      for (let p = el.parent; p !== null; p = p.parent) if (matchFrom(p, complex, i - 1, ctx)) return true;
      return false;
    case '+': {
      const before = previousSibling(el);
      return before !== null && matchFrom(before, complex, i - 1, ctx);
    }
    case '~':
      for (let s = previousSibling(el); s !== null; s = previousSibling(s)) if (matchFrom(s, complex, i - 1, ctx)) return true;
      return false;
  }
}

function previousSibling(el: HtmlElement): HtmlElement | null {
  return el.parent === null || el.index === 0 ? null : el.parent.elements[el.index - 1]!;
}

function matchCompound(el: HtmlElement, compound: Compound, ctx: MatchContext): boolean {
  // The page itself is no element: only a bare :scope (a query on the page, or a :has() anchor) reaches it.
  if (el.parent === null) return compound.tag === null && compound.tests.length > 0 && compound.tests.every((t) => t.kind === 'scope') && el === ctx.scope;
  if (compound.tag !== null && el.tagName !== compound.tag) return false;
  for (const test of compound.tests) if (!matchTest(el, test, ctx)) return false;
  return true;
}

function matchTest(el: HtmlElement, test: Test, ctx: MatchContext): boolean {
  switch (test.kind) {
    case 'id':
      return el.getAttribute('id') === test.value;
    case 'class':
      return el.classes.includes(test.value);
    case 'attr':
      return matchAttr(el.getAttribute(test.name), test);
    case 'nth': {
      const position = positionOf(el, test.last, test.ofType);
      if (test.a === 0) return position === test.b;
      const steps = (position - test.b) / test.a;
      return Number.isInteger(steps) && steps >= 0;
    }
    case 'only':
      return positionOf(el, false, test.ofType) === 1 && positionOf(el, true, test.ofType) === 1;
    case 'not':
      return !matchesList(el, test.list, ctx);
    case 'is':
      return matchesList(el, test.list, ctx);
    case 'has': {
      let result = test.cache.get(el);
      if (result === undefined) {
        result = hasMatch(el, test.list);
        test.cache.set(el, result);
      }
      return result;
    }
    case 'contains':
      return el.textContent.includes(test.text);
    case 'empty':
      return el.children.length === 0;
    case 'scope':
      return el === ctx.scope;
  }
}

function matchAttr(actual: string | undefined, test: Extract<Test, { kind: 'attr' }>): boolean {
  if (actual === undefined) return false;
  if (test.op === null) return true;
  const value = test.value;
  const v = test.insensitive ? actual.toLowerCase() : actual;
  switch (test.op) {
    case '=':
      return v === value;
    case '~=':
      return value !== '' && !/\s/.test(value) && v.split(/[\t\n\f\r ]+/).includes(value);
    case '|=':
      return v === value || v.startsWith(`${value}-`);
    case '^=':
      return value !== '' && v.startsWith(value);
    case '$=':
      return value !== '' && v.endsWith(value);
    case '*=':
      return value !== '' && v.includes(value);
  }
}

/** 1-based place among the parent's element children (of the same tag with ofType), from the end with last. */
function positionOf(el: HtmlElement, last: boolean, ofType: boolean): number {
  const siblings = el.parent!.elements;
  if (!ofType) return last ? siblings.length - el.index : el.index + 1;
  let position = 1;
  if (last) {
    for (let k = el.index + 1; k < siblings.length; k++) if (siblings[k]!.tagName === el.tagName) position++;
  } else {
    for (let k = 0; k < el.index; k++) if (siblings[k]!.tagName === el.tagName) position++;
  }
  return position;
}

/** :has(): some element after the anchor (inside it for " " and ">", among its later siblings for "+" and "~") matches. */
function hasMatch(anchor: HtmlElement, list: readonly Complex[]): boolean {
  const ctx: MatchContext = { scope: anchor };
  for (const complex of list) {
    const sideways = complex.combinators[0] === '+' || complex.combinators[0] === '~';
    const roots = sideways ? (anchor.parent?.elements.slice(anchor.index + 1) ?? []) : [anchor];
    for (const root of roots) {
      if (sideways && matchFrom(root, complex, complex.compounds.length - 1, ctx)) return true;
      for (const el of descendantsOf(root)) if (matchFrom(el, complex, complex.compounds.length - 1, ctx)) return true;
    }
  }
  return false;
}
