// Reading a run's stream-json output file and classifying how the run ended (the recovery table in
// docs/dev/SUPERVISOR.md). Pure functions; the tests call them directly.
import { readFileSync } from 'node:fs';

export function parseRunFile(file) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* no output yet */ }
  return parseStream(text);
}

export function parseStream(text) {
  const out = { init: null, result: null, rateLimits: [], other: [], apiErrors: [], lines: 0 };
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { out.other.push(line); continue; }
    out.lines++;
    if (o?.type === 'system' && o.subtype === 'init') out.init ??= o;
    else if (o?.type === 'rate_limit_event') out.rateLimits.push(o.rate_limit_info ?? o);
    else if (o?.type === 'result') out.result = o;
    else if (o?.type === 'assistant' && (o.isApiErrorMessage || o.error)) {
      const content = o.message?.content;
      out.apiErrors.push(Array.isArray(content) ? content.map((c) => c?.text ?? '').join(' ') : String(o.error ?? ''));
    }
  }
  return out;
}

/** The role's JSON: result.structured_output, else the last fenced ```json block (or bare JSON) in the result text. */
export function extractOutput(result) {
  if (!result) return null;
  if (result.structured_output && typeof result.structured_output === 'object') return result.structured_output;
  const text = String(result.result ?? '');
  const blocks = [...text.matchAll(/```json[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const b of blocks.reverse()) {
    try { const v = JSON.parse(b); if (v && typeof v === 'object') return v; } catch { /* try the previous block */ }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) { try { return JSON.parse(trimmed); } catch { /* not JSON */ } }
  return null;
}

const AUTH = /\b401\b|invalid api key|please run \/login|not logged in|authentication[_ ](?:error|failed)|oauth token (?:has )?expired|login required/i;
const USAGE = /\b429\b|usage limit|rate[_ -]?limit(?:ed)?\b|limit reached|out of extra usage/i;
const OVERLOADED = /\b529\b|overloaded/i;
const CONTEXT = /prompt is too long|context window|context length|maximum context|too many tokens/i;
/** A rate_limit_event that reports a limit in force (any status but allowed / allowed_warning). */
export const isLimited = (rl) => Boolean(rl?.status) && !String(rl.status).startsWith('allowed');

/**
 * succeeded | bad_output | max_turns | budget | auth | usage_limit | overloaded | context | crashed | stalled.
 * `stalled` is decided by the caller (it killed the run); everything else comes from the output file.
 */
export function classify(parsed, { stalled = false, outputValid = false } = {}) {
  if (stalled) return 'stalled';
  const r = parsed.result;
  if (r && r.subtype === 'success' && !r.is_error) return outputValid ? 'succeeded' : 'bad_output';
  if (r?.subtype === 'error_max_turns') return 'max_turns';
  if (r?.subtype === 'error_max_budget_usd') return 'budget';
  const status = Number(r?.api_error_status ?? 0);
  const text = [r?.result, ...(Array.isArray(r?.errors) ? r.errors : []), ...parsed.apiErrors, ...parsed.other]
    .filter(Boolean).map(String).join('\n');
  if (status === 401 || AUTH.test(text)) return 'auth';
  if (status === 429 || USAGE.test(text) || isLimited(parsed.rateLimits.at(-1))) return 'usage_limit';
  if (status === 529 || OVERLOADED.test(text)) return 'overloaded';
  if (CONTEXT.test(text)) return 'context';
  return 'crashed';
}

/** {status, utilization, resetsAt (unix s), rateLimitType} from the latest rate_limit_event, or null. */
export function usageFrom(info) {
  if (!info) return null;
  const windows = Object.values(info.unifiedWindows ?? {});
  const utils = windows.map((w) => Number(w?.utilization)).filter((n) => Number.isFinite(n));
  const utilization = Number.isFinite(Number(info.utilization)) ? Number(info.utilization) : utils.length ? Math.max(...utils) : null;
  return { status: info.status ?? null, utilization, resetsAt: Number(info.resetsAt) || null, rateLimitType: info.rateLimitType ?? null };
}

/**
 * A result line's `credential_expires_at` as epoch milliseconds, or null: an ISO date, or a number (unix seconds when
 * below 1e11, else milliseconds). The format is not documented; every form is accepted.
 */
export function expiryMs(raw) {
  if (raw == null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : /^\s*\d+(\.\d+)?\s*$/.test(String(raw)) ? Number(raw) : NaN;
  if (Number.isFinite(n)) return n > 0 ? Math.round(n < 1e11 ? n * 1000 : n) : null;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : null;
}

/** A unix-seconds reset time mentioned in an error text ("usage limit reached|1700000000"), or null. */
export function resetFromText(text) {
  const m = /\|(\d{10})\b/.exec(String(text ?? ''));
  return m ? Number(m[1]) : null;
}

/**
 * When a usage limit lifts (unix s): the resetsAt of the latest event that reports a limit in force, else a reset time
 * in the error text, else null (unknown). An allowed event's resetsAt is its window's (the session-start event is
 * usually the seven-day window, days away), not the limit's, so it is never used.
 */
export function limitResetAt(parsed) {
  const fromEvent = Number(parsed.rateLimits.filter(isLimited).at(-1)?.resetsAt) || null;
  if (fromEvent) return fromEvent;
  return resetFromText([parsed.result?.result, ...parsed.apiErrors, ...parsed.other].filter(Boolean).join('\n'));
}

/** Runs that count against maxRunsPerStep (pauses and operator interrupts do not). */
export const NOT_COUNTED = new Set(['usage_limit', 'overloaded', 'auth', 'interrupted']);
