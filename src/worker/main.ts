import { setOperatorAssist } from './adapters/operator_assist.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createLogger } from '../shared/log.js';
import { canonicalJson, sha256Hex } from '../shared/crypto.js';
import { FACEBOOK_BASE_URL, type CreateListingPayload } from '../shared/protocol.js';
import { BrowserModeConfigError, resolveBrowserMode, type BrowserModeConfig } from './browser_mode.js';
import { XvfbDisplayProvider } from '../infrastructure/runtime/xvfb_provider.js';
import { BrowserSupervisor, parseInboxTabSetting } from './browser.js';
import { DEFAULT_ANCHOR_SOCKET, profileAnchorReport, SocketAnchorProvisioner } from './profile_anchor.js';
import { profileGuardFromEnvironment, type KernelProfileGuard } from './profile_guard.js';
import { CloudClient } from './cloud-client.js';
import { loadIdentity, saveIdentity } from './identity.js';
import { Journal } from './journal.js';
import { PhotoCache } from './photos.js';
import { readReleaseInfo, WorkerRunner } from './runner.js';
import { adapterResolver, STORE_UI_DEFAULT_DEALER_ORIGINS } from './adapters/registry.js';
import { createStoreUiFacebookAdapter } from './adapters/store_ui_facebook.js';
import { createExtensionBridgeProvider } from './extension/provider.js';
import { loadExtensionSpecFromEnv, verifyProductionExtension } from './extension/production_spec.js';
import type { ExtensionSpec } from './extension/spec.js';
import { cloudFlagAdapterResolver, dealerOriginsResolver, parseFacebookConfig, phase1Capable, pilotListAdapterResolver, type FacebookConfig } from './facebook_config.js';
import { agentPubFileFromEnvironment, InventoryAgentKeyRegistrar } from './inventory_agent_key.js';

// Dealership worker (runs inside the one execution VM on the mini PC).
//   worker pair --cloud https://cloud.example --code ABCD-EFGH-JKLM [--data-dir DIR] [--name lot-box-1]
//   worker run [--data-dir DIR] [--headless true|false]
//   worker preflight [--data-dir DIR]   deployed box only: lock root, every profile's anchor, the provisioning socket
//   worker preview-backgrounds --package FILE [--data-dir DIR]   store-ui only, worker stopped: one real Generate, no Facebook
//   worker preview-description --package FILE [--data-dir DIR]   store-ui only, worker stopped: the Store row's own description
//     text, its sha256 and the price; no Fill, no Generate, no Facebook (the owner approves that sha256, task str-3)
//   worker store-revoke-extra-grants --account <acc_id> [--data-dir DIR]   store-ui only, worker stopped: removes the
//     optional host grants the Store manifest does not declare (left by the bridge build); no dealer page, no Facebook,
//     no cloud (task str-4)
//   worker store-diagnose --account <acc_id> [--data-dir DIR]   store-ui only, worker stopped: read-only report of the
//     Store's licence summary (no key, rep or personal field), granted origins, registered content scripts and its own
//     '[market-lister]' console lines; no click, no dealer page, no Facebook, no cloud (task str-5)
//   worker store-reset-service-worker --account <acc_id> [--data-dir DIR]   store-ui only, worker stopped: unregisters
//     only the Store extension's own service-worker scope (the stale bridge 1.4.3 worker), relaunches that browser once
//     and reports the worker and the store-diagnose reading before and after; no click, no other origin's data, no
//     dealer page, no Facebook, no cloud (task str-6)
// Env: META_LISTER_DATA_DIR, META_LISTER_HEADLESS, META_LISTER_POLL_MS, META_LISTER_HEARTBEAT_MS, META_LISTER_MAX_CONCURRENT,
//   META_LISTER_LEASE_MARGIN_MS, META_LISTER_PROFILE_ANCHOR_SOCKET, META_LISTER_FACEBOOK_VIA, META_LISTER_PILOT_FACEBOOK_ACCOUNT,
//   META_LISTER_PILOT_FACEBOOK_ACCOUNTS (1 to 3 ids, comma separated; never together with the single setting),
//   META_LISTER_FACEBOOK_ACCOUNTS ('from-cloud', D47: the cloud's per-account switch instead of a box list; needs
//   META_LISTER_FACEBOOK_VIA and is never set together with either pilot setting)
//   META_LISTER_STORE_BG_SCENE
//   (the META_LISTER_EXTENSION_* variables are read by src/worker/extension/production_spec.ts); DREIDAS_LOCK_ROOT (src/worker/profile_guard.ts)
//   Inventory agent (docs/ops/INVENTORY_BOX_COLLECTION.md), none of them in the base unit: META_LISTER_INVENTORY_UID and
//   META_LISTER_INVENTORY_UNIT (src/worker/profile_guard.ts; the installer's drop-in 40-inventory.conf) and
//   META_LISTER_INVENTORY_AGENT_PUB (src/worker/inventory_agent_key.ts; default /var/lib/meta-lister-inventory/agent.pub)
const AGENT_VERSION = '0.1.0';
const env = process.env;
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'data-dir': { type: 'string' },
    cloud: { type: 'string' },
    code: { type: 'string' },
    name: { type: 'string' },
    headless: { type: 'string' },
    package: { type: 'string' },
    account: { type: 'string' },
  },
});
const command = positionals[0];
const dataDir = path.resolve(values['data-dir'] ?? env['META_LISTER_DATA_DIR'] ?? 'data/worker');
const anchorSocket = env['META_LISTER_PROFILE_ANCHOR_SOCKET'] || DEFAULT_ANCHOR_SOCKET;
const logger = createLogger({ svc: 'worker' });

