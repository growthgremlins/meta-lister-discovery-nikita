import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { DISCOVERY_PHOTO_HOST } from '../staging/lib.js';

// DISCOVERY ONLY. Writes a fictional dealer website (~300 vehicles) for the discovery stack (scripts/discovery/).
// Every vehicle, VIN, price and photo here is SYNTHETIC: generated from a fixed seed, never copied from a real
// dealership. The pages use the same shape as test/fixtures/dealer-sites/ridgeline-motors (schema.org JSON-LD Car or
// Vehicle objects, a sitemap index and robots.txt), so the real inventory pipeline reads them like any website.
// The photos are real JPEG files drawn here (a coloured backdrop and a simple car shape), so listings carry images.

export interface SyntheticVehicle {
  stock: string;
  vin: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  condition: 'NewCondition' | 'UsedCondition' | 'CertifiedPreOwned';
  mileage: number;
  priceUsd: number | null;
  color: string | null;
  interior: string;
  photos: number;
  description: string;
  slug: string;
}

const CATALOG: { make: string; wmi: string; models: { model: string; trims: string[]; base: number }[] }[] = [
  { make: 'Toyota', wmi: '4T1', models: [
    { model: 'Camry', trims: ['LE', 'SE', 'XSE', 'XLE'], base: 24000 },
    { model: 'Corolla', trims: ['L', 'LE', 'SE'], base: 19000 },
    { model: 'RAV4', trims: ['LE', 'XLE', 'Adventure', 'Limited'], base: 27000 },
    { model: 'Highlander', trims: ['L', 'LE', 'XLE', 'Platinum'], base: 34000 },
    { model: 'Tacoma', trims: ['SR', 'SR5', 'TRD Sport', 'TRD Off-Road'], base: 29000 },
    { model: 'Tundra', trims: ['SR5', 'Limited', '1794 Edition'], base: 41000 },
    { model: '4Runner', trims: ['SR5', 'TRD Off-Road', 'Limited'], base: 36000 },
    { model: 'Sienna', trims: ['LE', 'XLE', 'Limited'], base: 35000 },
  ] },
  { make: 'Honda', wmi: '1HG', models: [
    { model: 'Civic', trims: ['LX', 'Sport', 'EX', 'Touring'], base: 20000 },
    { model: 'Accord', trims: ['LX', 'Sport', 'EX-L'], base: 24000 },
    { model: 'CR-V', trims: ['LX', 'EX', 'EX-L', 'Touring'], base: 26000 },
    { model: 'Pilot', trims: ['EX-L', 'TrailSport', 'Elite'], base: 33000 },
  ] },
  { make: 'Ford', wmi: '1FT', models: [
    { model: 'F-150', trims: ['XL', 'XLT', 'Lariat', 'King Ranch'], base: 33000 },
    { model: 'Escape', trims: ['S', 'SE', 'Titanium'], base: 19000 },
    { model: 'Explorer', trims: ['XLT', 'Limited', 'ST'], base: 30000 },
    { model: 'Bronco Sport', trims: ['Big Bend', 'Outer Banks', 'Badlands'], base: 27000 },
  ] },
  { make: 'Chevrolet', wmi: '1GC', models: [
    { model: 'Silverado 1500', trims: ['WT', 'LT', 'RST', 'LTZ'], base: 32000 },
    { model: 'Equinox', trims: ['LS', 'LT', 'Premier'], base: 20000 },
    { model: 'Tahoe', trims: ['LS', 'LT', 'Z71'], base: 45000 },
  ] },
  { make: 'Nissan', wmi: '1N4', models: [
    { model: 'Altima', trims: ['S', 'SV', 'SR'], base: 18000 },
    { model: 'Rogue', trims: ['S', 'SV', 'SL'], base: 21000 },
  ] },
  { make: 'Hyundai', wmi: '5NM', models: [
    { model: 'Tucson', trims: ['SE', 'SEL', 'Limited'], base: 22000 },
    { model: 'Santa Fe', trims: ['SE', 'SEL', 'Calligraphy'], base: 26000 },
    { model: 'Elantra', trims: ['SE', 'SEL', 'N Line'], base: 17000 },
  ] },
  { make: 'Subaru', wmi: '4S4', models: [
    { model: 'Outback', trims: ['Base', 'Premium', 'Limited', 'Onyx Edition'], base: 24000 },
    { model: 'Forester', trims: ['Base', 'Premium', 'Sport'], base: 22000 },
  ] },
  { make: 'Jeep', wmi: '1C4', models: [
    { model: 'Wrangler Unlimited', trims: ['Sport', 'Sahara', 'Rubicon'], base: 31000 },
    { model: 'Grand Cherokee', trims: ['Laredo', 'Limited', 'Overland'], base: 30000 },
  ] },
  { make: 'Kia', wmi: '5XY', models: [
    { model: 'Telluride', trims: ['LX', 'S', 'EX', 'SX'], base: 33000 },
    { model: 'Sorento', trims: ['LX', 'S', 'EX'], base: 25000 },
  ] },
  { make: 'Mazda', wmi: 'JM3', models: [
    { model: 'CX-5', trims: ['Select', 'Preferred', 'Carbon Edition', 'Turbo'], base: 23000 },
    { model: 'CX-50', trims: ['Preferred', 'Premium'], base: 27000 },
  ] },
];

