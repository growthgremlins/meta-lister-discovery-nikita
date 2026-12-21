import { operatorAssistProblem } from './services/operator-assist.js';
import { PHOTO_DUPLICATE_CHECK_SETTING } from './services/photo-duplicates.js';
import { attachModelSpend, parseModelSpendSettings } from './assistant/runtime/spend.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateEd25519, type KeyPairPem } from '../shared/crypto.js';
import { isLoopbackHost, loadServerTls, type ServerTls } from '../shared/http.js';
import { createLogger } from '../shared/log.js';
import { facebookSignInEnabled } from '../shared/protocol.js';
import { defaultConfig, type Cloud } from './context.js';
import {
  parsePilotAutoAssignSetting,
  parsePilotUnattendedSetting,
  PILOT_AUTO_ASSIGN_SETTING,
  PILOT_UNATTENDED_SETTING,
  retiredPilotSettingsProblem,
} from './services/pilot-gate.js';
import { DEFAULT_PG_LIMITS, holdSingleCloudLock, openDb, type PgLimits, type SingleCloudLock, type SingleCloudLockHolder } from './db/db.js';
import { startDbMaintenance } from './db/maintenance.js';
import { startEventLoopWatchdog } from './event-loop-watchdog.js';
import {
  parsePublicListen,
  PUBLIC_IDLE_DEFAULT_MINUTES,
  PUBLIC_IDLE_SETTING,
  PUBLIC_LISTEN_CONTAINER_SETTING,
  PUBLIC_LISTEN_SETTING,
  publicDashboardProblem,
  publicIdleMinutesProblem,
  publicListenContainerProblem,
} from './public-listener.js';
import { runMigrations } from './db/migrate.js';
import { createSafeFetcher, type SafeFetcher } from './inventory/fetch/index.js';
import { GhlRunner } from './ghl/runner.js';
import { ghlFromEnv } from './ghl/runtime.js';
import { startCloudServer, type FetcherWiring } from './server.js';
import { dashboardUrlProblem, DEFAULT_REMINDER_MINUTES, MAX_REMINDER_MINUTES, readWebhookFile, webhookUrlProblem } from './services/alerts.js';
import { inviteDaysProblem, INVITE_DAYS_DEFAULT, linkMinutesProblem, LINK_MINUTES_DEFAULT, remoteSignInOriginProblem } from './services/sign-in-links.js';
import { startDeviceStatsSweep } from './services/device-stats.js';
import { attachTrainingRetention, parseTrainingRetention, startTrainingRetentionSweep, TRAINING_RETENTION_SETTING } from './services/reply-training.js';
import { INBOX_HINTS_SETTING, parseInboxAccountSeconds, retireUnlinkedReplyDrafts, REVIEW_INBOX_ACCOUNT_SECONDS_SETTING, REVIEW_INBOX_SCHEDULE_SETTING } from './services/reply-drafts.js';
import { createStaffUser } from './services/tenancy.js';

