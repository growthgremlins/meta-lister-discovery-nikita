// What changed between two assistant configuration versions (task ai-4-assistant-config-versions): a line diff of the
// instructions, the settings keys whose value changed, and the example sets and replays added, removed or changed.
import { canonicalJson } from '../../../shared/crypto.js';
import type { StoredContent } from './schema.js';

export interface LineChange {
  op: '-' | '+';
  line: string;
}
export interface SettingChange {
  key: string;
  from: unknown;
  to: unknown;
}
export interface ListChange {
  added: string[];
  removed: string[];
  changed: string[];
}
export interface ConfigDiff {
  same: boolean;
  instructions: LineChange[];
  settings: SettingChange[];
  exampleSets: ListChange;
  replays: ListChange;
}

/** Removed and added lines only (longest common subsequence), in reading order. */
export function diffLines(from: string, to: string): LineChange[] {
  const a = from.split('\n');
  const b = to.split('\n');
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: LineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: '-', line: a[i++]! });
    else out.push({ op: '+', line: b[j++]! });
  }
  while (i < n) out.push({ op: '-', line: a[i++]! });
  while (j < m) out.push({ op: '+', line: b[j++]! });
  return out;
}

function diffList<T>(from: T[], to: T[], key: (item: T) => string): ListChange {
  const a = new Map(from.map((x) => [key(x), canonicalJson(x)]));
  const b = new Map(to.map((x) => [key(x), canonicalJson(x)]));
  return {
    added: [...b.keys()].filter((k) => !a.has(k)),
    removed: [...a.keys()].filter((k) => !b.has(k)),
    changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)),
  };
}

export function diffContent(from: StoredContent, to: StoredContent): ConfigDiff {
  const instructions = from.instructions === to.instructions ? [] : diffLines(from.instructions, to.instructions);
  const fs = from.settings as Record<string, unknown>;
  const ts = to.settings as Record<string, unknown>;
  const settings = [...new Set([...Object.keys(fs), ...Object.keys(ts)])]
    .sort()
    .filter((k) => canonicalJson(fs[k] ?? null) !== canonicalJson(ts[k] ?? null))
    .map((key) => ({ key, from: fs[key] ?? null, to: ts[key] ?? null }));
  const exampleSets = diffList(from.exampleSets, to.exampleSets, (s) => s.name);
  const replays = diffList(from.replays, to.replays, (r) => r.id);
  const lists = [exampleSets, replays].every((l) => l.added.length + l.removed.length + l.changed.length === 0);
  return { same: instructions.length === 0 && settings.length === 0 && lists, instructions, settings, exampleSets, replays };
}
