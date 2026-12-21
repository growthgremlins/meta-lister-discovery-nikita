import { z } from 'zod';

/**
 * Versioned contract between the cloud and the dealership worker (blueprint N04/C11).
 * Bump PROTOCOL_VERSION only with a compatibility plan for workers still on the old version.
 */
export const PROTOCOL_VERSION = 1;
export const ENVELOPE_VERSION = 1;
export const PROTOCOL_HEADER = 'x-meta-lister-protocol';

export const JOB_KINDS = [
  'CREATE_LISTING',
  'UPDATE_LISTING',
  'RETIRE_LISTING',
  'SYNC_INBOX',
  'SEND_REPLY',
  'VERIFY_OPERATION',
  'SAVE_LISTING',
  'JOIN_GROUP',
] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** Kinds that change something outside our systems. They need begin-send and can end UNKNOWN. */
export const SIDE_EFFECT_KINDS: ReadonlySet<string> = new Set<JobKind>(['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY', 'SAVE_LISTING', 'JOIN_GROUP']);

/*
 * D49 Phase 1 (task pil-phase1-saves-groups-cloud): during the first warm-up days a Facebook account saves listings and
 * joins the dealership's Facebook groups instead of posting. Added to protocol v1 without a version bump: only a worker
 * that reports PHASE1_CAPABILITY in its heartbeat is ever handed these kinds (or a VERIFY_OPERATION of one), so an older
 * worker never sees them. Both are side-effect kinds (begin-send first, UNKNOWN settled by VERIFY_OPERATION, never a
 * blind retry). Only facebook_marketplace accounts get them, never testmarket.
 */
export const PHASE1_KINDS = ['SAVE_LISTING', 'JOIN_GROUP'] as const;
export type Phase1Kind = (typeof PHASE1_KINDS)[number];
export const isPhase1Kind = (kind: unknown): kind is Phase1Kind => kind === 'SAVE_LISTING' || kind === 'JOIN_GROUP';
/** Sent in Heartbeat.capabilities by a worker that can run SAVE_LISTING and JOIN_GROUP. */
export const PHASE1_CAPABILITY = 'phase1_v1';
/** What a JOIN_GROUP ends in. NEEDS_PERSON and NOT_AVAILABLE are never retried automatically. */
export const JOIN_GROUP_STATES = ['JOINED', 'REQUESTED', 'NEEDS_PERSON', 'NOT_AVAILABLE'] as const;
export type JoinGroupState = (typeof JOIN_GROUP_STATES)[number];
/** A saved listing's Facebook id: digits only. The cloud stores this and nothing else about the listing or its seller. */
export const SAVED_LISTING_ID = /^[0-9]{1,30}$/;
/** A Facebook group id or slug as it appears in https://www.facebook.com/groups/<key>. */
export const FACEBOOK_GROUP_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * The canonical form of a Facebook group address, or null when `input` is not exactly
 * https://www.facebook.com/groups/<id or slug> (an optional trailing slash and surrounding blanks are accepted; no other
 * host, path, query, fragment, port or user part).
 */