// Cloud control plane entry point.
//   DATABASE_URL            real PostgreSQL (production). Without it, a file-backed PGlite in CLOUD_DATA_DIR is used.
//   CLOUD_DATA_DIR          default ./data/cloud
//   CLOUD_SIGNING_KEY_FILE  Ed25519 lease-signing key (created with 0600 permissions if missing)
//   CLOUD_HOST / CLOUD_PORT default 127.0.0.1:8080
//   CLOUD_TLS_CERT_FILE + CLOUD_TLS_KEY_FILE  serve HTTPS; required when CLOUD_HOST is not a loopback address
//   META_LISTER_GHL_ENABLED=1 + META_LISTER_GHL_KEY_FILE  the GHL integration (src/cloud/ghl/runtime.ts)
//   META_LISTER_FACEBOOK_SIGN_IN=enabled    Facebook sign-in and session check only (docs/ops/FACEBOOK_SIGN_IN.md)
//   Facebook posting is switched on per account by a Dreidas admin on the Accounts page or through
//                                           POST /v1/admin/accounts/:id/facebook-posting (owner decision D47, table
//                                           facebook_posting, docs/ops/PILOT_FACEBOOK_GATE.md); no account is on until
//                                           switched on, each listing change and reply still needs its approval, and a
//                                           listing create needs the vehicle assigned to the account. The retired
//                                           settings META_LISTER_PILOT_FACEBOOK_ACCOUNT and
//                                           META_LISTER_PILOT_FACEBOOK_ACCOUNTS stop the start when set (remove them).
//   META_LISTER_PILOT_UNATTENDED=enabled    lets the unattended pilot policy of an account work (pilot-policy.ts). Off
//                                           by default; the account's policy must also be UNATTENDED with acceptance_ref.
//   META_LISTER_PILOT_AUTO_ASSIGN=enabled   with META_LISTER_PILOT_UNATTENDED=enabled: the listing planner assigns a
//                                           vehicle nobody assigned to one eligible UNATTENDED pilot account (pil-4f).
//                                           Off by default: only staff assign vehicles.
//   META_LISTER_INVENTORY_SYNC=1            read dealer websites (inventory sync) with the safe fetcher: real DNS,
//                                           robots.txt and its politeness rules. META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS
//                                           (default 60) is how often it looks for due sources; run-now works either way.
//   META_LISTER_INVENTORY_CONTACT_URL       the page named in the fetcher's User-Agent. Without it (sync on) the cloud
//                                           reads no website itself: only sources collected through a dealership box
//                                           are read (docs/ops/INVENTORY_BOX_COLLECTION.md)
//   META_LISTER_LISTING_PLANNER=1           plan listings after each good sync run and every
//                                           META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS (default 60). Testmarket only.
//   META_LISTER_INBOX_SYNC_MINUTES=<n>      read each ready account's inbox every n minutes (1 to 1440; default off).
//                                           Testmarket only (src/cloud/services/inbox-schedule.ts).
//   META_LISTER_ALERT_WEBHOOK_FILE=<path>   a file holding an https:// webhook address: critical health signals are sent
//                                           there (opened, reminders, resolved; src/cloud/services/alerts.ts). Default off.
//                                           META_LISTER_ALERT_REMINDER_MINUTES (1 to 1440, default 60) and
//                                           META_LISTER_ALERT_DASHBOARD_URL (start of the links in notices) are optional.
//   META_LISTER_REMOTE_SIGN_IN_ORIGIN=<https origin>  turn on one-time remote sign-in links (docs/ops/REMOTE_SIGN_IN.md); META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES (1 to 60, default 30);
//                                                    META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS (1 to 30, default 7): how long a standing invite lasts (sgn-4).
//   META_LISTER_SOLD_PAGE_ORIGIN=<https origin>  turn on the salespeople's Sold page at /sold/ (docs/ops/SOLD_PAGE.md). Default off;
//                                           making it public through Funnel is a separate, owner-approved step.
//   META_LISTER_PUBLIC_LISTEN=127.0.0.1:<port>  a second, public listener for the staff dashboard only, behind Tailscale
//                                           Funnel (docs/ops/PUBLIC_DASHBOARD.md). Default off. Needs
//                                           the staff sign-in limits; META_LISTER_STAFF_2FA=required is the later hardening step. META_LISTER_PUBLIC_IDLE_MINUTES (1 to 1440,
//                                           default 30): staff sessions signed in there end after this long unused.
//                                           META_LISTER_PUBLIC_LISTEN_CONTAINER=yes (pub-2): the cloud runs in a bridge-network
//                                           container; then 0.0.0.0:<port> is also accepted, published -p 127.0.0.1:<port>:<port> only.
//   BOOTSTRAP_ADMIN_EMAIL + BOOTSTRAP_ADMIN_PASSWORD create the first platform admin if none exists.
//   META_LISTER_DB_POOL_WAIT_SECONDS (1 to 600, default 10), META_LISTER_DB_STATEMENT_TIMEOUT_SECONDS (default 60),
//   META_LISTER_DB_LOCK_TIMEOUT_SECONDS (default 15), META_LISTER_DB_IDLE_IN_TRANSACTION_SECONDS (default 120; these
//                                           three 0 to 3600, 0 = no limit from the cloud): PostgreSQL only (#459,
//                                           src/cloud/db/db.ts PgLimits). Migrations run without the last three.
// All optional settings and their defaults: docs/ops/CLOUD_SETTINGS.md. Without the switches (or with 0) the cloud
// reads no website, plans nothing and schedules no inbox sync, as before; run-now answers 503 SYNC_NOT_RUNNING.
// With PGlite (no DATABASE_URL) only one process may use the database folder. While it runs, the cloud keeps its pid in
// CLOUD_DATA_DIR/cloud.pid and refuses a folder that another live cloud holds. Creating CLOUD_DATA_DIR/maintenance.lock
// stops it cleanly within about a second and keeps it from starting (scripts/pilot-backup.ps1 relies on this for
// consistent backups). With DATABASE_URL neither file is used: before it touches anything else the cloud takes a session
// advisory lock on a connection of its own and holds it while it runs (#459, holdSingleCloudLock in db.ts), so a second
// cloud on the same database stops with exit 4. When that connection fails, ends or stops answering, the cloud stops
// with exit 5 rather than run on without the lock; the supervisor starts it again and it takes the lock anew.
// Exit codes: 2 bad settings, 3 maintenance lock present, 4 another cloud is using the data folder or the database,
// 5 the database lock was lost while running.
const env = process.env;
const logger = createLogger({ svc: 'cloud' });
const host = env['CLOUD_HOST'] ?? '127.0.0.1';
const port = Number(env['CLOUD_PORT'] ?? 8080);

let tls: ServerTls | undefined = undefined;
try {
  tls = loadServerTls(env['CLOUD_TLS_CERT_FILE'], env['CLOUD_TLS_KEY_FILE']);
} catch (err) {
  console.error(`${(err as Error).message}. Set both CLOUD_TLS_CERT_FILE and CLOUD_TLS_KEY_FILE, or neither.`);
  process.exit(2);
}
if (!tls && !isLoopbackHost(host)) {
  console.error(
    `Refusing to serve the device API over plain HTTP on ${host}. Set CLOUD_TLS_CERT_FILE and CLOUD_TLS_KEY_FILE ` +
      '(docs/ops/PILOT_CLOUD.md), or bind CLOUD_HOST to 127.0.0.1 behind a TLS proxy.',
  );
  process.exit(2);
}