const COLORS: [string, [number, number, number]][] = [
  ['Midnight Black Metallic', [25, 25, 30]],
  ['Super White', [235, 235, 235]],
  ['Celestial Silver Metallic', [175, 180, 188]],
  ['Magnetic Gray Metallic', [95, 98, 104]],
  ['Barcelona Red Metallic', [150, 25, 30]],
  ['Blueprint', [30, 60, 130]],
  ['Army Green', [80, 92, 60]],
  ['Lunar Rock', [160, 160, 150]],
  ['Wind Chill Pearl', [225, 225, 220]],
  ['Cavalry Blue', [50, 70, 110]],
];
const INTERIORS = ['Black Fabric', 'Black SofTex', 'Ash Leather', 'Graphite', 'Boulder', 'Macadamia'];
const BLURBS = [
  'One-owner trade-in with a clean history report.',
  'Recent service, new tires and both keys.',
  'Backup camera, Apple CarPlay and Android Auto.',
  'Adaptive cruise, lane keep assist and blind spot monitoring.',
  'Non-smoker. Service records available on request.',
  'Third-row seating and tri-zone climate control.',
  'Tow package and bed liner.',
  'Heated seats, remote start and power liftgate.',
];

/** A small deterministic PRNG (mulberry32), so every run writes the same synthetic inventory. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VIN_VALUES: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const YEAR_CODE: Record<number, string> = { 2015: 'F', 2016: 'G', 2017: 'H', 2018: 'J', 2019: 'K', 2020: 'L', 2021: 'M', 2022: 'N', 2023: 'P', 2024: 'R', 2025: 'S', 2026: 'T' };

/** A 17-character VIN with a valid check digit (position 9). Synthetic: the serial is generated, not a real car's. */
export function syntheticVin(wmi: string, year: number, serial: number, r: () => number): string {
  const chars = 'ABCDEFGHJKLMNPRSTUVWXYZ0123456789';
  let vds = '';
  for (let i = 0; i < 5; i++) vds += chars[Math.floor(r() * chars.length)];
  const plant = 'ABCDEFGHJKLMNPRSTUVWXYZ'[Math.floor(r() * 23)];
  const vin = `${wmi}${vds}0${YEAR_CODE[year]}${plant}${String(900000 + serial).slice(-6)}`;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const c = vin[i]!;
    sum += (/\d/.test(c) ? Number(c) : VIN_VALUES[c]!) * VIN_WEIGHTS[i]!;
  }
  const check = sum % 11 === 10 ? 'X' : String(sum % 11);
  return vin.slice(0, 8) + check + vin.slice(9);
}