export function parseFacebookGroupUrl(input: unknown): { key: string; url: string } | null {
  if (typeof input !== 'string') return null;
  const match = /^https:\/\/www\.facebook\.com\/groups\/([^/?#]+)\/?$/.exec(input.trim());
  if (!match || !FACEBOOK_GROUP_KEY.test(match[1]!)) return null;
  return { key: match[1]!, url: `https://www.facebook.com/groups/${match[1]!}` };
}

export type Platform = 'testmarket' | 'facebook_marketplace';
export const SESSION_STATES = ['LOGGED_IN', 'LOGGED_OUT', 'CHALLENGED', 'WRONG_ACCOUNT'] as const;
export type SessionState = (typeof SESSION_STATES)[number];

export interface AccountTarget {
  account_id: string;
  platform: Platform;
  platform_base_url: string | null;
  expected_handle: string | null;
}

export interface PhotoRef {
  photo_id: string;
  sha256: string;
  content_type: string;
}

/** Sealed snapshot of exactly what one listing job publishes (blueprint V10). */
export interface ListingPackage {
  listing_id: string;
  vehicle_id: string;
  vehicle_version: number;
  vin: string;
  stock_number: string;
  year: number;
  make: string;
  model: string;
  trim: string;
  mileage: number;
  price_usd: number;
  title: string;
  description: string;
  photos: PhotoRef[];
  /** The dealer's own vehicle detail page (https); present only when the vehicle has one. */
  source_url?: string;
  /** sha256 (lowercase hex) of the description text the owner approved; present only when set. */
  expected_description_sha256?: string;
  /**
   * Background replacement, both or neither (inside the approval sha): the Store scene id the owner approved, and the
   * 1-based photo positions to edit (isBgPhotoIndexes). Absent means no background edit.
   */
  bg_scene?: string;
  bg_photo_indexes?: number[];
  /**
   * 1-based photo positions left out of the listing (isOmitPhotoIndexes), only with a background setting and never one
   * of bg_photo_indexes: a photo that shows the same shot as another (owner, 2026-12-04: no duplicated photos). Inside
   * the approval sha. Absent means every photo is used: the payload is then exactly what it was before.
   */
  omit_photo_indexes?: number[];
  /**
   * cty-1 (D46), CREATE_LISTING only: the city of the account's allowed-city list this listing takes, in rotation
   * (account-locations.ts; a label of letters, spaces and . , ' -). Inside the approval sha. Absent when the account
   * has no active city: the payload is then exactly what it was before. A worker that does not know it ignores it.
   */
  location?: string;
  /**
   * fix-unattended-store-description-sha (D47), CREATE_LISTING only, sealed in the payload: DESCRIPTION_CHECK_UNATTENDED
   * when the cloud built this create for an UNATTENDED account (system planner, pilot in force) and the vehicle has no
   * approved store_description_sha256. The Store-UI operator then does not require expected_description_sha256: it
   * reads the Store's own written text before Fill, guards it (not empty, within MARKETPLACE_DESCRIPTION_MAX, names
   * this vehicle), checks the typed form text against it and reports its sha256 as `description_sha256` in the result.
   * Absent (an older cloud, a staff or SUPERVISED create) or any other value: the approved hash stays required. A worker
   * that does not know the field ignores it and keeps requiring the hash. An approved hash, when present, is enforced.
   */
  description_check?: typeof DESCRIPTION_CHECK_UNATTENDED;
}

/** The only description_check value (version 1); a new rule gets a new value, never a changed meaning. */
export const DESCRIPTION_CHECK_UNATTENDED = 'UNATTENDED_V1' as const;

/** The highest photo position a background edit may name (Facebook takes 10 photos). */
export const BG_PHOTO_POSITION_MAX = 10;
/** The most photos one listing may have edited (the Store's EDIT_MAX_PHOTOS). */
export const BG_PHOTO_INDEXES_MAX = 8;
/** A background scene id as stored and sealed: short, lower case. The worker also checks the Store's own list. */
export const BG_SCENE_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/** Ints 1..BG_PHOTO_POSITION_MAX, strictly ascending (so unique), 1..BG_PHOTO_INDEXES_MAX of them. */
/** 1 to 4 whole numbers from 1 to 20, ascending, no repeats. */
export function isOmitPhotoIndexes(v: unknown): v is number[] {
  return Array.isArray(v) && v.length >= 1 && v.length <= 4 && v.every((n, i) => Number.isInteger(n) && n >= 1 && n <= 20 && (i === 0 || n > (v[i - 1] as number)));
}

export function isBgPhotoIndexes(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length >= 1 &&
    v.length <= BG_PHOTO_INDEXES_MAX &&
    v.every((n, i) => Number.isInteger(n) && n >= 1 && n <= BG_PHOTO_POSITION_MAX && (i === 0 || n > (v[i - 1] as number)))
  );
}

export interface CreateListingPayload {
  account: AccountTarget;
  listing: ListingPackage;
}

export interface UpdateListingPayload {
  account: AccountTarget;
  listing: ListingPackage;
  external_listing_id: string;
}

export interface RetireListingPayload {
  account: AccountTarget;
  listing_id: string;
  external_listing_id: string;
  vin: string;
  stock_number: string;
  /**
   * lst-3, optional: the vehicle as the listing was published (its last VERIFIED create or update package), sent only
   * for a Facebook listing so the Store-UI worker can check the item page before it clicks (retireTarget). A worker
   * that does not know it (the G10's c38c672) ignores it and refuses a Facebook retire as before; testmarket payloads
   * never carry it.
   */
  vehicle?: { year: number; make: string; model: string; price_usd: number };
}

export interface SyncInboxPayload {
  account: AccountTarget;
}

export interface SendReplyPayload {
  account: AccountTarget;
  lead_id: string;
  external_thread_id: string;
  in_reply_to_external_message_id: string;
  text: string;
}

/** D49 Phase 1: save one vehicle listing near the account's first active city. */
export interface SaveListingPayload {
  account: AccountTarget;
  /** The first active city of the account's city list (account_cities). */
  location: string;
  category: 'vehicles';
  /** The n-th save of that local day (part of the operation key). */
  n: number;
}

/** D49 Phase 1: join one of the dealership's Facebook groups. */
export interface JoinGroupPayload {
  account: AccountTarget;
  group_id: string;
  group_url: string;
}

export interface VerifyOperationPayload {
  account: AccountTarget;
  target_job_id: string;
  target_kind: JobKind;
  target_payload: unknown;
}

export interface LeaseFields {
  job_id: string;
  attempt_no: number;
  device_id: string;
  account_id: string;
  operation_id: string;
  payload_hash: string;
  issued_at: string;
  expires_at: string;
}

export interface Lease extends LeaseFields {
  signature: string;
}

export interface JobEnvelope {
  envelope_version: typeof ENVELOPE_VERSION;
  job_id: string;
  operation_id: string;
  kind: JobKind;
  tenant_id: string;
  dealership_id: string;
  device_id: string;
  account_id: string;
  attempt_no: number;
  payload: unknown;
  payload_hash: string;
  lease: Lease;
  /**
   * Additive (envelope_version stays 1; a worker that does not know it ignores it): the cloud's Facebook posting
   * decision for the job's account (owner decision D47, switched per account in the dashboard). Present only for a
   * facebook_marketplace account; absent for every other platform. The cloud hands out Facebook work only while the
   * switch is on, so a claimed Facebook job carries true; a worker may refuse a Facebook job that does not.
   */
  facebook_posting?: boolean;
}

export const OUTCOMES = ['VERIFIED', 'FAILED_NOT_SENT', 'UNKNOWN'] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * fix-inbox-layout-unsupported: an inbox read that ended because the page did not look like the Selling inbox the
 * reader knows (not a network failure). Final for its job: one attempt per scheduled round, and the next round (a new
 * operation) reads again. An older cloud does not know it and retries it like any not-sent reason; still correct.
 */
export const INBOX_LAYOUT_NOT_SENT_REASON = 'INBOX_LAYOUT_UNSUPPORTED';

/** Not-sent reasons that must not be retried automatically. */
export const FINAL_NOT_SENT_REASONS: ReadonlySet<string> = new Set([
  'EXTERNAL_GATE_NOT_PASSED',
  'UNSUPPORTED_JOB',
  'PRECONDITION_FAILED',
  'INVALID_PAYLOAD',
  INBOX_LAYOUT_NOT_SENT_REASON,
]);

/** The inbox reader's stops (facebook_inbox_read.ts InboxUnavailableReason) that are about the page's layout. */
export const INBOX_LAYOUT_READ_REASONS = ['layout_unsupported', 'dialog_open', 'list_not_rendered', 'wrong_page'] as const;
export type InboxLayoutReadReason = (typeof INBOX_LAYOUT_READ_REASONS)[number];
export const isInboxLayoutReadReason = (v: unknown): v is InboxLayoutReadReason => (INBOX_LAYOUT_READ_REASONS as readonly unknown[]).includes(v);
/** The fixed code a layout stop reports as result.code: FACEBOOK_INBOX_LAYOUT_UNSUPPORTED and so on. */
export const inboxLayoutCode = (reason: InboxLayoutReadReason): string => `FACEBOOK_INBOX_${reason.toUpperCase()}`;

/** Tab labels kept as they are (Facebook's own words); any other label is 'other'. */
export const INBOX_TAB_LABELS = [
  'Selling', 'Buying', 'All', 'Unread', 'Archived', 'Pending', 'Messages', 'Chats', 'Marketplace', 'Requests', 'Inbox',
  'Spam', 'Communities', 'Groups', 'Active', 'Sold', 'Saved', 'Offers', 'Buyers', 'Sellers',
] as const;
const PATH_WORDS = new Set([
  'marketplace', 'inbox', 'messages', 't', 'e2ee', 'you', 'selling', 'buying', 'item', 'login', 'checkpoint',
  'notifications', 'groups', 'two_step_verification', 'two_factor', 'auth_platform', 'messenger', 'chats', 'archived',
  'requests', 'settings', 'help', 'policies', 'search', 'category', 'vehicles', 'create', 'vehicle', 'saved', 'listings',
  'dashboard', 'insights', 'profile.php', 'home.php', 'business', 'latest',
]);
/** Dialog label words kept (lower-case match); any other word (a name, perhaps) becomes '*'. */
const LABEL_WORDS = new Set([
  'marketplace', 'inbox', 'messages', 'message', 'messenger', 'chat', 'chats', 'selling', 'buying', 'welcome', 'to', 'the',
  'your', 'you', 'a', 'an', 'new', 'tips', 'tip', 'about', 'how', 'learn', 'more', 'got', 'it', 'ok', 'close', 'dismiss',
  'not', 'now', 'turn', 'on', 'off', 'notifications', 'notification', 'settings', 'privacy', 'cookies', 'cookie', 'policy',
  'help', 'info', 'information', 'see', 'what', "what's", 'updates', 'update', 'feature', 'features', 'try', 'manage',
  'listings', 'listing', 'offers', 'offer', 'and', 'for', 'from', 'of', 'in', 'with', 'is',
  'are', 'here', 'this', 'that', 'options', 'menu', 'dialog', 'account', 'center', 'end-to-end', 'encrypted', 'encryption',
  'restore', 'pin', 'history', 'keep', 'safe', 'secure', 'app', 'download', 'get', 'log', 'login', 'confirm', 'verify',
  'identity', 'security', 'check', 'code', 'restricted', 'blocked', 'temporarily', 'limit', 'reached', 'review', 'locked',
]);
const LANDMARK_ROLES = [
  'main', 'navigation', 'banner', 'complementary', 'contentinfo', 'region', 'search', 'form', 'dialog', 'alertdialog',
  'tablist', 'grid', 'list', 'feed',
] as const;
export const INBOX_LANDMARK_ROLES: readonly string[] = LANDMARK_ROLES;

const count = z.number().int().min(0).max(100_000);
/**
 * fix-inbox-layout-unsupported: what the inbox page looked like when a read stopped for its layout (sent as
 * result.inbox_layout of an INBOX_LAYOUT_UNSUPPORTED report, kept on the job). Structure only: the path (with unknown
 * segments as '*' and numbers as ':n'), landmark roles and their counts, tab labels from a fixed list, which tab is
 * selected, open dialogs (their label with every word outside a fixed list as '*'), counts of rows and thread links, the
 * viewport and the clicks the reader made. Never message text, a buyer name or a screenshot. Optional and additive:
 * a cloud that does not know it drops it; a worker that does not send it leaves it absent.
 */
export const InboxLayoutRecordSchema = z.object({
  v: z.literal(1),
  read_reason: z.enum(INBOX_LAYOUT_READ_REASONS),
  path: z.string().max(200),
  landmarks: z.record(z.enum(LANDMARK_ROLES), count),
  tabs: z.array(z.object({ label: z.string().max(20), selected: z.boolean(), in_main: z.boolean() })).max(12),
  selected_tab: z.string().max(20),
  dialogs: z.array(z.object({ label: z.string().max(200), alert: z.boolean(), close_button: z.boolean() })).max(5),
  rows: count,
  thread_links: count,
  viewport: z.object({ width: count, height: count }).nullable(),
  clicks: z.object({ selling_tab: count, dialog_close: count }),
});
export type InboxLayoutRecord = z.infer<typeof InboxLayoutRecordSchema>;

const tabLabel = (raw: unknown): string => {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return INBOX_TAB_LABELS.find((w) => w.toLowerCase() === s) ?? 'other';
};

function safePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return '*';
  const segs = raw.split('/').filter((x) => x !== '');
  const out = segs.slice(0, 12).map((x) => (PATH_WORDS.has(x.toLowerCase()) ? x.toLowerCase() : /^\d+$/.test(x) ? ':n' : '*'));
  if (segs.length > 12) out.push('*');
  return `/${out.join('/')}${out.length > 0 && raw.endsWith('/') ? '/' : ''}`;
}

function safeLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const out: string[] = [];
  for (const token of raw.replace(/[‘’]/g, "'").split(/\s+/).filter((x) => x !== '').slice(0, 20)) {
    const word = /^[A-Za-z'-]+[.,!?:]?$/.test(token) ? token.replace(/[.,!?:]$/, '') : null;
    const kept = word !== null && LABEL_WORDS.has(word.toLowerCase()) ? word.toLowerCase() : '*';
    if (kept !== '*' || out.at(-1) !== '*') out.push(kept);
  }
  return out.join(' ').slice(0, 200);
}

const asCount = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(100_000, Math.floor(v)) : 0);
const asBool = (v: unknown): boolean => v === true;
const asObj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * The privacy-safe record from anything (the reader's raw in-page answer, or a record a worker reported): every string
 * is rebuilt from the fixed lists above, so a name or message text can never pass through. Idempotent. null when the
 * read reason is not a layout reason.
 */
export function sanitizeInboxLayout(raw: unknown): InboxLayoutRecord | null {
  const r = asObj(raw);
  if (!isInboxLayoutReadReason(r['read_reason'])) return null;
  const landmarks: Partial<Record<(typeof LANDMARK_ROLES)[number], number>> = {};
  const lm = asObj(r['landmarks']);
  for (const role of LANDMARK_ROLES) if (asCount(lm[role]) > 0) landmarks[role] = asCount(lm[role]);
  const tabs = (Array.isArray(r['tabs']) ? r['tabs'] : []).slice(0, 12).map((t) => {
    const o = asObj(t);
    return { label: tabLabel(o['label']), selected: asBool(o['selected']), in_main: asBool(o['in_main']) };
  });
  const dialogs = (Array.isArray(r['dialogs']) ? r['dialogs'] : []).slice(0, 5).map((d) => {
    const o = asObj(d);
    return { label: safeLabel(o['label']), alert: asBool(o['alert']), close_button: asBool(o['close_button']) };
  });
  const vp = asObj(r['viewport']);
  const clicks = asObj(r['clicks']);
  const selected = tabs.filter((t) => t.selected);
  return {
    v: 1,
    read_reason: r['read_reason'],
    path: safePath(r['path']),
    landmarks,
    tabs,
    selected_tab: selected.length === 0 ? 'none' : selected.length === 1 ? selected[0]!.label : 'several',
    dialogs,
    rows: asCount(r['rows']),
    thread_links: asCount(r['thread_links']),
    viewport: r['viewport'] === null || r['viewport'] === undefined ? null : { width: asCount(vp['width']), height: asCount(vp['height']) },
    clicks: { selling_tab: asCount(clicks['selling_tab']), dialog_close: asCount(clicks['dialog_close']) },
  };
}

export const CompletionReportSchema = z.object({
  attempt_no: z.number().int().positive(),
  outcome: z.enum(OUTCOMES),
  reason: z.string().max(120).optional(),
  result: z.record(z.unknown()).optional(),
  session_state: z.enum(SESSION_STATES).optional(),
});
export type CompletionReport = z.infer<typeof CompletionReportSchema>;

export const JobEventsSchema = z.object({
  attempt_no: z.number().int().positive(),
  events: z
    .array(
      z.object({
        seq: z.number().int().nonnegative(),
        type: z.string().min(1).max(64),
        at: z.string().max(64),
        data: z.record(z.unknown()).optional(),
      }),
    )
    .max(100),
});
export type JobEvents = z.infer<typeof JobEventsSchema>;

export const InboxMessageSchema = z.object({
  external_message_id: z.string().min(1).max(200),
  direction: z.enum(['IN', 'OUT']),
  body: z.string().max(10_000),
  sent_at: z.string().max(64).nullable().optional(),
});

export const InboxThreadSchema = z.object({
  external_thread_id: z.string().min(1).max(200),
  external_listing_id: z.string().max(200).nullable(),
  buyer_handle: z.string().max(200),
  messages: z.array(InboxMessageSchema).max(500),
  // Optional (task ai-8): the listing's title and price as the Facebook thread shows them, for a listing the
  // salesperson posted himself. Additive, so PROTOCOL_VERSION stays 1: an older worker (0.1.0-ed7c047) sends neither
  // and its report still parses; an older cloud drops them (z.object strips unknown keys).
  listing_title: z.string().max(200).nullable().optional(),
  listing_price_cents: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
});
export type InboxThread = z.infer<typeof InboxThreadSchema>;

export const InboxReportSchema = z.object({
  account_id: z.string().min(1).max(64),
  threads: z.array(InboxThreadSchema).max(500),
});
export type InboxReport = z.infer<typeof InboxReportSchema>;

export const HeartbeatSchema = z.object({
  agent_version: z.string().max(64),
  protocol_version: z.number().int(),
  accounts: z
    .array(
      z.object({
        account_id: z.string().max(64),
        session_state: z.enum(SESSION_STATES).nullable().optional(),
        browser: z.enum(['RUNNING', 'STOPPED', 'CRASHED']).optional(),
      }),
    )
    .max(50)
    .default([]),
  stats: z.record(z.unknown()).optional(),
  /** Added in protocol v1 without a version bump: optional, and an older cloud drops it (unknown keys are stripped). */
  release: z.object({ name: z.string().min(1).max(120), version: z.string().min(1).max(64) }).optional(),
  /**
   * Optional features this worker understands (liv-1: LIVE_VIEW_CAPABILITY). Added without a version bump: an older
   * cloud drops it, and a worker that sends none supports none, so the cloud answers such a watch "unsupported" itself.
   */
  capabilities: z.array(z.string().min(1).max(40).regex(/^[a-z0-9_]+$/)).max(20).optional(),
});
export type Heartbeat = z.infer<typeof HeartbeatSchema>;


// ---------------------------------------------------------------------------------------------------------------
// Remote sign-in (acceptance gate B). The salesperson signs in to their own browser on the dealership computer from
// the dashboard. The worker sends JPEG pictures of one tab (binary messages); the viewer sends back only the small,
// checked set of events below. The browser's debugging protocol (CDP) never leaves the worker process.
// ---------------------------------------------------------------------------------------------------------------

export const ENROLLMENT_STATES = ['REQUESTED', 'ACTIVE', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED'] as const;
export type EnrollmentState = (typeof ENROLLMENT_STATES)[number];

/** Special keys a viewer may press. Ordinary characters travel as text, never as key codes. */
export const ENROLLMENT_KEYS = [
  'Enter',
  'Tab',
  'Backspace',
  'Delete',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
] as const;
export type EnrollmentKey = (typeof ENROLLMENT_KEYS)[number];

/** Viewer input allowed per viewer connection: a burst, then a steady rate. Extra events are dropped. */
export const ENROLLMENT_INPUT_RATE = { perSecond: 40, burst: 80 } as const;
/** "I'm signed in" per viewer connection: once, then at most once every 2 seconds. Each press costs a page load. */
export const ENROLLMENT_FINISH_RATE = { perSecond: 0.5, burst: 1 } as const;
/** Both ends ping every sign-in socket this often and cut it off when the previous ping got no answer. */
export const ENROLLMENT_PING_MS = 15_000;
/**
 * Where remote sign-in starts on each platform that has an adapter. A platform missing here has no sign-in path: the
 * cloud refuses to start one and the worker refuses to open one (live Marketplace is an unpassed external gate).
 */
export const ENROLLMENT_SIGN_IN_PATHS: Readonly<Record<string, string>> = { testmarket: '/login' };

/**
 * Facebook sign-in and session check (task sgn-1). Off unless META_LISTER_FACEBOOK_SIGN_IN is exactly "enabled" at
 * BOTH ends, each read on its own: the cloud's env (CloudConfig.facebookSignIn) and the worker's env. It opens sign-in
 * and the session check only; listing, inbox and replies stay closed (OPEN_PLATFORMS, owner gates O01/O02).
 * ENROLLMENT_SIGN_IN_PATHS above keeps its old meaning on purpose, so an older cloud or worker still refuses Facebook.
 */
export const FACEBOOK_SIGN_IN_SETTING = 'META_LISTER_FACEBOOK_SIGN_IN';
/** The one web address a Facebook account may have. */
export const FACEBOOK_BASE_URL = 'https://www.facebook.com';
/** Its host name, for the checks that a page is on Facebook itself (worker code and the scripts it runs in the page). */
export const FACEBOOK_HOST = new URL(FACEBOOK_BASE_URL).hostname;
/** The start of every Facebook group address (D49): FACEBOOK_GROUPS_URL_PREFIX + the group's id or slug. */
export const FACEBOOK_GROUPS_URL_PREFIX = `${FACEBOOK_BASE_URL}/groups/`;
export const FACEBOOK_SIGN_IN_PATH = '/login/';

/** True only for the exact value "enabled". Anything else, absent included, is off. */
export function facebookSignInEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[FACEBOOK_SIGN_IN_SETTING] === 'enabled';
}

/**
 * Extension activation page (task sgn-3). Off unless the worker's env has META_LISTER_EXTENSION_ACTIVATION_URL. Its
 * value is one pinned page of one extension, chrome-extension://<32 letters a-p>/<path>.html, which the sign-in viewer
 * may open in the sign-in tab so the salesperson types their own access key there. Deploy config only: the real id is
 * never written in code. Only the worker reads it; the cloud learns "on" from the worker for each sign-in.
 */
export const EXTENSION_ACTIVATION_SETTING = 'META_LISTER_EXTENSION_ACTIVATION_URL';

/**
 * Exactly chrome-extension://, an id of 32 letters a-p, then one or more segments of letters, digits, "_" or "-"
 * joined by single slashes, the last one ending in ".html". So no "..", no empty segment, no percent-encoding, no
 * query, no fragment, no port and no other dot.
 */
const EXTENSION_ACTIVATION_URL = /^chrome-extension:\/\/[a-p]{32}\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.html$/;

/** Why this value may not be the activation page, or null when it may. The message never repeats the value. */
export function extensionActivationUrlProblem(value: string): string | null {
  if (!value.startsWith('chrome-extension://')) return 'must start with chrome-extension://';
  if (!/^chrome-extension:\/\/[a-p]{32}\//.test(value)) return 'the extension id must be 32 letters a to p, followed by /';
  if (!EXTENSION_ACTIVATION_URL.test(value)) {
    return 'the page path must be segments of letters, digits, _ or - joined by single slashes, ending in .html, with no query or fragment';
  }
  return null;
}

/** The activation page this worker may open: absent = off with no problem; malformed = off, with the reason. */
export function extensionActivationSetting(env: Readonly<Record<string, string | undefined>>): { url: string | null; problem: string | null } {
  const value = env[EXTENSION_ACTIVATION_SETTING];
  if (value === undefined) return { url: null, problem: null };
  const problem = extensionActivationUrlProblem(value);
  return problem ? { url: null, problem } : { url: value, problem: null };
}

/** Where sign-in starts on this platform, or null when it has no sign-in path (an unpassed gate). Both ends use it. */
export function signInPathFor(platform: string, opts: { facebookSignIn: boolean }): string | null {
  if (Object.hasOwn(ENROLLMENT_SIGN_IN_PATHS, platform)) return ENROLLMENT_SIGN_IN_PATHS[platform]!;
  if (platform === 'facebook_marketplace' && opts.facebookSignIn) return FACEBOOK_SIGN_IN_PATH;
  return null;
}

/**
 * Why a Facebook account may not use this web address, or null when it may. Only https://www.facebook.com itself
 * (a trailing slash is fine): no other host, no http, no port, no path, no query.
 */
export function facebookAddressProblem(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'is not a web address';
  }
  const exact =
    url.protocol === 'https:' &&
    url.hostname === 'www.facebook.com' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '' &&
    !address.includes('?') &&
    !address.includes('#');
  return exact ? null : `must be exactly ${FACEBOOK_BASE_URL}`;
}

/** Facebook paths that are pages, never a person's name. A handle equal to one of them is refused. */
const FACEBOOK_RESERVED = new Set([
  'login',
  'login.php',
  'logout.php',
  'checkpoint',
  'two_step_verification',
  'two_factor',
  'auth_platform',
  'recover',
  'me',
  'profile.php',
  'home.php',
  'settings',
  'help',
  'marketplace',
  'groups',
  'pages',
  'watch',
  'gaming',
  'events',
  'friends',
  'messages',
  'notifications',
  'search',
  'privacy',
  'policies',
  'legal',
  'reg',
  'r.php',
  'dialog',
  'sharer',
  'share',
  'photo.php',
  'story.php',
  'permalink.php',
]);

/** A vanity name: letters, digits and dots, 5 to 50 long (Facebook's documented username shape, lower-cased here). */
const VANITY = /^[a-z0-9.]{5,50}$/;
const NUMERIC_ID = /^\d{1,20}$/;

/**
 * The stored form of a Facebook handle: the lower-case vanity name or the numeric profile id, or null when the input
 * is neither. Accepts "jane.doe.42", "100012345678901", https://www.facebook.com/jane.doe.42 and
 * https://www.facebook.com/profile.php?id=100012345678901 (also without https:// or www.).
 */
export function normalizeFacebookHandle(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  let text = input.trim();
  if (text === '' || text.length > 300) return null;
  if (/^(https?:\/\/)?(www\.|m\.|web\.)?facebook\.com(\/|$)/i.test(text)) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      return null;
    }
    const path = url.pathname.replace(/\/+$/, '');
    if (path.toLowerCase() === '/profile.php') {
      const id = url.searchParams.get('id') ?? '';
      return NUMERIC_ID.test(id) ? id : null;
    }
    const parts = path.split('/').filter((p) => p !== '');
    if (parts.length !== 1) return null;
    text = decodeURIComponent(parts[0]!);
  }
  text = text.replace(/^@/, '').toLowerCase();
  if (NUMERIC_ID.test(text)) return text;
  if (!VANITY.test(text) || FACEBOOK_RESERVED.has(text) || /^\.|\.$|\.\./.test(text)) return null;
  return text;
}
/** Largest picture the worker sends and the cloud accepts. */
export const ENROLLMENT_MAX_FRAME_BYTES = 2 * 1024 * 1024;

