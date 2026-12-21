// A test harness for the GHL CRM sync (task ghl-2): a PGlite cloud, the localhost fake GHL, synthetic dealerships,
// links, testmarket leads and a runner with short timings. Everything here is SIMULATED: no real GHL, no Facebook.
//
// The G1 guard: every transaction opened through cloud.db.tx marks its async context, and every GHL client call made
// in such a context is recorded in txCalls. Tests assert txCalls is empty (and one test proves the guard trips).
//
// Timeouts (task ghl-9): the fake runs in the test's own process, so on a loaded PC its answer can reach the client
// hundreds of ms late. Calls get SETUP_RESPONSE_TIMEOUT_MS; only while the fake holds an armed 'hang' fault (a test
// deliberately exercising the response timeout) do they get STRICT_RESPONSE_TIMEOUT_MS, as every call did before. Every
// client call is recorded in calls (outcome, elapsed ms, the timeout used, when the fake saw and answered it), and a
// setup helper that fails throws a message naming the probe's code and outcome and those client outcomes.
//
// Socket exhaustion in setup (task ghl-11): the product client opens a fresh socket per call (agent: false, so
// 'connected' is exact), and on a PC running several vitest processes the OS can refuse to open one (ENOBUFS). Such a
// call is NOT_SENT and the fake never sees it. Only h.link's token step (setCredential: read-only probes; a refused
// probe stores nothing but its GHL_CREDENTIAL_REJECTED audit, 'nothing was stored, try again') is re-run, at most
// SETUP_RERUNS_MAX more times after SETUP_RERUN_PAUSE_MS, and only when socketExhaustionOnly accepts the step's calls.
// Every absorbed attempt is kept in setupReruns and named in the step's failure message. withContact is NOT re-run: it
// goes through the ledger (a ghl_lead_sync row and a ledger operation are stored before any call, and the ledger
// applies its own NOT_SENT rules), so a failed attempt leaves state a re-run would not start clean from. The call a test
// acts on or asserts on is never re-run.
//
// Arrange bookings (task ghl-12): a booking a test only needs to exist before its act can answer IN_PROGRESS on a loaded
// PC (the booking's drive ran out of time, or the OS refused the create's socket) with the create still PREPARED. The
// booking test's bookedForSetup replays it with the SAME request id after a drain, at most SETUP_RERUNS_MAX more times,
// only when arrangeReplayable accepts it; a replay never prepares a second create. Replays are kept in arrangeReplays.
//
// The lease (task ghl-11-harness-lease-and-setup-messages): measured with an event-loop stall of twice the old 300 ms
// lease during a successful create while a background runner ticked (cloud.ghl-ledger.test.ts, 'ghl-11 harness'), the
// sweeper reaped the lease and the answered create went UNKNOWN (LEASE_EXPIRED_DURING_SEND) and was settled by reads, so
// FAST_TIMING's lease is now HARNESS_LEASE_MS, longer than the client's SETUP_RESPONSE_TIMEOUT_MS. A runner given an
// afterSend hook (the hook that simulates a runner dying after the send) claims with STRICT_LEASE_MS unless the test sets
// leaseMs, so the tests of lease expiry stay as fast and strict as before. Every other setup helper (h.sync, h.drain,
// h.dealer, h.tenant, h.lead, h.message) fails with the same explanation as h.link: the error and its code, the probe or
// operation outcome, every client call of the step with outcome and elapsed ms, and any absorbed setup re-run.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Cloud, StaffPrincipal } from '../../src/cloud/context.js';
import type { Db } from '../../src/cloud/db/db.js';
import { GhlClient, type CallOutcome } from '../../src/cloud/ghl/client.js';
import { setCredential } from '../../src/cloud/ghl/credentials.js';
import { AccessToken, ghlKeyFromBase64 } from '../../src/cloud/ghl/crypto.js';
import type { EndpointId } from '../../src/cloud/ghl/endpoints.js';
import { getLeadSyncStatus, requestLeadSync, type GhlLeadView, type LeadSyncResult, type LeadSyncTrigger } from '../../src/cloud/ghl/contracts.js';
import type { GhlTiming, OpRow } from '../../src/cloud/ghl/ledger.js';
import { createLink, updateLink, type LinkPatch, type LinkRow } from '../../src/cloud/ghl/links.js';
import { GhlRunner, type RunnerOptions } from '../../src/cloud/ghl/runner.js';
import { createGhl, type GhlRuntime } from '../../src/cloud/ghl/runtime.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../../src/cloud/services/tenancy.js';
import { HttpError } from '../../src/shared/http.js';
import { newId } from '../../src/shared/ids.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from '../helpers/cloud.js';
import { startFakeGhl, twoLocations, type FakeGhl } from './fake-ghl.js';

