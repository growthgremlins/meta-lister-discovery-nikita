import {
  missing,
  observed,
  type ExtractionResult,
  type FetchedPage,
  type Field,
  type InventoryRunContext,
  type InventorySource,
  type RawEvidence,
} from '../../../model.js';
import { evidenceAt, htmlToText, normalizePhotos, type Where } from '../../../normalize/index.js';
import {
  blankVehicle,
  checkConfig,
  fillTemplate,
  MAPPED_FIELDS,
  normalizeMapped,
  PageReader,
  setField,
  snippetsOf,
  type MappedField,
} from '../shared.js';
import { WebsiteHtmlSourceConfigSchema, type FieldMap, type PhotosSelector, type WebsiteHtmlSourceConfig } from './config.js';
import { parseHtml, type HtmlElement } from './dom.js';
import { TimedRegex } from './regex.js';

export { WebsiteHtmlSourceConfigSchema, type WebsiteHtmlSourceConfig } from './config.js';

/*
 * The website_html adapter: reads a dealership's own result pages and vehicle pages with the CSS selectors staff wrote
 * for that site (config.ts). It walks the result pages (by page number or by the next-page link, never past the
 * pagination limit or the run's maxPages), reads each card, follows the card's link to the vehicle page once, and takes
 * a field from the vehicle page when it is there, else from the card. Every page comes through ctx.fetchPage, the safe
 * fetcher. A field the selectors do not find is missing, never guessed.
 */

type Side = 'card' | 'vdp';
type Fields = Map<MappedField, Field<unknown>>;

const NOT_ON_HOST = "not on the source's host";

class HtmlRun {
  private readonly reader: PageReader<WebsiteHtmlSourceConfig>;
  private readonly config: WebsiteHtmlSourceConfig;
  /** Vehicle pages already read this run: a card listed on two result pages is read once. */
  private readonly seenVdps = new Set<string>();
  /** The config's field patterns, each compiled once a run: one that ran past its time limit is not run again. */
  private readonly regexes = new Map<string, TimedRegex>();

  constructor(private readonly ctx: InventoryRunContext<WebsiteHtmlSourceConfig>) {
    this.reader = new PageReader(ctx);
    this.config = ctx.config;
  }

  async run(): Promise<ExtractionResult> {
    const { search } = this.config;
    const pagination = search.pagination;
    const limit = pagination.type === 'none' ? 1 : pagination.maxPages;
    const visited = new Set<string>();
    let pageNumber = search.firstPage;
    const first = this.searchPage(pageNumber);
    let url: string | null = first;
    let read = 0;
    /** Result pages read and the cards on them: a run that read result pages and matched no card says so. */
    let resultPages = 0;
    let cardsMatched = 0;

    while (url !== null) {
      if (read >= limit) {
        this.reader.fail({ code: 'PAGE_LIMIT', url, detail: `stopped at pagination.maxPages ${limit}: result pages from this one on not read` });
        break;
      }
      read++;
      visited.add(url);
      const got = await this.reader.get(url, 'text/html', () => 'this result page and the ones after it not read');
      if (got === null) break;
      if ('error' in got) {
        this.reader.fail(got.error, got.cause);
        break;
      }
      resultPages++;
      const root = parseHtml(got.page.body);
      const cards = root.querySelectorAll(this.config.card.selector);
      cardsMatched += cards.length;
      const fresh = await this.readCards(got.page, cards);
      if (this.reader.stopped) break;

      if (pagination.type === 'none') url = null;
      else if (pagination.type === 'page') {
        // A page with no card, or only cards already read, is past the end (many sites repeat their last page).
        if (fresh === 0) url = null;
        else url = this.searchPage(++pageNumber);
      } else {
        const href = root.querySelector(pagination.selector)?.getAttribute('href')?.trim();
        const next = href ? this.reader.onSource(href, got.page.url) : null;
        url = next !== null && !visited.has(next.href) ? next.href : null;
      }
    }
    // A site that lists no vehicle looks the same as a card selector that no longer fits it, so a run that matched no
    // card is not a complete run with nothing in it (sync would mark every vehicle gone); staff check the selector.
    if (resultPages > 0 && cardsMatched === 0) {
      const pages = resultPages === 1 ? `the result page ${first}` : `the ${resultPages} result pages read from ${first}`;
      return this.reader.result(
        `NO_CARDS: no element on ${pages} matches the card selector ${JSON.stringify(this.config.card.selector)} (the site may list no vehicles, or the selector no longer fits it)`,
      );
    }
    return this.reader.result();
  }

