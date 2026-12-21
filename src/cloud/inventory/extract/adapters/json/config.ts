import { z } from 'zod';
import { MAPPED_AVAILABILITIES, SOURCE_PATH, SOURCE_PATH_PROBLEM } from '../../../model.js';
import { availabilityValueKey } from '../../../normalize/index.js';
import { MAPPED_FIELDS, placeholdersOf } from '../shared.js';

/*
 * The website_json config: written by staff for one dealership site after watching which public inventory endpoint
 * the site's own pages call, never guessed. It says where that endpoint is and how it pages, where the list of
 * vehicles sits in each answer, and where each field sits in one vehicle, as dot paths ("pricing.internet",
 * "media.photos[0]", "attributes[name=odometer].value").
 *
 * Some sites have no such endpoint and instead write the same data into their listing pages, as a JSON value their
 * own script assigns to a variable. `embedded` says so: the "endpoint" is then the listing page, and the document is
 * the JSON value that follows a marker text in it (embedded.ts).
 */

/** One [n] index or one [key=value] filter after a key. */
const SELECTOR = String.raw`\[(?:\d+|[A-Za-z_$][\w$]*=[\w-]+)\]`;
const STEP = String.raw`[\w$-]+(?:${SELECTOR})*`;
/**
 * A dot path into a JSON document: keys separated by dots, each optionally followed by [n] (the n-th entry of a list)
 * or [key=value] (the first entry of a list of objects whose property `key` reads `value`).
 */
export const DOT_PATH = new RegExp(String.raw`^${STEP}(?:\.${STEP})*$`);
const DOT_PATH_PROBLEM = 'not a dot path (keys separated by dots, [n] for an index, [key=value] for the first list entry whose key reads value)';
const dotPath = z.string().trim().min(1).max(200).regex(DOT_PATH, DOT_PATH_PROBLEM);
/** One dot path, or up to four tried in order: the first that gives a usable value is the field's. */
const fieldPaths = z.union([dotPath, z.array(dotPath).min(1).max(4)], {
  errorMap: () => ({ message: `${DOT_PATH_PROBLEM}, nor a list of 1 to 4 of them` }),
});
const pageCount = z.number().int().min(1).max(1000);
const pageSize = z.number().int().min(1).max(1000);

const PLACEHOLDERS = ['page', 'offset', 'limit', 'cursor'] as const;

/** A path on the source's own origin (SOURCE_PATH) whose placeholders are among {page} {offset} {limit} {cursor}. */
const endpointUrl = z
  .string()
  .max(500)
  .regex(SOURCE_PATH, SOURCE_PATH_PROBLEM)
  .refine(
    (url) => placeholdersOf(url).every((p) => (PLACEHOLDERS as readonly string[]).includes(p)),
    'the only placeholders an endpoint URL may hold are {page}, {offset}, {limit} and {cursor}',
  );

const PaginationSchema = z.discriminatedUnion('type', [
  /** One answer holds the whole inventory. */
  z.object({ type: z.literal('none') }).strict(),
  /** {page} counts up from firstPage until an empty page, a page shorter than pageSize, or the announced total. */
  z.object({ type: z.literal('page'), firstPage: z.number().int().min(0).max(1_000_000).default(1), pageSize: pageSize.optional(), maxPages: pageCount.default(50) }).strict(),
  /** {offset} counts up from start by limit until an empty or short page, or the announced total. */
  z.object({ type: z.literal('offset'), limit: pageSize, start: z.number().int().min(0).max(10_000_000).default(0), maxPages: pageCount.default(50) }).strict(),
  /** {cursor} is the value at nextPath in the previous answer, until it is null or empty. */
  z.object({ type: z.literal('cursor'), nextPath: dotPath, firstCursor: z.string().max(500).default(''), maxPages: pageCount.default(50) }).strict(),
]);

export const WebsiteJsonSourceConfigSchema = z
  .object({
    /** Upper bound on endpoint pages per run; reaching it makes the run incomplete. */
    maxPages: pageCount.default(200),
    /** Polite delay between two requests to the source. */
    minDelayMs: z.number().int().min(250).max(60_000).default(1000),
    endpoint: z.object({ url: endpointUrl }).strict(),
    pagination: PaginationSchema.default({ type: 'none' }),
    /**
     * Set when the endpoint is an HTML page that carries the data inside a script: the document is the first complete
     * JSON object or list that starts after the first occurrence of this literal text in the page. The text must be
     * specific enough that nothing before the data matches it.
     */
    embedded: z.object({ after: z.string().min(1).max(200) }).strict().optional(),
    /** Where the list of vehicles is in each answer; absent when the answer is the list itself. */
    itemsPath: dotPath.optional(),
    /** Where the answer gives the inventory's total item count, when it does. */
    totalPath: dotPath.optional(),
    /**
     * Vehicle field name to its dot path within one item, or to a list of dot paths tried in order (a price a site
     * keeps in different places, say). Photos and the vehicle page address are read separately.
     */
    fields: z.record(z.enum(MAPPED_FIELDS), fieldPaths).default({}),
    /**
     * The source's own availability words, when it has some the generic rule does not know: each text (compared
     * trimmed and without case) to the availability it means. When set, it replaces the generic rule for this source:
     * a text it does not name reads as UNKNOWN. Dealer.com: {"in_transit_at_factory": "IN_TRANSIT"}.
     */
    availabilityValues: z
      .record(
        z.string().max(100).refine((text) => availabilityValueKey(text) !== '', 'an availability value text must not be blank'),
        z.enum(MAPPED_AVAILABILITIES),
      )
      .refine((values) => Object.keys(values).length >= 1 && Object.keys(values).length <= 50, 'availabilityValues names 1 to 50 texts')
      .optional(),
    /** The price's currency within one item (US dollars when absent). */
    currencyPath: dotPath.optional(),
    /** The photo list within one item: each entry a URL, or an object with the URL at urlPath and its place at orderPath. */
    photos: z.object({ path: dotPath, urlPath: dotPath.optional(), orderPath: dotPath.optional() }).strict().optional(),
    /** The vehicle's own page on the dealer site, within one item. */
    sourceUrlPath: dotPath.optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const held = placeholdersOf(config.endpoint.url);
    const problem = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endpoint', 'url'], message });
    const p = config.pagination;
    const needs = p.type === 'page' ? 'page' : p.type === 'offset' ? 'offset' : p.type === 'cursor' ? 'cursor' : null;
    if (needs !== null && !held.includes(needs)) problem(`${p.type} pagination needs {${needs}} in the endpoint URL`);
    for (const other of ['page', 'offset', 'cursor'] as const) {
      if (other !== needs && held.includes(other)) problem(`{${other}} is only filled in by ${other} pagination`);
    }
    const size = p.type === 'offset' ? p.limit : p.type === 'page' ? p.pageSize : undefined;
    if (held.includes('limit') && size === undefined) problem('{limit} needs pagination.limit (offset) or pagination.pageSize (page)');
    if (config.availabilityValues !== undefined) {
      const valuesProblem = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['availabilityValues'], message });
      if (config.fields.availability === undefined) valuesProblem('availabilityValues needs fields.availability, the path it reads');
      const seen = new Set<string>();
      for (const text of Object.keys(config.availabilityValues)) {
        const key = availabilityValueKey(text);
        if (seen.has(key)) valuesProblem(`"${text}" is named twice (texts are compared trimmed and without case)`);
        seen.add(key);
      }
    }
  });

export type WebsiteJsonSourceConfig = z.output<typeof WebsiteJsonSourceConfigSchema>;