export const ALPHA = 'locFakeAlpha01';
export const BRAVO = 'locFakeBravo02';
export const ALPHA_TOKEN = 'pit-fake-alpha-0000000001';
export const BRAVO_TOKEN = 'pit-fake-bravo-0000000001';

export const ALPHA_CONFIG: LinkPatch = {
  pipeline_id: 'pipeAlphaSales',
  stage_new_lead_id: 'stgAlphaNew',
  stage_engaged_id: 'stgAlphaEngaged',
  stage_appointment_booked_id: 'stgAlphaBooked',
  stage_appointment_completed_id: 'stgAlphaDone',
  calendar_id: 'calAlphaSales',
  lead_ref_custom_field_id: 'cfAlphaLeadRef',
  opportunity_custom_field_ids: { vehicle: 'cfAlphaVehicle' },
};

/** The harness client's response timeout for every call, unless a 'hang' fault is armed (a loaded PC's margin). */
export const SETUP_RESPONSE_TIMEOUT_MS = 15_000;
/** The response timeout while the fake holds an armed 'hang' fault: tests of the timeout stay as fast and strict. */
export const STRICT_RESPONSE_TIMEOUT_MS = 300;

/** The harness lease (ghl-11): longer than SETUP_RESPONSE_TIMEOUT_MS, so a slow but answered call is never reaped. */
export const HARNESS_LEASE_MS = 2 * SETUP_RESPONSE_TIMEOUT_MS;
/** The lease of a runner that simulates dying after the send (an afterSend hook): lease-expiry tests stay strict. */
export const STRICT_LEASE_MS = 300;

/** Short timings: every wait is a few milliseconds, the settle window is off unless a test sets it. */
export const FAST_TIMING: Partial<GhlTiming> = {
  leaseMs: HARNESS_LEASE_MS,
  notSentBackoffMs: [1, 1, 1, 1, 1],
  maxNotSentRetries: 5,
  reconcileDelaysMs: [1, 1, 1, 1, 1, 1, 1, 1],
  settleMs: 0,
  fenceWaitMs: 1,
  readBackDelaysMs: [1, 1, 1, 1],
  readFailDelayMs: 1,
  refusedDelayMs: 1,
  unknownAttentionAfterMs: 0,
  softLeaseMs: 1,
};

