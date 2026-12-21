import {
  missing,
  observed,
  VEHICLE_FIELDS,
  type ExtractionResult,
  type FetchedPage,
  type Field,
  type InventoryRunContext,
  type InventorySource,
  type RawEvidence,
} from '../../../model.js';
import { evidenceAt, normalizeAvailabilityByValues, normalizePhotos, type Where } from '../../../normalize/index.js';
import {
  blankVehicle,
  checkConfig,
  fillTemplate,
  MAPPED_FIELDS,
  normalizeMapped,
  PageReader,
  setField,
  snippetsOf,
  sourceKeyOf,
} from '../shared.js';
import { WebsiteJsonSourceConfigSchema, type WebsiteJsonSourceConfig } from './config.js';
import { embeddedJson } from './embedded.js';

export { embeddedJson } from './embedded.js';
export { WebsiteJsonSourceConfigSchema, type WebsiteJsonSourceConfig } from './config.js';

/*
 * The website_json adapter: reads the public inventory endpoint a dealership's JavaScript-rendered pages call
 * themselves (the address their own script fetches, as staff found it), page by page, with the dot paths staff wrote
 * for it (config.ts). Every page comes through ctx.fetchPage, the safe fetcher; the run never executes the site's
 * scripts. A field the paths do not find is missing, never guessed.
 *
 * With `embedded` in the config the "endpoint" is the site's listing page itself, and the document is the JSON value
 * the page carries after the configured marker (embedded.ts); everything after that step is the same.
 *
 * A site that only renders its inventory by running JavaScript and has no such public endpoint is an
 * UNSUPPORTED_SOURCE: this adapter does not drive a browser, and the probe (../../probe) reports it as such.
 */

const NOT_ON_HOST = "not on the source's host";

/**
 * A site now and then answers one page of a run without its list while the pages around it are fine (Pilot Dealer: 9 of
 * 187 runs, #411), and a run cut short there holds every new post until the next one. So such a page is read again
 * after each of these waits: they are for the whole run, not for each page. Only a page the site did serve is read
 * again; a challenge, a refusal or a failed request never is (D24).
 */
const REREAD_WAITS_MS: readonly number[] = [15_000, 45_000];

/** A key, a list index, or a filter: the first entry of a list of objects whose property `key` reads `value`. */
export type Segment = string | number | { key: string; value: string };

/**
 * A dot path as keys, indexes and filters: "media.photos[0].url" is media, photos, 0, url, and
 * "attributes[name=odometer].value" is attributes, {name reads odometer}, value.
 */
export function segmentsOf(path: string): Segment[] {
  const out: Segment[] = [];
  for (const part of path.split('.')) {
    const m = /^([^[]+)((?:\[(?:\d+|[^\][=]+=[^\][=]+)\])*)$/.exec(part);
    if (m === null) return [part];
    out.push(m[1]!);
    for (const [, inner] of m[2]!.matchAll(/\[([^\][]+)\]/g)) {
      const eq = inner!.indexOf('=');
      if (eq === -1) out.push(Number(inner));
      else out.push({ key: inner!.slice(0, eq), value: inner!.slice(eq + 1) });
    }
  }
  return out;
}

/** True when `entry` is an object whose own property `key` is text, a number or a boolean that reads `value`. */
function reads(entry: unknown, key: string, value: string): boolean {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry) || !Object.hasOwn(entry, key)) return false;
  const held = (entry as Record<string, unknown>)[key];
  return (typeof held === 'string' || typeof held === 'number' || typeof held === 'boolean') && String(held) === value;
}

/** The value at a dot path, or undefined when any step of it is not there. */
export function valueAt(doc: unknown, path: string): unknown {
  let at: unknown = doc;
  for (const segment of segmentsOf(path)) {
    if (typeof segment === 'number') {
      if (!Array.isArray(at)) return undefined;
      at = at[segment];
    } else if (typeof segment === 'object') {
      if (!Array.isArray(at)) return undefined;
      at = at.find((entry) => reads(entry, segment.key, segment.value));
    } else {
      if (at === null || typeof at !== 'object' || Array.isArray(at) || !Object.hasOwn(at, segment)) return undefined;
      at = (at as Record<string, unknown>)[segment];
    }
  }
  return at;
}

function countOf(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
}

class JsonRun {
  private readonly reader: PageReader<WebsiteJsonSourceConfig>;
  private readonly config: WebsiteJsonSourceConfig;
  /**
   * The records kept this run, by source key and then by their field values. The same record listed on two pages (the
   * offsets shift while a run reads) is kept once; two different records with one key (two cars without a VIN that
   * share a stock number) are both kept, as the structured adapter does, and sync decides between them
   * (DUPLICATE_IN_SOURCE).
   */
  private readonly seenKeys = new Map<string, Set<string>>();

