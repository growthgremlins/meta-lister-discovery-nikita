/*
 * Plain words for the inventory pages (sources, sync runs, extracted vehicles, data issues). Codes stay in the database
 * and in small print next to the words, so support can still search for them.
 */

export const SOURCE_KIND_WORDS: Readonly<Record<string, string>> = {
  website_structured: 'Dealer website (structured data on each car page)',
  website_html: 'Dealer website (read with page selectors)',
  website_json: 'Dealer website (inventory data feed of the site)',
  feed_vauto: 'vAuto feed',
  feed_csv: 'CSV feed',
};

export const SOURCE_STATUS_WORDS: Readonly<Record<string, string>> = {
  ACTIVE: 'Active',
  PAUSED: 'Paused',
  DISABLED: 'Turned off',
};

export const FRESHNESS_WORDS: Readonly<Record<string, string>> = {
  fresh: 'Fresh',
  stale: 'Stale',
  failing: 'Failing',
};

export const FRESHNESS_EXPLAINED: Readonly<Record<string, string>> = {
  fresh: 'The last read succeeded recently.',
  stale: 'No successful read for a while, or never: the cars on the dashboard may be out of date.',
  failing: 'The last read did not finish cleanly. The reason is shown next to it.',
};

export const RUN_TRIGGER_WORDS: Readonly<Record<string, string>> = {
  SCHEDULED: 'On schedule',
  MANUAL: 'Started by staff',
  RECOVERY: 'Recovery',
};

export const RUN_STATE_WORDS: Readonly<Record<string, string>> = {
  RUNNING: 'Running',
  SUCCEEDED: 'Done',
  PARTIAL: 'Partly done',
  FAILED: 'Failed',
  ABANDONED: 'Stopped',
};

/** Why a run did not finish cleanly (inventory_sync_runs.error_code, inventory_sources.last_error_code). */
export const RUN_ERROR_WORDS: Readonly<Record<string, string>> = {
  SYNC_FAILED: 'The read failed for a reason we did not expect.',
  UNSUPPORTED_SOURCE: 'This website cannot be read with the chosen kind of source.',
  INVALID_CONFIG: 'The source settings are not valid.',
  FETCH_FAILED: 'Some pages of the website could not be read.',
  BLOCKED_BY_SITE: 'The website refused us with a bot check. We do not get around those; ask the dealership.',
  ACCESS_DENIED: 'The website asked for a sign-in. We only read public pages.',
  ROBOTS_DISALLOWED: "The website's robots.txt asks us not to read these pages, so we do not.",
  RECONCILE_FAILED: 'The pages were read, but the results could not be saved.',
  INCOMPLETE_RUN: 'Not every page was read, so no car was marked missing.',
  MASS_DISAPPEARANCE_HOLD: 'Too many cars were missing at once, so nothing was marked missing. Check the website.',
  MASS_REMOVAL_HOLD:
    'This run would have removed too many cars at once. Nothing was removed. The numbers are in the detail; this repeats until the website or the rule changes.',
  BOX_NOT_ASSIGNED: "This source is read through the dealership's box, but no box is assigned to it. Inventory is unchanged.",
  BOX_UNAVAILABLE: "This dealership's box is not answering, so its website could not be read. Inventory is unchanged.",
  BOX_TIMEOUT: "This dealership's box did not answer in time, so its website could not be read completely. No car was marked missing.",
  CLOUD_FETCH_NOT_CONFIGURED: "This server is not set up to read websites itself. Read this source through the dealership's box. Inventory is unchanged.",
  FINISH_FAILED: 'The end of the read could not be recorded.',
  STOPPED: 'The read was stopped before it finished.',
  HEARTBEAT_TIMEOUT: 'The read stopped answering and was given up.',
  ABANDONED: 'The read was given up.',
};