// Optional features. Checked before the database is touched: a bad value stops the cloud with exit code 2.
const MAX_INTERVAL_SECONDS = 86_400;
const settingProblems: string[] = [];
const setting = (name: string): string | undefined => {
  const raw = env[name]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
};
const onOff = (name: string): boolean => {
  const raw = setting(name);
  if (raw === undefined || raw === '0') return false;
  if (raw === '1') return true;
  settingProblems.push(`${name} must be 0 (off) or 1 (on)`);
  return false;
};
const intervalSeconds = (name: string): number => {
  const raw = setting(name);
  if (raw === undefined) return 60;
  if (/^[1-9][0-9]{0,5}$/.test(raw) && Number(raw) <= MAX_INTERVAL_SECONDS) return Number(raw);
  settingProblems.push(`${name} must be a whole number of seconds from 1 to ${MAX_INTERVAL_SECONDS}`);
  return 60;
};
// Staff sign-in limits (dsh-1a). Trust X-Forwarded-For only behind a reverse proxy that writes it (Caddy); default off.
const trustProxy = onOff('META_LISTER_TRUST_PROXY');
const wholeInRange = (name: string, min: number, max: number, fallback: number, unit: string): number => {
  const raw = setting(name);
  if (raw === undefined) return fallback;
  if (/^[0-9]{1,5}$/.test(raw) && Number(raw) >= min && Number(raw) <= max) return Number(raw);
  settingProblems.push(`${name} must be a whole number of ${unit} from ${min} to ${max}`);
  return fallback;
};
// PostgreSQL pool and session limits (#459). Read with PGlite too, so a bad value always stops the start; used only with
// DATABASE_URL.
const dbLimits: PgLimits = {
  connectMs: wholeInRange('META_LISTER_DB_POOL_WAIT_SECONDS', 1, 600, DEFAULT_PG_LIMITS.connectMs / 1000, 'seconds') * 1000,
  statementMs: wholeInRange('META_LISTER_DB_STATEMENT_TIMEOUT_SECONDS', 0, 3600, DEFAULT_PG_LIMITS.statementMs / 1000, 'seconds') * 1000,
  lockMs: wholeInRange('META_LISTER_DB_LOCK_TIMEOUT_SECONDS', 0, 3600, DEFAULT_PG_LIMITS.lockMs / 1000, 'seconds') * 1000,
  idleInTransactionMs: wholeInRange('META_LISTER_DB_IDLE_IN_TRANSACTION_SECONDS', 0, 3600, DEFAULT_PG_LIMITS.idleInTransactionMs / 1000, 'seconds') * 1000,
};
const staffLoginMaxFailures = wholeInRange('META_LISTER_STAFF_LOGIN_MAX_FAILURES', 1, 100, 5, 'failures');
const staffLockoutMinutes = wholeInRange('META_LISTER_STAFF_LOCKOUT_MINUTES', 1, 1440, 15, 'minutes');
// The staff second sign-in step (dsh-1b): optional (default) or required for every staff member.
const staffTwoFactorRaw = setting('META_LISTER_STAFF_2FA');
const staffTwoFactor: 'optional' | 'required' = staffTwoFactorRaw === 'required' ? 'required' : 'optional';
if (staffTwoFactorRaw !== undefined && staffTwoFactorRaw !== 'optional' && staffTwoFactorRaw !== 'required') {
  settingProblems.push('META_LISTER_STAFF_2FA must be optional or required');
}
const inventorySyncOn = onOff('META_LISTER_INVENTORY_SYNC');
const inventorySyncSeconds = intervalSeconds('META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS');
const listingPlannerOn = onOff('META_LISTER_LISTING_PLANNER');
const listingPlannerSeconds = intervalSeconds('META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS');
// Scheduled inbox sync: absent, empty or 0 is off (as before); 1 to 1440 minutes is on.
const MAX_INBOX_SYNC_MINUTES = 1440;
const inboxSyncMinutes = ((): number | undefined => {
  const raw = setting('META_LISTER_INBOX_SYNC_MINUTES');
  if (raw === undefined || raw === '0') return undefined;
  if (/^[1-9][0-9]{0,3}$/.test(raw) && Number(raw) <= MAX_INBOX_SYNC_MINUTES) return Number(raw);
  settingProblems.push(`META_LISTER_INBOX_SYNC_MINUTES must be 0 (off) or a whole number of minutes from 1 to ${MAX_INBOX_SYNC_MINUTES}`);
  return undefined;
})();
// D53: the inbox read every 10 minutes for READY accounts in REVIEW or AUTO (reply-drafts.ts). Absent, empty or
// "disabled" is off; "enabled" is on; anything else stops the start.
const replyInboxSchedule = ((): boolean => {
  const raw = setting(REVIEW_INBOX_SCHEDULE_SETTING);
  if (raw === undefined || raw === 'disabled') return false;
  if (raw === 'enabled') return true;
  settingProblems.push(`${REVIEW_INBOX_SCHEDULE_SETTING} must be enabled or disabled`);
  return false;
})();
// D69: a read when the box sees a new message on an account's open page. "enabled" or "disabled" (the default).
const inboxHints = ((): boolean => {
  const raw = setting(INBOX_HINTS_SETTING);
  if (raw === undefined || raw === 'disabled') return false;
  if (raw === 'enabled') return true;
  settingProblems.push(`${INBOX_HINTS_SETTING} must be enabled or disabled`);
  return false;
})();
// D64: some accounts' inboxes are read on their own timer (300 seconds at the least).
const replyInboxAccountMs = ((): Record<string, number> => {
  const parsed = parseInboxAccountSeconds(setting(REVIEW_INBOX_ACCOUNT_SECONDS_SETTING));
  if ('problem' in parsed) {
    settingProblems.push(parsed.problem);
    return {};
  }
  return parsed.intervals;
})();
// Alert delivery: the webhook address is read from a file so it never sits in the environment or in a log. A refused
// address stops the start with a message that names the setting, never the address. It must be https://: plain http
// is refused, loopback included (only the tests' startCloudServer option allows a local receiver).
const alertFile = setting('META_LISTER_ALERT_WEBHOOK_FILE');
let alertWebhookUrl: string | undefined;
if (alertFile !== undefined) {
  const read = readWebhookFile(alertFile);
  const problem = 'problem' in read ? read.problem : webhookUrlProblem(read.url);
  if (problem) settingProblems.push(`META_LISTER_ALERT_WEBHOOK_FILE ${problem}`);
  else if ('url' in read) alertWebhookUrl = read.url;
}
const alertReminderMinutes = ((): number => {
  const raw = setting('META_LISTER_ALERT_REMINDER_MINUTES');
  if (raw === undefined) return DEFAULT_REMINDER_MINUTES;
  if (/^[1-9][0-9]{0,3}$/.test(raw) && Number(raw) <= MAX_REMINDER_MINUTES) return Number(raw);
  settingProblems.push(`META_LISTER_ALERT_REMINDER_MINUTES must be a whole number of minutes from 1 to ${MAX_REMINDER_MINUTES}`);
  return DEFAULT_REMINDER_MINUTES;
})();
const alertDashboardUrl = setting('META_LISTER_ALERT_DASHBOARD_URL');
if (alertDashboardUrl !== undefined && dashboardUrlProblem(alertDashboardUrl)) {
  settingProblems.push(`META_LISTER_ALERT_DASHBOARD_URL ${dashboardUrlProblem(alertDashboardUrl)}`);
}
// Remote sign-in links (sgn-2): off unless the public https origin is set; a bad value stops the start.
const remoteSignInOrigin = setting('META_LISTER_REMOTE_SIGN_IN_ORIGIN');
if (remoteSignInOrigin !== undefined && remoteSignInOriginProblem(remoteSignInOrigin)) {
  settingProblems.push(`META_LISTER_REMOTE_SIGN_IN_ORIGIN ${remoteSignInOriginProblem(remoteSignInOrigin)}`);
}
const remoteSignInLinkMinutesRaw = setting('META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES');
if (remoteSignInLinkMinutesRaw !== undefined && linkMinutesProblem(remoteSignInLinkMinutesRaw)) {
  settingProblems.push(`META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES ${linkMinutesProblem(remoteSignInLinkMinutesRaw)}`);
}
const remoteSignInLinkMinutes = remoteSignInLinkMinutesRaw === undefined ? LINK_MINUTES_DEFAULT : Number(remoteSignInLinkMinutesRaw);
// Standing invites (sgn-4): how many days one lasts. Never unlimited; a bad value stops the start.
const remoteSignInInviteDaysRaw = setting('META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS');
if (remoteSignInInviteDaysRaw !== undefined && inviteDaysProblem(remoteSignInInviteDaysRaw)) {
  settingProblems.push(`META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS ${inviteDaysProblem(remoteSignInInviteDaysRaw)}`);
}
const remoteSignInInviteDays = remoteSignInInviteDaysRaw === undefined ? INVITE_DAYS_DEFAULT : Number(remoteSignInInviteDaysRaw);
// The salespeople's Sold page (sold-2): off unless the public https origin is set; a bad value stops the start.
const soldPageOrigin = setting('META_LISTER_SOLD_PAGE_ORIGIN');
if (soldPageOrigin !== undefined && remoteSignInOriginProblem(soldPageOrigin)) {
  settingProblems.push(`META_LISTER_SOLD_PAGE_ORIGIN ${remoteSignInOriginProblem(soldPageOrigin)}`);
}
// The operator's AI fallback (D60): off unless META_LISTER_OPERATOR_ASSIST=enabled. The key is a file in the model
// credential folder (operator-assist.key unless META_LISTER_OPERATOR_ASSIST_KEY_FILE names another); the model is
// META_LISTER_OPERATOR_ASSIST_MODEL. A bad value stops the start; the message never quotes the value.
const operatorAssistRaw = setting('META_LISTER_OPERATOR_ASSIST');
if (operatorAssistRaw !== undefined && operatorAssistRaw !== 'enabled' && operatorAssistRaw !== 'off') settingProblems.push('META_LISTER_OPERATOR_ASSIST must be enabled or off');
const operatorAssistOptions =
  operatorAssistRaw === 'enabled'
    ? {
        credentialDir: setting('META_LISTER_MODEL_CREDENTIAL_DIR') ?? '',
        ...(setting('META_LISTER_OPERATOR_ASSIST_KEY_FILE') ? { credentialFile: setting('META_LISTER_OPERATOR_ASSIST_KEY_FILE')! } : {}),
        ...(setting('META_LISTER_OPERATOR_ASSIST_MODEL') ? { model: setting('META_LISTER_OPERATOR_ASSIST_MODEL')! } : {}),
      }
    : undefined;
