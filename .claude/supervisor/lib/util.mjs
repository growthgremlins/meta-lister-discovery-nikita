// Small shared helpers for the program supervisor.
import { createHash, randomUUID } from 'node:crypto';

export const now = () => Date.now();
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const uuid = () => randomUUID();
export const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
export const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

export function parseJson(text, fallback = null) {
  if (text == null || text === '') return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

/** The last `max` characters of a text, marked when cut. */
export function tail(text, max = 4000) {
  const s = String(text ?? '');
  return s.length > max ? `[...]${s.slice(-max)}` : s;
}

/** GitHub's answer in git's output: its "remote: ..." lines and the refs' " ! [remote rejected] ..." status lines. */
const GITHUB_LINE = /^remote:|^\s*!\s*\[/;
const LEFT_OUT = /^\[\.\.\. (\d+) lines? left out\]$/;
const MIN_SHORTENED = 40;

/**
 * A git or gh error output as text of at most `max` characters, for events and block reasons (issue #62). Unlike
 * tail(), it keeps GitHub's answer however long the remote's path or URL is (git prints it twice, "To <remote>" and
 * "error: failed to push some refs to '<remote>'"): GitHub's lines (GITHUB_LINE) are kept first, then the other lines,
 * latest first, all in their order. A line that does not fit whole is shortened in its middle ("[...]"), and
 * "[... N lines left out]" heads the text when lines were left out (counting those an earlier errorText left out, so
 * the text can be shortened again). Text that fits is returned as it is.
 */
export function errorText(text, max = 2000) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  let lines = s.split(/\r\n|\n|\r/).map((l) => l.trimEnd()).filter(Boolean);
  const earlier = LEFT_OUT.exec(lines[0] ?? '');
  if (earlier) lines = lines.slice(1);
  const before = earlier ? Number(earlier[1]) : 0;
  const kept = new Map();
  let room = max - `[... ${before + lines.length} lines left out]\n`.length;
  for (const github of [true, false]) {
    for (let i = lines.length - 1; i >= 0 && room > 0; i--) {
      if (kept.has(i) || GITHUB_LINE.test(lines[i]) !== github) continue;
      if (lines[i].length + 1 <= room) { kept.set(i, lines[i]); room -= lines[i].length + 1; }
      else if (room - 1 >= MIN_SHORTENED) { kept.set(i, shorten(lines[i], room - 1)); room = 0; }
    }
  }
  if (!kept.size) return tail(s, max);
  const left = before + lines.length - kept.size;
  const body = [...kept.keys()].sort((a, b) => a - b).map((i) => kept.get(i)).join('\n');
  return left ? `[... ${left} line${left === 1 ? '' : 's'} left out]\n${body}` : body;
}

/** `line` in `n` characters: its start and its end (the end, where git puts the reason, gets the larger part). */
function shorten(line, n) {
  const head = Math.floor((n - 5) * 0.4);
  return `${line.slice(0, head)}[...]${line.slice(line.length - (n - 5 - head))}`;
}

/**
 * An event's detail as text of about `max` characters, for the events listing and the coordinator's triage history.
 * A caller (operator commands, issue #58) is shortened to its pid chain and put last ("caller pid 1 < 2 node.exe <
 * ..."), so the rest of the detail stays readable however long the caller is. Any other detail: its tail, as before.
 */
export function eventText(detail, max = 300) {
  const d = parseJson(detail, null);
  if (!d?.caller || typeof d.caller !== 'object') return tail(detail, max);
  const c = d.caller;
  const chain = [c.pid, ...(Array.isArray(c.chain) ? c.chain : []).map((a) => `${a?.pid}${a?.name ? ` ${a.name}` : ''}`)].join(' < ');
  const notes = [c.sessionAncestor ? `session run ${c.sessionAncestor.run}` : '', c.sessionVars?.length ? `vars ${c.sessionVars.join(',')}` : '',
    c.supervisorAncestor ? 'under the supervisor' : '', c.chainError ? 'chain unreadable' : ''].filter(Boolean);
  return `${tail(JSON.stringify({ ...d, caller: undefined }), max)} caller pid ${tail(chain, 200)}${notes.length ? ` (${notes.join('; ')})` : ''}`;
}

/**
 * The variables a supervisor sets in its sessions (CLAUDE_SUPERVISED_*) and the names versions before issue #44 set
 * and read (CLAUDE_PROGRAM_*: a test run of a branch cut from that code reads CLAUDE_PROGRAM_STEP).
 */
export const SESSION_VAR_PREFIXES = ['CLAUDE_SUPERVISED_', 'CLAUDE_PROGRAM_'];

/** A copy of `env` without the variables whose names start with one of `prefixes`, in any case (Windows ignores case). */
export function envWithout(env, prefixes = SESSION_VAR_PREFIXES) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!prefixes.some((p) => k.toUpperCase().startsWith(p))) out[k] = v;
  return out;
}