  constructor(private readonly ctx: InventoryRunContext<WebsiteJsonSourceConfig>) {
    this.reader = new PageReader(ctx);
    this.config = ctx.config;
  }

  async run(): Promise<ExtractionResult> {
    const p = this.config.pagination;
    const limit = p.type === 'none' ? 1 : p.maxPages;
    const size = p.type === 'offset' ? p.limit : p.type === 'page' ? p.pageSize : undefined;
    let page = p.type === 'page' ? p.firstPage : 0;
    let offset = p.type === 'offset' ? p.start : 0;
    let cursor = p.type === 'cursor' ? p.firstCursor : '';
    const cursors = new Set<string>([cursor]);
    let seen = 0;
    let read = 0;
    let rereads = 0;
    /** The first list read: a run whose lists hold no item at all says so. */
    let firstList: string | undefined;

    for (;;) {
      const values: Record<string, string | number> = { page, offset, cursor };
      if (size !== undefined) values.limit = size;
      const url = new URL(fillTemplate(this.config.endpoint.url, values), this.reader.base).href;
      if (read >= limit) {
        this.reader.fail({ code: 'PAGE_LIMIT', url, detail: `stopped at pagination.maxPages ${limit}: endpoint pages from this one on not read` });
        break;
      }
      read++;
      // An embedded source's page is an HTML document, so it is asked for and type-checked as one.
      const accept = this.config.embedded === undefined ? 'application/json' : 'text/html';
      const unread = () => 'this endpoint page and the ones after it not read';
      let got = await this.reader.get(url, accept, unread);
      let list = got !== null && 'page' in got ? this.listOn(got.page) : null;
      // Not on the first page: a config that does not fit the site fails there, and reading again would not help.
      while (
        list !== null &&
        'problem' in list &&
        firstList !== undefined &&
        rereads < REREAD_WAITS_MS.length &&
        this.reader.pagesFetched < this.config.maxPages
      ) {
        await this.ctx.pause(REREAD_WAITS_MS[rereads++]!);
        got = await this.reader.get(url, accept, unread);
        list = got !== null && 'page' in got ? this.listOn(got.page) : null;
      }
      if (got === null) break;
      if ('error' in got) {
        this.reader.fail(got.error, got.cause);
        break;
      }
      if (list === null) break;
      if ('problem' in list) {
        this.parseFailed(got.page, list.problem);
        break;
      }
      const { doc, items } = list;
      firstList ??= got.page.url;
      seen += items.length;
      this.readItems(got.page, items);
      if (this.reader.stopped) break;

      const total = this.config.totalPath === undefined ? undefined : countOf(valueAt(doc, this.config.totalPath));
      let ended = p.type === 'none' || items.length === 0 || (total !== undefined && seen >= total) || (size !== undefined && items.length < size);
      if (!ended && p.type === 'cursor') {
        const next = valueAt(doc, p.nextPath);
        if (next === undefined || next === null || next === '') ended = true;
        else if (typeof next !== 'string' && typeof next !== 'number') {
          this.parseFailed(got.page, `the cursor at ${p.nextPath} is neither text nor a number`);
          break;
        } else if (cursors.has(String(next))) {
          this.parseFailed(got.page, `the cursor ${JSON.stringify(String(next))} at ${p.nextPath} repeats; the pages after it not read`);
          break;
        } else {
          cursor = String(next);
          cursors.add(cursor);
        }
      }
      if (ended) {
        if (total !== undefined && seen < total) {
          this.parseFailed(got.page, `the endpoint ended after ${seen} of the ${total} items it announced at ${this.config.totalPath}`);
        }
        break;
      }
      page++;
      offset += size ?? items.length;
    }
    // An endpoint that lists nothing looks the same as one that no longer fits the config, so a run that read a list
    // and found no item is not a complete run with nothing in it (sync would mark every vehicle gone).
    if (firstList !== undefined && seen === 0) {
      const at = this.config.itemsPath === undefined ? 'in the body' : `at ${this.config.itemsPath}`;
      return this.reader.result(
        `NO_ITEMS: the endpoint page ${firstList} lists no items ${at} (the dealership may list no vehicles, or the endpoint or items path no longer fits it)`,
      );
    }
    return this.reader.result();
  }

  /** The page's document and its list of items, or why there is none. */
  private listOn(page: FetchedPage): { doc: unknown; items: unknown[] } | { problem: string } {
    const embedded = this.config.embedded;
    let doc: unknown;
    if (embedded !== undefined) {
      const found = embeddedJson(page.body, embedded.after);
      if (!found.ok) return { problem: `embedded data not read: ${found.problem}` };
      doc = found.doc;
    } else {
      try {
        doc = JSON.parse(page.body);
      } catch (error) {
        return { problem: `the endpoint answered with a body that is not JSON (${(error as Error).message})` };
      }
    }
    const items = this.config.itemsPath === undefined ? doc : valueAt(doc, this.config.itemsPath);
    return Array.isArray(items) ? { doc, items } : { problem: `${this.config.itemsPath ?? 'the body'} is not a list of items` };
  }

