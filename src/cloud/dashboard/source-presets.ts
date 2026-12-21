import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AvailableSourceKind } from '../inventory/model.js';
import type { SyncRules } from '../inventory/sync/rules.js';

/** The sync rules a preset may turn on for a source created from it. */
export type PresetRules = Partial<Pick<SyncRules, 'listNewWithoutMileage'>>;

/*
 * "Start from a known website type" on the add-source form: the ready-made configs in docs/ops/inventory-configs/, one
 * JSON file per website platform (see the README there). The files are read once, when the dashboard is registered at
 * server start; a new file is offered after the next restart. A config holds site-relative paths only, so nothing here
 * names a dealership: the dealership's own address is the source's website address, typed on the form.
 *
 * What a preset needs besides its config is written next to it here, in `_requires`, because the config schema of the
 * adapter is strict and takes no extra keys. Today that is the photo hosts rule (sync rule `photoHosts`): a platform
 * that serves its photos from its own image host needs that host allowed for the source. And `rules`: other sync rules
 * the source starts with (for Dealer.com `listNewWithoutMileage`, owner decision 2026-12-02). The default of a rule in
 * sync/rules.ts does not change; staff can change the source's rules afterwards on its page.
 */

export interface SourcePreset {
  /** The file name without .json; what the form sends. */
  id: string;
  /** What staff read in the picker. */
  label: string;
  kind: AvailableSourceKind;
  /** The config as the file holds it. */
  config: Record<string, unknown>;
  /** What the source needs besides the config. */
  _requires: { photoHosts: string[]; rules: PresetRules };
}

/** What we know about a config file besides its content. A file not named here is offered under its file name. */
const KNOWN: Readonly<Record<string, { label: string; kind?: AvailableSourceKind; _requires?: { photoHosts?: string[]; rules?: PresetRules } }>> = {
  // Dealer.com serves every vehicle photo from its own image host (docs/ops/inventory-configs/README.md, gap 3).
  // Its pages show no mileage for new vehicles; the owner decided (2026-12-02) that those are listed with 0 miles.
  'dealer-com': { label: 'Dealer.com website', kind: 'website_json', _requires: { photoHosts: ['pictures.dealer.com'], rules: { listNewWithoutMileage: true } } },
};

/** docs/ops/inventory-configs next to the source tree (src/cloud/dashboard or dist/cloud/dashboard: three levels up). */
export function defaultPresetDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'ops', 'inventory-configs');
}

/**
 * The presets of a directory, by label. A directory that is not there (a deployment without the docs folder) or a file
 * that is not one JSON object gives no preset rather than an error: the expert form still works without the picker.
 */
export function loadSourcePresets(dir: string = defaultPresetDir()): SourcePreset[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^[a-z0-9][a-z0-9-]*\.json$/.test(f));
  } catch {
    return [];
  }
  const presets: SourcePreset[] = [];
  for (const file of files.sort()) {
    const id = file.slice(0, -'.json'.length);
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    } catch {
      continue;
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
    const known = KNOWN[id];
    presets.push({
      id,
      label: known?.label ?? id,
      // The configs in that folder are written for the website data adapter (its README); a known file may say otherwise.
      kind: known?.kind ?? 'website_json',
      config: config as Record<string, unknown>,
      _requires: { photoHosts: [...(known?._requires?.photoHosts ?? [])], rules: { ...(known?._requires?.rules ?? {}) } },
    });
  }
  return presets;
}