/** OS errors that mean this process could not open a socket: the request never left it (task ghl-11). */
export const LOCAL_SOCKET_RESOURCE_CODES: readonly string[] = ['ENOBUFS', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EMFILE', 'ENFILE'];
/** How many more times a setup step whose calls failed only with LOCAL_SOCKET_RESOURCE_CODES is run (task ghl-11). */
export const SETUP_RERUNS_MAX = 2;
/** The pause before such a re-run, so the OS can release sockets. */
export const SETUP_RERUN_PAUSE_MS = 150;

/** A setup step attempt that failed only because the OS refused a socket, and was run again (task ghl-11). */
export interface SetupRerun {
  step: string;
  /** The failed attempt's number: 1 is the first run. */
  attempt: number;
  /** The NOT_SENT codes of its failed calls, such as ENOBUFS. */
  codes: string[];
}

/**
 * May a failed setup step be run again (task ghl-11)? Only when no fault was armed during it and it made at least one
 * failed client call, and every failed call is NOT_SENT with a LOCAL_SOCKET_RESOURCE_CODES code, not stubbed and never
 * received by the fake. Returns those codes, or null: anything else (AMBIGUOUS, RESPONSE_TIMEOUT, an HTTP refusal or
 * 429, a call the fake received, ECONNREFUSED, a step with no failed call) fails at once.
 */
export function socketExhaustionOnly(stepCalls: readonly Pick<GhlCallRecord, 'outcome' | 'stubbed' | 'fakeReceivedMs'>[], faultArmed: boolean): string[] | null {
  if (faultArmed) return null;
  const failed = stepCalls.filter((c) => !c.outcome.startsWith('OK '));
  if (failed.length === 0) return null;
  const codes: string[] = [];
  for (const c of failed) {
    const m = /^NOT_SENT (\S+)$/.exec(c.outcome);
    if (!m || c.stubbed || c.fakeReceivedMs !== null || !LOCAL_SOCKET_RESOURCE_CODES.includes(m[1]!)) return null;
    if (!codes.includes(m[1]!)) codes.push(m[1]!);
  }
  return codes;
}

/** An arrange booking that answered IN_PROGRESS and was replayed with the same request id (task ghl-12). */
export interface ArrangeReplay {
  helper: string;
  requestId: string;
  /** The answered attempt's number: 1 is the first booking call. */
  attempt: number;
  /** The create operation's state and failure_reason when it answered ('' for none). */
  opState: string;
  failureReason: string;
}

/**
 * May an arrange booking (one the test does not act on or assert on) that answered IN_PROGRESS be replayed with the
 * same request id after a drain (task ghl-12)? Only when the answer is IN_PROGRESS with retryable true, no fault or stub
 * was armed, the appointment's create operation is PREPARED, and either its failure_reason is empty (the drive ran out
 * of time on a loaded PC) and every failed call of the step passes socketExhaustionOnly, or its failure_reason is
 * NOT_SENT:<LOCAL_SOCKET_RESOURCE_CODES> and socketExhaustionOnly accepts the step's calls. Returns what was accepted,
 * or null: anything else (ECONNREFUSED, a timeout, a refusal, a read failure, a rate limit, a fence wait, an op that is
 * not PREPARED or missing) fails at once. A replay never prepares a second create (bookAppointment's step 3).
 */
export function arrangeReplayable(
  result: { ok: boolean; error?: { code: string; retryable?: boolean } },
  op: { state: string; failure_reason: string | null } | null,
  stepCalls: readonly Pick<GhlCallRecord, 'outcome' | 'stubbed' | 'fakeReceivedMs'>[],
  faultArmed: boolean,
): string | null {
  if (result.ok || result.error?.code !== 'IN_PROGRESS' || result.error.retryable !== true) return null;
  if (faultArmed || !op || op.state !== 'PREPARED') return null;
  const reason = op.failure_reason ?? '';
  if (reason === '') {
    const failed = stepCalls.some((c) => !c.outcome.startsWith('OK '));
    return !failed || socketExhaustionOnly(stepCalls, false) ? 'PREPARED, no failure_reason' : null;
  }
  const m = /^NOT_SENT:(\S+)$/.exec(reason);
  if (!m || !LOCAL_SOCKET_RESOURCE_CODES.includes(m[1]!)) return null;
  const codes = socketExhaustionOnly(stepCalls, false);
  return codes && codes.includes(m[1]!) ? `PREPARED, ${reason}` : null;
}

/** One GHL client call through the harness (ghl-9): what was asked, what came back, how long it took. */
export interface GhlCallRecord {
  seq: number;
  endpoint: EndpointId;
  /** 'OK 200', 'AMBIGUOUS RESPONSE_TIMEOUT', 'NOT_SENT ECONNREFUSED', ...; 'THREW <name>' for a refused call. */
  outcome: string;
  stubbed: boolean;
  elapsedMs: number;
  responseTimeoutMs: number;
  /** When the fake received the request, ms after the call started (null: the fake never saw it). */
  fakeReceivedMs: number | null;
  /** How long the fake took from receiving to answering (null: it did not answer). */
  fakeAnswerMs: number | null;
}

/** A CallOutcome as a short text: its kind and the code, status or wait that explains it. */
export function outcomeText(o: CallOutcome): string {
  switch (o.kind) {
    case 'OK':
      return `OK ${o.status}`;
    case 'NOT_SENT':
      return `NOT_SENT ${o.code}`;
    case 'RATE_LIMITED':
      return `RATE_LIMITED ${o.source} wait ${o.waitMs} ms`;
    case 'AMBIGUOUS':
      return `AMBIGUOUS ${o.code}${o.status !== null ? ` (HTTP ${o.status})` : ''}`;
    default:
      return `${o.kind} (HTTP ${o.status})`;
  }
}

/** A call record as one line: 'E-04 -> AMBIGUOUS RESPONSE_TIMEOUT after 412 ms (response timeout 300 ms; ...)'. */
export function callText(c: GhlCallRecord): string {
  const fake = c.stubbed
    ? 'stubbed, not sent'
    : c.fakeReceivedMs === null
      ? 'the fake never received it'
      : `the fake received it at +${c.fakeReceivedMs} ms and ${c.fakeAnswerMs === null ? 'did not answer' : `answered in ${c.fakeAnswerMs} ms`}`;
  return `${c.endpoint} -> ${c.outcome} after ${c.elapsedMs} ms (response timeout ${c.responseTimeoutMs} ms; ${fake})`;
}

export interface Lead {
  leadId: string;
  tenantId: string;
  dealershipId: string;
  accountId: string;
  threadId: string;
  firstMessageId: string;
  vehicleId: string | null;
}

export interface Dealer {
  tenantId: string;
  dealershipId: string;
  accountId: string;
  facebookAccountId: string;
}

export interface CrmHarness {
  t: TestCloud;
  fake: FakeGhl;
  db: Db;
  /** GHL client calls made while a DB transaction was open in the same async context (must stay empty, G1). */
  txCalls: string[];
  /** Every GHL client call made through the harness's runtimes, oldest first (the last 2000). */
  calls: GhlCallRecord[];
  /** The seq of the latest call; calls with a larger seq came after it. */
  callMark(): number;
  /** The calls after mark, one line each, for a failure message. */
  describeCalls(mark: number): string;
  /** Setup step attempts absorbed because the OS refused a socket (task ghl-11), oldest first. */
  setupReruns: SetupRerun[];
  /** Arrange bookings replayed after IN_PROGRESS (task ghl-12, arrangeReplayable), oldest first. */
  arrangeReplays: ArrangeReplay[];
  /** A test is deliberately making calls fail: a fake fault, an onRequest hook, refused connections or a stub. */
  faultArmed(): boolean;
  /** Runs fn inside the tx guard's context, as a transaction would (for the guard's own test). */
  inGuardedTx<T>(fn: () => Promise<T>): Promise<T>;
  /** A new Cloud on the same DB and token key, as a restarted process builds it: its own GHL client, limiter and caches. */
  freshCloud(): Cloud;
  /** Rewrites what the client returns for matching calls (after the claim, so a stub write counts as an attempt). */
  stub(match: (endpoint: EndpointId) => boolean, outcome: (endpoint: EndpointId) => CallOutcome, times?: number): void;
  clearStubs(): void;
  dealer(name?: string, tenantId?: string): Promise<Dealer>;
  tenant(name?: string): Promise<{ tenantId: string; admin: StaffPrincipal; operator: StaffPrincipal }>;
  link(d: Pick<Dealer, 'dealershipId'>, opts?: { loc?: string; token?: string; config?: LinkPatch | null; writeMode?: 'OFF' | 'TESTMARKET' | 'SYNTHETIC_ONLY'; environment?: 'sandbox' | 'production'; engaged?: boolean }): Promise<LinkRow>;
  lead(d: Dealer, opts?: { platform?: 'testmarket' | 'facebook_marketplace'; status?: 'NEW' | 'REPLIED' | 'NEEDS_REVIEW'; vehicle?: boolean; buyer?: string }): Promise<Lead>;
  message(lead: Lead, direction: 'IN' | 'OUT', body: string, at: string): Promise<string>;
  runner(opts?: RunnerOptions): GhlRunner;
  /** Ticks the runner until no row is PREPARED, SENT, ACKNOWLEDGED or due UNKNOWN, or n ticks passed. */
  drain(r: GhlRunner, n?: number): Promise<void>;
  ops(linkId: string, kind?: string): Promise<OpRow[]>;
  /** requestLeadSync as a staff member (the platform admin unless given), with staff-supplied facts. */
  sync(lead: Pick<Lead, 'tenantId' | 'dealershipId' | 'leadId'>, contact?: ContactInput, opts?: { requestId?: string; trigger?: LeadSyncTrigger; staff?: StaffPrincipal }): Promise<LeadSyncResult>;
  view(lead: Pick<Lead, 'tenantId' | 'dealershipId' | 'leadId'>, staff?: StaffPrincipal): Promise<GhlLeadView>;
  attention(linkId: string, kind?: string): Promise<{ kind: string; ghl_op_id: string | null; lead_id: string | null; details: Record<string, unknown>; resolved_at: unknown }[]>;
  phone(): string;
  close(): Promise<void>;
}

export interface ContactInput {
  displayName?: string;
  phoneE164?: string;
  email?: string;
}

let phoneSeq = 0;

export async function openCrmHarness(): Promise<CrmHarness> {
  const t = await openTestCloud();
  const fake = await startFakeGhl({ locations: twoLocations(), burstMax: 100_000 });
  const key = ghlKeyFromBase64(randomBytes(32).toString('base64'));
  const db = t.cloud.db;

  // ---- the G1 guard ----
  const inTx = new AsyncLocalStorage<boolean>();
  const txCalls: string[] = [];
  const originalTx = db.tx.bind(db);
  db.tx = <T>(fn: (d: Db) => Promise<T>): Promise<T> => (inTx.getStore() ? originalTx(fn) : originalTx((d) => inTx.run(true, () => fn(d))));
  const stubs: { match: (e: EndpointId) => boolean; outcome: (e: EndpointId) => CallOutcome; left: number }[] = [];
  const calls: GhlCallRecord[] = [];
  let callSeq = 0;
  const describeCalls = (mark: number): string => {
    const lines = calls.filter((c) => c.seq > mark).map(callText);
    return lines.length > 0 ? lines.join('; ') : 'none';
  };
  /**
   * A setup helper failed: the error and its code, the probe or operation outcome (outcome() names it: h.link's
   * GHL_CREDENTIAL_REJECTED audit, the lead's sync row and operations, the operations a drain changed), every client call
   * of the step with outcome and elapsed ms, and the setup re-runs absorbed in it, so the failure names its cause. An
   * HttpError's status and code are kept on the new error, so a test that expects the refusal still matches it.
   */
  const setupReruns: SetupRerun[] = [];
  const rerunText = (r: SetupRerun) => `${r.step} attempt ${r.attempt} NOT_SENT ${r.codes.join('/')}`;
  const setupFailure = async (step: string, err: unknown, mark: number, rerunMark: number, outcome?: () => Promise<string | null>): Promise<Error> => {
    const what = err instanceof HttpError ? `HttpError ${err.status} ${err.code}: ${err.message}` : err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const parts = [`harness setup step ${step} failed: ${what}`];
    if (outcome) {
      try {
        const text = await outcome();
        if (text) parts.push(text);
      } catch (e) {
        parts.push(`(the outcome could not be read: ${(e as Error).message})`);
      }
    }
    parts.push(`GHL calls of the step: ${describeCalls(mark)}`);
    const absorbed = setupReruns.slice(rerunMark);
    if (absorbed.length > 0) parts.push(`setup re-runs absorbed before this failure: ${absorbed.map(rerunText).join('; ')}`);
    const failure = new Error(parts.join('; '), { cause: err });
    return err instanceof HttpError ? Object.assign(failure, { status: err.status, code: err.code }) : failure;
  };
  /** The probe's code and outcome: the link's latest GHL_CREDENTIAL_REJECTED audit (ghl-9). */
  const probeOutcome = (linkId: string | undefined) => async (): Promise<string | null> => {
    if (!linkId) return null;
    const rejected = await db.one<{ data: { code?: string; outcome?: string } }>(
      "SELECT data FROM audit_events WHERE action = 'GHL_CREDENTIAL_REJECTED' AND target = $1 ORDER BY at DESC, audit_id DESC LIMIT 1",
      [linkId],
    );
    return rejected ? `probe code ${rejected.data.code}, outcome ${rejected.data.outcome}` : null;
  };
  type OpLine = { kind: string; state: string; attempt_no: number; failure_reason: string | null; http_status: number | null };
  const opLine = (o: OpLine) => `${o.kind} ${o.state} attempt ${o.attempt_no}${o.failure_reason ? ` ${o.failure_reason}` : ''}${o.http_status !== null ? ` HTTP ${o.http_status}` : ''}`;
  const OP_COLUMNS = 'kind, state, attempt_no, failure_reason, http_status';
  /** The lead's sync row (status, last_error_code) and each of its operations. */
  const leadOutcome = (leadId: string) => async (): Promise<string> => {
    const rows = await db.query<{ status: string; last_error_code: string | null }>('SELECT status, last_error_code FROM ghl_lead_sync WHERE lead_id = $1', [leadId]);
    const ops = await db.query<OpLine>(`SELECT ${OP_COLUMNS} FROM ghl_operations WHERE lead_id = $1 ORDER BY created_at, ghl_op_id`, [leadId]);
    const sync = rows.length > 0 ? rows.map((r) => `${r.status}${r.last_error_code ? ` ${r.last_error_code}` : ''}`).join(', ') : 'none';
    return `operation outcome: lead sync ${sync}; operations ${ops.length > 0 ? ops.map(opLine).join(', ') : 'none'}`;
  };
  /** The operations changed during the step (it ran elapsedMs), oldest change first. */
  const recentOpsOutcome = (elapsedMs: number) => async (): Promise<string> => {
    const ops = await db.query<OpLine>(
      `SELECT ${OP_COLUMNS} FROM ghl_operations WHERE updated_at >= now() - ($1 || ' milliseconds')::interval ORDER BY updated_at, ghl_op_id`,
      [String(Math.ceil(elapsedMs) + 1_000)],
    );
    return `operation outcome: operations changed in the step ${ops.length > 0 ? ops.map(opLine).join(', ') : 'none'}`;
  };
  /** Runs a setup helper; its failure is explained as setupFailure describes. */
  const explained = async <T>(step: string, run: () => Promise<T>, outcome?: (elapsedMs: number) => () => Promise<string | null>): Promise<T> => {
    const mark = callSeq;
    const rerunMark = setupReruns.length;
    const started = performance.now();
    try {
      return await run();
    } catch (err) {
      throw await setupFailure(step, err, mark, rerunMark, outcome?.(performance.now() - started));
    }
  };
  const READ_RETRY = { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 };
  /** A runtime with its own client, rate limiter and token cache on the shared DB, behind the tx guard and the stubs. */
  const guardedRuntime = (): GhlRuntime => {
    const rt = createGhl(db, {
      key,
      simulatorBaseUrl: fake.url,
      client: { readRetry: READ_RETRY, responseTimeoutMs: SETUP_RESPONSE_TIMEOUT_MS },
    });
    // The same runtime's limiter with the strict response timeout: used only while a 'hang' fault is armed.
    const strict = new GhlClient({ simulatorBaseUrl: fake.url, readRetry: READ_RETRY, responseTimeoutMs: STRICT_RESPONSE_TIMEOUT_MS, limiter: rt.limiter });
    const originalCall = rt.client.call.bind(rt.client);
    const strictCall = strict.call.bind(strict);
    rt.client.call = async (id, input, ctx, options = {}) => {
      if (inTx.getStore()) txCalls.push(id);
      const started = performance.now();
      const fakeFrom = fake.requests.length;
      const useStrict = fake.hangArmed();
      const responseTimeoutMs = useStrict ? STRICT_RESPONSE_TIMEOUT_MS : SETUP_RESPONSE_TIMEOUT_MS;
      let stubbed = false;
      let outcome = 'THREW';
      try {
        const s = stubs.find((x) => x.left > 0 && x.match(id));
        let out: CallOutcome;
        if (s) {
          stubbed = true;
          s.left -= 1;
          out = options.beforeSend && !(await options.beforeSend()) ? { kind: 'NOT_SENT', endpoint: id, attempts: 1, code: 'BEFORE_SEND_REFUSED' } : s.outcome(id);
        } else {
          out = await (useStrict ? strictCall : originalCall)(id, input, ctx, options);
        }
        outcome = outcomeText(out);
        return out;
      } catch (err) {
        outcome = `THREW ${(err as Error).name}`;
        throw err;
      } finally {
        const seen = stubbed ? undefined : fake.requests.slice(fakeFrom).find((r) => r.endpoint === id);
        calls.push({
          seq: ++callSeq,
          endpoint: id,
          outcome,
          stubbed,
          elapsedMs: Math.round(performance.now() - started),
          responseTimeoutMs,
          fakeReceivedMs: seen ? Math.round(seen.receivedAt - started) : null,
          fakeAnswerMs: seen && seen.answeredAt !== null ? Math.round(seen.answeredAt - seen.receivedAt) : null,
        });
        if (calls.length > 2000) calls.shift();
      }
    };
    return rt;
  };
  t.cloud.ghl = guardedRuntime();

  /** A test is deliberately making calls fail: a fake fault, an onRequest hook, refused connections or a stub. */
  const faultArmed = () => fake.faultArmed() || stubs.some((x) => x.left > 0);
  /**
   * Runs one setup step, and runs it again (at most SETUP_RERUNS_MAX more times, after SETUP_RERUN_PAUSE_MS) only when
   * socketExhaustionOnly accepts its calls, with the armed state taken before and after the attempt (a fault consumed
   * by the attempt still counts), and only when storedNothing says the error is the step's own 'nothing was stored'
   * refusal. Use it only for a step whose failure stores nothing (see the header).
   */
  const rerunOnSocketExhaustion = async <T>(step: string, run: () => Promise<T>, storedNothing: (err: unknown) => boolean): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      const mark = callSeq;
      const armedBefore = faultArmed();
      try {
        return await run();
      } catch (err) {
        const codes = attempt <= SETUP_RERUNS_MAX && storedNothing(err) ? socketExhaustionOnly(calls.filter((c) => c.seq > mark), armedBefore || faultArmed()) : null;
        if (!codes) throw err;
        const r = { step, attempt, codes };
        setupReruns.push(r);
        console.warn(`[ghl-11 setup re-run] ${rerunText(r)}: the OS refused a socket, the fake never received the call; running the step again in ${SETUP_RERUN_PAUSE_MS} ms`);
        await new Promise((resolve) => setTimeout(resolve, SETUP_RERUN_PAUSE_MS));
      }
    }
  };

  let seq = 0;
  const h: CrmHarness = {
    t,
    fake,
    db,
    txCalls,
    calls,
    callMark: () => callSeq,
    describeCalls,
    setupReruns,
    arrangeReplays: [],
    faultArmed,
    inGuardedTx: (fn) => inTx.run(true, fn),
    freshCloud: () => ({ db, config: t.cloud.config, ghl: guardedRuntime() }),
    stub(match, outcome, times = 1) {
      stubs.push({ match, outcome, left: times });
    },
    clearStubs() {
      stubs.length = 0;
    },
    async tenant(name = `Synthetic Tenant ${++seq}`) {
      const tenant = await createTenant(t.cloud, name);
      const admin = principalForUser(await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: `admin${++seq}@synthetic.test`, role: 'tenant_admin', password: 'synthetic-pass-1' }));
      const operator = principalForUser(await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: `op${++seq}@synthetic.test`, role: 'operator', password: 'synthetic-pass-1' }));
      return { tenantId: tenant.tenant_id, admin, operator };
    },
    async dealer(name = `Synthetic Dealer ${++seq}`, tenantId = t.tenantId) {
      const d = await createDealership(t.cloud, tenantId, name, 'America/Chicago');
      const dealershipId = d.dealership_id;
      const { device } = await pairTestDevice(t, dealershipId);
      const tm = await addTestAccount(t, device);
      const fb = await addTestAccount(t, device);
      // A Marketplace account, for the platform wall only: nothing here talks to Facebook.
      await db.query("UPDATE accounts SET platform = 'facebook_marketplace' WHERE account_id = $1", [fb.account_id]);
      return { tenantId, dealershipId, accountId: tm.account_id, facebookAccountId: fb.account_id };
    },
    async link(d, opts = {}) {
      const loc = opts.loc ?? ALPHA;
      const mark = callSeq;
      const rerunMark = setupReruns.length;
      let linkId: string | undefined;
      try {
        await db.query(
          "UPDATE ghl_credentials SET state = 'REVOKED', token_ciphertext = NULL, token_iv = NULL, token_auth_tag = NULL WHERE ghl_location_id = $1 AND state <> 'REVOKED'",
          [loc],
        );
        await db.query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE ghl_location_id = $1", [loc]);
        const view = await createLink(t.cloud, t.admin, { dealership_id: d.dealershipId, ghl_location_id: loc, environment: opts.environment ?? 'sandbox' });
        linkId = view.link_id;
        // The only GHL calls of the step: read-only probes; a refused probe stores nothing but its audit (ghl-11).
        const token = new AccessToken(opts.token ?? (loc === ALPHA ? ALPHA_TOKEN : BRAVO_TOKEN));
        await rerunOnSocketExhaustion(
          `h.link(${loc}) setCredential`,
          () => setCredential(t.cloud, t.admin, view.link_id, token),
          // setCredential's refusal when a probe could not ask GHL: 'nothing was stored, try again'.
          (err) => err instanceof HttpError && err.status === 503 && err.code === 'GHL_UNAVAILABLE',
        );
        const patch: LinkPatch = { ...(opts.config === null ? {} : (opts.config ?? ALPHA_CONFIG)) };
        const mode = opts.writeMode ?? ((opts.environment ?? 'sandbox') === 'sandbox' ? 'TESTMARKET' : 'SYNTHETIC_ONLY');
        if (mode !== 'OFF') patch.write_mode = mode;
        if (opts.engaged) patch.auto_sync_trigger = 'ENGAGED';
        if (Object.keys(patch).length > 0) await updateLink(t.cloud, t.admin, view.link_id, patch);
        return (await db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [view.link_id]))!;
      } catch (err) {
        throw await setupFailure(`h.link(${loc})`, err, mark, rerunMark, probeOutcome(linkId));
      }
    },
    async lead(d, opts = {}) {
      const accountId = opts.platform === 'facebook_marketplace' ? d.facebookAccountId : d.accountId;
      const vehicle = opts.vehicle === false ? null : await addTestVehicle(t, d.dealershipId);
      const leadId = newId('lead');
      const threadId = `thread-${++seq}`;
      const firstMessageId = newId('msg');
      await db.query(
        `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'Is this still available?', '2026-11-13T10:00:00Z')`,
        [firstMessageId, d.tenantId, d.dealershipId, accountId, threadId, `ext-${firstMessageId}`],
      );
      await db.query(
        `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, external_listing_id, vehicle_id, buyer_handle,
                            first_external_message_id, first_message_body, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Is this still available?', $10)`,
        [leadId, d.tenantId, d.dealershipId, accountId, threadId, `listing-${seq}`, vehicle ? (vehicle['vehicle_id'] as string) : null, opts.buyer ?? `buyer${seq}`, `ext-${firstMessageId}`, opts.status ?? 'NEW'],
      );
      return { leadId, tenantId: d.tenantId, dealershipId: d.dealershipId, accountId, threadId, firstMessageId, vehicleId: vehicle ? (vehicle['vehicle_id'] as string) : null };
    },
    async message(lead, direction, body, at) {
      const id = newId('msg');
      await db.query(
        `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, lead.tenantId, lead.dealershipId, lead.accountId, lead.threadId, `ext-${id}`, direction, body, at],
      );
      return id;
    },
    runner(opts = {}) {
      // A runner that simulates dying after the send (afterSend) claims with the strict lease: the reaper's tests stay fast.
      const lease = opts.hooks?.afterSend ? { leaseMs: STRICT_LEASE_MS } : {};
      return new GhlRunner(t.cloud, { sweeps: [], ...opts, timing: { ...FAST_TIMING, ...lease, ...(opts.timing ?? {}) } });
    },
    async drain(r, n = 40) {
      for (let i = 0; i < n; i++) {
        await r.tick();
        const busy = await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM ghl_operations o JOIN ghl_location_links k ON k.link_id = o.link_id AND k.state = 'ACTIVE'
            WHERE o.state IN ('PREPARED', 'SENT', 'ACKNOWLEDGED') OR (o.state = 'UNKNOWN' AND o.next_reconcile_at <= now())`,
        );
        if (!busy || busy.n === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    ops: (linkId, kind) =>
      db.query<OpRow>('SELECT * FROM ghl_operations WHERE link_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY created_at, ghl_op_id', [linkId, kind ?? null]),
    sync: (lead, contact, opts = {}) =>
      requestLeadSync(t.cloud, { type: 'staff', staff: opts.staff ?? t.admin }, {
        tenantId: lead.tenantId,
        dealershipId: lead.dealershipId,
        leadId: lead.leadId,
        trigger: opts.trigger ?? 'MANUAL',
        requestId: opts.requestId ?? `req-${++seq}`,
        ...(contact ? { contact: { ...contact, provenance: { kind: 'staff' as const } } } : {}),
      }),
    view: (lead, staff) => getLeadSyncStatus(t.cloud, { type: 'staff', staff: staff ?? t.admin }, { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId }),
    attention: (linkId, kind) =>
      db.query('SELECT kind, ghl_op_id, lead_id, details, resolved_at FROM ghl_attention WHERE link_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY opened_at, attention_id', [linkId, kind ?? null]),
    phone: () => `+1555${String(1_000_000 + ++phoneSeq).slice(-7)}`,
    async close() {
      await fake.close();
      await t.close();
    },
  };
  // The other setup helpers explain their failures as h.link does (ghl-11-harness-lease-and-setup-messages). h.sync makes
  // no GHL call itself (requestLeadSync only prepares operations, in one transaction: G1); h.drain's runner makes them.
  const { tenant, dealer, lead, message, drain, sync } = h;
  h.tenant = (name) => explained(`h.tenant(${name ?? ''})`, () => tenant(name));
  h.dealer = (name, tenantId) => explained(`h.dealer(${name ?? ''})`, () => dealer(name, tenantId));
  h.lead = (d, opts) => explained(`h.lead(${d.dealershipId})`, () => lead(d, opts));
  h.message = (l, direction, body, at) => explained(`h.message(${l.leadId})`, () => message(l, direction, body, at), () => leadOutcome(l.leadId));
  h.drain = (r, n) => explained(`h.drain(${r.executorId})`, () => drain(r, n), recentOpsOutcome);
  h.sync = (l, contact, opts) => explained(`h.sync(${l.leadId})`, () => sync(l, contact, opts), () => leadOutcome(l.leadId));
  return h;
}

/** Outcomes for stubs. */
export const NOT_SENT = (endpoint: EndpointId): CallOutcome => ({ kind: 'NOT_SENT', endpoint, attempts: 1, code: 'ECONNREFUSED' });
export const AMBIGUOUS = (endpoint: EndpointId): CallOutcome => ({ kind: 'AMBIGUOUS', endpoint, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' });
export const RATE_LIMITED = (endpoint: EndpointId): CallOutcome => ({ kind: 'RATE_LIMITED', endpoint, attempts: 1, waitMs: 1, source: 'remote', status: 429 });
