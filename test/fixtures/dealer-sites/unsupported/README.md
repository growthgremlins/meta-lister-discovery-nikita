# Unsupported dealer-site fixtures

Original, synthetic sites the probe (`src/cloud/inventory/extract/probe`) must report as `UNSUPPORTED_SOURCE`,
each with its own precise reason. Each `site/` folder is served by `test/helpers/dealer-site.ts`.

- `canvas-only/` - the inventory is drawn on a `<canvas>` by script; there is no sitemap, no link to a vehicle page
  and no public inventory endpoint named in the page. Reading it would take a browser: `JS_ONLY_NO_ENDPOINT`.
- `robots-blocked/` - robots.txt disallows the whole site (`Disallow: /`): `ROBOTS_DISALLOWED`. Only robots.txt is
  ever requested.
- `challenge/` - the home page is a bot-challenge interstitial: `CHALLENGE_PAGE`. The probe stops and never works
  around it.