/** Pointer positions are fractions of the picture (0 = left or top, 1 = right or bottom), so scaling never matters. */
const fraction = z.number().min(0).max(1);

const MouseInputSchema = z
  .object({
    type: z.literal('mouse'),
    action: z.enum(['move', 'down', 'up']),
    x: fraction,
    y: fraction,
    button: z.enum(['none', 'left', 'middle', 'right']).default('none'),
    click_count: z.number().int().min(0).max(3).default(1),
  })
  .strict();
const WheelInputSchema = z
  .object({ type: z.literal('wheel'), x: fraction, y: fraction, dx: z.number().min(-2000).max(2000), dy: z.number().min(-2000).max(2000) })
  .strict();
const KeyInputSchema = z
  .object({ type: z.literal('key'), key: z.enum(ENROLLMENT_KEYS), modifiers: z.number().int().min(0).max(15).default(0) })
  .strict();
/** Typed or pasted text: 1 to 256 characters, no control characters (Enter and Tab are keys). */
const TextInputSchema = z
  .object({ type: z.literal('text'), text: z.string().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/) })
  .strict();
const FinishSchema = z.object({ type: z.literal('finish') }).strict();
const CancelSchema = z.object({ type: z.literal('cancel') }).strict();
/** Open the worker's one configured extension activation page in the sign-in tab (sgn-3). No address travels. */
const OpenActivationSchema = z.object({ type: z.literal('open_activation') }).strict();
/** Send the sign-in tab back to where Facebook sign-in starts (sgn-3). */
const BackToSignInSchema = z.object({ type: z.literal('back_to_sign_in') }).strict();

