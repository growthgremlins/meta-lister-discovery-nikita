import { readFileSync } from 'node:fs';
import { freemem, loadavg, totalmem } from 'node:os';
import path from 'node:path';
import {
  LIVE_VIEW_CAPABILITY,
  LIVE_VIEW_SCREEN_CAPABILITY,
  LiveViewRequestSchema,
  PHASE1_CAPABILITY,
  TAKE_CONTROL_CAPABILITY,
  PROTOCOL_VERSION,
  type CompletionReport,
  type EnrollmentRequest,
  type JobEnvelope,
  type LiveViewRequest,
  type SessionState,
} from '../shared/protocol.js';
import { parseCloudDealerOrigins } from './adapters/registry.js';
import { CloudError } from './cloud-client.js';
import { runEnrollment } from './enrollment.js';
import { runJob, type ExecutorDeps } from './executor.js';
import type { AttemptRecord, FinalOutcome } from './journal.js';
import { FACEBOOK_BASE_URL, FACEBOOK_HOST } from '../shared/protocol.js';
import { InboxWatcher, pageKind, type InboxWatchOptions } from './inbox-watch.js';
import { logPopupRecord, probePopup } from './popup-probe.js';
import { pageBlockState } from './adapters/facebook_page_read.js';
import { LIVE_VIEW_MAX_SESSIONS, runLiveView, type LiveViewDeps, type LiveViewRunOptions } from './live-view.js';

export interface RunnerOptions {
  pollMs: number;
  heartbeatMs: number;
  maxConcurrent: number;
  agentVersion: string;
  /** What release this worker runs, reported in every heartbeat (optional field, protocol v1). */
  release?: ReleaseInfo;
  /**
   * Watch-only live view (D44, liv-1; docs/ops/LIVE_VIEW.md). On by default; false (META_LISTER_LIVE_VIEW=off) stops
   * advertising it, so the cloud answers every watch of this device "unsupported" and none starts here.
   */
  liveView?: boolean;
  /**
   * D49 Phase 1 (task wkr-phase1-saves-groups-operator): true when this worker runs Facebook jobs with the SAVE_LISTING and
   * JOIN_GROUP steps, so the cloud may hand it those kinds. Off (or absent) means it is not advertised.
   */
  phase1?: boolean;
  /** D69: the inbox watch. true or its options: on. Absent or false: off (tests, and META_LISTER_INBOX_WATCH=off). */
  inboxWatch?: boolean | InboxWatchOptions;
  /** One account whose Messenger panel is looked at once after a start (src/worker/popup-probe.ts). Absent: never. */
  popupProbeAccount?: string;
  /**
   * Issue #340 (owner 2026-12-05: the inbox tab shows a persistent Marketplace inbox page): for an account with
   * separate tabs, an idle moment opens its browser if needed, makes sure both role tabs exist and loads this address
   * once in the inbox tab when that tab is not on Facebook at all (a new tab, a fresh browser) or (#374, owner
   * 2026-12-09) a take control just ended and left it on another Facebook page. At most once per `minIntervalMs` per
   * account, except right after a take control ends. A Facebook block, challenge or sign-out seen there stops it until
   * the worker restarts. Otherwise the tab is never reloaded while it is on Facebook. Absent: no parking
   * (META_LISTER_INBOX_PARK=off).
   */
  inboxPark?: { url: string; minIntervalMs?: number };
}

export interface ReleaseInfo {
  name: string;
  version: string;
}

function nameAndVersion(file: string): ReleaseInfo | undefined {
  try {
    const json = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const { name, version } = json;
    if (typeof name === 'string' && typeof version === 'string' && name && version) return { name: name.slice(0, 120), version: version.slice(0, 64) };
  } catch {
    // missing or unreadable: try the next source
  }
  return undefined;
}

/** The release this code came from: RELEASE.json at the release root (ops/release/make-release.ts), else package.json. */
export function readReleaseInfo(rootDir: string): ReleaseInfo | undefined {
  return nameAndVersion(path.join(rootDir, 'RELEASE.json')) ?? nameAndVersion(path.join(rootDir, 'package.json'));
}

