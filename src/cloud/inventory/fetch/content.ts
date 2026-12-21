import type { IncomingHttpHeaders } from 'node:http';

/** What the caller asked for. "robots" is internal: the fetcher reads robots.txt itself. */
export type PageKind = 'html' | 'json' | 'sitemap';
export type Kind = PageKind | 'image' | 'robots';

const MiB = 1024 * 1024;

/** Largest decoded body accepted per kind. robots.txt is cut, not refused, at 500 KiB (RFC 9309 section 2.5). */
export const MAX_BYTES: Record<Exclude<Kind, 'robots'>, number> = {
  html: 5 * MiB,
  json: 5 * MiB,
  sitemap: 10 * MiB,
  image: 10 * MiB,
};
export const ROBOTS_MAX_BYTES = 500 * 1024;

/** Bot-challenge pages are small; only HTML bodies up to this size are searched for challenge markers. */
export const CHALLENGE_SNIFF_BYTES = 64 * 1024;

export const ACCEPT: Record<Kind, string> = {
  html: 'text/html,application/xhtml+xml;q=0.9',
  json: 'application/json',
  sitemap: 'application/xml,text/xml;q=0.9,text/plain;q=0.5',
  image: 'image/avif,image/webp,image/png,image/jpeg,image/gif',
  robots: 'text/plain',
};

const TYPES: Record<Exclude<Kind, 'robots'>, ReadonlySet<string>> = {
  html: new Set(['text/html', 'application/xhtml+xml']),
  json: new Set(['application/json']),
  sitemap: new Set(['application/xml', 'text/xml', 'text/plain', 'application/gzip', 'application/x-gzip']),
  // No SVG: it is a document that can carry script, not a photo.
  image: new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/avif']),
};

/** The media type without parameters, lower case, or null when the header is missing or empty. */
export function mediaTypeOf(headers: IncomingHttpHeaders): string | null {
  const value = headers['content-type'];
  if (value === undefined) return null;
  const type = value.split(';')[0]!.trim().toLowerCase();
  return type === '' ? null : type;
}

export function typeAllowed(kind: Exclude<Kind, 'robots'>, mediaType: string | null): boolean {
  if (mediaType === null) return false;
  if (kind === 'json' && /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(mediaType)) return true;
  return TYPES[kind].has(mediaType);
}

export function isHtmlType(mediaType: string | null): boolean {
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
}

export function isGzipFile(mediaType: string | null): boolean {
  return mediaType === 'application/gzip' || mediaType === 'application/x-gzip';
}

export type Encoding = 'identity' | 'gzip' | 'deflate' | 'br';

/** The one content coding we can undo, or null for anything else (including a list of several). */
export function encodingOf(headers: IncomingHttpHeaders): Encoding | null {
  const value = (headers['content-encoding'] ?? '').trim().toLowerCase();
  if (value === '' || value === 'identity') return 'identity';
  if (value === 'gzip' || value === 'x-gzip') return 'gzip';
  if (value === 'deflate' || value === 'br') return value;
  return null;
}

/** Response headers that say the site answered with a challenge instead of the page. */
export function challengeHeader(headers: IncomingHttpHeaders): string | null {
  const cf = String(headers['cf-mitigated'] ?? '').toLowerCase();
  if (cf === 'challenge') return 'cf-mitigated: challenge';
  const waf = String(headers['x-amzn-waf-action'] ?? '').toLowerCase();
  if (waf === 'captcha' || waf === 'challenge') return `x-amzn-waf-action: ${waf}`;
  return null;
}

/*
 * Text found on interstitial challenge pages, not on ordinary pages. Script names that sites load on every page (the
 * Cloudflare bot-detection script under /cdn-cgi/challenge-platform/scripts/, Turnstile, reCAPTCHA widgets in forms)
 * are deliberately absent: they would flag normal inventory pages.
 */
const CHALLENGE_MARKERS = [
  'cf_chl_opt',
  'orchestrate/chl_page',
  'orchestrate/managed',
  'orchestrate/jsch',
  '<title>just a moment...</title>',
  '<title>attention required! | cloudflare</title>',
  'checking your browser before accessing',
  'captcha-delivery.com',
  'incapsula incident id',
  'px-captcha',
];

/** The marker found in a small HTML body, or null. */
export function challengeMarker(body: Buffer): string | null {
  if (body.length > CHALLENGE_SNIFF_BYTES) return null;
  const text = body.toString('latin1').toLowerCase();
  return CHALLENGE_MARKERS.find((marker) => text.includes(marker)) ?? null;
}

const KEPT_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'last-modified',
  'etag',
  'cache-control',
  'date',
  'retry-after',
  'x-robots-tag',
] as const;

/** The response headers kept as evidence. Set-Cookie and everything else is dropped. */
export function keptHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of KEPT_HEADERS) {
    const value = headers[name];
    if (value !== undefined) out[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

/** Milliseconds a Retry-After header asks us to wait (seconds or an HTTP date), or null when absent or unreadable. */
export function retryAfterMs(value: string | undefined, now: number): number | null {
  if (value === undefined) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}