/** Everything a dashboard viewer may send. Anything else is dropped. */
export const ViewerMessageSchema = z.discriminatedUnion('type', [
  MouseInputSchema,
  WheelInputSchema,
  KeyInputSchema,
  TextInputSchema,
  FinishSchema,
  CancelSchema,
  OpenActivationSchema,
  BackToSignInSchema,
]);
export type ViewerMessage = z.infer<typeof ViewerMessageSchema>;
export type ViewerInput = Extract<ViewerMessage, { type: 'mouse' | 'wheel' | 'key' | 'text' }>;

/** What the cloud sends the worker: the viewer's checked input and "finish", plus viewer presence and the end. */
export const CloudToDeviceSchema = z.discriminatedUnion('type', [
  MouseInputSchema,
  WheelInputSchema,
  KeyInputSchema,
  TextInputSchema,
  FinishSchema,
  OpenActivationSchema,
  BackToSignInSchema,
  z.object({ type: z.literal('viewer'), connected: z.boolean() }).strict(),
  z.object({ type: z.literal('end'), state: z.enum(ENROLLMENT_STATES), reason: z.string().max(120).nullable() }).strict(),
]);
export type CloudToDeviceMessage = z.infer<typeof CloudToDeviceSchema>;

/** Control messages from the worker. Pictures travel as binary messages, not through this schema. */
export const DeviceEnrollmentMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  /**
   * Sent right after "ready" when this sign-in has an optional feature on (sgn-3). A separate message, so "ready" stays
   * exactly as an older cloud expects it; an older cloud drops this one and simply shows no extra button.
   */
  z.object({ type: z.literal('features'), extension_activation: z.boolean() }).strict(),
  z.object({ type: z.literal('page'), loads: z.number().int().min(0), blocked: z.number().int().min(0) }).strict(),
  /**
   * #493: the sign-in screen is shown (pictures may follow) or hidden (the tab left the sign-in and security-check pages:
   * no pictures, no input). Facebook sign-ins only, sent when it changes; a sign-in starts shown. A separate message,
   * so PROTOCOL_VERSION stays 1: an older cloud drops it (the worker still sends no pictures of a hidden page), and an
   * older worker never sends it (the screen stays as today).
   */
  z.object({ type: z.literal('screen'), shown: z.boolean() }).strict(),
  z
    .object({ type: z.literal('check'), trigger: z.enum(['finish', 'timeout']), session_state: z.enum(SESSION_STATES).nullable() })
    .strict(),
  z.object({ type: z.literal('failed'), reason: z.string().min(1).max(80).regex(/^[A-Z_]+$/) }).strict(),
]);
export type DeviceEnrollmentMessage = z.infer<typeof DeviceEnrollmentMessageSchema>;

