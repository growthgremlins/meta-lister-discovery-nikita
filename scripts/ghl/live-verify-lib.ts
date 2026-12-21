// The live GHL verification tool (task ghl-5, owner decisions D32 and D33). An operator runs it on the machine that
// holds a local cloud data folder, with that cloud stopped. It runs the real cloud services (the ledger, the runner, the
// gateway) on that database and talks to GHL with the link's stored token. Its tests run only against the localhost
// fake (test/ghl.live-verify.test.ts); a run without --simulator-url talks to the real GHL host and is LIVE GHL.
//
// Stages (one per run):
//   read       reads only: location, pipelines and stage mapping, calendars and calendar mapping, free slots, the
//              workflow list (E-25, NOT_CHECKED on any error), a permission probe per read endpoint. Stores the token
//              from the PIT file through the same service the admin API uses when it is not stored yet.
//   arm        sets the link's write mode to SYNTHETIC_ONLY (our database only; no GHL request).
//   crm-write  one "Dreidas TEST <run id>" contact (no phone; no address or an example.com one) and one opportunity.
//   booking    reads the free slots, books the one slot given with --slot, verifies it by read-back, then repeats the
//              same request to prove nothing new is sent.
//   conversation  (issue #364, live-verify-conversation.ts) the whole buyer path through the runtime: seeds a READY
//              Facebook account, its salesperson route and a "Dreidas TEST <run id>" lead locally, sets the local link
//              to sandbox / TESTMARKET and both D66 switches on for this process, drives a scripted (or --real-model)
//              buyer to one verified booking, drives the salesperson text to delivered, reads every GHL id back, then
//              replay (zero writes), the drills (slot taken, link paused, invalid phone) and the free-slot list.
//              Phones come from files outside the repo and are masked to the last 4 digits everywhere.
//   cleanup    cancels (by status, never a delete) only the appointment this run booked, and reads it back. For a
//              conversation run id it cancels that run's booked appointments. The contact and the opportunity stay.
//   off        sets the write mode to OFF (our database only).
// crm-write, booking and cleanup run only with --i-confirm-no-workflows, a link in SYNTHETIC_ONLY mode and the
// location id typed again with --confirm-location. crm-write and booking also refuse when GHL lists any workflow that
// is not a draft. conversation needs the same two confirmations, the stored token equal to the PIT file and the link
// being the dealership's newest; it refuses published workflows too.
//
// The token: only from the file given with --pit-file (the bare token, or KEY=VALUE lines with GHL_PIT and optionally
// GHL_LOCATION_ID; blank lines and # comments are ignored). It is never taken from the command line, never printed,
// never in the report, and the file is never written.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfig, type Cloud, type StaffPrincipal } from '../../src/cloud/context.js';
import { openDb, type Db } from '../../src/cloud/db/db.js';
import { runMigrations } from '../../src/cloud/db/migrate.js';
import { loadToken, setCredential } from '../../src/cloud/ghl/credentials.js';
import { AccessToken, isWellFormedToken, loadGhlKeyFile } from '../../src/cloud/ghl/crypto.js';
import { GhlRefusedError, type EndpointId, type RequestInput } from '../../src/cloud/ghl/endpoints.js';
import type { CallOutcome } from '../../src/cloud/ghl/client.js';
import { callForLink } from '../../src/cloud/ghl/gateway.js';
import type { GhlTiming } from '../../src/cloud/ghl/ledger.js';
import { loadLinkFor, STAGE_FIELDS, updateLink, type LinkRow } from '../../src/cloud/ghl/links.js';
import { GhlRunner } from '../../src/cloud/ghl/runner.js';
import { createGhl, type GhlRuntime } from '../../src/cloud/ghl/runtime.js';
import { displaySlot, isoInZone } from '../../src/cloud/ghl/calendar.js';
import { bookingConfig, toMs } from '../../src/cloud/ghl/booking-ops.js';
import {
  bookSynthetic,
  cancelSynthetic,
  ensureSyntheticContact,
  ensureSyntheticOpportunity,
  RUN_ID,
  settleSyntheticRun,
  syntheticRunStatus,
  syntheticSlots,
} from '../../src/cloud/ghl/synthetic.js';
import { verifyLink } from '../../src/cloud/ghl/verify.js';
import { generateEd25519 } from '../../src/shared/crypto.js';
import { silentLogger } from '../../src/shared/log.js';
import { SCOPE_PROBE_MESSAGE_ID } from '../../src/cloud/ghl/staff-contacts.js';
import { conversationAppointments, conversationCleanup, conversationStage, maskPrivate, type ConversationKit } from './live-verify-conversation.js';

export const STAGES = ['read', 'arm', 'crm-write', 'booking', 'conversation', 'cleanup', 'off'] as const;
export type Stage = (typeof STAGES)[number];

/** Exit codes: 0 done, 1 failed after it started, 2 bad arguments or settings, 3 refused by a safety gate. */
export const EXIT = { OK: 0, FAILED: 1, USAGE: 2, REFUSED: 3 } as const;

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export interface ToolDeps {
  /** Tests only: shorter ledger timings. */
  timing?: Partial<GhlTiming>;
  /** Tests only: a fixed clock for the booking window. */
  now?: number;
  /** How long the tool waits for open operations of the run to settle (default 60 s). */
  settleTimeoutMs?: number;
}

export interface ToolResult {
  code: number;
  report: Record<string, unknown> | null;
}

const VALUE_FLAGS = ['data-dir', 'key-file', 'pit-file', 'link', 'admin-email', 'run-id', 'slot', 'email', 'confirm-location', 'appointment-id', 'report', 'simulator-url',
  // the conversation stage
  'salesperson-name', 'calendar-id', 'ghl-user-id', 'appointment-minutes', 'notify-phone-file', 'buyer-phone-file', 'vehicle-id',
  'model-api', 'model-credential-dir', 'model-name', 'wait-seconds'] as const;