if (operatorAssistOptions && operatorAssistProblem(operatorAssistOptions)) settingProblems.push(`META_LISTER_OPERATOR_ASSIST ${operatorAssistProblem(operatorAssistOptions)}`);
// D67: the duplicate-photo check asks the same model, with the same key file. "enabled" needs the fallback's settings.
const photoDuplicateRaw = setting(PHOTO_DUPLICATE_CHECK_SETTING);
if (photoDuplicateRaw !== undefined && photoDuplicateRaw !== 'enabled' && photoDuplicateRaw !== 'off') settingProblems.push(`${PHOTO_DUPLICATE_CHECK_SETTING} must be enabled or off`);
if (photoDuplicateRaw === 'enabled' && !operatorAssistOptions) settingProblems.push(`${PHOTO_DUPLICATE_CHECK_SETTING} needs META_LISTER_OPERATOR_ASSIST=enabled`);
const photoDuplicateCheck = photoDuplicateRaw === 'enabled' && operatorAssistOptions ? { model: operatorAssistOptions } : undefined;
// #489: the daily AI model spending cap (assistant/runtime/spend.ts). META_LISTER_MODEL_DAILY_CAP_USD unset: no cap and
// nothing counted, as before. Set: every model call (replies, operator assist, photo check) is refused once today's UTC
// spend plus its worst case would pass it, and a model without a price in META_LISTER_MODEL_PRICES is refused. A bad
// value stops the start; the message never quotes it.
const modelSpend = parseModelSpendSettings(process.env);
if ('problem' in modelSpend) settingProblems.push(modelSpend.problem);
const modelSpendSettings = 'settings' in modelSpend ? modelSpend.settings : null;
// The readiness report's backup check (#453): backup.sh's status/backup.json, mounted read-only (upgrade-cloud.sh adds
// /status/backup.json). Unset: the check is off. The file need not exist yet; a relative path stops the start.
const backupStatusFile = setting('CLOUD_BACKUP_STATUS_FILE');
if (backupStatusFile !== undefined && !path.isAbsolute(backupStatusFile)) settingProblems.push('CLOUD_BACKUP_STATUS_FILE must be an absolute path');
// #471: how long decided reply drafts keep their text for the training export. Unset or off (the default until the owner
// picks a period) keeps everything; a number of days (30 to 3650) drops older drafts' text once a day and the export
// never reads them.
const trainingRetention = parseTrainingRetention(setting(TRAINING_RETENTION_SETTING));
if ('problem' in trainingRetention) settingProblems.push(trainingRetention.problem);
const trainingRetentionDays = 'days' in trainingRetention ? trainingRetention.days : null;
// The public dashboard listener (acc-1): off unless set; loopback only, and never without the limits (2FA optional or required).
// In a bridge-network container (pub-2, META_LISTER_PUBLIC_LISTEN_CONTAINER=yes) it may also bind exactly 0.0.0.0, which
// the container must publish on host loopback only. A bad value stops the start; the message never quotes the value.
const publicListenContainerRaw = setting(PUBLIC_LISTEN_CONTAINER_SETTING);
if (publicListenContainerRaw !== undefined && publicListenContainerProblem(publicListenContainerRaw)) {
  settingProblems.push(`${PUBLIC_LISTEN_CONTAINER_SETTING} ${publicListenContainerProblem(publicListenContainerRaw)}`);
}
const publicListenContainer = publicListenContainerRaw === 'yes';
const publicListenRaw = setting(PUBLIC_LISTEN_SETTING);
let publicListen: { host: string; port: number } | undefined;
if (publicListenRaw !== undefined) {
  const parsed = parsePublicListen(publicListenRaw, { inContainer: publicListenContainer });
  if ('problem' in parsed) settingProblems.push(`${PUBLIC_LISTEN_SETTING} ${parsed.problem}`);
  else publicListen = parsed;
}
const publicIdleRaw = setting(PUBLIC_IDLE_SETTING);
if (publicIdleRaw !== undefined && publicIdleMinutesProblem(publicIdleRaw)) {
  settingProblems.push(`${PUBLIC_IDLE_SETTING} ${publicIdleMinutesProblem(publicIdleRaw)}`);
}
const publicIdleMinutes = publicIdleRaw === undefined ? PUBLIC_IDLE_DEFAULT_MINUTES : Number(publicIdleRaw);
if (publicListen) {
  // The same check startCloudServer makes, here so the cloud stops with exit 2 before the database is touched.
  const problem = publicDashboardProblem(
    defaultConfig({ publicKeyPem: '', privateKeyPem: '' }, { staffTwoFactor, staffLoginMaxFailures, staffLoginWindowSeconds: staffLockoutMinutes * 60, staffLockoutSeconds: staffLockoutMinutes * 60 }),
  );
  if (problem) settingProblems.push(problem);
}
// The real safe fetcher: the operating system's DNS, robots.txt and the default politeness rules. It never reaches
// loopback or private networks. Its User-Agent names the operator's contact page, so a site owner can see who reads
// their site; there is no made-up default.
//
// Without a contact page (2026-12-01, docs/ops/INVENTORY_BOX_COLLECTION.md) sync still runs, but this cloud opens no
// connection to any website itself: only sources collected through their dealership's box are read, and a source left
// on the cloud fails each fetch with CLOUD_FETCH_NOT_CONFIGURED. The server hands the fetcher its way to the boxes.
let buildFetcher: ((wiring: FetcherWiring) => SafeFetcher) | undefined;
const contactUrl = setting('META_LISTER_INVENTORY_CONTACT_URL');
if (inventorySyncOn) {
  try {
    // Built once here only to check the setting before the database is touched; the server builds the one that runs.
    createSafeFetcher(contactUrl === undefined ? {} : { contactUrl });
    buildFetcher = (wiring) => createSafeFetcher({ ...(contactUrl === undefined ? {} : { contactUrl }), boxTransport: wiring.boxTransport });
  } catch {
    settingProblems.push('META_LISTER_INVENTORY_CONTACT_URL must be an http(s) address without spaces or brackets');
  }
}
const inventoryCloudFetch = inventorySyncOn && contactUrl !== undefined;
// D47: Facebook posting is switched on per account in the dashboard (facebook_posting). The old pilot list settings
// are retired: either one set stops the start with one line that names the setting, never its value, so a cloud.env
// written for the list is never silently ignored.
const retiredPilotSettings = retiredPilotSettingsProblem(env);
if (retiredPilotSettings) {
  console.error(`Not starting: ${retiredPilotSettings}.`);
  process.exit(2);
}
const pilotUnattendedSetting = parsePilotUnattendedSetting(env[PILOT_UNATTENDED_SETTING]);
if ('problem' in pilotUnattendedSetting) settingProblems.push(pilotUnattendedSetting.problem);
const pilotUnattended = 'enabled' in pilotUnattendedSetting && pilotUnattendedSetting.enabled;
const pilotAutoAssignSetting = parsePilotAutoAssignSetting(env[PILOT_AUTO_ASSIGN_SETTING]);
if ('problem' in pilotAutoAssignSetting) settingProblems.push(pilotAutoAssignSetting.problem);
const pilotAutoAssign = 'enabled' in pilotAutoAssignSetting && pilotAutoAssignSetting.enabled;
if (settingProblems.length > 0) {
  console.error(`Not starting: ${settingProblems.join('; ')}. See docs/ops/CLOUD_SETTINGS.md.`);
  process.exit(2);
}