export type ViewerStatusCode = 'WAITING_FOR_DEVICE' | 'DEVICE_CONNECTED' | 'BROWSER_READY' | 'NOT_SIGNED_IN_YET' | 'SLOW_DOWN';

/** What the cloud sends the dashboard viewer as text. Pictures arrive as binary messages. */
export type CloudToViewerMessage =
  | { type: 'status'; code: ViewerStatusCode; session_state?: SessionState | null; extension_activation?: true }
  | { type: 'page'; loads: number; blocked: number }
  /** #493: the worker's screen state, passed on; hidden means "You're signed in. Press I'm signed in to finish." */
  | { type: 'screen'; shown: boolean }
  | { type: 'ended'; state: EnrollmentState; reason: string | null };

/** A sign-in the cloud wants this device to open, handed out in the heartbeat response. */
export interface EnrollmentRequest {
  enrollment_id: string;
  account: AccountTarget;
  idle_seconds: number;
  max_seconds: number;
  /**
   * The cloud's signature over profileGrantText() for this device and account (src/shared/signing.ts). Root on the box
   * checks it before it provisions the profile's lock anchor. Absent from clouds older than the lock provisioning, and
   * when the account does not belong to this device's dealership: then a new profile cannot be provisioned.
   */
  profile_grant?: string;
  /**
   * "session_check": open no screen stream and take no input; look once whether the expected user is still signed in,
   * report it as a check with trigger "finish", and end (task sgn-1). Absent: an ordinary remote sign-in. A worker from
   * before this field ignores it and opens an ordinary sign-in screen. Nobody can watch it or type into it (the cloud
   * gives a check no viewer ticket), and that worker's own idle limit, the check's idle_seconds (60), makes it look once
   * (trigger "timeout") and end. The cloud keeps or makes the account READY only on LOGGED_IN. Such a worker refuses a
   * Facebook account, and without a profile_grant it cannot create a missing profile under the kernel guard.
   */
  mode?: 'session_check';
}