const BOOL_FLAGS = ['i-confirm-no-workflows', 'real-model'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

export interface Args {
  stage: Stage;
  values: Partial<Record<ValueFlag, string>>;
  confirmNoWorkflows: boolean;
  /** conversation: --real-model drafts with the dealership's model instead of the scripted one. */
  realModel: boolean;
}

export const USAGE = [
  'Usage: node --import tsx scripts/ghl/live-verify.ts <stage> --data-dir <cloud data folder> --key-file <GHL key file>',
  '         --pit-file <PIT file outside the repo> --link <link id> --admin-email <platform admin email> [options]',
  `Stages: ${STAGES.join(', ')} (docs/ops/GHL_PILOT.md).`,
  'Options: --run-id <id>  --slot <ISO start with offset>  --email <name@example.com>  --appointment-id <id>',
  '         --confirm-location <GHL location id>  --i-confirm-no-workflows  --report <file>  --simulator-url <loopback URL>',
  'conversation: --run-id <letters and dashes>  --salesperson-name <name>  --calendar-id <id>  --ghl-user-id <id>',
  '         --notify-phone-file <file outside the repo>  --buyer-phone-file <file outside the repo>  [--appointment-minutes <n>]',
  '         [--vehicle-id <id>]  [--wait-seconds <n>]  [--real-model --model-credential-dir <dir outside the repo> [--model-api anthropic|openai] [--model-name <model>]]',
].join('\n');

class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exit: number = EXIT.REFUSED,
  ) {
    super(message);
  }
}

export function parseArgs(argv: string[]): Args {
  const [stage, ...rest] = argv;
  if (!stage || !(STAGES as readonly string[]).includes(stage)) throw new Refusal('USAGE', `Unknown or missing stage.\n${USAGE}`, EXIT.USAGE);
  const values: Partial<Record<ValueFlag, string>> = {};
  let confirmNoWorkflows = false;
  let realModel = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) throw new Refusal('USAGE', `Unexpected argument #${i + 2}. The token is never given on the command line: use --pit-file.\n${USAGE}`, EXIT.USAGE);
    const name = arg.slice(2);
    if ((BOOL_FLAGS as readonly string[]).includes(name)) {
      if (name === 'real-model') realModel = true;
      else confirmNoWorkflows = true;
      continue;
    }
    if (!(VALUE_FLAGS as readonly string[]).includes(name)) throw new Refusal('USAGE', `Unknown option ${name.replace(/[^a-z-]/gi, '?').slice(0, 40)}.\n${USAGE}`, EXIT.USAGE);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Refusal('USAGE', `--${name} needs a value.`, EXIT.USAGE);
    values[name as ValueFlag] = value;
    i += 1;
  }
  return { stage: stage as Stage, values, confirmNoWorkflows, realModel };
}

export interface PitFile {
  token: AccessToken;
  locationId: string | null;
}

/** The repository roots the PIT file must stay out of: this checkout, and the main one when this is a worktree. */
function repoRoots(): string[] {
  const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const roots = [here];
  const marker = `${path.sep}.worktrees${path.sep}`;
  const at = here.indexOf(marker);
  if (at > 0) roots.push(here.slice(0, at));
  return roots;
}

const inside = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Reads the PIT file. Every error message is fixed: no part of the file is ever echoed. */
export function readPitFile(file: string): PitFile {
  const abs = path.resolve(file);
  if (repoRoots().some((root) => inside(root, abs))) throw new Refusal('PIT_FILE_IN_REPO', 'The PIT file is inside the repository. Keep it outside, for example C:/Users/<user>/.dreidas-secrets/ghl-<location>.env.');
  let text: string;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    throw new Refusal('PIT_FILE_UNREADABLE', 'The PIT file cannot be read.', EXIT.USAGE);
  }
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  let token: string | null = null;
  let locationId: string | null = null;
  const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2');
  if (lines.length === 1 && !lines[0]!.includes('=')) {
    token = lines[0]!;
  } else {
    for (const line of lines) {
      const eq = line.indexOf('=');
      if (eq <= 0) throw new Refusal('PIT_FILE_BAD', 'The PIT file has a line that is not KEY=VALUE (the bare token alone is also accepted).', EXIT.USAGE);
      const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
      const value = unquote(line.slice(eq + 1));
      if (key === 'GHL_PIT') token = value;
      else if (key === 'GHL_LOCATION_ID') locationId = value;
    }
  }
  if (!token || !isWellFormedToken(token)) throw new Refusal('PIT_FILE_BAD', 'The PIT file holds no well-formed token (GHL_PIT=...).', EXIT.USAGE);
  return { token: new AccessToken(token), locationId: locationId || null };
}

// ---- the local cloud database ----

interface Opened {
  db: Db;
  release(): Promise<void>;
}