if (command === 'preflight') {
  // What install-worker.sh runs as the worker user before it starts the service. Read-only, except one ping to root.
  const problems: string[] = [];
  try {
    const guard = profileGuardFromEnvironment(env);
    if (guard.kind !== 'kernel') throw new Error('the development guard has no profile locks: preflight is for a deployed worker');
    const lockRoot = (guard as KernelProfileGuard).lockRoot.path;
    console.log(`preflight: lock root ${lockRoot} is safe for this worker`);
    for (const { accountId, anchor } of profileAnchorReport(path.join(dataDir, 'profiles'), lockRoot)) {
      if (anchor.state === 'PROVISIONED') console.log(`preflight: profile ${accountId} has its root-owned anchor`);
      else problems.push(`profile ${accountId}: anchor ${anchor.state === 'MISSING' ? 'missing (sudo node <release>/dist/ops/profile-anchor.js provision-existing)' : `unsafe: ${anchor.reason}`}`);
    }
    try {
      await new SocketAnchorProvisioner({ socketPath: anchorSocket, lockRoot }).ping();
      console.log(`preflight: root provisioning answers on ${anchorSocket}`);
    } catch (err) {
      problems.push(`provisioning: ${err instanceof Error ? err.message : String(err)}`);
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  for (const problem of problems) console.error(`preflight: PROBLEM: ${problem}`);
  console.log(problems.length === 0 ? 'preflight: ready' : `preflight: NOT ready (${problems.length} problem(s))`);
  process.exit(problems.length === 0 ? 0 : 1);
}

if (command === 'pair') {
  if (loadIdentity(dataDir)) {
    console.error(`This worker is already paired (${path.join(dataDir, 'identity.json')}). Remove that file only when re-pairing on purpose.`);
    process.exit(2);
  }
  if (!values.cloud || !values.code) {
    console.error('Usage: worker pair --cloud <url> --code <pairing code> [--data-dir <dir>] [--name <device name>]');
    process.exit(2);
  }
  const identity = await CloudClient.pair(values.cloud, values.code, { deviceName: values.name, agentVersion: AGENT_VERSION });
  saveIdentity(dataDir, identity);
  logger.log('info', 'paired', { device_id: identity.device_id, dealership_id: identity.dealership_id, data_dir: dataDir });
  process.exit(0);
}

if (command !== 'run' && command !== 'preview-backgrounds' && command !== 'preview-description' && command !== 'store-revoke-extra-grants' && command !== 'store-diagnose' && command !== 'store-reset-service-worker') {
  console.error(
    'Usage: worker pair ... | worker run [--data-dir <dir>] | worker preflight [--data-dir <dir>] | worker preview-backgrounds --package <file> [--data-dir <dir>] | worker preview-description --package <file> [--data-dir <dir>] | worker store-revoke-extra-grants --account <acc_id> [--data-dir <dir>] | worker store-diagnose --account <acc_id> [--data-dir <dir>] | worker store-reset-service-worker --account <acc_id> [--data-dir <dir>]',
  );
  process.exit(2);
}

const identity = loadIdentity(dataDir);
if (!identity) {
  console.error(`Not paired yet: ${path.join(dataDir, 'identity.json')} is missing. Run "worker pair" first.`);
  process.exit(2);
}

// preview-backgrounds: the owner's look at the background edits before approving (store_ui_facebook.ts,
// previewBackgrounds). Its input is the pilot-preview JSON (kind, account_id, canonical_payload, payload_sha256); the
// sha is checked here, and only that account's browser may open. It talks to no cloud and never runs a job.
// preview-description (task str-3) takes the same input and refusals and reads only the Store row's own description
// and price (previewDescription): the package needs no approved description hash, because this is how the owner sees
// the text whose hash becomes the vehicle's store_description_sha256.
const describing = command === 'preview-description';
const previewing = command === 'preview-backgrounds' || describing;
let previewAccount: string | undefined;
let previewPayload: CreateListingPayload | undefined;
if (previewing) {
  try {
    if (!values.package) throw new Error('--package <file> is required');
    const doc = JSON.parse(readFileSync(values.package, 'utf8')) as { kind?: unknown; account_id?: unknown; canonical_payload?: unknown; payload_sha256?: unknown };
    if (doc.kind !== 'CREATE_LISTING') throw new Error('the preview file is not a CREATE_LISTING preview');
    if (typeof doc.canonical_payload !== 'string' || typeof doc.payload_sha256 !== 'string' || sha256Hex(doc.canonical_payload) !== doc.payload_sha256) {
      throw new Error('the preview file payload does not match its payload_sha256');
    }
    const payload = JSON.parse(doc.canonical_payload) as CreateListingPayload;
    if (typeof doc.account_id !== 'string' || payload?.account?.account_id !== doc.account_id || typeof payload.listing !== 'object' || payload.listing === null) {
      throw new Error('the preview file account does not match its payload');
    }
    previewAccount = doc.account_id;
    previewPayload = payload;
  } catch (err) {
    console.error(`Refusing to preview: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

// store-revoke-extra-grants (task str-4): the Store's optional host grants its manifest does not declare (the bridge
// build 1.4.3 left the Facebook site grant (FACEBOOK_BASE_URL/*) under the same extension id) make ensureSiteGrant refuse
// STORE_UNEXPECTED_HOST_GRANTS. This removes them in that one account's browser (revokeExtraGrants): the same refusals
// as the previews, no package, no cloud, no dealer or Facebook page.
// store-diagnose (task str-5) takes the same input and refusals and only reads (diagnoseStore): the licence summary,
// the grants, the registered content scripts and the Store's own console lines, for STORE_SITE_SCRIPT_MISSING.
// store-reset-service-worker (task str-6), the same input and refusals: when store-diagnose shows registered_scripts []
// beside a granted, licensed site, the stale bridge worker still holds the Store's scope. It unregisters that one scope
// (resetStoreServiceWorker), relaunches this account's browser once through the supervisor and reports both sides.
const diagnosing = command === 'store-diagnose';
const resetting = command === 'store-reset-service-worker';
const revoking = command === 'store-revoke-extra-grants' || diagnosing || resetting;
const revokeVerb = diagnosing ? 'diagnose' : resetting ? 'reset' : 'revoke';
if (revoking) {
  try {
    if (!values.account) throw new Error('--account <acc_id> is required');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(values.account)) throw new Error('--account must be a plain account id');
    previewAccount = values.account;
  } catch (err) {
    console.error(`Refusing to ${revokeVerb}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

// Profile ownership (Cycle 1): without a safe, root-provisioned DREIDAS_LOCK_ROOT the worker does not start. Exit code 2
// stops systemd from restarting it in a loop (RestartPreventExitStatus=2).
let browsers: BrowserSupervisor;
let runner: WorkerRunner | undefined;
let browserMode: BrowserModeConfig;
let display: XvfbDisplayProvider | undefined;
let extensionSpec: ExtensionSpec | null = null;
let facebook: FacebookConfig;
try {
  extensionSpec = loadExtensionSpecFromEnv(env);
  facebook = parseFacebookConfig(
    { via: env['META_LISTER_FACEBOOK_VIA'], pilotAccount: env['META_LISTER_PILOT_FACEBOOK_ACCOUNT'], pilotAccounts: env['META_LISTER_PILOT_FACEBOOK_ACCOUNTS'], accounts: env['META_LISTER_FACEBOOK_ACCOUNTS'], bgScene: env['META_LISTER_STORE_BG_SCENE'] },
    extensionSpec !== null,
  );
  const guard = profileGuardFromEnvironment(env);
  if (guard.kind === 'unsafe-development') {
    logger.log('warn', 'PROFILE LOCKS ARE OFF (META_LISTER_UNSAFE_NO_PROFILE_LOCKS=1): for development and tests only', {});
  }
  // META_LISTER_HEADLESS is read here, not in browser_mode.ts: test/ops.scripts.test.ts holds the unit file to exactly
  // the META_LISTER_* variables main.ts reads.
  browserMode = resolveBrowserMode({ headlessFlag: values.headless, headlessEnv: env['META_LISTER_HEADLESS'] }, env, process.platform);
  if (extensionSpec) {
    // The extension loads only in a headed browser; verify its tree, manifest key and version before the first launch.
    if (browserMode.mode !== 'headed') throw new Error('the extension needs a headed browser: headless mode cannot load it');
    await verifyProductionExtension(extensionSpec);
  }
  // D35: Playwright exposes the Store's side panel (an "other" target) as a Page only with this set; it is read per
  // target, so setting it before the first launch is enough. Only the store-ui mode sets it.
  if (facebook.via === 'store-ui') process.env['PW_CHROMIUM_ATTACH_TO_OTHER'] = '1';
  const lockRoot = guard.kind === 'kernel' ? (guard as KernelProfileGuard).lockRoot.path : undefined;
  browsers = new BrowserSupervisor(path.join(dataDir, 'profiles'), {
    headless: browserMode.mode === 'headless',
    ...(browserMode.mode === 'headed' ? { mode: 'headed' as const, display: (display = new XvfbDisplayProvider({ runtimeDir: env['TMPDIR'] ?? '/tmp' })) } : {}),
    ...(extensionSpec ? { extension: extensionSpec } : {}),
    guard,
    authorize: (accountId) => (previewAccount !== undefined ? accountId === previewAccount : (runner?.isAuthorized(accountId) ?? false)),
    anchors: lockRoot ? new SocketAnchorProvisioner({ socketPath: anchorSocket, lockRoot }) : undefined,
    logger: logger.child({ svc: 'browsers' }),
    // Issue #340 (M1): a separate inbox tab for these accounts; off (one shared tab) unless META_LISTER_INBOX_TAB says so.
    separateInboxTab: parseInboxTabSetting(env['META_LISTER_INBOX_TAB']),
  });
  // Startup preflight: say now which accounts cannot run (their claims fail closed anyway), not at their first job.
  if (lockRoot) {
    for (const { accountId, anchor } of profileAnchorReport(path.join(dataDir, 'profiles'), lockRoot)) {
      if (anchor.state === 'PROVISIONED') continue;
      logger.log('error', 'profile has no usable lock anchor: this account cannot run until root provisions it', {
        account_id: accountId,
        anchor: anchor.state === 'MISSING' ? 'missing' : anchor.reason,
        fix: 'sudo node /opt/meta-lister-platform/current/dist/ops/profile-anchor.js provision-existing (docs/ops/PROFILE_LOCKS.md)',
      });
    }
  }
} catch (err) {
  if (err instanceof BrowserModeConfigError) {
    console.error(`Refusing to start: ${err.code}`);
    process.exit(2);
  }
  console.error(`Refusing to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

if (previewing) {
  const acc = previewAccount as string;
  const payload = previewPayload as CreateListingPayload;
  if (facebook.via !== 'store-ui' || !extensionSpec || facebook.pilotAccountId !== acc) {
    console.error('Refusing to preview: needs META_LISTER_FACEBOOK_VIA=store-ui, the Store extension and the pilot account');
    process.exit(2);
  }
  if (display) {
    try {
      logger.log('info', 'display orphan reconciliation', { ...(await display.reconcileOrphans()) });
    } catch (err) {
      logger.log('warn', 'display orphan reconciliation failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  let code = 0;
  try {
    const page = await browsers.page(acc);
    const screen = browsers.screenFor(acc);
    const operator = createStoreUiFacebookAdapter({
      pilotAccountId: acc,
      extensionId: extensionSpec.expectedId,
      // This command talks to no cloud, so it has no heartbeat answer: the built-in default (registry.ts).
      dealerOrigins: STORE_UI_DEFAULT_DEALER_ORIGINS,
      bgScenePin: facebook.storeBgScene,
    });
    const previewCtx = { page, account: payload.account, photoBytes: async () => { throw new Error('the preview reads no photos'); } };
    if (describing) {
      // The row's text, its sha256 (what the owner approves) and the price beside the package's own price.
      const described = await operator.previewDescription(previewCtx, screen, payload.listing);
      const outDir = path.join(dataDir, 'evidence', `preview-description-${new Date().toISOString().replace(/[:.]/g, '')}`);
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      const out = { ...described, package_price_usd: payload.listing.price_usd, payload_sha256: sha256Hex(canonicalJson(payload)) };
      writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
      console.log(JSON.stringify(out, null, 2));
    } else {
      const preview = await operator.previewBackgrounds(previewCtx, screen, payload.listing);
      const outDir = path.join(dataDir, 'evidence', `preview-${new Date().toISOString().replace(/[:.]/g, '')}`);
      mkdirSync(outDir, { recursive: true, mode: 0o700 });
      const { picker_png, ...report } = preview;
      if (picker_png) writeFileSync(path.join(outDir, 'picker.png'), picker_png, { mode: 0o600 });
      const out = { ...report, payload_sha256: sha256Hex(canonicalJson(payload)), picker_png: picker_png ? path.join(outDir, 'picker.png') : null };
      writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
      console.log(JSON.stringify(out, null, 2));
    }
  } catch (err) {
    console.error(`Preview refused: ${err instanceof Error ? err.message : String(err)}`);
    code = 2;
  } finally {
    await browsers.closeAll().catch(() => undefined);
  }
  process.exit(code);
}

if (revoking) {
  const acc = previewAccount as string;
  if (facebook.via !== 'store-ui' || !extensionSpec || facebook.pilotAccountId !== acc) {
    console.error(`Refusing to ${revokeVerb}: needs META_LISTER_FACEBOOK_VIA=store-ui, the Store extension and the pilot account`);
    process.exit(2);
  }
  if (display) {
    try {
      logger.log('info', 'display orphan reconciliation', { ...(await display.reconcileOrphans()) });
    } catch (err) {
      logger.log('warn', 'display orphan reconciliation failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  let code = 0;
  try {
    const page = await browsers.page(acc);
    const operator = createStoreUiFacebookAdapter({
      pilotAccountId: acc,
      extensionId: extensionSpec.expectedId,
      // This command talks to no cloud, so it has no heartbeat answer: the built-in default (registry.ts).
      dealerOrigins: STORE_UI_DEFAULT_DEALER_ORIGINS,
      bgScenePin: facebook.storeBgScene,
    });
    const account = { account_id: acc, platform: 'facebook_marketplace' as const, platform_base_url: FACEBOOK_BASE_URL, expected_handle: null };
    const storeCtx = { page, account, photoBytes: async () => { throw new Error(`the ${revokeVerb} reads no photos`); } };
    const result = diagnosing
      ? await operator.diagnoseStore(storeCtx)
      : resetting
        ? await operator.resetStoreServiceWorker(storeCtx, async () => {
            await browsers.close(acc);
            return browsers.page(acc);
          })
        : await operator.revokeExtraGrants(storeCtx);
    const outDir = path.join(dataDir, 'evidence', `${diagnosing ? 'store-diagnose' : resetting ? 'store-reset-service-worker' : 'revoke-extra-grants'}-${new Date().toISOString().replace(/[:.]/g, '')}`);
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const out = { account_id: acc, extension_id: extensionSpec.expectedId, ...result };
    writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(out, null, 2)}
`, { mode: 0o600 });
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    console.error(`${diagnosing ? 'Diagnose' : resetting ? 'Reset' : 'Revoke'} refused: ${err instanceof Error ? err.message : String(err)}`);
    code = 2;
  } finally {
    await browsers.closeAll().catch(() => undefined);
  }
  process.exit(code);
}

const client = new CloudClient(identity);
// D60: the operator's AI fallback. Off unless META_LISTER_OPERATOR_ASSIST=enabled on this box; the cloud must have it
// on too (its key lives there, never here). Off: a scripted step that finds no control stops the job as before.
const operatorAssistSetting = (process.env['META_LISTER_OPERATOR_ASSIST'] ?? '').trim();
if (operatorAssistSetting !== '' && operatorAssistSetting !== 'enabled' && operatorAssistSetting !== 'off') {
  console.error('META_LISTER_OPERATOR_ASSIST must be enabled or off');
  process.exit(2);
}
if (operatorAssistSetting === 'enabled') setOperatorAssist((request) => client.operatorAssist(request));

const headless = browserMode.mode === 'headless';
// The dealer website origins the Store-UI operator may open come from the cloud's heartbeat answer; each job's adapter
// is resolved with the list current when the job starts (facebook_config.ts, dealerOriginsResolver).
const cloudDealerOrigins = () => runner?.dealerOrigins();
if (display) {
  try {
    logger.log('info', 'display orphan reconciliation', { ...(await display.reconcileOrphans()) });
  } catch (err) {
    logger.log('warn', 'display orphan reconciliation failed', { error: err instanceof Error ? err.message : String(err) });
  }
}
runner = new WorkerRunner(
  {
    identity,
    journal: new Journal(path.join(dataDir, 'journal.db')),
    client,
    browsers,
    photos: new PhotoCache(path.join(dataDir, 'photo-cache'), client),
    logger: logger.child({ device_id: identity.device_id }),
    evidenceDir: path.join(dataDir, 'evidence'),
    leaseMarginMs: Number(env['META_LISTER_LEASE_MARGIN_MS'] ?? 5000),
    // Without any Facebook setting this stays the registry's default, exactly as before.
    ...(facebook.via === 'extension' && !facebook.pilotAccountIds && !facebook.accountsFromCloud ? { adapterFor: adapterResolver({ facebookVia: 'extension', pilotFacebookAccountId: facebook.pilotAccountId! }) } : {}),
    // D35: the original Store build through its own UI. Its id comes from the verified spec; no bridge is started.
    ...(facebook.via === 'store-ui' && !facebook.pilotAccountIds && !facebook.accountsFromCloud
      ? { adapterFor: dealerOriginsResolver((storeUiDealerOrigins) => adapterResolver({ facebookVia: 'store-ui', pilotFacebookAccountId: facebook.pilotAccountId!, storeUiExtensionId: extensionSpec!.expectedId, storeUiBgScenePin: facebook.storeBgScene, storeUiDealerOrigins }), cloudDealerOrigins) }
      : {}),
    // pil-4b: the 2-3 account pilot list. Same adapters, built for these accounts only; each job still runs in its own
    // account's profile, browser and display.
    ...(facebook.via === 'extension' && facebook.pilotAccountIds ? { adapterFor: pilotListAdapterResolver({ via: 'extension', pilotAccountIds: facebook.pilotAccountIds }) } : {}),
    ...(facebook.via === 'store-ui' && facebook.pilotAccountIds
      ? { adapterFor: dealerOriginsResolver((storeUiDealerOrigins) => pilotListAdapterResolver({ via: 'store-ui', pilotAccountIds: facebook.pilotAccountIds!, storeUiExtensionId: extensionSpec!.expectedId, storeUiBgScenePin: facebook.storeBgScene, storeUiDealerOrigins }), cloudDealerOrigins) }
      : {}),
    // D47 (task wkr-fb-accounts-from-cloud): no box list. A Facebook job runs only when its claimed envelope carries the
    // cloud's facebook_posting flag, with an adapter built for that job's account; without it the job is refused before
    // any page opens. Each job still runs in its own account's profile, browser and display.
    ...(facebook.via === 'extension' && facebook.accountsFromCloud ? { adapterFor: cloudFlagAdapterResolver({ via: 'extension' }) } : {}),
    ...(facebook.via === 'store-ui' && facebook.accountsFromCloud
      ? { adapterFor: dealerOriginsResolver((storeUiDealerOrigins) => cloudFlagAdapterResolver({ via: 'store-ui', storeUiExtensionId: extensionSpec!.expectedId, storeUiBgScenePin: facebook.storeBgScene, storeUiDealerOrigins }), cloudDealerOrigins) }
      : {}),
    ...(extensionSpec && facebook.via !== 'store-ui'
      ? { extensionBridgeFor: createExtensionBridgeProvider({ contextFor: (accountId) => browsers.context(accountId), spec: extensionSpec, bridgeOptions: { logger: logger.child({ svc: 'extension' }) }, logger: logger.child({ svc: 'extension' }) }) }
      : {}),
  },
  {
    pollMs: Number(env['META_LISTER_POLL_MS'] ?? 1000),
    heartbeatMs: Number(env['META_LISTER_HEARTBEAT_MS'] ?? 10_000),
    maxConcurrent: Number(env['META_LISTER_MAX_CONCURRENT'] ?? 2),
    agentVersion: AGENT_VERSION,
    // dist/worker/main.js (or src/worker/main.ts) sits two folders below the release root.
    release: readReleaseInfo(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')),
    // D69 inbox watch (src/worker/inbox-watch.ts): on unless META_LISTER_INBOX_WATCH=off. It loads nothing; the cloud
    // decides whether a hint becomes a read. META_LISTER_INBOX_WATCH_ROWS=enabled also treats more rows on the same
    // page as a new message (off until the live page has shown what its rows do).
    inboxWatch: ['off', '0', 'false', 'disabled'].includes((env['META_LISTER_INBOX_WATCH'] ?? '').trim().toLowerCase())
      ? false
      : {
          rowsTrigger: (env['META_LISTER_INBOX_WATCH_ROWS'] ?? '').trim().toLowerCase() === 'enabled',
          // The pop-up probe (src/worker/popup-probe.ts): one look at the Messenger panel per account after a start.
          popupProbe: (env['META_LISTER_POPUP_PROBE'] ?? '').trim().toLowerCase() === 'once',
          // Issue #340 (M2): META_LISTER_INBOX_WATCH=observe looks and logs only; the cloud is never asked for a read.
          observeOnly: (env['META_LISTER_INBOX_WATCH'] ?? '').trim().toLowerCase() === 'observe',
        },
    // Issue #340 (owner 2026-12-05): an account with its own inbox tab keeps the Marketplace inbox page open there,
    // loaded once, never reloaded while on Facebook. META_LISTER_INBOX_PARK=off keeps the tabs but loads nothing.
    ...(['off', '0', 'false', 'disabled'].includes((env['META_LISTER_INBOX_PARK'] ?? '').trim().toLowerCase())
      ? {}
      : { inboxPark: { url: `${FACEBOOK_BASE_URL}/marketplace/inbox/` } }),
    ...(/^acc_[0-9a-z]{6,40}$/.test((env['META_LISTER_POPUP_PROBE_ACCOUNT'] ?? '').trim()) ? { popupProbeAccount: env['META_LISTER_POPUP_PROBE_ACCOUNT']!.trim() } : {}),
    // D44 watch-only live view (docs/ops/LIVE_VIEW.md): on unless META_LISTER_LIVE_VIEW=off.
    liveView: !['off', '0', 'false', 'disabled'].includes((env['META_LISTER_LIVE_VIEW'] ?? '').trim().toLowerCase()),
    // D49 Phase 1: advertised only by a worker that runs Facebook, which has the SAVE_LISTING and JOIN_GROUP steps.
    phase1: phase1Capable(facebook.via),
  },
);

await runner.start();
logger.log('info', 'worker running', { device_id: identity.device_id, cloud: identity.cloud_url, data_dir: dataDir, headless });
// The inventory agent's public key (its own unit and user): registered for this device now and looked at again every
// ten minutes. A box without the agent has no such file, which is normal; nothing here can stop the worker.
const inventoryAgentKey = new InventoryAgentKeyRegistrar({ file: agentPubFileFromEnvironment(env), client, logger: logger.child({ svc: 'inventory-agent-key' }) });
inventoryAgentKey.start();

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  logger.log('info', 'worker stopping');
  inventoryAgentKey.stop();
  await runner.stop();
  process.exit(0);
};
// The worker alone shuts its browsers down: Playwright's own signal handlers are off (WORKER_OWNS_SHUTDOWN in
// browser.ts), so every stop signal comes here, and a SIGHUP is a stop as well rather than Node's default termination.
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
process.on('SIGHUP', () => void stop());
process.on('message', (msg) => {
  if ((msg as { cmd?: string } | undefined)?.cmd === 'stop') void stop();
});