/** Why one address could not be used (the lines of inventory_sync_runs.error_detail). */
export const PAGE_ERROR_WORDS: Readonly<Record<string, string>> = {
  FETCH_FAILED: 'The website answered with an error, or did not answer.',
  HTTP_STATUS: 'The website answered with an error status.',
  NOT_ALLOWED_BY_ROBOTS: "The website's robots.txt asks us not to read this page.",
  AUTH_REQUIRED: 'The page asked for a sign-in.',
  CHALLENGE_PAGE: 'The page showed a bot check.',
  PARSE_FAILED: 'The page could not be understood.',
  PAGE_LIMIT: 'The page limit of this source was reached.',
  RECORD_INVALID: 'A car on this page could not be read.',
};

/** Problems with one car record (inventory_observations.issues, inventory_candidates.issues). */
export const ISSUE_WORDS: Readonly<Record<string, string>> = {
  MISSING_VIN: 'No VIN',
  INVALID_VIN: 'The VIN is not valid',
  MISSING_STOCK_NUMBER: 'No stock number',
  INVALID_STOCK_NUMBER: 'The stock number is not valid',
  MISSING_YEAR: 'No year',
  INVALID_YEAR: 'The year is not valid',
  MISSING_MAKE: 'No make',
  INVALID_MAKE: 'The make is not valid',
  MISSING_MODEL: 'No model',
  INVALID_MODEL: 'The model is not valid',
  MISSING_TRIM: 'No trim',
  INVALID_TRIM: 'The trim is not valid',
  MISSING_MILEAGE: 'No mileage',
  INVALID_MILEAGE: 'The mileage is not valid',
  MISSING_PRICE: 'No price',
  INVALID_PRICE: 'The price is not valid',
  MISSING_DESCRIPTION: 'No description',
  INVALID_DESCRIPTION: 'The description is not valid',
  INVALID_FIELD: 'A value is not valid',
  IDENTITY_CONFLICT: 'The VIN or stock number belongs to another car',
  DUPLICATE_IN_SOURCE: 'The same car is on the website twice',
  INCOMPLETE_RECORD: 'Too little is known about this car',
  SOLD_ON_SOURCE: 'The website shows it sold',
  FIELD_MISSING_IN_SOURCE: 'The website does not give this value',
  FIELD_INVALID_IN_SOURCE: 'The website gives a value that is not valid',
  PHOTOS_UNAVAILABLE: 'The photos could not be read',
  PHOTOS_DEFERRED: 'The photos are fetched in a later read',
};

export const OUTCOME_WORDS: Readonly<Record<string, string>> = {
  CREATED: 'New car',
  UPDATED: 'Changed',
  UNCHANGED: 'No change',
  LINKED: 'Matched to a car we had',
  RESTORED: 'Back on the website',
  CANDIDATE: 'Data issue',
  CONFLICT: 'Conflicts with another car',
  SOLD_NOT_IMPORTED: 'Sold, not imported',
  GONE: 'Gone',
};

export const PRESENCE_WORDS: Readonly<Record<string, string>> = {
  PRESENT: 'Present',
  MISSING: 'Missing',
  GONE: 'Gone',
};

export const PROVENANCE_WORDS: Readonly<Record<string, string>> = {
  observed: 'Read from the source',
  inferred: 'Worked out',
  missing: 'Not on the source',
};

export const CHANGE_KIND_WORDS: Readonly<Record<string, string>> = {
  CREATED: 'Added',
  UPDATED: 'Changed',
  MARKED_MISSING: 'Marked missing',
  MARKED_GONE: 'Marked gone',
  RESTORED: 'Back',
  LINKED: 'Matched',
};

export const CHANGE_ACTOR_WORDS: Readonly<Record<string, string>> = { sync: 'Inventory read', staff: 'Staff', system: 'System' };

export const CANDIDATE_STATE_WORDS: Readonly<Record<string, string>> = { OPEN: 'Open', RESOLVED: 'Resolved', IGNORED: 'Ignored' };