export interface RunnerDeps extends ExecutorDeps {
  /** Runs one remote sign-in to its end. Defaults to runEnrollment (src/worker/enrollment.ts); tests pass a stand-in. */
  runEnrollment?: (deps: ExecutorDeps, request: EnrollmentRequest, signal: AbortSignal) => Promise<SessionState | null>;
  /** Runs one job attempt. Defaults to runJob (src/worker/executor.ts); tests pass a stand-in. */
  runJob?: typeof runJob;
  /** Runs one watch to its end. Defaults to runLiveView (src/worker/live-view.ts); tests pass a stand-in. */
  runLiveView?: (deps: LiveViewDeps, request: LiveViewRequest, signal: AbortSignal, opts: LiveViewRunOptions) => Promise<string>;
}

/** View ids of finished watches remembered, so a watch the cloud still lists is not started a second time. */
const FINISHED_VIEWS_KEPT = 256;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The worker's main loop: heartbeat, report finished attempts until acknowledged, start requested sign-ins, claim work
 * for idle accounts. One controller per account (blueprint B05): a job or a sign-in session, never both, never two.
 * Never claims for an account it does not know or that the cloud says is not READY.
 */
export class WorkerRunner {
  private accounts = new Map<string, { status: string }>();
  private readonly busy = new Set<string>();
  /** Sign-ins the cloud asked for in the last heartbeat that have not started here yet, by account. */
  private requested = new Map<string, EnrollmentRequest>();
  /** Accounts whose sign-in session is running now (at most one: see startEnrollments). */
  private readonly enrolling = new Set<string>();
  /** Accounts an admin controls from a full live view (take control, liv-3), with the views in control: no job, no sign-in. */
  private readonly controlled = new Map<string, Set<string>>();
  private readonly enrollmentStop = new AbortController();
  private readonly running = new Set<Promise<void>>();
  private readonly reporting = new Set<string>();
  private readonly sessions = new Map<string, SessionState>();
  /** Browser closes started for revoked accounts (ADR-08), tracked and never awaited by the heartbeat. */
  private readonly revokeClosing = new Map<string, Promise<void>>();
  /** Accounts whose sign-in ended since the last heartbeat: their browser may need closing if they were revoked meanwhile. */
  private readonly enrollmentEnded = new Set<string>();
  /** When a revocation was first seen for an account whose browser is still open (busy), and whether it was logged. */
  private readonly revokePending = new Map<string, { since: number; logged: boolean }>();
  /** Watches running now, by view id. They sit beside jobs and sign-ins: no executor lock, no account state. */
  private readonly watching = new Map<string, Promise<void>>();
  /** Recently finished watches (bounded), never restarted while the cloud's list still shows them. */
  private readonly watchedViews = new Set<string>();
  private readonly liveViewStop = new AbortController();
  /**
   * The dealer website origins of the last heartbeat answer (dealer_origins), validated. undefined until the first
   * answer and whenever the cloud leaves the field out (an older cloud); an empty list is the cloud saying that no
   * dealer page may be opened.
   */
  private cloudDealerOrigins: readonly string[] | undefined;
  /** The last dealer_origins problem warned about, so the same answer every ten seconds warns once. */
  private dealerOriginsWarned = '';
  private lastHeartbeat = 0;
  private stopping = false;
  private loop: Promise<void> | null = null;

  /** D69: looks at idle accounts' open pages for a new message (src/worker/inbox-watch.ts). Absent: switched off. */
  private readonly inboxWatch: InboxWatcher | null;
  private popupProbed = false;
  /** Issue #340: when each account's inbox tab was last parked, and accounts where Facebook refused it. */
  private readonly parkedAt = new Map<string, number>();
  private readonly parkStopped = new Set<string>();
  /** #374: accounts whose take control ended since their last park: their inbox tab goes back if it is off the inbox. */
  private readonly parkAfterControl = new Set<string>();