/** An error the CLI reports as a plain message with an exit code (2 = config/usage, 3 = lock refused). */
export class UserError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * Failpoints for the deterministic tests and the live drill: CLAUDE_PROGRAM_FAULT=<point>[,<point>] makes the
 * supervisor exit with code 86 at that point, exactly like a crash; `throw:<point>` throws there instead (an unexpected
 * error such as SQLITE_BUSY, handled in-process). Never set in normal operation.
 */
export function fault(point) {
  const points = String(process.env.CLAUDE_PROGRAM_FAULT ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (points.includes(`throw:${point}`)) throw new Error(`fault injected at ${point}`);
  if (points.includes(point)) {
    process.stderr.write(`[supervisor] fault injected at ${point}: exiting as if crashed\n`);
    process.exit(86);
  }
}

/** One effort level up, n times, capped at max. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export function raiseEffort(effort, n = 1) {
  const i = EFFORTS.indexOf(effort);
  if (i < 0) return effort;
  return EFFORTS[Math.min(EFFORTS.length - 1, i + n)];
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** A text without ANSI colour and cursor sequences. */
export const stripAnsi = (text) => String(text ?? '').replace(ANSI, '');

/** A failing test or type check: vitest's FAIL and AssertionError lines, tsc's "error TS…" lines (lower case). */
const FAILED_LINE = /FAIL|AssertionError|\berror TS\d+/;
/** Any other error line: a logged Error:, a TypeError, a stack's first line. */
const ERROR_LINE = /Error/;
/** vitest's "Test Files" / "Tests" lines and tsc's "Found N errors" line. */
const SUMMARY_LINE = /^\s*(?:Test Files|Tests)\s|^Found \d+ errors?\b/;
/**
 * What an integration check's output says failed (issue #47): every line matching FAIL, AssertionError or Error (and
 * tsc's "error TS…" lines) and the summary lines (vitest's "Test Files" / "Tests", tsc's "Found N errors"), ANSI
 * stripped, in output order (a check that runs vitest twice keeps run 1's summary before run 2's FAIL lines), within
 * about `max` characters. What fits is chosen first from the summary lines, then the FAIL, AssertionError and tsc
 * lines, then the other Error lines, each from the end of the output: vitest prints its Failed Tests section and
 * summary last, after whatever passing tests logged. Lines left out are counted on the first line. Null when none match.
 */
export function failureLines(output, max = 4000) {
  const lines = stripAnsi(output).split(/\r?\n/).map((l) => l.trimEnd()).map((l) => (l.length > 1000 ? `${l.slice(0, 1000)}[...]` : l));
  const matching = lines.map((l, i) => ({ l, i })).filter(({ l }) => SUMMARY_LINE.test(l) || FAILED_LINE.test(l) || ERROR_LINE.test(l));
  if (!matching.length) return null;
  const tier = ({ l }) => (SUMMARY_LINE.test(l) ? 0 : FAILED_LINE.test(l) ? 1 : 2);
  let room = max;
  const kept = new Set();
  for (const t of [0, 1, 2]) {
    for (const { l, i } of matching.filter((m) => tier(m) === t).reverse()) {
      if (l.length + 1 > room) break;
      kept.add(i);
      room -= l.length + 1;
    }
  }
  const cut = matching.length - kept.size;
  return [...(cut ? [`[... ${cut} more matching lines left out]`] : []), ...matching.filter(({ i }) => kept.has(i)).map(({ l }) => l)].join('\n');
}