/** Field labels of the per-field provenance table and the change history. */
export const FIELD_WORDS: Readonly<Record<string, string>> = {
  vin: 'VIN',
  stockNumber: 'Stock number',
  stock_number: 'Stock number',
  year: 'Year',
  make: 'Make',
  model: 'Model',
  trim: 'Trim',
  condition: 'Condition',
  mileage: 'Mileage',
  priceCents: 'Price',
  price_cents: 'Price',
  features: 'Features',
  description: 'Description',
  exteriorColor: 'Outside color',
  interiorColor: 'Inside color',
  photos: 'Photos',
  sourceUrl: 'Page on the website',
  availability: 'Availability',
  status: 'Status',
};

export const INVENTORY_FILTER_WORDS: Readonly<Record<string, string>> = {
  new: 'New in the last read',
  changed: 'Changed in the last read',
  missing: 'Missing',
  gone: 'Gone',
  in_transit: 'In transit',
  issues: 'Has issues',
};

/** Errors of the inventory services, in plain words, with the page title they get. */
export const INVENTORY_ERROR_WORDS: Readonly<Record<string, { title: string; text: string }>> = {
  ADMIN_ONLY: { title: 'Not allowed', text: 'Only a dealership admin can add or change an inventory source. An operator can pause one.' },
  SOURCE_EXISTS: { title: 'Cannot do that right now', text: 'This dealership already has a source with this address.' },
  SOURCE_DISABLED: { title: 'Cannot do that right now', text: 'This source is turned off. Resume it with a new authorization note first.' },
  REAUTHORIZATION_REQUIRED: {
    title: 'Cannot do that right now',
    text: 'This change needs a new authorization note: write who allowed us to read the new address, and when.',
  },
  SOURCE_KIND_NOT_AVAILABLE: { title: 'Please check the form', text: 'This kind of source cannot be read yet. Choose a dealer website.' },
  SOURCE_NOT_ACTIVE: { title: 'Cannot do that right now', text: 'This source is paused or turned off, so it does not run. Resume it first.' },
  SYNC_ALREADY_RUNNING: { title: 'Cannot do that right now', text: 'A read of this source is already running. Wait for it to end.' },
  SYNC_BUSY: { title: 'Cannot do that right now', text: 'Another inventory read is running. Try again when it ends.' },
  SYNC_NOT_RUNNING: { title: 'Not available right now', text: 'Inventory reading is not running on this server, so a read cannot start now.' },
  PREVIEW_RUNNING: { title: 'Cannot do that right now', text: 'A test of this website is already running. Wait for it to end.' },
};

// ---------------------------------------------------------------------------------------------------------------
// "Test this website" (src/cloud/inventory/preview): a sample read that imports nothing.

export const PREVIEW_RESULT_WORDS: Readonly<Record<string, string>> = {
  SUPPORTED: 'This website can be read',
  UNSUPPORTED_SOURCE: 'This website cannot be read this way',
  BLOCKED: 'The website stopped us',
  INVALID_CONFIG: 'The source settings are not valid',
  FAILED: 'The test did not finish',
};

export const PREVIEW_RESULT_TONES: Readonly<Record<string, 'good' | 'warn' | 'bad' | 'plain'>> = {
  SUPPORTED: 'good',
  UNSUPPORTED_SOURCE: 'warn',
  BLOCKED: 'bad',
  INVALID_CONFIG: 'bad',
  FAILED: 'bad',
};

/** Why a website test stopped or why the site cannot be read. A block is reported, never worked around. */
export const PREVIEW_CODE_WORDS: Readonly<Record<string, string>> = {
  ROBOTS_DISALLOWED: "The website's robots.txt asks us not to read it, so we do not.",
  ROBOTS_UNREADABLE: "The website's robots.txt could not be read, so we do not read the site.",
  CHALLENGE_PAGE: 'The website showed a bot check (CAPTCHA). We stopped and did not try to get past it. Ask the dealership.',
  AUTH_REQUIRED: 'The website asked for a sign-in. We only read public pages and did not sign in.',
  RATE_LIMITED: 'The website asked us to slow down. We stopped and did not retry.',
  JS_ONLY_NO_ENDPOINT: 'The car pages only show their data in the browser, with no data we can read.',
  JS_RENDERED: 'The car pages are drawn in the browser, so their data cannot be read from the page.',
  NO_SITEMAP: 'The website has no sitemap that lists its car pages.',
  NO_VDP_URLS: 'No car pages were found on the website.',
  NO_STRUCTURED_DATA: 'The car pages have no structured car data.',
  FETCH_FAILED: 'The website answered with an error, or did not answer.',
  INVALID_SITE_URL: 'The website address is not valid.',
  INVALID_CONFIG: 'The source settings are not valid.',
  NO_SYNC_ADAPTER: 'This kind of source cannot be read yet.',
  UNSUPPORTED_SOURCE: 'This website cannot be read with the chosen kind of source.',
  STOPPED: 'The test was stopped before it finished.',
};

