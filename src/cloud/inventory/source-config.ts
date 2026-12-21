import type { z } from 'zod';
import { WebsiteHtmlSourceConfigSchema } from './extract/adapters/html/config.js';
import { WebsiteJsonSourceConfigSchema } from './extract/adapters/json/config.js';
import { WebsiteStructuredConfigSchema, type AvailableSourceKind, type ConfigCheck } from './model.js';

/*
 * One config definition per source kind: the schema the kind's adapter validates with, and nothing else. The source
 * service (admin API and dashboard) checks a new or changed config here, so a config staff save is the config the
 * adapter runs, and a config the adapter refuses is refused when it is saved. There is no copy of these schemas to
 * drift from (test/inventory.source-config.test.ts checks both directions).
 *
 * Origin rule: every page, listing, search or endpoint address in a config is a path on the source's own base address
 * (a single leading "/", no "//host", no backslash, no absolute URL), enforced by the schemas themselves; the run's
 * fetcher refuses another origin again at run time.
 *
 * Kept apart from model.ts, which the adapter configs import, so there is no import cycle.
 */

export const SOURCE_CONFIG_SCHEMAS = {
  website_structured: WebsiteStructuredConfigSchema,
  website_html: WebsiteHtmlSourceConfigSchema,
  website_json: WebsiteJsonSourceConfigSchema,
} as const satisfies Record<AvailableSourceKind, z.ZodTypeAny>;

export type SourceConfigOf<K extends AvailableSourceKind> = z.output<(typeof SOURCE_CONFIG_SCHEMAS)[K]>;

/**
 * Checks a config for a kind with its adapter's schema; an absent config is {} (every default). A problem names each
 * failing field by its path under "config" ("config.endpoint.url: ..."), in the schema's plain words.
 */
export function checkSourceConfig<K extends AvailableSourceKind>(kind: K, raw: unknown): ConfigCheck<SourceConfigOf<K>> {
  const parsed = (SOURCE_CONFIG_SCHEMAS[kind] as z.ZodTypeAny).safeParse(raw ?? {});
  if (parsed.success) return { ok: true, config: parsed.data as SourceConfigOf<K> };
  const problem = parsed.error.issues.map((i) => `${['config', ...i.path].join('.')}: ${i.message}`).join('; ');
  return { ok: false, problem };
}