  private searchPage(page: number): string {
    return new URL(fillTemplate(this.config.search.url, { page }), this.reader.base).href;
  }

  /** Reads the cards of one result page; returns how many were not seen before. */
  private async readCards(listing: FetchedPage, cards: HtmlElement[]): Promise<number> {
    const { card, vdp } = this.config;
    let fresh = 0;
    for (const [i, element] of cards.entries()) {
      if (this.reader.stopped) break;
      let vdpUrl: URL | null = null;
      let sourceUrl: Field<string> = missing();
      if (card.vdpLink !== undefined) {
        const where = { url: listing.url, locator: `card: ${card.vdpLink.selector}@${card.vdpLink.attribute}` };
        const href = element.querySelector(card.vdpLink.selector)?.getAttribute(card.vdpLink.attribute)?.trim() ?? '';
        if (href === '') sourceUrl = missing(evidenceAt(where));
        else {
          vdpUrl = this.reader.onSource(href, listing.url);
          sourceUrl = vdpUrl === null ? missing(evidenceAt(where, href, NOT_ON_HOST)) : observed(vdpUrl.href, evidenceAt(where, href));
        }
      }
      if (vdpUrl !== null) {
        if (this.seenVdps.has(vdpUrl.href)) continue;
        this.seenVdps.add(vdpUrl.href);
      }
      fresh++;

      const cardFields = this.readFields(element, card.fields, 'card', listing.url);
      const cardPhotos = card.photos === undefined ? null : readPhotos(element, card.photos, 'card', listing.url);
      let page: FetchedPage | null = null;
      let pageFields: Fields = new Map();
      let pagePhotos: Field<unknown> | null = null;
      if (vdp !== undefined && vdpUrl !== null) {
        const got = await this.reader.get(vdpUrl.href, 'text/html', () => 'this vehicle page and the rest of the source not read');
        if (got === null) break;
        if ('error' in got) {
          this.reader.fail(got.error, got.cause);
          continue;
        }
        page = got.page;
        const root = parseHtml(page.body);
        pageFields = this.readFields(root, vdp.fields, 'vdp', page.url);
        pagePhotos = vdp.photos === undefined ? null : readPhotos(root, vdp.photos, 'vdp', page.url);
      }

      const vehicle = blankVehicle(this.ctx.now());
      for (const name of MAPPED_FIELDS) setField(vehicle, name, pick(pageFields.get(name), cardFields.get(name)));
      setField(vehicle, 'photos', pick(pagePhotos ?? undefined, cardPhotos ?? undefined));
      setField(vehicle, 'sourceUrl', sourceUrl);
      const evidence: RawEvidence = {
        urls: page === null ? [listing.url] : [listing.url, page.url],
        pageSha256: (page ?? listing).sha256,
        snippets: snippetsOf(vehicle),
      };
      this.reader.keep(vehicle, evidence, listing.url, `result card ${i + 1} on ${listing.url}`);
    }
    return fresh;
  }

