/*
 * Safe fetching of public dealership web content for the cloud inventory pipeline. Inventory code fetches through
 * createSafeFetcher and nothing else.
 */
export { createSafeFetcher, PRODUCT_TOKEN, BOT_VERSION } from './fetcher.js';
export type { FetchResult, FetchRun, Resolver, SafeFetcher, SafeFetcherOptions } from './fetcher.js';
export { FetchError } from './errors.js';
export type { FetchErrorCode, FetchErrorInit, FetchEvidence, RedirectHop } from './errors.js';
export { hostNameProblem, ipAddressProblem, isIpLiteral, normalizeHostName } from './address.js';
export type { AddressPolicy } from './address.js';
export { parseRobots, robotsAllows } from './robots.js';
export type { Robots, RobotsRule } from './robots.js';
export { systemClock } from './rate.js';
export type { Clock } from './rate.js';
export { DEFAULT_IMAGE_CAP, DEFAULT_PAGE_BUDGET, parseFetchSource } from './source.js';
export type { FetchSource } from './source.js';
export { MAX_BYTES } from './content.js';
export type { PageKind } from './content.js';