export const VIN_VERDICT_WORDS: Readonly<Record<string, string>> = {
  VALID: 'Valid',
  CHECK_DIGIT_WRONG: 'Check digit wrong',
  INVALID: 'Not a valid VIN',
  MISSING: 'No VIN',
};

export const VIN_VERDICT_TONES: Readonly<Record<string, 'good' | 'warn' | 'bad' | 'plain'>> = {
  VALID: 'good',
  CHECK_DIGIT_WRONG: 'warn',
  INVALID: 'bad',
  MISSING: 'bad',
};

export const PREVIEW_OUTCOME_WORDS: Readonly<Record<string, string>> = {
  VEHICLE: 'Would be imported',
  CANDIDATE: 'Would need a fix first',
  DUPLICATE: 'Duplicate, skipped',
  SOLD: 'Sold, not imported',
};

export const ROBOTS_STATUS_WORDS: Readonly<Record<string, string>> = {
  ALLOWS: 'Allows reading',
  MISSING: 'None on the site',
  DISALLOWS_SITE: 'Asks us not to read the site',
  UNREADABLE: 'Could not be read',
  NOT_CHECKED: 'Not checked',
};

// ---------------------------------------------------------------------------------------------------------------
// The "Extra settings" of the source form, per kind: what goes there in plain words, and an example in the exact
// shape the kind's adapter reads (src/cloud/inventory/source-config.ts). test/inventory.source-config.test.ts checks
// that every example is accepted by the source service and by the adapter, so the help cannot drift from the schema.

export const SOURCE_CONFIG_EXAMPLES: Readonly<Record<'website_structured' | 'website_html' | 'website_json', { hint: string; example: Record<string, unknown> }>> = {
  website_structured: {
    hint: 'Nothing extra: the listing pages above, the sitemap and the structured data on each car page are enough. Leave it empty.',
    example: {},
  },
  website_html: {
    hint:
      'search: the address of the results page, a path starting with / on this website ({page} stands for the page number), and how it pages ' +
      '(none, page, or nextLink with the selector of the next-page link). card: the selector of one car on the results page, ' +
      'the link to its own page (vdpLink) and where each field sits (fields). vdp: fields read on the car page, which win over the card. ' +
      'Listing pages are not used for this kind.',
    example: {
      search: { url: '/inventory/?page={page}', pagination: { type: 'page', maxPages: 5 } },
      card: { selector: '.vehicle-card', vdpLink: 'a.vdp-link', fields: { priceCents: '.price', mileage: '.miles' } },
      vdp: { fields: { vin: '.specs .vin', make: '.specs .make', model: '.specs .model' } },
    },
  },
  website_json: {
    hint:
      "endpoint.url: the website's own inventory data address, a path starting with / on this website, with {page}, {offset}, {limit} or {cursor} " +
      'where the paging goes. pagination: none, page, offset (with limit) or cursor (with nextPath). itemsPath: where the list of cars is in each answer. ' +
      'fields: where each field sits in one car, as dot paths like pricing.price. Listing pages are not used for this kind.',
    example: {
      endpoint: { url: '/api/inventory?offset={offset}&limit={limit}' },
      pagination: { type: 'offset', limit: 50 },
      itemsPath: 'data.vehicles',
      fields: { vin: 'vin', stockNumber: 'stockNo', priceCents: 'pricing.price', mileage: 'odometer' },
    },
  },
};