const dataDir = path.resolve(env['CLOUD_DATA_DIR'] ?? 'data/cloud');
mkdirSync(dataDir, { recursive: true });
const databaseUrl = env['DATABASE_URL'];
const usePglite = !databaseUrl;
const pidFile = path.join(dataDir, 'cloud.pid');
const lockFile = path.join(dataDir, 'maintenance.lock');

if (usePglite) {
  // A pid file whose process is gone is ignored. One whose number now belongs to another program still counts as alive
  // here (Node cannot tell them apart); scripts/pilot-run.ps1 clears that case before it starts the cloud.
  const otherPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) || 0 : 0;
  if (otherPid > 0 && otherPid !== process.pid && processAlive(otherPid)) {
    console.error(
      `Another cloud (pid ${otherPid}) is already using ${dataDir}. Stop it first. If no cloud is running (after a crash or ` +
        `a power cut Windows may have given that number to another program), delete ${pidFile} and start again.`,
    );
    process.exit(4);
  }
  // Pid first, lock check second; scripts/pilot-backup.ps1 does the reverse (lock first, pid second). Together this
  // means a backup never copies a database that a starting cloud has already opened.
  writeFileSync(pidFile, String(process.pid));
  if (existsSync(lockFile)) {
    rmSync(pidFile, { force: true });
    console.error(`Not starting: ${lockFile} exists (a backup or restore is running). The supervisor starts the cloud once it is gone.`);
    process.exit(3);
  }
}