async function openCloudDb(dataDir: string): Promise<Opened> {
  const dir = path.resolve(dataDir);
  const pgDir = path.join(dir, 'pglite');
  if (!existsSync(pgDir)) throw new Refusal('NO_CLOUD_DB', `No cloud database in ${dir} (expected ${pgDir}).`, EXIT.USAGE);
  const lockFile = path.join(dir, 'maintenance.lock');
  if (existsSync(lockFile)) throw new Refusal('MAINTENANCE_LOCK', `${lockFile} exists (a backup or restore runs). Try again when it is gone.`);
  const pidFile = path.join(dir, 'cloud.pid');
  const other = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) || 0 : 0;
  if (other > 0 && other !== process.pid && alive(other)) throw new Refusal('CLOUD_RUNNING', `A cloud (pid ${other}) uses ${dir}. Stop it first; this tool needs the database alone.`);
  writeFileSync(pidFile, String(process.pid));
  const db = await openDb({ kind: 'pglite', dataDir: pgDir });
  return {
    db,
    async release() {
      await db.close();
      try {
        if (Number(readFileSync(pidFile, 'utf8').trim()) === process.pid) rmSync(pidFile, { force: true });
      } catch {
        // already gone
      }
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---- the run ----

export interface Ctx {
  args: Args;
  io: Io;
  deps: ToolDeps;
  cloud: Cloud;
  rt: GhlRuntime;
  runner: GhlRunner;
  staff: StaffPrincipal;
  link: LinkRow;
  pit: PitFile;
  label: 'LIVE GHL' | 'SIMULATED';
  /** GHL writes sent in this run, by endpoint, and the toNotify value of every E-22 body. */
  writes: Record<string, number>;
  toNotify: unknown[];
  /** Every answer GHL refused in this run: endpoint, HTTP status and GHL's message array (scrubbed). */
  refusals: GhlRefusal[];
  /** conversation: the private phones (masked in every line), a message clock, and free times hidden by a drill. */
  privatePhones: string[];
  seq: number;
  hideFreeStarts: Set<number>;
}

/** One refused GHL answer, as the report shows it: never a token, never customer data (ghl-7). */
export interface GhlRefusal {
  endpoint: string;
  kind: string;
  http_status: number | null;
  messages: string[];
  /** How many times this same refusal came back in the run. */
  count: number;
}

/**
 * A GHL message as the report may show it: the token, anything token-like, e-mail addresses and phone-like digit runs
 * are replaced, and the length is capped. GHL's validation messages ("property location_id should not exist") pass.
 */
export function scrubGhlMessage(message: string, secret: string | null): string {
  let t = secret ? message.split(secret).join('[redacted]') : message;
  t = t
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/pit-[A-Za-z0-9-]+/gi, '[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\+?\d[\d\s().-]{5,}\d/g, '[number]');
  return t.slice(0, 200);
}

/** The refusal an outcome carries, or null for OK. Only the status and GHL's messages, never the body. */
function refusalOf(outcome: CallOutcome, secret: string | null): Omit<GhlRefusal, 'count'> | null {
  if (outcome.kind === 'OK') return null;
  const status = 'status' in outcome && typeof outcome.status === 'number' ? outcome.status : null;
  const messages = 'messages' in outcome ? outcome.messages.slice(0, 10).map((m) => scrubGhlMessage(m, secret)) : [];
  const code = 'code' in outcome && typeof outcome.code === 'string' ? `:${outcome.code}` : '';
  return { endpoint: outcome.endpoint, kind: `${outcome.kind}${code}`, http_status: status, messages };
}

function noteRefusal(list: GhlRefusal[], r: Omit<GhlRefusal, 'count'>): void {
  const same = list.find((x) => x.endpoint === r.endpoint && x.kind === r.kind && x.http_status === r.http_status && JSON.stringify(x.messages) === JSON.stringify(r.messages));
  if (same) same.count += 1;
  else if (list.length < 20) list.push({ ...r, count: 1 });
}

/** One line per refusal, for the operator: "GHL refused E-15: REJECTED, HTTP 422: [...]". */
function refusalLines(list: GhlRefusal[]): string[] {
  return list.map((r) => `GHL refused ${r.endpoint}: ${r.kind}, HTTP ${r.http_status ?? 'none'}${r.count > 1 ? ` (x${r.count})` : ''}: ${JSON.stringify(r.messages)}`);
}

const need = (args: Args, flag: ValueFlag): string => {
  const v = args.values[flag];
  if (!v) throw new Refusal('USAGE', `--${flag} is required for this stage.\n${USAGE}`, EXIT.USAGE);
  return v;
};

export async function liveVerify(argv: string[], io: Io, deps: ToolDeps = {}): Promise<ToolResult> {
  let opened: Opened | null = null;
  let runner: GhlRunner | null = null;
  let secret: string | null = null;
  // Set once the run reached GHL: a failed stage still reports what GHL refused, and why.
  let started: Ctx | null = null;
  const refusals: GhlRefusal[] = [];
  try {
    const args = parseArgs(argv);
    for (const f of ['data-dir', 'key-file', 'pit-file', 'link', 'admin-email'] as const) need(args, f);
    const pit = readPitFile(args.values['pit-file']!);
    secret = pit.token.reveal();
    if (args.values['report'] && path.resolve(args.values['report']) === path.resolve(args.values['pit-file']!)) {
      throw new Refusal('USAGE', 'The report file cannot be the PIT file.', EXIT.USAGE);
    }
    let key;
    try {
      key = loadGhlKeyFile(args.values['key-file']);
    } catch {
      throw new Refusal('KEY_FILE_BAD', 'The GHL key file cannot be read or is not 32 bytes in base64.', EXIT.USAGE);
    }
    opened = await openCloudDb(args.values['data-dir']!);
    const db = opened.db;
    await runMigrations(db);
    const simulator = args.values['simulator-url'];
    let rt: GhlRuntime;
    try {
      rt = createGhl(db, { key, logger: silentLogger, ...(simulator ? { simulatorBaseUrl: simulator } : {}) });
    } catch {
      throw new Refusal('SIMULATOR_REFUSED', 'The simulator URL is refused (loopback only).', EXIT.USAGE);
    }
    const writes: Record<string, number> = {};
    const toNotify: unknown[] = [];
    const hideFreeStarts = new Set<number>();
    const call = rt.client.call.bind(rt.client);
    rt.client.call = async (id, input, ctx, options) => {
      if (id === 'E-09' || id === 'E-10' || id === 'E-11' || id === 'E-12' || id === 'E-17' || id === 'E-18' || id === 'E-22' || id === 'E-24' || id === 'E-26') writes[id] = (writes[id] ?? 0) + 1;
      if (id === 'E-22') toNotify.push((input.body as Record<string, unknown> | undefined)?.['toNotify']);
      const outcome = await call(id, input, ctx, options);
      // The slot-taken drill: a held time disappears from E-20 inside this process only (GHL is not written).
      if (id === 'E-20' && hideFreeStarts.size > 0 && outcome.kind === 'OK') hideFree(outcome.body, hideFreeStarts);
      // Issue #363: verifyLink's message-scope probe reads an id no message has; "not found" is its expected answer.
      const scopeProbe = id === 'E-27' && input.path?.['messageId'] === SCOPE_PROBE_MESSAGE_ID && outcome.kind === 'NOT_FOUND';
      const refused = scopeProbe ? null : refusalOf(outcome, secret);
      if (refused) noteRefusal(refusals, refused);
      return outcome;
    };
    // The signing key is not used here (no device API); a throwaway one fills the config.
    const cloud: Cloud = { db, config: defaultConfig(generateEd25519()), ghl: rt };
    runner = new GhlRunner(cloud, { sweeps: [], ...(deps.timing ? { timing: deps.timing } : {}) });

    const email = args.values['admin-email']!.trim().toLowerCase();
    const user = await db.one<{ user_id: string; tenant_id: string | null; role: string }>('SELECT user_id, tenant_id, role FROM staff_users WHERE email = $1', [email]);
    if (!user || user.role !== 'platform_admin') throw new Refusal('NOT_PLATFORM_ADMIN', 'The --admin-email is not a platform admin of this cloud.');
    const staff: StaffPrincipal = { kind: 'staff', userId: user.user_id, tenantId: user.tenant_id, role: 'platform_admin' };
    let link: LinkRow;
    try {
      link = await loadLinkFor(db, staff, need(args, 'link'));
    } catch {
      throw new Refusal('LINK_NOT_FOUND', 'No such link in this cloud.');
    }
    if (pit.locationId !== null && pit.locationId !== link.ghl_location_id) {
      throw new Refusal('PIT_LOCATION_MISMATCH', "The PIT file's GHL_LOCATION_ID is not this link's location. Nothing was sent.");
    }
    const ctx: Ctx = { args, io, deps, cloud, rt, runner, staff, link, pit, label: rt.target === 'LIVE_GHL' ? 'LIVE GHL' : 'SIMULATED', writes, toNotify, refusals, privatePhones: [], seq: 0, hideFreeStarts };
    started = ctx;
    io.out(`${ctx.label}: stage ${args.stage}, link ${link.link_id}, location ${link.ghl_location_id} (${link.environment}, write mode ${link.write_mode}, ${link.state}).`);
    const body = await STAGE_RUN[args.stage](ctx);
    const report = { label: ctx.label, tool: 'scripts/ghl/live-verify.ts', stage: args.stage, at: new Date().toISOString(), link_id: link.link_id, location_id: link.ghl_location_id, ...body, ghl_writes_sent: writes, ghl_refusals: refusals };
    for (const line of refusalLines(refusals)) io.out(line);
    emit(ctx, report);
    // A stage that reports an outcome (conversation) exits 0 only when it PASSED: anything else failed after it started.
    const outcome = (body as { outcome?: unknown }).outcome;
    return { code: outcome === undefined || outcome === 'PASSED' ? EXIT.OK : EXIT.FAILED, report };
  } catch (err) {
    let code: number;
    let errorCode: string;
    if (err instanceof Refusal) {
      io.err(`REFUSED ${err.code}: ${secret ? err.message.split(secret).join("[redacted]") : err.message}`);
      code = err.exit;
      errorCode = err.code;
    } else {
      // Never echo an unknown error object whole: its message only, scrubbed of anything token-like.
      let message = String((err as Error)?.message ?? err);
      if (secret) message = message.split(secret).join('[redacted]');
      io.err(`FAILED: ${message.replace(/pit-[A-Za-z0-9-]+/g, '[redacted]').slice(0, 300)}`);
      code = EXIT.FAILED;
      errorCode = 'FAILED';
    }
    // A stage that reached GHL and then failed still shows what GHL refused: HTTP status and GHL's messages (ghl-7).
    if (!started || refusals.length === 0) return { code, report: null };
    const ctx = started;
    for (const line of refusalLines(refusals)) io.err(line);
    const report = {
      label: ctx.label,
      tool: 'scripts/ghl/live-verify.ts',
      stage: ctx.args.stage,
      at: new Date().toISOString(),
      link_id: ctx.link.link_id,
      location_id: ctx.link.ghl_location_id,
      outcome: code === EXIT.REFUSED ? 'REFUSED' : 'FAILED',
      error_code: errorCode,
      ghl_writes_sent: ctx.writes,
      ghl_refusals: refusals,
    };
    try {
      emit(ctx, report);
    } catch {
      io.err('FAILED: the failure report could not be written.');
    }
    return { code, report };
  } finally {
    await runner?.stop();
    await opened?.release();
  }
}

function emit(ctx: Ctx, report: Record<string, unknown>): void {
  // The buyer and notify phones are masked to their last 4 digits in every report, whatever a stage put in it.
  const text = maskPrivate(JSON.stringify(report, null, 2), ctx.privatePhones);
  // A last guard: the token never leaves the process, whatever a stage put in its report.
  if (text.includes(ctx.pit.token.reveal())) throw new Error('the report would hold the token; nothing was written');
  ctx.io.out(text);
  const file = ctx.args.values['report'];
  if (file) {
    writeFileSync(file, `${text}\n`);
    ctx.io.out(`Report written to ${path.resolve(file)}.`);
  }
}

type StageRun = (ctx: Ctx) => Promise<Record<string, unknown>>;

// ---- reads ----

/** A permission probe: the outcome kind, and for a refusal the HTTP status and GHL's messages (never the body). */
type Probe = { endpoint: EndpointId; status: string; http_status?: number | null; messages?: string[] };

async function readOnce(ctx: Ctx, endpoint: EndpointId, input: RequestInput): Promise<{ kind: string; body: unknown; refusal: Omit<GhlRefusal, 'count'> | null }> {
  try {
    const out = await callForLink(ctx.cloud, ctx.link, endpoint, input, { priority: 1 });
    return { kind: out.kind, body: out.kind === 'OK' ? out.body : null, refusal: refusalOf(out, ctx.pit.token.reveal()) };
  } catch (err) {
    if (err instanceof GhlRefusedError) return { kind: `REFUSED_${err.code}`, body: null, refusal: null };
    throw err;
  }
}

export interface WorkflowCheck {
  status: 'CHECKED' | 'NOT_CHECKED';
  reason?: string;
  total?: number;
  /** Every listed workflow whose status is not "draft" (any of them stops crm-write and booking). */
  not_draft?: { id: string; name: string; status: string }[];
}

/** E-25, unverified against the live API: any error or unexpected shape is NOT_CHECKED, never a guess. */
async function readWorkflows(ctx: Ctx): Promise<WorkflowCheck> {
  const r = await readOnce(ctx, 'E-25', { query: { locationId: ctx.link.ghl_location_id } });
  if (r.kind !== 'OK') return { status: 'NOT_CHECKED', reason: r.kind };
  const list = r.body && typeof r.body === 'object' ? (r.body as Record<string, unknown>)['workflows'] : undefined;
  if (!Array.isArray(list)) return { status: 'NOT_CHECKED', reason: 'UNEXPECTED_SHAPE' };
  const items: { id: string; name: string; status: string }[] = [];
  for (const w of list) {
    if (!w || typeof w !== 'object') return { status: 'NOT_CHECKED', reason: 'UNEXPECTED_SHAPE' };
    const o = w as Record<string, unknown>;
    if (typeof o['status'] !== 'string') return { status: 'NOT_CHECKED', reason: 'WORKFLOW_WITHOUT_STATUS' };
    items.push({ id: String(o['id'] ?? ''), name: String(o['name'] ?? ''), status: o['status'] });
  }
  return { status: 'CHECKED', total: items.length, not_draft: items.filter((w) => w.status.toLowerCase() !== 'draft') };
}

/** One read per read endpoint the integration uses; only the outcome kind is kept (no body, no customer data). */
async function probeReads(ctx: Ctx): Promise<Probe[]> {
  const loc = ctx.link.ghl_location_id;
  const now = Date.now();
  const probes: [EndpointId, RequestInput][] = [
    ['E-04', { path: { locationId: loc } }],
    ['E-05', { path: { locationId: loc } }],
    ['E-06', { query: { locationId: loc, email: 'dreidas-permission-probe@example.com' } }],
    ['E-14', { query: { locationId: loc } }],
    // v3 camelCase names, as the opportunity create path sends them: snake_case answered 422 LIVE on 2026-11-13 (ghl-7).
    ['E-15', { query: { locationId: loc, ...(ctx.link.pipeline_id ? { pipelineId: ctx.link.pipeline_id } : {}), contactId: 'dreidasProbeNoContact', limit: '1' } }],
    ['E-19', { query: { locationId: loc } }],
  ];
  if (ctx.link.calendar_id) {
    probes.push(['E-20', { path: { calendarId: ctx.link.calendar_id }, query: { startDate: String(now), endDate: String(now + 86_400_000), timezone: ctx.link.location_timezone ?? 'UTC' } }]);
    probes.push(['E-21', { query: { locationId: loc, calendarId: ctx.link.calendar_id, startTime: String(now), endTime: String(now + 86_400_000) } }]);
  }
  probes.push(['E-25', { query: { locationId: loc } }]);
  const out: Probe[] = [];
  for (const [endpoint, input] of probes) {
    const r = await readOnce(ctx, endpoint, input);
    out.push({ endpoint, status: r.kind, ...(r.refusal ? { http_status: r.refusal.http_status, messages: r.refusal.messages } : {}) });
  }
  for (const endpoint of ['E-09', 'E-11', 'E-12', 'E-17', 'E-22', 'E-24'] as EndpointId[]) out.push({ endpoint, status: 'NOT_PROBED_WRITE (proven only by crm-write, booking and cleanup)' });
  return out;
}

async function pipelineNames(ctx: Ctx): Promise<{ pipeline: string | null; stages: Map<string, string> }> {
  const r = await readOnce(ctx, 'E-14', { query: { locationId: ctx.link.ghl_location_id } });
  const stages = new Map<string, string>();
  let pipeline: string | null = null;
  const list = r.body && typeof r.body === 'object' ? (r.body as Record<string, unknown>)['pipelines'] : undefined;
  if (Array.isArray(list)) {
    for (const p of list as Record<string, unknown>[]) {
      if (p?.['id'] !== ctx.link.pipeline_id) continue;
      pipeline = typeof p['name'] === 'string' ? p['name'] : null;
      for (const s of (Array.isArray(p['stages']) ? p['stages'] : []) as Record<string, unknown>[]) if (typeof s?.['id'] === 'string') stages.set(s['id'], String(s['name'] ?? ''));
    }
  }
  return { pipeline, stages };
}

async function calendarName(ctx: Ctx): Promise<string | null> {
  const r = await readOnce(ctx, 'E-19', { query: { locationId: ctx.link.ghl_location_id } });
  const list = r.body && typeof r.body === 'object' ? (r.body as Record<string, unknown>)['calendars'] : undefined;
  const hit = Array.isArray(list) ? (list as Record<string, unknown>[]).find((c) => c?.['id'] === ctx.link.calendar_id) : undefined;
  return hit && typeof hit['name'] === 'string' ? hit['name'] : null;
}

const read: StageRun = async (ctx) => {
  if (ctx.link.state !== 'ACTIVE') throw new Refusal('LINK_NOT_ACTIVE', `The link is ${ctx.link.state}. Resume it in the dashboard first.`);
  // The stored token: kept when it is the file's, otherwise stored from the file (probed first, audited, encrypted).
  const stored = await loadToken(ctx.rt, ctx.cloud.db, ctx.link);
  let credential: Record<string, unknown>;
  if (stored.ok && stored.token.fingerprint === ctx.pit.token.fingerprint) {
    credential = { action: 'MATCHED_STORED', fingerprint: ctx.pit.token.fingerprint };
  } else {
    try {
      const set = await setCredential(ctx.cloud, ctx.staff, ctx.link.link_id, ctx.pit.token);
      credential = { action: set.rotated ? 'STORED_REPLACING_OLDER' : 'STORED', fingerprint: set.fingerprint, verified_scopes: set.verified_scopes, missing_scopes: set.missing_scopes };
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'ERROR';
      throw new Refusal(`CREDENTIAL_${code}`, `The token from the file was not accepted (${code}). Nothing was stored.`, EXIT.FAILED);
    }
  }
  const config = await verifyLink(ctx.cloud, ctx.staff, ctx.link.link_id);
  const link = ctx.link;
  const pipeline = config.pipelines?.find((p) => p.id === link.pipeline_id) ?? null;
  const stageMap = STAGE_FIELDS.map((field) => {
    const id = link[field];
    const hit = pipeline?.stages.find((s) => s.id === id);
    return { field, id, name: hit?.name ?? null, found: Boolean(hit) };
  });
  const calendar = config.calendars?.find((c) => c.id === link.calendar_id) ?? null;
  const leadRef = config.custom_fields?.find((f) => f.id === link.lead_ref_custom_field_id) ?? null;
  const slots = await syntheticSlots(ctx.cloud, ctx.staff, { linkId: link.link_id }, ctx.deps.now !== undefined ? { now: ctx.deps.now } : {});
  const workflows = await readWorkflows(ctx);
  const probes = await probeReads(ctx);
  ctx.io.out(`Workflows: ${workflows.status}${workflows.status === 'CHECKED' ? `, ${workflows.total} listed, ${workflows.not_draft!.length} not draft` : ` (${workflows.reason})`}.`);
  return {
    credential,
    connection: config.connection,
    location: config.location,
    dealership_timezone: config.dealership_timezone,
    pipeline: { id: link.pipeline_id, name: pipeline?.name ?? null, found: Boolean(pipeline), stages: stageMap },
    calendar: { id: link.calendar_id, name: calendar?.name ?? null, found: Boolean(calendar), active: calendar?.is_active ?? null },
    lead_ref_field: { id: link.lead_ref_custom_field_id, field_key: leadRef?.field_key ?? null, found: Boolean(leadRef) },
    missing: config.missing,
    booking_settings: bookingSettings(ctx.link),
    free_slots: slots.ok ? { timezone: slots.timezone, slots: slots.slots.slice(0, 10).map((s) => ({ start: s.start, display: s.display })) } : { error: slots.error },
    workflows,
    permission_probe: probes,
    d33: d33Checklist(ctx, workflows),
  };
};

/** The eight D33 preconditions: what this run checked, and what stays the operator's to confirm. */
function d33Checklist(ctx: Ctx, workflows: WorkflowCheck) {
  const wf =
    workflows.status === 'CHECKED'
      ? workflows.not_draft!.length === 0
        ? `CHECKED: ${workflows.total} workflow(s), none published`
        : `STOP: ${workflows.not_draft!.length} workflow(s) not in draft`
      : `NOT_CHECKED (${workflows.reason}): the operator checks Automation > Workflows in GHL and confirms with --i-confirm-no-workflows`;
  return [
    { n: 1, rule: 'independent tests and QA green', check: 'OPERATOR: the pull request checks and the QA verdict' },
    { n: 2, rule: 'workflows and test calendar notifications rechecked', check: `${wf}; calendar notifications: OPERATOR (calendar settings in GHL)` },
    { n: 3, rule: 'no SMS, email or other customer communication', check: 'TOOL: no phone, example.com address at most, toNotify false on the booking; OPERATOR: workflows and notifications' },
    { n: 4, rule: 'only labelled Dreidas synthetic test records', check: 'TOOL: name "Dreidas TEST <run id>", tag ml-synthetic, a note "Not a real customer"' },
    { n: 5, rule: 'no real customer phone or email', check: 'TOOL: no phone is ever sent; an address must end @example.com/.net/.org' },
    { n: 6, rule: 'no existing non-test record altered', check: 'TOOL: a matching existing contact stops the run (SYNTHETIC_MATCHES_EXISTING_CONTACT); only records it created are written' },
    { n: 7, rule: 'every write and read-back auditable', check: 'TOOL: the ledger rows and GHL_SYNTHETIC_* audit events; this report' },
    { n: 8, rule: 'only records this test created are cancelled', check: 'TOOL: cleanup cancels only the appointment its own create made for this run id, with its marker' },
    { label: ctx.label },
  ];
}

// ---- the write gates ----

async function writeGates(ctx: Ctx, opts: { workflowsMustBeClear: boolean }): Promise<WorkflowCheck> {
  const { args, link } = ctx;
  if (!args.confirmNoWorkflows) throw new Refusal('NEEDS_CONFIRM_NO_WORKFLOWS', 'This stage writes to GHL. Check the workflows and calendar notifications first, then add --i-confirm-no-workflows.');
  const typed = args.values['confirm-location'];
  if (!typed) throw new Refusal('NEEDS_CONFIRM_LOCATION', 'Type the GHL location id again with --confirm-location.');
  if (typed !== link.ghl_location_id) throw new Refusal('CONFIRM_LOCATION_MISMATCH', "--confirm-location is not this link's location.");
  if (link.state !== 'ACTIVE') throw new Refusal('LINK_NOT_ACTIVE', `The link is ${link.state}.`);
  if (link.write_mode === 'TESTMARKET') {
    throw new Refusal('TESTMARKET_LINK', 'This link takes testmarket leads (TESTMARKET mode, sandbox). This tool writes only synthetic subjects on a SYNTHETIC_ONLY link.');
  }
  if (link.write_mode !== 'SYNTHETIC_ONLY') throw new Refusal('NOT_SYNTHETIC_ONLY', `The link write mode is ${link.write_mode}. Run the arm stage first (SYNTHETIC_ONLY).`);
  const stored = await loadToken(ctx.rt, ctx.cloud.db, link);
  if (!stored.ok || stored.token.fingerprint !== ctx.pit.token.fingerprint) {
    throw new Refusal('CREDENTIAL_NOT_THE_FILE', 'The stored token is not the one in the PIT file. Run the read stage first.');
  }
  const workflows = await readWorkflows(ctx);
  if (workflows.status === 'NOT_CHECKED') {
    ctx.io.out(`Workflows NOT_CHECKED (${workflows.reason}): the tool could not read them; you confirmed with --i-confirm-no-workflows.`);
  } else if (workflows.not_draft!.length > 0 && opts.workflowsMustBeClear) {
    throw new Refusal('WORKFLOWS_PUBLISHED', `GHL lists ${workflows.not_draft!.length} workflow(s) that are not drafts. Nothing was written.`);
  }
  return workflows;
}

function runIdOf(ctx: Ctx, generate: boolean): string {
  const given = ctx.args.values['run-id'];
  if (given) {
    if (!RUN_ID.test(given)) throw new Refusal('BAD_RUN_ID', 'A run id is 4 to 40 letters, digits or dashes.', EXIT.USAGE);
    return given;
  }
  if (!generate) throw new Refusal('USAGE', '--run-id is required (crm-write prints it).', EXIT.USAGE);
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  let id = 'run-';
  for (let i = 0; i < 8; i += 1) id += letters[Math.floor(Math.random() * letters.length)];
  return id;
}

const opts = (ctx: Ctx) => ({ runner: ctx.runner, ...(ctx.deps.now !== undefined ? { now: ctx.deps.now } : {}) });
const settleMs = (ctx: Ctx) => ctx.deps.settleTimeoutMs ?? 60_000;

/** Calls once; when the outcome is still open, lets the run's operations settle and asks once more (a read only). */
async function withSettle<T extends { ok: boolean }>(ctx: Ctx, runId: string, fn: () => Promise<T>): Promise<T> {
  const first = await fn();
  if (first.ok) return first;
  const code = (first as unknown as { error?: { code?: string } }).error?.code;
  if (code !== 'IN_PROGRESS' && code !== 'BOOKING_UNKNOWN') return first;
  await settleSyntheticRun(ctx.cloud, ctx.staff, { linkId: ctx.link.link_id, runId }, { runner: ctx.runner, timeoutMs: settleMs(ctx) });
  return fn();
}

function failed(what: string, r: unknown): never {
  const error = (r as { error?: unknown }).error ?? r;
  throw new Refusal(`${what}_FAILED`, `${what.toLowerCase()} did not complete: ${JSON.stringify(error)}`, EXIT.FAILED);
}

const crmWrite: StageRun = async (ctx) => {
  const workflows = await writeGates(ctx, { workflowsMustBeClear: true });
  const runId = runIdOf(ctx, true);
  ctx.io.out(`Run id ${runId}: keep it for the booking and cleanup stages.`);
  const linkId = ctx.link.link_id;
  const email = ctx.args.values['email'] ?? null;
  const contact = await withSettle(ctx, runId, () => ensureSyntheticContact(ctx.cloud, ctx.staff, { linkId, runId, email }, opts(ctx)));
  if (!contact.ok) failed('CONTACT', contact);
  const opp = await withSettle(ctx, runId, () => ensureSyntheticOpportunity(ctx.cloud, ctx.staff, { linkId, runId }, opts(ctx)));
  if (!opp.ok) failed('OPPORTUNITY', opp);
  const open = await settleSyntheticRun(ctx.cloud, ctx.staff, { linkId, runId }, { runner: ctx.runner, timeoutMs: settleMs(ctx) });
  const names = await pipelineNames(ctx);
  return {
    run_id: runId,
    workflows,
    contact: { id: contact.contactId, name: contact.displayName, match_basis: contact.matchBasis, with_email: email !== null },
    opportunity: {
      id: opp.opportunityId,
      pipeline_id: opp.pipelineId,
      pipeline_name: names.pipeline,
      stage_id: opp.stageId,
      stage_name: opp.stageId ? (names.stages.get(opp.stageId) ?? null) : null,
    },
    open_follow_up_operations: open,
  };
};

/** The appointment states that still hold (or may hold) the slot in GHL. */
const OPEN_BOOKING = new Set(['REQUESTED', 'BOOKING', 'UNKNOWN', 'BOOKED']);

const booking: StageRun = async (ctx) => {
  const workflows = await writeGates(ctx, { workflowsMustBeClear: true });
  const runId = runIdOf(ctx, false);
  const slot = need(ctx.args, 'slot');
  const linkId = ctx.link.link_id;
  const slots = await syntheticSlots(ctx.cloud, ctx.staff, { linkId }, ctx.deps.now !== undefined ? { now: ctx.deps.now } : {});
  if (!slots.ok) failed('SLOTS', slots);
  const startMs = Date.parse(slot);
  const listed = slots.slots.find((s) => Date.parse(s.start) === startMs);
  const status = await syntheticRunStatus(ctx.cloud, ctx.staff, { linkId, runId });
  const alreadyBooked = status.appointments.find((a) => a.state === 'BOOKED');
  // ghl-8: an open booking of this run at this slot (UNKNOWN after an unreadable read-back, say) holds the slot in GHL,
  // so the slot is not listed any more. Its own request id is replayed: the outcome is resolved by reads, never re-sent.
  const openHere = status.appointments.find((a) => toMs(a.slot_start) === startMs && OPEN_BOOKING.has(a.state));
  if (!listed && !alreadyBooked && !openHere) {
    ctx.io.out(`Free slots: ${slots.slots.slice(0, 10).map((s) => s.start).join(', ') || 'none'}.`);
    throw new Refusal('SLOT_NOT_LISTED', 'The --slot is not among the free slots GHL lists now. Pick one from the list.');
  }
  const legacy = `live-verify-${runId}-book`;
  const requestId = openHere?.request_id
    ?? (status.appointments.some((a) => a.request_id === legacy) ? `${legacy}-${startMs}` : legacy);
  const req = { linkId, runId, slotStart: slot, requestId };
  const first = await withSettle(ctx, runId, () => bookSynthetic(ctx.cloud, ctx.staff, req, opts(ctx)));
  if (!first.ok) failed('BOOKING', first);
  // The same request again: the stored outcome comes back and nothing is sent.
  const before = { ...ctx.writes };
  const again = await bookSynthetic(ctx.cloud, ctx.staff, req, opts(ctx));
  const sentAgain = Object.keys(ctx.writes).reduce((n, k) => n + (ctx.writes[k]! - (before[k] ?? 0)), 0);
  const row = (await syntheticRunStatus(ctx.cloud, ctx.staff, { linkId, runId })).appointments.find((a) => a.appointment_id === first.appointmentId)!;
  const tz = row.location_timezone;
  const start = Date.parse(String(row.slot_start instanceof Date ? row.slot_start.toISOString() : row.slot_start));
  return {
    run_id: runId,
    workflows,
    appointment: {
      id: first.appointmentId,
      ghl_event_id: row.ghl_event_id,
      status: first.status,
      verified_by_read_back: first.status === 'BOOKED',
      calendar_id: row.calendar_id,
      calendar_name: await calendarName(ctx),
      start_iso: isoInZone(start, tz),
      start_local: displaySlot(start, tz),
      timezone: tz,
      duration_min: bookingConfig(ctx.link).durationMin,
    },
    to_notify_sent: ctx.toNotify.length > 0 ? ctx.toNotify : 'NOT_SENT_IN_THIS_RUN (booked earlier)',
    duplicate_request: {
      status: again.ok ? again.status : again.error.code,
      same_appointment: again.ok && again.appointmentId === first.appointmentId,
      ghl_writes_sent: sentAgain,
    },
  };
};

const cleanup: StageRun = async (ctx) => {
  // A conversation run (its test buyer is in this data folder): cancel its appointments by status (E-24).
  const conversationRun = ctx.args.values['run-id'];
  const conversation = conversationRun && !ctx.args.values['appointment-id'] ? await conversationAppointments(ctx, conversationRun) : null;
  if (conversation) return conversationCleanup(ctx, kitFor(ctx), conversationRun!, conversation);
  await writeGates(ctx, { workflowsMustBeClear: false });
  const runId = runIdOf(ctx, false);
  const linkId = ctx.link.link_id;
  const given = ctx.args.values['appointment-id'];
  const status = await syntheticRunStatus(ctx.cloud, ctx.staff, { linkId, runId });
  const targets = given ? [given] : status.appointments.filter((a) => a.state === 'BOOKED').map((a) => a.appointment_id);
  const results = [];
  for (const appointmentId of targets) {
    const r = await withSettle(ctx, runId, () => cancelSynthetic(ctx.cloud, ctx.staff, { linkId, runId, appointmentId }, opts(ctx)));
    if (!r.ok) {
      if (r.error.code === 'REJECTED' && r.error.reason === 'NOT_THIS_RUN') {
        throw new Refusal('NOT_THIS_RUN', 'That appointment was not booked by this run (or is not booked). Nothing was sent.');
      }
      failed('CANCEL', r);
    }
    results.push({ appointment_id: r.appointmentId, ghl_event_id: r.ghlEventId, status: r.status, read_back: r.readBack });
  }
  return {
    run_id: runId,
    cancelled: results,
    nothing_to_cancel: results.length === 0,
    left_in_place: { contact_id: status.contact?.ghl_contact_id ?? null, opportunity_id: status.opportunity?.ghl_opportunity_id ?? null, note: 'the contact and the opportunity stay in GHL; nothing is deleted' },
  };
};

const arm: StageRun = async (ctx) => {
  const typed = ctx.args.values['confirm-location'];
  if (!typed || typed !== ctx.link.ghl_location_id) throw new Refusal('NEEDS_CONFIRM_LOCATION', "Type this link's GHL location id with --confirm-location.");
  const v = ctx.link.write_mode === 'SYNTHETIC_ONLY' ? null : await updateLink(ctx.cloud, ctx.staff, ctx.link.link_id, { write_mode: 'SYNTHETIC_ONLY' });
  return { write_mode: 'SYNTHETIC_ONLY', changed: v !== null, ghl_requests: 'none' };
};

const off: StageRun = async (ctx) => {
  const v = ctx.link.write_mode === 'OFF' ? null : await updateLink(ctx.cloud, ctx.staff, ctx.link.link_id, { write_mode: 'OFF' });
  return { write_mode: 'OFF', changed: v !== null, ghl_requests: 'none', note: 'reads still work; pause the link or unset META_LISTER_GHL_ENABLED to stop all GHL work' };
};

/** What the conversation stage borrows from this file (live-verify-conversation.ts). */
const kitFor = (ctx: Ctx): ConversationKit => ({
  exit: EXIT,
  refuse: (code, message, exit) => new Refusal(code, message, exit),
  need: (flag) => need(ctx.args, flag as ValueFlag),
  readOnce,
  readWorkflows,
  pipelineNames,
  outsideRepo: (file) => !repoRoots().some((root) => inside(root, path.resolve(file))),
});

const conversation: StageRun = (ctx) => conversationStage(ctx, kitFor(ctx));

/** Removes the given starts from an E-20 answer in place (the slot-taken drill). */
function hideFree(body: unknown, starts: Set<number>): void {
  if (!body || typeof body !== 'object') return;
  for (const day of Object.values(body as Record<string, unknown>)) {
    const slots = (day as { slots?: unknown } | null)?.slots;
    if (Array.isArray(slots)) (day as { slots: unknown[] }).slots = slots.filter((x) => typeof x !== 'string' || !starts.has(Date.parse(x)));
  }
}

const STAGE_RUN: Record<Stage, StageRun> = { read, arm, 'crm-write': crmWrite, booking, conversation, cleanup, off };

/** The link's booking settings (details.booking): a booking lasts duration_min, whatever the calendar's slot length. */
function bookingSettings(link: LinkRow) {
  const cfg = bookingConfig(link);
  return { duration_min: cfg.durationMin, min_lead_minutes: cfg.minLeadMinutes, max_days_ahead: cfg.maxDaysAhead };
}