  /** Each mapped field as one side of the record (the card or the vehicle page) shows it. */
  private readFields(scope: HtmlElement, fields: FieldMap, side: Side, url: string): Fields {
    const out: Fields = new Map();
    const now = this.ctx.now();
    for (const name of MAPPED_FIELDS) {
      const spec = fields[name];
      if (spec === undefined) continue;
      const where: Where = { url, locator: `${side}: ${spec.selector}${spec.attribute === undefined ? '' : `@${spec.attribute}`}` };
      const elements = spec.all ? scope.querySelectorAll(spec.selector) : [scope.querySelector(spec.selector)].filter((e): e is HtmlElement => e !== null);
      if (elements.length === 0) {
        out.set(name, missing(evidenceAt(where)));
        continue;
      }
      const raws = elements.map((el) => rawOf(el, name, spec.attribute));
      if (spec.regex === undefined) {
        out.set(name, normalizeMapped(name, name === 'features' ? raws : raws.join(' '), where, now));
        continue;
      }
      const got = this.regexFor(spec.regex).match(raws);
      if ('failed' in got) {
        // A pattern too slow to use is a config problem, said once: the run is incomplete, so sync takes no vehicle as
        // gone from it, and the field is missing on this card and every card after it.
        if (got.first) {
          const detail = `${side}.fields.${name}: regex ${spec.regex} ${got.failed} on a value on this page and is not used for the rest of the run`;
          this.reader.fail({ code: 'PARSE_FAILED', url, detail });
        }
        const rule = `regex ${spec.regex} ${got.failed}${got.first ? '' : ' earlier in this run'}; not used`;
        out.set(name, missing(evidenceAt(where, raws.join(' '), rule)));
        continue;
      }
      const matched = got.matches.filter((m): m is string => m !== null);
      if (matched.length === 0) {
        out.set(name, missing(evidenceAt(where, raws.join(' '), `regex ${spec.regex} does not match`)));
        continue;
      }
      out.set(name, normalizeMapped(name, name === 'features' ? matched : matched.join(' '), where, now));
    }
    return out;
  }

  private regexFor(source: string): TimedRegex {
    let re = this.regexes.get(source);
    if (re === undefined) {
      re = new TimedRegex(source);
      this.regexes.set(source, re);
    }
    return re;
  }
}

/** The raw value of one element: an attribute, the markup of a description, or the element's text. */
function rawOf(element: HtmlElement, name: MappedField, attribute: string | undefined): string {
  if (attribute !== undefined) return element.getAttribute(attribute)?.trim() ?? '';
  return name === 'description' ? element.innerHTML : htmlToText(element.innerHTML);
}

/** The gallery: each element's attribute, ordered by its order attribute (elements without one keep page order, last). */
function readPhotos(scope: HtmlElement, spec: PhotosSelector, side: Side, url: string): Field<unknown> {
  const where: Where = { url, locator: `${side}: ${spec.selector}@${spec.attribute}` };
  const listed = scope.querySelectorAll(spec.selector).map((el, index) => {
    const order = spec.orderAttribute === undefined ? undefined : el.getAttribute(spec.orderAttribute)?.trim();
    const rank = order === undefined || order === '' ? Number.NaN : Number(order);
    return { src: el.getAttribute(spec.attribute)?.trim() ?? '', rank: Number.isFinite(rank) ? rank : Number.POSITIVE_INFINITY, index };
  });
  listed.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return normalizePhotos(
    listed.map((p) => p.src),
    where,
  );
}

/**
 * The vehicle page's value when it has one, else the card's; when neither has a value, the one that saw something on
 * the page (a "Call for Price", an invalid VIN) so its evidence is kept, the vehicle page first.
 */
function pick(page: Field<unknown> | undefined, card: Field<unknown> | undefined): Field<unknown> {
  const sides = [page, card].filter((f): f is Field<unknown> => f !== undefined);
  return sides.find((f) => f.value !== null) ?? sides.find((f) => f.evidence?.snippet !== undefined) ?? sides[0] ?? missing();
}

export function createHtmlSource(): InventorySource<WebsiteHtmlSourceConfig> {
  return {
    kind: 'website_html',
    validateConfig: (raw) => checkConfig(WebsiteHtmlSourceConfigSchema, raw),
    run: (ctx) => new HtmlRun(ctx).run(),
  };
}