// ---------------------------------------------------------------------------------------------------------------
// Live view (owner decision D44, task liv-1). An admin watches any account's browser in the dashboard, signed in or
// not, posting or idle. Watch-only: the worker accepts no input in this mode, never changes the account's state, never
// takes its executor lock, never launches a closed browser, and stores nothing. The cloud lists wanted watches in the
// heartbeat response (live_views); the worker opens one outbound stream per watch at LIVE_VIEW_STREAM_PATH and sends
// JPEG pictures as binary messages. CDP never leaves the worker. Backward compatible: an older cloud never lists a
// watch, and an older worker advertises no LIVE_VIEW_CAPABILITY (and ignores live_views), so the cloud answers
// "unsupported" for it. Docs: docs/ops/LIVE_VIEW.md.
// ---------------------------------------------------------------------------------------------------------------

/** The live-view message version this worker speaks. A request with another version is refused UNSUPPORTED. */
export const LIVE_VIEW_VERSION = 1;
/** Sent in Heartbeat.capabilities by a worker that can run live views of version LIVE_VIEW_VERSION. */
export const LIVE_VIEW_CAPABILITY = 'live_view_v1';
/** The longest one watch lasts, whatever the cloud asks (30 minutes). */
export const LIVE_VIEW_MAX_SECONDS = 1800;
/** Largest picture the worker sends. */
export const LIVE_VIEW_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const LIVE_VIEW_QUALITIES = ['thumbnail', 'full'] as const;
export type LiveViewQuality = (typeof LIVE_VIEW_QUALITIES)[number];

/** The picture each quality asks Chrome for, and the shortest gap between two pictures. */
export const LIVE_VIEW_PROFILES: Readonly<Record<LiveViewQuality, { maxWidth: number; maxHeight: number; jpegQuality: number; minIntervalMs: number }>> = {
  /** One small picture every 3 seconds, for the dashboard's grid of accounts. */
  thumbnail: { maxWidth: 320, maxHeight: 225, jpegQuality: 50, minIntervalMs: 3_000 },
  /** Up to 8 pictures a second at up to 1280x900, the sign-in viewer's size. */
  full: { maxWidth: 1280, maxHeight: 900, jpegQuality: 60, minIntervalMs: 125 },
};

// ---------------------------------------------------------------------------------------------------------------
// Inbox hint (D69, 2026-12-04). Between jobs the worker looks at the unread count Facebook itself shows on an account's
// open page (no page load, no click). When it goes up, the worker asks the cloud for an inbox read; the cloud decides
// (its limits, pauses and switches) and the read is an ordinary SYNC_INBOX job. The hint carries the account only.
// ---------------------------------------------------------------------------------------------------------------

export const INBOX_HINT_PATH = '/v1/device/inbox-hint';
export const InboxHintSchema = z.object({ account_id: z.string().min(1).max(64) }).strict();
export const InboxHintAnswerSchema = z.object({
  queued: z.boolean(),
  reason: z.string().max(40).optional(),
  retry_after_s: z.number().int().min(1).max(3600).optional(),
});
export type InboxHintAnswer = z.infer<typeof InboxHintAnswerSchema>;

/**
 * What a watch shows (owner request 2026-12-04, "i want full view"). "page": the current tab's page only, Chrome's own
 * screencast (the first build). "screen": the account's whole screen on the box, which is the browser window with its
 * tabs and address bar plus Chrome's own dialogs, read from the account's X display; take control then clicks and types
 * on that screen, so it is not limited to Facebook pages. The cloud asks for "screen" only on a full view of a worker
 * that advertises LIVE_VIEW_SCREEN_CAPABILITY; a worker that cannot read the screen (headless) answers with the page.
 */