  private parseFailed(page: FetchedPage, detail: string): void {
    this.reader.fail({ code: 'PARSE_FAILED', url: page.url, detail });
  }

  private readItems(page: FetchedPage, items: unknown[]): void {
    const now = this.ctx.now();
    const prefix = this.config.itemsPath ?? '';
    for (const [i, item] of items.entries()) {
      const what = `item ${i + 1} on ${page.url}`;
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        this.reader.fail({ code: 'RECORD_INVALID', url: page.url, detail: `${what} is not an object` });
        continue;
      }
      const at = (path: string): Where => ({ url: page.url, locator: `${prefix}[${i}].${path}` });
      const vehicle = blankVehicle(now);
      const currency = this.config.currencyPath === undefined ? undefined : valueAt(item, this.config.currencyPath);
      for (const name of MAPPED_FIELDS) {
        const paths = this.config.fields[name];
        if (paths === undefined) continue;
        // The first path that gives a usable value is the field's. When none does, the field is missing with the
        // evidence of the first path that held something unusable ("PLEASE_CALL", say), else of the first path.
        let chosen: Field<unknown> | undefined;
        let unusable: Field<unknown> | undefined;
        for (const path of typeof paths === 'string' ? [paths] : paths) {
          const values = name === 'availability' ? this.config.availabilityValues : undefined;
          const field =
            values !== undefined
              ? normalizeAvailabilityByValues(valueAt(item, path), at(path), values)
              : normalizeMapped(name, valueAt(item, path), at(path), now, name === 'priceCents' ? currency : undefined);
          if (field.provenance !== 'missing') {
            chosen = field;
            break;
          }
          if (unusable === undefined || (unusable.evidence?.snippet === undefined && field.evidence?.snippet !== undefined)) unusable = field;
        }
        setField(vehicle, name, chosen ?? unusable!);
      }
      if (this.config.photos !== undefined) setField(vehicle, 'photos', this.readPhotos(item, at));
      if (this.config.sourceUrlPath !== undefined) setField(vehicle, 'sourceUrl', this.readSourceUrl(item, at(this.config.sourceUrlPath), page.url));

      const key = sourceKeyOf(vehicle);
      if (key !== null) {
        const values = JSON.stringify(VEHICLE_FIELDS.map((name) => vehicle[name].value));
        const kept = this.seenKeys.get(key) ?? new Set<string>();
        if (kept.has(values)) continue;
        kept.add(values);
        this.seenKeys.set(key, kept);
      }
      const evidence: RawEvidence = { urls: [page.url], pageSha256: page.sha256, snippets: snippetsOf(vehicle) };
      this.reader.keep(vehicle, evidence, page.url, what);
    }
  }

  /** The photo list, ordered by orderPath when set (entries without an order keep their place, last). */
  private readPhotos(item: object, at: (path: string) => Where): Field<unknown> {
    const spec = this.config.photos!;
    const where = at(spec.urlPath === undefined ? spec.path : `${spec.path}[].${spec.urlPath}`);
    const raw = valueAt(item, spec.path);
    const entries = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
    const listed = entries.flatMap((entry, index) => {
      const src = spec.urlPath === undefined ? entry : valueAt(entry, spec.urlPath);
      if (typeof src !== 'string') return [];
      const order = spec.orderPath === undefined ? undefined : valueAt(entry, spec.orderPath);
      const rank = typeof order === 'number' || (typeof order === 'string' && order.trim() !== '') ? Number(order) : Number.NaN;
      return [{ src: src.trim(), rank: Number.isFinite(rank) ? rank : Number.POSITIVE_INFINITY, index }];
    });
    listed.sort((a, b) => a.rank - b.rank || a.index - b.index);
    return normalizePhotos(
      listed.map((p) => p.src),
      where,
    );
  }

  private readSourceUrl(item: object, where: Where, pageUrl: string): Field<unknown> {
    const raw = valueAt(item, this.config.sourceUrlPath!);
    const href = typeof raw === 'string' ? raw.trim() : '';
    if (href === '') return missing(evidenceAt(where));
    const url = this.reader.onSource(href, pageUrl);
    return url === null ? missing(evidenceAt(where, href, NOT_ON_HOST)) : observed(url.href, evidenceAt(where, href));
  }
}

export function createJsonSource(): InventorySource<WebsiteJsonSourceConfig> {
  return {
    kind: 'website_json',
    validateConfig: (raw) => checkConfig(WebsiteJsonSourceConfigSchema, raw),
    run: (ctx) => new JsonRun(ctx).run(),
  };
}
