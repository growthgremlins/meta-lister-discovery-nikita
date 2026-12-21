/*
 * The staff-written source config for each synthetic dealership fixture under test/fixtures/dealer-sites/, in the
 * shape the source service stores and the adapter for its kind runs. The source-config contract test and the e2e
 * testmarket run share these, so a config the API accepts is the config the adapter reads the fixture with.
 */

/** Ridgeline Motors (website_structured): sitemap and schema.org data; only the polite delay is set. */
export const RIDGELINE_STRUCTURED_CONFIG = { minDelayMs: 250 };

const spec = (label: string) => `.specs tr:has(th:contains(${label})) td`;

/** Lakeside Auto (website_html): result pages by page number, card fields, vehicle-page fields that win. */
export const LAKESIDE_HTML_CONFIG = {
  minDelayMs: 250,
  search: { url: '/inventory/?page={page}', firstPage: 1, pagination: { type: 'page', maxPages: 5 } },
  card: {
    selector: '.vehicle-card',
    vdpLink: 'a.vdp-link',
    fields: {
      stockNumber: { selector: '.stock', regex: 'Stock #\\s*(\\S+)' },
      year: { selector: '.title', regex: '^(\\d{4})\\b' },
      priceCents: '.price',
      mileage: '.miles',
    },
  },
  vdp: {
    fields: {
      vin: spec('VIN'),
      stockNumber: spec('Stock'),
      year: spec('Year'),
      make: spec('Make'),
      model: spec('Model'),
      trim: spec('Trim'),
      condition: spec('Condition'),
      mileage: spec('Mileage'),
      exteriorColor: spec('Exterior'),
      interiorColor: spec('Interior'),
      priceCents: '.vdp-price',
      features: { selector: 'ul.features li', all: true },
      description: '.description',
      availability: '.status',
    },
    photos: { selector: '.gallery img', attribute: 'data-src', orderAttribute: 'data-index' },
  },
};

/** Summit Cars (website_json): the site's own inventory endpoint, offset pagination of 5, item fields by dot path. */
export const SUMMIT_JSON_CONFIG = {
  minDelayMs: 250,
  endpoint: { url: '/api/inventory?offset={offset}&limit={limit}' },
  pagination: { type: 'offset', limit: 5, maxPages: 10 },
  itemsPath: 'data.vehicles',
  totalPath: 'meta.total',
  fields: {
    vin: 'vin',
    stockNumber: 'stockNo',
    year: 'year',
    make: 'make',
    model: 'model',
    trim: 'trim',
    condition: 'condition',
    mileage: 'odometer',
    priceCents: 'pricing.price',
    features: 'features',
    description: 'description',
    exteriorColor: 'colors.exterior',
    interiorColor: 'colors.interior',
    availability: 'status',
  },
  currencyPath: 'pricing.currency',
  photos: { path: 'media.photos', urlPath: 'src', orderPath: 'order' },
  sourceUrlPath: 'link',
};
