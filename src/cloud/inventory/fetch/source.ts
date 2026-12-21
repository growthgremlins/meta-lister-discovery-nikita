import { z } from 'zod';
import { normalizeHostName } from './address.js';

/**
 * What a dealership source contributes to fetching: the hosts its pages and photos may come from and its budgets.
 * Nothing here can widen the address rules; there is no field for that, and a stored config with extra keys is refused.
 */
export interface FetchSource {
  /** The dealership website host. Its subdomains are not included; list them in extraHosts. */
  siteHost: string;
  /** Image and CDN hosts. "*.example.com" covers subdomains of example.com, not example.com itself. */
  extraHosts?: readonly string[];
  /** Pages (html, json, sitemap) per run. Default 500. */
  pageBudget?: number;
  /** Images per vehicle per run. Default 20. */
  imageCapPerVehicle?: number;
  /**
   * The minimum gap, in milliseconds, between requests to an extraHosts host that is not the site host (an image CDN
   * may be read faster than the dealership's own website). Without it such a host is paced like the site. The site
   * host always keeps the fetcher's own interval, and a Crawl-delay or Retry-After from any host wins when larger.
   */
  extraHostIntervalMs?: number;
  /**
   * Set by the sync engine and the preview for a source collected through its dealership's box: every exchange of the
   * run goes to that device's inventory agent instead of a socket opened here. Never stored in a source's config.
   */
  via?: { deviceId: string };
}

export const DEFAULT_PAGE_BUDGET = 500;
export const DEFAULT_IMAGE_CAP = 20;
/** The bounds of extraHostIntervalMs: never faster than four requests a second to one host. */
export const MIN_EXTRA_HOST_INTERVAL_MS = 250;
export const MAX_EXTRA_HOST_INTERVAL_MS = 10_000;

const host = (wildcard: boolean) =>
  z.string().transform((value, ctx) => {
    const normalized = normalizeHostName(value);
    if (normalized === null || (!wildcard && normalized.startsWith('*.'))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `not a valid host name: ${JSON.stringify(value)}` });
      return z.NEVER;
    }
    return normalized;
  });

const count = z.number().int().positive().max(10_000);

const sourceSchema = z
  .object({
    siteHost: host(false),
    extraHosts: z.array(host(true)).max(50).optional(),
    pageBudget: count.optional(),
    imageCapPerVehicle: count.optional(),
    extraHostIntervalMs: z.number().int().min(MIN_EXTRA_HOST_INTERVAL_MS).max(MAX_EXTRA_HOST_INTERVAL_MS).optional(),
  })
  .strict();

/** Validates a stored source configuration and normalises its hosts. Throws on unknown keys or bad values. */
export function parseFetchSource(raw: unknown): FetchSource {
  return sourceSchema.parse(raw);
}