// PostgreSQL: one cloud per database (#459). Taken before migrations and before the pool opens, held until stop().
let singleCloudLock: SingleCloudLock | undefined;
let stopForLostLock: (() => void) | undefined;
if (databaseUrl) {
  let holder: SingleCloudLockHolder | undefined;
  try {
    singleCloudLock = (await holdSingleCloudLock(databaseUrl, { connectMs: dbLimits.connectMs, onTaken: (h) => (holder = h) })) ?? undefined;
  } catch (err) {
    // Only the error code: the message could carry connection details.
    const code = (err as { code?: unknown }).code;
    console.error(`Not starting: could not reach the database to take its one-cloud lock (${typeof code === 'string' ? code : 'no error code'}).`);
    process.exit(1);
  }
  if (!singleCloudLock) {
    const who = holder?.application_name ? `${holder.application_name}${holder.backend_start ? `, connected since ${holder.backend_start}` : ''}` : 'another session';
    console.error(
      `Another cloud is already running on this database (it holds the one-cloud lock: ${who}). Only one cloud may use a ` +
        'database: stop the other one first. A cloud that is still stopping lets go within seconds; the supervisor then starts this one.',
    );
    process.exit(4);
  }
  void singleCloudLock.lost.then((loss) => {
    logger.log('error', 'lost the lock that keeps this the only cloud on the database: stopping, so that two clouds never run at once', {
      reason: loss.reason,
      ...(loss.pg_code ? { pg_code: loss.pg_code } : {}),
    });
    // Never run on without the lock: a stop that hangs (a database that is gone) still ends here.
    setTimeout(() => process.exit(5), 10_000).unref();
    // Still starting up (migrations, the server): nothing to close cleanly yet.
    if (stopForLostLock) stopForLostLock();
    else process.exit(5);
  });
}