  constructor(
    private readonly deps: RunnerDeps,
    private readonly opts: RunnerOptions,
  ) {
    this.inboxWatch = opts.inboxWatch
      ? new InboxWatcher({ browsers: deps.browsers, client: deps.client, logger: deps.logger.child({ part: 'inbox-watch' }) }, opts.inboxWatch === true ? {} : opts.inboxWatch)
      : null;
  }

  /** Whether the cloud assigned this account to this device (last heartbeat), or a sign-in for it is running now. */
  knowsAccount(accountId: string): boolean {
    return this.accounts.has(accountId) || this.enrolling.has(accountId);
  }

  /** Authorized to run a browser: the cloud lists the account READY, or its sign-in is running now (ADR-08). */
  isAuthorized = (accountId: string): boolean => {
    const status = this.accounts.get(accountId)?.status;
    return status === 'READY' || status === 'ENROLLING' || this.enrolling.has(accountId);
  };

  /**
   * What the cloud last said about the dealer website origins the Store-UI operator may open: a list (authoritative,
   * possibly empty) or undefined when the cloud does not send the field. Read when a job's adapter is resolved
   * (facebook_config.ts, dealerOriginsResolver); the claim that hands out a job comes after the heartbeat of the same
   * tick, so a job starts with the list of the latest answer.
   */
  dealerOrigins = (): readonly string[] | undefined => this.cloudDealerOrigins;

  private noteDealerOrigins(raw: unknown): void {
    const { origins, invalid } = parseCloudDealerOrigins(raw);
    const before = this.cloudDealerOrigins;
    this.cloudDealerOrigins = origins;
    // Counts only: what the cloud sent that is not an origin is never copied into the log.
    const problem = invalid > 0 ? `${invalid}/${origins?.length ?? 0}` : '';
    if (problem !== '' && problem !== this.dealerOriginsWarned) {
      this.deps.logger.log('warn', 'dealer_origins from the cloud: entries that are not plain https origins were ignored', { ignored: invalid, kept: origins?.length ?? 0 });
    }
    this.dealerOriginsWarned = problem;
    if (origins === undefined ? before === undefined : before !== undefined && before.join('\n') === origins.join('\n')) return;
    if (origins === undefined) this.deps.logger.log('info', 'the cloud sends no dealer website origins: using the built-in default');
    else if (origins.length === 0) this.deps.logger.log('warn', 'the cloud lists no dealer website for this dealership: every listing job is refused STORE_SOURCE_NOT_ALLOWED until it does');
    else this.deps.logger.log('info', 'dealer website origins from the cloud', { origins });
  }

