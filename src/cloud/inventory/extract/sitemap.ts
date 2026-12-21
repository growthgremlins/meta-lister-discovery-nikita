import { decodeEntities } from '../normalize/index.js';

/*
 * Sitemap reading for vehicle-page discovery: the Sitemap lines of robots.txt, XML urlsets and sitemap indexes
 * (sitemaps.org 0.9) and plain-text sitemaps (one address per line). Pure functions: no I/O.
 */

/**
 * The default vehicle-detail-page pattern, tested on an address's path and query. A vehicle page sits under an
 * inventory-like segment and names a model year or a VIN: /inventory/used-2019-subaru-outback-.../ or
 * /vehicles/2020-honda-cr-v.html. Listing pages (/inventory/, /inventory/?condition=used) do not match.
 */
export const DEFAULT_VDP_PATTERN =
  /\/(?:inventory|vehicles?|vdp|details?|used|new|certified|pre-owned|cars?)\/[^?#]*?(?:(?:19|20)\d{2}[-_/.]|[A-HJ-NPR-Z0-9]{17})/i;

/** The Sitemap: lines of a robots.txt, in order, as written (absolute or relative). */
export function robotsSitemaps(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line.replace(/#.*$/, ''));
    if (m) out.push(m[1]!);
  }
  return out;
}

export type ParsedSitemap =
  | { type: 'urlset'; urls: string[] }
  | { type: 'index'; sitemaps: string[] }
  | { type: 'invalid'; detail: string };

const LOC = /<(?:[\w-]+:)?loc\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?loc\s*>/gi;

function locText(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  return (cdata ? cdata[1]! : decodeEntities(raw)).trim();
}

/** A sitemap body: an XML urlset, an XML sitemap index, or a plain-text list of addresses. */
export function parseSitemap(body: string, contentType: string | null): ParsedSitemap {
  const text = body.replace(/^﻿/, '');
  const xml = text.replace(/<!--[\s\S]*?-->/g, '');
  const root = /<(?:[\w-]+:)?(urlset|sitemapindex)\b/i.exec(xml);
  if (root) {
    const locs = [...xml.matchAll(LOC)].map((m) => locText(m[1]!)).filter((s) => s !== '');
    return root[1]!.toLowerCase() === 'sitemapindex' ? { type: 'index', sitemaps: locs } : { type: 'urlset', urls: locs };
  }
  const plain = contentType === 'text/plain' || !/^\s*</.test(text);
  if (plain) {
    const lines = text
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '');
    if (lines.length > 0 && lines.every((l) => /^https?:\/\/\S+$/i.test(l))) return { type: 'urlset', urls: lines };
    if (lines.length === 0) return { type: 'urlset', urls: [] };
  }
  return { type: 'invalid', detail: 'not a sitemap: no <urlset> or <sitemapindex> and not a list of addresses' };
}