export function syntheticInventory(count: number, seed = 20261216): SyntheticVehicle[] {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const out: SyntheticVehicle[] = [];
  for (let i = 0; i < count; i++) {
    const brand = r() < 0.45 ? CATALOG[0]! : pick(CATALOG);
    const m = pick(brand.models);
    const condRoll = r();
    const condition = condRoll < 0.15 ? 'NewCondition' : condRoll < 0.3 ? 'CertifiedPreOwned' : 'UsedCondition';
    const year = condition === 'NewCondition' ? 2026 : 2015 + Math.floor(r() * 11);
    const age = 2026 - year;
    const mileage = condition === 'NewCondition' ? Math.floor(r() * 30) + 5 : Math.max(1200, Math.round((age * 11500 + (r() - 0.5) * 18000) / 10) * 10);
    const trimIx = Math.floor(r() * m.trims.length);
    const price = Math.round((m.base * (1 + trimIx * 0.09) * Math.pow(0.88, age) - mileage * 0.02) / 100) * 100 - 5;
    const color = pick(COLORS)[0];
    const stock = `DS${String(2001 + i)}`;
    const vin = syntheticVin(brand.wmi, year, i + 1, r);
    const trim = m.trims[trimIx]!;
    const label = condition === 'NewCondition' ? 'new' : condition === 'CertifiedPreOwned' ? 'certified' : 'used';
    const slug = `${label}-${year}-${brand.make}-${m.model}-${trim}-${vin}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    out.push({
      stock,
      vin,
      year,
      make: brand.make,
      model: m.model,
      trim,
      condition,
      mileage,
      // A few "call for price" cars and a few without a listed colour: real dealer sites have both, and the planner
      // holds such cars rather than guess (the dashboard shows why).
      priceUsd: i % 41 === 7 ? null : Math.max(6995, price),
      color: i % 53 === 11 ? null : color,
      interior: pick(INTERIORS),
      photos: i % 67 === 5 ? 0 : 2 + Math.floor(r() * 2),
      description: `${pick(BLURBS)} ${pick(BLURBS)} SYNTHETIC demo vehicle for the Meta Lister discovery environment.`,
      slug,
    });
  }
  return out;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const DEALER_JSONLD = JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'AutoDealer',
  name: 'Ridgeline Motors (synthetic demo)',
  url: '{{origin}}/',
  telephone: '+1-555-0142',
  address: { '@type': 'PostalAddress', streetAddress: '4100 Canyon View Road', addressLocality: 'Cedar Falls', addressRegion: 'CO', postalCode: '80999', addressCountry: 'US' },
});

function page(title: string, body: string, extraHead = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)} | Ridgeline Motors (synthetic demo)</title>
<script type="application/ld+json">${DEALER_JSONLD}</script>
${extraHead}</head>
<body>
<header><a href="/">Ridgeline Motors</a> &middot; <a href="/inventory/">Inventory</a></header>
<main>
${body}
</main>
<footer><p>&copy; 2026 Ridgeline Motors &mdash; a FICTIONAL dealership. Every vehicle on this site is synthetic demo data generated for the Meta Lister discovery environment.</p></footer>
</body>
</html>
`;
}

function vehiclePage(v: SyntheticVehicle): string {
  const title = `${v.year} ${v.make} ${v.model} ${v.trim}`;
  const images = Array.from({ length: v.photos }, (_, n) => `http://${DISCOVERY_PHOTO_HOST}:{{port}}/media/inventory/${v.stock}/${n + 1}.jpg`);
  const ld: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Car',
    name: title,
    url: `{{origin}}/inventory/${v.slug}/`,
    vehicleIdentificationNumber: v.vin,
    sku: v.stock,
    vehicleModelDate: String(v.year),
    brand: { '@type': 'Brand', name: v.make },
    model: v.model,
    vehicleConfiguration: v.trim,
    itemCondition: `https://schema.org/${v.condition}`,
    mileageFromOdometer: { '@type': 'QuantitativeValue', value: v.mileage, unitCode: 'SMI' },
    vehicleInteriorColor: v.interior,
    description: v.description,
    image: images,
    offers: { '@type': 'Offer', price: v.priceUsd === null ? 'Call for price' : String(v.priceUsd), priceCurrency: 'USD', availability: 'https://schema.org/InStock' },
  };
  if (v.color) ld['color'] = v.color;
  const body = `<h1>${esc(title)}</h1>
<ul>
  <li>Stock # ${v.stock}</li>
  <li>VIN ${v.vin}</li>
  <li>Mileage ${v.mileage.toLocaleString('en-US')} mi</li>
  <li>Exterior ${esc(v.color ?? 'Ask us')}</li>
</ul>
<p class="price">${v.priceUsd === null ? 'Call for price' : `$${v.priceUsd.toLocaleString('en-US')}`}</p>
<p>${esc(v.description)}</p>
<script type="application/ld+json">${JSON.stringify(ld)}</script>`;
  return page(title, body);
}