  async start(): Promise<void> {
    const recovered = this.deps.journal.recover();
    for (const attempt of recovered) {
      this.deps.logger.log('warn', 'recovered unfinished attempt after restart', { job_id: attempt.job_id, attempt_no: attempt.attempt_no, outcome: attempt.outcome, reason: attempt.reason });
    }
    this.loop = this.run();
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.tick();
      } catch (err) {
        this.deps.logger.log('warn', 'worker tick failed', { error: String(err) });
      }
      await sleep(this.opts.pollMs);
    }
  }

  private async tick(): Promise<void> {
    if (Date.now() - this.lastHeartbeat >= this.opts.heartbeatMs) await this.heartbeat();
    await this.flushReports();
    this.startEnrollments();
    const available = [...this.accounts]
      .filter(([id, a]) => a.status === 'READY' && !this.busy.has(id) && !this.enrolling.has(id) && !this.requested.has(id) && !this.controlled.has(id))
      .map(([id]) => id);
    // D69: a glance at the idle accounts' open pages. Not awaited: a look never holds up claiming work.
    if (this.inboxWatch && !this.stopping && available.length > 0) void this.inboxWatch.look(available);
    // The pop-up probe, asked for by account (META_LISTER_POPUP_PROBE_ACCOUNT): once after a start, when that account
    // is idle. It holds the account like a job does, opens its browser on Facebook's home page and looks at the panel.
    const probe = this.opts.popupProbeAccount;
    if (probe && !this.popupProbed && !this.stopping && available.includes(probe)) {
      this.popupProbed = true;
      this.busy.add(probe);
      this.inboxWatch?.jobStarting(probe, 'POPUP_PROBE');
      void (async () => {
        try {
          // The inbox tab when the account has separate tabs (the shared tab otherwise), the tab the watch probes too.
          const page = await this.deps.browsers.page(probe, 'inbox');
          if (new URL(page.url()).hostname !== FACEBOOK_HOST) await page.goto(`${FACEBOOK_BASE_URL}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          await new Promise((resolve) => setTimeout(resolve, 5_000)); // the header fills in after the page loads
          logPopupRecord(this.deps.logger, probe, await probePopup(page, { marketplace: true }));
        } catch (err) {
          this.deps.logger.log('warn', 'popup probe: not run', { account_id: probe, error: err instanceof Error ? err.name : 'unknown' });
        } finally {
          this.busy.delete(probe);
        }
      })();
      return;
    }
    if (this.stopping || this.busy.size >= this.opts.maxConcurrent) return;
    const parking = available.find((id) => this.parkDue(id));
    if (parking) {
      this.startPark(parking);
      return;
    }
    if (available.length === 0) return;
    const { job } = await this.deps.client.claim(available);
    if (!job) return;
    this.startJob(job, performance.now());
  }

  /** Issue #340: whether this idle account's inbox tab should be set up now (see RunnerOptions.inboxPark). */
  private parkDue(accountId: string): boolean {
    const park = this.opts.inboxPark;
    if (!park || this.parkStopped.has(accountId) || this.deps.browsers.separateTabs?.(accountId) !== true) return false;
    if (Date.now() - (this.parkedAt.get(accountId) ?? Number.NEGATIVE_INFINITY) < (park.minIntervalMs ?? 30 * 60_000)) return false;
    if (this.deps.browsers.state(accountId) !== 'RUNNING') return true;
    const tabs = this.deps.browsers.rolePages?.(accountId);
    if (!tabs) return false; // fenced or closing: the browser path sorts itself out first
    if (!tabs.inbox || !tabs.listing) return true;
    if (hostOf(tabs.inbox.url()) !== FACEBOOK_HOST) return true;
    // #374 (owner 2026-12-09: "it needs to navigate back itself"): after a take control, a tab left on another Facebook
    // page goes back once. Other drift is not reloaded (the inbox page is loaded once, 2026-12-05); the watch's health
    // line names the page.
    if (!this.parkAfterControl.has(accountId)) return false;
    if (onParkPage(tabs.inbox.url(), park.url)) {
      this.parkAfterControl.delete(accountId);
      return false;
    }
    return true;
  }

  /** #374: a take control ended: the inbox tab goes back at the next idle moment if it is off the inbox page. */
  private controlEnded(accountId: string): void {
    this.parkedAt.delete(accountId);
    this.parkAfterControl.add(accountId);
  }

  /** Holds the account like a job while its two tabs are made sure of and the inbox tab is loaded once. */
  private startPark(accountId: string): void {
    const park = this.opts.inboxPark!;
    this.parkedAt.set(accountId, Date.now());
    this.parkAfterControl.delete(accountId);
    this.busy.add(accountId);
    this.inboxWatch?.jobStarting(accountId, 'INBOX_PARK');
    const parkOnce = async (): Promise<void> => {
      try {
        await this.deps.browsers.page(accountId, 'listing'); // the first tab stays the listing tab
        const page = await this.deps.browsers.page(accountId, 'inbox'); // its own tab, left in front
        const onFacebook = hostOf(page.url()) === FACEBOOK_HOST;
        if (onFacebook && onParkPage(page.url(), park.url)) return; // never reloaded while on the inbox page
        const from = onFacebook ? pageKind(pathOf(page.url()) ?? '') : null;
        await page.goto(park.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        const block = await pageBlockState(page).catch(() => undefined);
        if (block) {
          this.parkStopped.add(accountId);
          this.deps.logger.log('error', 'inbox tab: Facebook refused the parked page; no more parking for this account until the worker restarts', { account_id: accountId, state: block });
          return;
        }
        // The kind of page, never its path: Facebook may have redirected anywhere (review, PR #341).
        this.deps.logger.log('info', 'inbox tab: parked', {
          account_id: accountId,
          page: pageKind(pathOf(page.url()) ?? ''),
          on_target: pathOf(page.url()) === pathOf(park.url),
          // #374: it was on another Facebook page (after a take control), and which kind; not a new tab or a fresh browser.
          moved_back: onFacebook,
          ...(from ? { from } : {}),
        });
      } catch (err) {
        this.deps.logger.log('warn', 'inbox tab: not parked', { account_id: accountId, error: err instanceof Error ? err.name : 'unknown' });
      } finally {
        this.busy.delete(accountId);
      }
    };
    const task: Promise<void> = parkOnce().finally(() => this.running.delete(task));
    this.running.add(task);
  }

  /** Starts one requested sign-in at a time, and only once no job is running for its account. */
  private startEnrollments(): void {
    for (const [accountId, request] of this.requested) {
      // One live screen per dealership computer until the G10 numbers say more fit (decision O05).
      if (this.stopping || this.enrolling.size > 0) return;
      if (this.busy.has(accountId) || this.controlled.has(accountId)) continue;
      this.requested.delete(accountId);
      this.enrolling.add(accountId);
      const run = this.deps.runEnrollment ?? runEnrollment;
      const task: Promise<void> = run(this.deps, request, this.enrollmentStop.signal)
        .then((state) => {
          // What the sign-in's own check saw replaces the session state an earlier job reported.
          if (state) this.sessions.set(accountId, state);
        })
        .catch((err) => this.deps.logger.log('warn', 'sign-in session failed', { enrollment_id: request.enrollment_id, account_id: accountId, error: String(err) }))
        .finally(() => {
          this.enrolling.delete(accountId);
          this.enrollmentEnded.add(accountId);
          this.running.delete(task);
        });
      this.running.add(task);
    }
  }

  private startJob(job: JobEnvelope, receivedAtMono: number): void {
    this.busy.add(job.account_id);
    this.inboxWatch?.jobStarting(job.account_id, job.kind, job.payload);
    const key = `${job.job_id}#${job.attempt_no}`;
    this.reporting.add(key);
    const task = (async () => {
      const final = await (this.deps.runJob ?? runJob)(this.deps, job, receivedAtMono);
      if (final.session_state) this.sessions.set(job.account_id, final.session_state as SessionState);
      else if (final.reason !== 'BROWSER_ERROR_BEFORE_SEND') this.sessions.set(job.account_id, 'LOGGED_IN');
      await this.report(job.job_id, job.attempt_no, final);
    })()
      .catch((err) => this.deps.logger.log('error', 'job crashed outside the executor', { job_id: job.job_id, error: String(err) }))
      .finally(() => {
        this.busy.delete(job.account_id);
        this.reporting.delete(key);
        this.running.delete(task);
      });
    this.running.add(task);
  }

  private async report(jobId: string, attemptNo: number, final: FinalOutcome): Promise<void> {
    const report: CompletionReport = { attempt_no: attemptNo, outcome: final.outcome };
    if (final.reason) report.reason = final.reason;
    if (final.result) report.result = final.result;
    if (final.session_state) report.session_state = final.session_state as SessionState;
    try {
      await this.deps.client.complete(jobId, report);
      this.deps.journal.markReported(jobId, attemptNo);
    } catch (err) {
      if (err instanceof CloudError && (err.status === 404 || err.status === 409)) {
        // The cloud has moved on (e.g. this attempt was fenced off). Keep the local record, stop re-sending.
        this.deps.journal.markReported(jobId, attemptNo);
        this.deps.logger.log('warn', 'cloud rejected a completion report', { job_id: jobId, attempt_no: attemptNo, code: err.code });
      } else {
        this.deps.logger.log('warn', 'completion report failed; will retry', { job_id: jobId, attempt_no: attemptNo, error: String(err) });
      }
    }
  }

  private async flushReports(): Promise<void> {
    for (const attempt of this.deps.journal.unreported()) {
      const key = `${attempt.job_id}#${attempt.attempt_no}`;
      if (this.reporting.has(key)) continue;
      this.reporting.add(key);
      try {
        await this.report(attempt.job_id, attempt.attempt_no, finalOf(attempt));
      } finally {
        this.reporting.delete(key);
      }
    }
  }

  private async heartbeat(): Promise<void> {
    const response = await this.deps.client.heartbeat({
      agent_version: this.opts.agentVersion,
      protocol_version: PROTOCOL_VERSION,
      accounts: [...this.accounts.keys()].map((id) => ({
        account_id: id,
        session_state: this.sessions.get(id) ?? null,
        browser: this.deps.browsers.state(id),
      })),
      stats: {
        rss_mb: Math.round(process.memoryUsage().rss / 1e6),
        host_free_mb: Math.round(freemem() / 1e6),
        host_total_mb: Math.round(totalmem() / 1e6),
        load: loadavg(),
        busy_accounts: this.busy.size,
        enrolling_accounts: this.enrolling.size,
        ...(this.liveViewOn ? { watching_views: this.watching.size } : {}),
        uptime_s: Math.round(process.uptime()),
      },
      ...(this.opts.release ? { release: this.opts.release } : {}),
      ...(this.capabilities.length > 0 ? { capabilities: this.capabilities } : {}),
    });
    const before = this.accounts;
    this.accounts = new Map(response.accounts.map((a) => [a.account_id, { status: a.status }]));
    const candidates = new Set<string>([...before.keys(), ...this.accounts.keys(), ...this.enrolling, ...this.enrollmentEnded]);
    this.enrollmentEnded.clear();
    for (const id of candidates) {
      // Only an open (or about to open, busy) browser can be revoked; an account without one needs nothing closed.
      if ((this.deps.browsers.state(id) === 'RUNNING' || this.busy.has(id)) && !this.isAuthorized(id)) this.revokePending.set(id, this.revokePending.get(id) ?? { since: Date.now(), logged: false });
    }
    for (const id of [...this.revokePending.keys()]) if (this.isAuthorized(id)) this.revokePending.delete(id);
    this.closeRevoked();
    this.requested = new Map(
      (response.enrollments ?? []).filter((e) => !this.enrolling.has(e.account.account_id)).map((e) => [e.account.account_id, e]),
    );
    this.noteDealerOrigins((response as { dealer_origins?: unknown }).dealer_origins);
    this.startLiveViews((response as { live_views?: unknown }).live_views);
    this.lastHeartbeat = Date.now();
  }

  private get liveViewOn(): boolean {
    return this.opts.liveView !== false;
  }

  private get capabilities(): string[] {
    return [...(this.liveViewOn ? [LIVE_VIEW_CAPABILITY, TAKE_CONTROL_CAPABILITY, LIVE_VIEW_SCREEN_CAPABILITY] : []), ...(this.opts.phase1 === true ? [PHASE1_CAPABILITY] : [])];
  }

  /**
   * Starts each watch the cloud lists that is not running or finished here. A watch never waits for, blocks or locks
   * its account: it is not in busy, enrolling or requested, so jobs and sign-ins go on exactly as without it. Take
   * control (liv-3) starts only while the account has no job or sign-in running here, and while it lasts the account
   * is offered for no job and starts no sign-in (the cloud's hold claims none for it either).
   */
  private startLiveViews(listed: unknown): void {
    if (!this.liveViewOn || this.stopping || !Array.isArray(listed)) return;
    for (const entry of listed) {
      const parsed = LiveViewRequestSchema.safeParse(entry);
      if (!parsed.success) continue; // malformed: ignored, never echoed into the log
      const request = parsed.data;
      if (this.watching.has(request.view_id) || this.watchedViews.has(request.view_id)) continue;
      if (this.watching.size >= LIVE_VIEW_MAX_SESSIONS) return; // the rest start once a slot is free
      const run = this.deps.runLiveView ?? runLiveView;
      const assigned = this.knowsAccount(request.account_id);
      const accountId = request.account_id;
      const setControlled = (active: boolean) => {
        const views = this.controlled.get(accountId) ?? new Set<string>();
        if (active) views.add(request.view_id);
        else views.delete(request.view_id);
        if (views.size > 0) this.controlled.set(accountId, views);
        else this.controlled.delete(accountId);
      };
      const control = {
        isBusy: () => this.busy.has(accountId) || this.enrolling.has(accountId) || this.requested.has(accountId),
        onChange: (active: boolean) => {
          setControlled(active);
          if (!active) this.controlEnded(accountId);
          this.deps.logger.log('info', active ? 'take control started' : 'take control ended', { view_id: request.view_id, account_id: accountId });
        },
      };
      const task: Promise<void> = Promise.resolve()
        .then(() => run(this.deps, request, this.liveViewStop.signal, { assigned, control }))
        .then((reason) => this.deps.logger.log('info', 'live view ended', { view_id: request.view_id, account_id: request.account_id, reason }))
        .catch((err) => this.deps.logger.log('warn', 'live view failed', { view_id: request.view_id, account_id: request.account_id, error: err instanceof Error ? err.name : 'unknown' }))
        .finally(() => {
          setControlled(false); // a watch that ended holds nothing
          this.watching.delete(request.view_id);
          this.watchedViews.add(request.view_id);
          if (this.watchedViews.size > FINISHED_VIEWS_KEPT) this.watchedViews.delete(this.watchedViews.values().next().value!);
          this.running.delete(task);
        });
      this.watching.set(request.view_id, task);
      this.running.add(task);
    }
  }

  /** ADR-08: close the browser of every revoked account that is idle; a busy one waits (never killed mid-task). */
  private closeRevoked(): void {
    for (const [id, p] of this.revokePending) {
      if (this.revokeClosing.has(id)) continue;
      if (this.deps.browsers.state(id) !== 'RUNNING' && !this.busy.has(id)) {
        this.revokePending.delete(id); // its browser is already gone: nothing to close, nothing to log
        continue;
      }
      if (this.busy.has(id)) {
        if (!p.logged && Date.now() - p.since >= 60_000) {
          p.logged = true;
          this.deps.logger.log('warn', 'ACCOUNT_REVOKE_PENDING', { account_id: id });
        }
        continue;
      }
      this.deps.logger.log('warn', 'ACCOUNT_REVOKED browser closing', { account_id: id });
      const work: Promise<void> = this.deps.browsers
        .close(id)
        .catch((err) => this.deps.logger.log('error', 'closing a revoked account browser failed', { account_id: id, error: String(err) }))
        .finally(() => {
          if (this.revokeClosing.get(id) === work) this.revokeClosing.delete(id);
        });
      this.revokeClosing.set(id, work);
      this.revokePending.delete(id);
    }
  }

  async stop(graceMs = 30_000): Promise<void> {
    this.stopping = true;
    this.enrollmentStop.abort(); // open sign-in sessions end now and tell the cloud why
    this.liveViewStop.abort(); // so do watches
    await this.loop;
    await Promise.race([Promise.allSettled([...this.running]), sleep(graceMs)]);
    await this.flushReports().catch(() => undefined);
    await this.deps.browsers.closeAll();
    this.deps.journal.close();
  }
}

function finalOf(attempt: AttemptRecord): FinalOutcome {
  return {
    outcome: attempt.outcome!,
    reason: attempt.reason ?? undefined,
    result: attempt.result ? (JSON.parse(attempt.result) as Record<string, unknown>) : undefined,
    session_state: attempt.session_state ?? undefined,
  };
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** #374: whether a tab is on the kind of page parking loads (the Marketplace inbox), whatever its query or chat. */
function onParkPage(url: string, parkUrl: string): boolean {
  return hostOf(url) === FACEBOOK_HOST && pageKind(pathOf(url) ?? '') === pageKind(pathOf(parkUrl) ?? '');
}

function pathOf(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}