const db = databaseUrl
  ? await openDb({ kind: 'pg', connectionString: databaseUrl, limits: dbLimits })
  : await openDb({ kind: 'pglite', dataDir: path.join(dataDir, 'pglite') });
let applied: string[];
if (databaseUrl) {
  // Migrations are the longest statements the cloud runs (an index or a backfill on a large table), so they run on a
  // connection of their own without the statement, lock and idle limits. The one-cloud lock keeps every other cloud out.
  const migrationDb = await openDb({
    kind: 'pg',
    connectionString: databaseUrl,
    max: 1,
    applicationName: 'meta-lister-cloud-migrate',
    limits: { connectMs: dbLimits.connectMs, statementMs: 0, lockMs: 0, idleInTransactionMs: 0 },
  });
  try {
    applied = await runMigrations(migrationDb);
  } finally {
    await migrationDb.close();
  }
} else {
  applied = await runMigrations(db);
}

const keyFile = env['CLOUD_SIGNING_KEY_FILE'] ?? path.join(dataDir, 'lease-signing-key.json');
let signingKey: KeyPairPem;
if (existsSync(keyFile)) {
  signingKey = JSON.parse(readFileSync(keyFile, 'utf8')) as KeyPairPem;
} else {
  signingKey = generateEd25519();
  writeFileSync(keyFile, JSON.stringify(signingKey), { mode: 0o600 });
}

// GHL (task ghl-1) is off unless META_LISTER_GHL_ENABLED=1 and META_LISTER_GHL_KEY_FILE is readable; it never stops the cloud.
const ghl = ghlFromEnv(env, db, logger);
const cloud: Cloud = { db, config: defaultConfig(signingKey, { facebookSignIn: facebookSignInEnabled(env), pilotUnattended, pilotAutoAssign, trustProxy, staffLoginMaxFailures, staffLoginWindowSeconds: staffLockoutMinutes * 60, staffLockoutSeconds: staffLockoutMinutes * 60, staffTwoFactor }), ...(ghl ? { ghl } : {}) };
// #489: before any loop or route can make a model call.
attachModelSpend(cloud, modelSpendSettings, { logger });

if (env['BOOTSTRAP_ADMIN_EMAIL'] && env['BOOTSTRAP_ADMIN_PASSWORD']) {
  const hasAdmin = await db.one("SELECT 1 FROM staff_users WHERE role = 'platform_admin' LIMIT 1");
  if (!hasAdmin) {
    await createStaffUser(cloud, { tenantId: null, email: env['BOOTSTRAP_ADMIN_EMAIL'], role: 'platform_admin', password: env['BOOTSTRAP_ADMIN_PASSWORD'] });
    logger.log('info', 'bootstrap platform admin created', { email: env['BOOTSTRAP_ADMIN_EMAIL'] });
  }
}

// #458: a waiting reply draft of a conversation not tied to one of our listings leaves the Replies page (marked, not deleted).
const retiredDrafts = await retireUnlinkedReplyDrafts(db);
if (retiredDrafts > 0) logger.log('info', 'reply drafts of unlinked conversations retired', { count: retiredDrafts });

