/*
 * Inventory extraction: the engine that runs one adapter over one source through the safe fetcher, and the
 * website_structured adapter (sitemaps + schema.org JSON-LD/microdata). Cloud-side only.
 */
export { isRateLimited, runInventorySource, stopsTheRun, toExtractionError } from './run.js';
export type { RunOptions } from './run.js';
export { createStructuredSource } from './structured.js';
export type { StructuredSourceOptions } from './structured.js';
export { DEFAULT_VDP_PATTERN, parseSitemap, robotsSitemaps } from './sitemap.js';
export type { ParsedSitemap } from './sitemap.js';
export { jsonLdBlocks, microdataItems } from './html.js';
export type { JsonLdBlock, MicrodataItem } from './html.js';
