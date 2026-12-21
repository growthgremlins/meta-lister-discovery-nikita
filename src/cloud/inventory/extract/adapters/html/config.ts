import { z } from 'zod';
import { SOURCE_PATH, SOURCE_PATH_PROBLEM } from '../../../model.js';
import { compiles, MAPPED_FIELDS, placeholdersOf } from '../shared.js';
import { compileSelector, SelectorError } from './dom.js';

/*
 * The website_html config: written by staff for one dealership site after looking at its pages, never guessed. It
 * says where the result pages are and how they page, which element is one vehicle card, where the link to the
 * vehicle's own page is, and where each field sits on the card and on the vehicle page (the vehicle page wins).
 */

/** A selector the HTML reader can read (the set it supports is listed in ./dom.ts); the problem says what is wrong. */
const selector = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .superRefine((value, ctx) => {
    try {
      compileSelector(value);
    } catch (e) {
      if (!(e instanceof SelectorError)) throw e;
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `not a CSS selector the HTML reader accepts: ${e.message}` });
    }
  });
const attribute = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z_:][-A-Za-z0-9_:.]*$/, 'not an attribute name');
const regex = z.string().min(1).max(200).refine(compiles, 'not a regular expression that compiles');
/** At most this many result pages per run unless the config says otherwise. */
const pageCount = z.number().int().min(1).max(1000);

/** A path on the source's own origin (SOURCE_PATH, the rule of listingPaths) with "{page}" as its only placeholder. */
const searchUrl = z
  .string()
  .max(500)
  .regex(SOURCE_PATH, SOURCE_PATH_PROBLEM)
  .refine((url) => placeholdersOf(url).every((p) => p === 'page'), 'the only placeholder a search URL may hold is {page}');

/** A string is shorthand for { selector }. */
const asSelector = (value: unknown) => (typeof value === 'string' ? { selector: value } : value);

/**
 * Where one field sits: the first element `selector` matches (every one with `all`, for a features list), its text
 * or its `attribute`, then `regex` applied to that (group 1 when it has one, else the whole match). A regex that runs
 * longer than REGEX_TIME_LIMIT_MS on a field's values is not used for the rest of the run (regex.ts).
 */
const FieldSelectorSchema = z.preprocess(
  asSelector,
  z
    .object({
      selector,
      attribute: attribute.optional(),
      regex: regex.optional(),
      all: z.boolean().default(false),
    })
    .strict(),
);

/** A field map: vehicle field name to where it sits. Photos and the vehicle page address are read separately. */
const FieldMapSchema = z.record(z.enum(MAPPED_FIELDS), FieldSelectorSchema).default({});

/** The photo gallery: every element `selector` matches, its `attribute`, in the order of `orderAttribute` if set. */
const PhotosSchema = z
  .object({
    selector,
    attribute: attribute.default('src'),
    /** A numeric attribute giving each photo's place (data-index, say); elements without it keep page order, last. */
    orderAttribute: attribute.optional(),
  })
  .strict();

const PaginationSchema = z.discriminatedUnion('type', [
  /** One result page. */
  z.object({ type: z.literal('none') }).strict(),
  /** {page} counts up from firstPage until a page has no new card, or maxPages pages have been read. */
  z.object({ type: z.literal('page'), maxPages: pageCount.default(50) }).strict(),
  /** The href of the element `selector` matches leads to the next page, until there is none or maxPages are read. */
  z.object({ type: z.literal('nextLink'), selector, maxPages: pageCount.default(50) }).strict(),
]);

export const WebsiteHtmlSourceConfigSchema = z
  .object({
    /** Upper bound on pages per run, result and vehicle pages together; reaching it makes the run incomplete. */
    maxPages: pageCount.default(200),
    /** Polite delay between two requests to the source. */
    minDelayMs: z.number().int().min(250).max(60_000).default(1000),
    search: z
      .object({
        url: searchUrl,
        firstPage: z.number().int().min(0).max(1_000_000).default(1),
        pagination: PaginationSchema.default({ type: 'none' }),
      })
      .strict()
      .superRefine((search, ctx) => {
        if (search.pagination.type === 'page' && !placeholdersOf(search.url).includes('page')) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['url'], message: 'page pagination needs {page} in the search URL' });
        }
      }),
    card: z
      .object({
        /** One vehicle on a result page. */
        selector,
        /** The link to the vehicle's own page (its href unless `attribute` says otherwise). */
        vdpLink: z.preprocess(asSelector, z.object({ selector, attribute: attribute.default('href') }).strict()).optional(),
        fields: FieldMapSchema,
        photos: PhotosSchema.optional(),
      })
      .strict(),
    /** What the vehicle page adds; a value found there wins over the card's. */
    vdp: z.object({ fields: FieldMapSchema, photos: PhotosSchema.optional() }).strict().optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.vdp !== undefined && config.card.vdpLink === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vdp'], message: 'vehicle-page fields need card.vdpLink to find the vehicle page' });
    }
  });

export type WebsiteHtmlSourceConfig = z.output<typeof WebsiteHtmlSourceConfigSchema>;
export type FieldSelector = z.output<typeof FieldSelectorSchema>;
export type FieldMap = z.output<typeof FieldMapSchema>;
export type PhotosSelector = z.output<typeof PhotosSchema>;