const server = await startCloudServer({
  cloud,
  port,
  host,
  tls,
  logger,
  ...(buildFetcher ? { inventorySync: { fetcher: buildFetcher, intervalMs: inventorySyncSeconds * 1000 } } : {}),
  ...(listingPlannerOn ? { listingPlanner: { intervalMs: listingPlannerSeconds * 1000 } } : {}),
  readiness: { backupStatusFile: backupStatusFile && path.isAbsolute(backupStatusFile) ? backupStatusFile : undefined },
  ...(inboxSyncMinutes ? { inboxSchedule: { intervalMs: inboxSyncMinutes * 60_000 } } : {}),
  ...(replyInboxSchedule ? { replyInboxSchedule: { accountIntervalMs: replyInboxAccountMs } } : {}),
  ...(alertWebhookUrl
    ? {
        alerts: {
          webhookUrl: alertWebhookUrl,
          reminderMinutes: alertReminderMinutes,
          ...(alertDashboardUrl ? { dashboardUrl: alertDashboardUrl } : {}),
        },
      }
    : {}),
  ...(remoteSignInOrigin ? { remoteSignIn: { origin: remoteSignInOrigin, linkMinutes: remoteSignInLinkMinutes, inviteDays: remoteSignInInviteDays } } : {}),
  ...(soldPageOrigin ? { soldPage: { origin: soldPageOrigin } } : {}),
  ...(operatorAssistOptions ? { operatorAssist: operatorAssistOptions } : {}),
  ...(inboxHints ? { inboxHints: true } : {}),
  ...(photoDuplicateCheck ? { photoDuplicateCheck } : {}),
  ...(publicListen ? { publicListener: { ...publicListen, idleMinutes: publicIdleMinutes, inContainer: publicListenContainer } } : {}),
});
// The GHL ledger runner (task ghl-2) runs only when GHL is enabled; it is the only code that sends to GHL.
const ghlRunner = ghl ? new GhlRunner(cloud) : undefined;
ghlRunner?.start();
// One line that says which optional features this process runs (no secrets: on/off and intervals only).
logger.log('info', 'cloud features', {
  inventory_sync: inventorySyncOn ? 'on' : 'off',
  ...(inventorySyncOn ? { inventory_sync_interval_s: inventorySyncSeconds, inventory_sync_reads: inventoryCloudFetch ? 'cloud and box sources' : 'box sources only' } : {}),
  listing_planner: listingPlannerOn ? 'on' : 'off',
  ...(listingPlannerOn ? { listing_planner_interval_s: listingPlannerSeconds } : {}),
  inbox_sync: inboxSyncMinutes ? 'on' : 'off',
  ...(inboxSyncMinutes ? { inbox_sync_minutes: inboxSyncMinutes } : {}),
  reply_inbox_schedule: replyInboxSchedule ? 'on' : 'off',
  inbox_hints: inboxHints ? 'on' : 'off',
  reply_inbox_faster_accounts: Object.keys(replyInboxAccountMs).length,
  ghl: ghl ? 'on' : 'off',
  alerts: alertWebhookUrl ? 'on' : 'off',
  ...(alertWebhookUrl ? { alert_reminder_minutes: alertReminderMinutes } : {}),
  remote_sign_in: remoteSignInOrigin ? 'on' : 'off',
  sold_page: soldPageOrigin ? 'on' : 'off',
  operator_assist: operatorAssistOptions ? 'on' : 'off',
  photo_duplicate_check: photoDuplicateCheck ? 'on' : 'off',
  reply_training_retention_days: trainingRetentionDays ?? 'off',
  model_daily_cap_usd: modelSpendSettings ? modelSpendSettings.capMicros / 1_000_000 : 'off',
  pilot_unattended: pilotUnattended ? 'on' : 'off',
  pilot_auto_assign: pilotAutoAssign && pilotUnattended ? 'on' : 'off',
  trust_proxy: trustProxy ? 'on' : 'off',
  staff_login_max_failures: staffLoginMaxFailures,
  staff_lockout_minutes: staffLockoutMinutes,
  staff_2fa: staffTwoFactor,
  public_dashboard: publicListen ? 'on' : 'off',
  ...(publicListen ? { public_idle_minutes: publicIdleMinutes } : {}),
  public_listen_container: publicListenContainer,
  ...(databaseUrl
    ? {
        db_pool_wait_s: dbLimits.connectMs / 1000,
        db_statement_timeout_s: dbLimits.statementMs / 1000,
        db_lock_timeout_s: dbLimits.lockMs / 1000,
        db_idle_in_transaction_s: dbLimits.idleInTransactionMs / 1000,
      }
    : {}),
});
if (inventorySyncOn && !inventoryCloudFetch) {
  logger.log(
    'warn',
    'inventory sync is on without META_LISTER_INVENTORY_CONTACT_URL: this cloud reads no website itself. Only sources collected through a dealership box are read; a source collected by the cloud fails with CLOUD_FETCH_NOT_CONFIGURED until the contact page is set',
  );
}
logger.log('info', 'cloud listening', { url: server.url, db: db.kind, migrations_applied: applied, tls: Boolean(tls) });
if (publicListen && publicListenContainer) {
  logger.log('info', `public listener bound inside a container on ${publicListen.port}: publish it on host loopback only (-p 127.0.0.1:${publicListen.port}:${publicListen.port})`);
}
if (server.publicUrl) logger.log('info', 'public dashboard listening', { url: server.publicUrl, serves: ['/admin/*', ...(remoteSignInOrigin ? ['/remote-sign-in/*'] : []), ...(soldPageOrigin ? ['/sold/*'] : [])].join(', ') + ' only' });

// Box memory and load samples older than 90 days are deleted once a day (dev-box-capacity-history).
const statsSweep = startDeviceStatsSweep(cloud, (message, data) => logger.log('info', message, data));
// #471: the reply training retention, only when the owner set a period.
attachTrainingRetention(cloud, trainingRetentionDays);
const trainingSweep = trainingRetentionDays === null ? undefined : startTrainingRetentionSweep(cloud, trainingRetentionDays, (message, data) => logger.log('info', message, data));
// fix-cloud-freeze-planner-bloat: PGlite has no autovacuum, so the cloud vacuums it every hour, table by table (nothing on
// real PostgreSQL); and a freeze of the event loop over 5 s is logged.
const dbMaintenance = startDbMaintenance(db, (level, message, data) => logger.log(level, message, data));
const loopWatchdog = startEventLoopWatchdog((message, data) => logger.log('warn', message, data));

let stopping = false;
let lockWatch: NodeJS.Timeout | undefined;
const stop = async (reason: string, exitCode = 0) => {
  if (stopping) return;
  stopping = true;
  if (lockWatch) clearInterval(lockWatch);
  logger.log('info', 'cloud stopping', { reason });
  statsSweep.stop();
  trainingSweep?.stop();
  loopWatchdog.stop();
  await server.close();
  await ghlRunner?.stop();
  await dbMaintenance.stop();
  await db.close();
  if (usePglite) rmSync(pidFile, { force: true });
  // Last, so the next cloud starts only after this one has closed every connection.
  await singleCloudLock?.release();
  process.exit(exitCode);
};
stopForLostLock = () => void stop('database lock lost', 5);
if (usePglite) {
  lockWatch = setInterval(() => {
    if (existsSync(lockFile)) void stop('maintenance lock');
  }, 1000);
}
process.on('SIGINT', () => void stop('SIGINT'));
process.on('SIGTERM', () => void stop('SIGTERM'));

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only tests that the process exists (works on Windows too)
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