export const LIVE_VIEW_SURFACES = ['page', 'screen'] as const;
export type LiveViewSurface = (typeof LIVE_VIEW_SURFACES)[number];
/** Sent in Heartbeat.capabilities by a worker that can show the whole screen of an account's browser. */
export const LIVE_VIEW_SCREEN_CAPABILITY = 'live_view_screen_v1';
/** The whole-screen picture: JPEG quality and the shortest gap between two pictures (about 3 a second, only on change). */
export const LIVE_VIEW_SCREEN_PROFILE = { jpegQuality: 60, minIntervalMs: 330, thumbnailWidth: 320 } as const;

/** A view id that may go into an address: lv_ followed by letters and digits. */
export const LIVE_VIEW_ID = /^lv_[A-Za-z0-9]{1,60}$/;

/** The outbound stream for one watch. The worker connects; the dealership never opens a port. */
export function liveViewStreamPath(viewId: string): string {
  return `/v1/device/live-views/${encodeURIComponent(viewId)}/stream`;
}

/** A watch the cloud wants, listed in the heartbeat response. Unknown keys are ignored (later additions). */
export const LiveViewRequestSchema = z.object({
  view_id: z.string().regex(LIVE_VIEW_ID),
  account_id: z.string().min(1).max(64),
  quality: z.enum(LIVE_VIEW_QUALITIES),
  live_view_version: z.number().int(),
  /** Optional shorter limit; the worker never exceeds LIVE_VIEW_MAX_SECONDS. */
  max_seconds: z.number().int().positive().optional(),
  /** Absent: "page". A worker from before this field ignores it and shows the page. */
  surface: z.enum(LIVE_VIEW_SURFACES).optional(),
});
export type LiveViewRequest = z.infer<typeof LiveViewRequestSchema>;

/**
 * What the cloud may send on a watch stream. No input of any kind exists here: mouse, keys, text and every sign-in
 * command fail this schema and are dropped by the worker.
 */
export const CloudToDeviceLiveViewSchema = z.discriminatedUnion('type', [
  /** connected false: the viewer left, the watch ends. */
  z.object({ type: z.literal('viewer'), connected: z.boolean() }).strict(),
  z.object({ type: z.literal('quality'), quality: z.enum(LIVE_VIEW_QUALITIES) }).strict(),
  z.object({ type: z.literal('end'), reason: z.string().max(120).nullable() }).strict(),
]);
export type CloudToDeviceLiveViewMessage = z.infer<typeof CloudToDeviceLiveViewSchema>;

const LIVE_VIEW_REASON = z.string().min(1).max(80).regex(/^[A-Z_]+$/);

/** Control messages the worker sends on a watch stream. Pictures travel as binary messages. */
export const DeviceLiveViewMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), quality: z.enum(LIVE_VIEW_QUALITIES) }).strict(),
  /** The account's browser is closed. It was not opened to show it. The stream ends. */
  z.object({ type: z.literal('stopped') }).strict(),
  /** Whether the browser has a tab to show (false: only extension pages, or between tabs). */
  z.object({ type: z.literal('page'), present: z.boolean() }).strict(),
  z.object({ type: z.literal('ended'), reason: LIVE_VIEW_REASON }).strict(),
  /** The watch could not run: UNSUPPORTED, NOT_ASSIGNED, DEBUG_LOGGING_ON, WORKER_STOPPING, BROWSER_ERROR. */
  z.object({ type: z.literal('failed'), reason: LIVE_VIEW_REASON }).strict(),
  /**
   * Take control (liv-3): whether the worker forwards the admin's input now. blank true: the tab is not on
   * a Facebook page, so no picture and no input pass. reason with active false: BUSY (a job runs for the
   * account; control starts once it is over) or NOT_FULL_VIEW.
   */
  z.object({ type: z.literal('control'), active: z.boolean(), blank: z.boolean(), reason: LIVE_VIEW_REASON.optional() }).strict(),
]);
export type DeviceLiveViewMessage = z.infer<typeof DeviceLiveViewMessageSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Take control (owner decision D44 part 2, task liv-3). An admin who holds the account (a durable, audited hold in the
// cloud: no job is claimed for it while held) may click and type in its browser from the full live view. The input is
// the sign-in viewer's: the same schemas and the same ENROLLMENT_INPUT_RATE limit, checked by the cloud and again by
// the worker. It travels in its own schema, so a watch stays watch-only (CloudToDeviceLiveViewSchema never carries
// input). The worker forwards input only after the cloud's control grant, only for a full view, only while no job
// runs for the account, and only while the tab is on a Facebook page; elsewhere the picture is blank.
// Backward compatible: an older worker advertises no TAKE_CONTROL_CAPABILITY and the cloud refuses take control.
// ---------------------------------------------------------------------------------------------------------------

/** Sent in Heartbeat.capabilities by a worker that can be given control of a full live view. */
export const TAKE_CONTROL_CAPABILITY = 'take_control_v1';

/** The admin's input during take control: exactly the sign-in viewer's input, nothing else. */
export const LiveViewInputSchema = z.discriminatedUnion('type', [MouseInputSchema, WheelInputSchema, KeyInputSchema, TextInputSchema]);
export type LiveViewInput = z.infer<typeof LiveViewInputSchema>;

/** What the cloud sends on a watch stream during take control: the grant (or its end) and the checked input. */
export const CloudToDeviceControlSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('control'), active: z.boolean() }).strict(),
  MouseInputSchema,
  WheelInputSchema,
  KeyInputSchema,
  TextInputSchema,
]);
export type CloudToDeviceControlMessage = z.infer<typeof CloudToDeviceControlSchema>;