/** A 640x480 JPEG: sky and ground, and a car silhouette in the vehicle's colour, varied by the photo number. */
function photo(color: [number, number, number] | null, n: number): Buffer {
  const width = 640;
  const height = 480;
  const data = Buffer.alloc(width * height * 4);
  const [cr, cg, cb] = color ?? [120, 120, 120];
  const horizon = 300 + (n % 3) * 10;
  const shift = (n % 4) * 25 - 40;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let r: number, g: number, b: number;
      if (y < horizon) {
        r = 150 + Math.floor((y / horizon) * 60);
        g = 185 + Math.floor((y / horizon) * 40);
        b = 230;
      } else {
        r = 70;
        g = 72;
        b = 76;
      }
      const cx = x - shift;
      const body = cx > 110 && cx < 530 && y > 250 && y < 350;
      const cabin = cx > 210 && cx < 430 && y > 190 && y <= 250 && (cx - 210) + (y - 190) > 40 && (430 - cx) + (y - 190) > 40;
      const window = cabin && y > 202 && cx > 230 && cx < 410 && cx !== 320 && Math.abs(cx - 320) > 4;
      const wheel = [190, 450].some((wx) => (cx - wx) ** 2 + (y - 352) ** 2 < 48 ** 2);
      const hub = [190, 450].some((wx) => (cx - wx) ** 2 + (y - 352) ** 2 < 20 ** 2);
      if (body || cabin) [r, g, b] = [cr, cg, cb];
      if (window) [r, g, b] = [60, 80, 100];
      if (wheel) [r, g, b] = [20, 20, 22];
      if (hub) [r, g, b] = [170, 170, 175];
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return jpeg.encode({ data, width, height }, 70).data;
}

/** Writes the site under <folder>/site (the layout serveDealerSite in test/helpers/dealer-site.ts serves). */
export function writeSyntheticSite(folder: string, count = 240): SyntheticVehicle[] {
  const vehicles = syntheticInventory(count);
  const root = path.join(folder, 'site');
  const put = (rel: string, body: string | Buffer) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  put('robots.txt', '# Synthetic demo dealer site\nUser-agent: *\nDisallow: /admin/\n\nSitemap: {{origin}}/sitemap_index.xml\n');
  put('sitemap_index.xml', `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>{{origin}}/sitemaps/inventory.xml</loc><lastmod>2026-12-15</lastmod></sitemap>
</sitemapindex>
`);
  put('sitemaps/inventory.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>{{origin}}/inventory/</loc><changefreq>daily</changefreq></url>
${vehicles.map((v) => `  <url><loc>{{origin}}/inventory/${v.slug}/</loc><changefreq>daily</changefreq></url>`).join('\n')}
</urlset>
`);
  put('index.html', page('Home', '<h1>Ridgeline Motors (synthetic demo)</h1><p><a href="/inventory/">Browse our inventory</a></p>'));
  put('inventory/index.html', page('Inventory', `<h1>Inventory</h1>\n<ul>\n${vehicles
    .map((v) => `<li><a href="/inventory/${v.slug}/">${v.year} ${esc(v.make)} ${esc(v.model)} ${esc(v.trim)}</a></li>`)
    .join('\n')}\n</ul>`));
  const palette = new Map(COLORS);
  const drawn = new Map<string, Buffer>(); // a photo depends only on the colour and the photo number
  for (const v of vehicles) {
    put(`inventory/${v.slug}/index.html`, vehiclePage(v));
    for (let n = 1; n <= v.photos; n++) {
      const key = `${v.color}|${n % 12}`;
      if (!drawn.has(key)) drawn.set(key, photo(v.color ? palette.get(v.color)! : null, n));
      put(`media/inventory/${v.stock}/${n}.jpg`, drawn.get(key)!);
    }
  }
  return vehicles;
}
