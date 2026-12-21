/** Plain-words labels for codes stored in the database. Change wording here only. Callers escape the result. */

import { FACEBOOK_BASE_URL, FACEBOOK_GROUPS_URL_PREFIX } from '../../shared/protocol.js';
import type { PolicyKind, WarmUpPhase } from '../services/pilot-policy.js';

/** The label for a stored code, or undefined when there is none. Only the map's own keys count ("constructor" is no label). */
export function lookupWord(map: Readonly<Record<string, string>>, code: unknown): string | undefined {
  const key = String(code ?? '');
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** The testmarket sentence every signed-in page starts its status line with. */
export const TESTMARKET_LINE = 'Listings and messages run on testmarket, our own test app.';

/** The settings the Facebook status line reads (a slice of CloudConfig). */
export interface FacebookSettings {
  facebookSignIn: boolean;
  pilotUnattended: boolean;
  pilotAutoAssign: boolean;
}

/**
 * The one status line under the top bar (dsh-4, shortened in dsh-5): one plain sentence computed from the cloud's
 * settings on every request (sign-in, enabled accounts, automatic replies). It never claims a test result:
 * a configured feature is a setting, not a verified live path, and every live Facebook action needs the owner's
 * approval (O01/O02 stay open). Unattended inbox checks and replies need an enabled account and the unattended setting.
 * `live` is the number of accounts whose Facebook posting switch is on in the viewer's scope (D47, from the database),
 * `warmUp` those of them still inside their daily ramp. Testmarket is named only as the test tool, when nobody is live.
 * "Automatic posting" is both META_LISTER_PILOT_UNATTENDED and META_LISTER_PILOT_AUTO_ASSIGN on.
 */
export function facebookStatusLine(config: FacebookSettings, counts: { live: number; warmUp: number }): string {
  const onOff = (on: boolean) => (on ? 'on' : 'off');
  const facebook = `Facebook: sign-in ${onOff(config.facebookSignIn)}, automatic posting ${onOff(config.pilotUnattended && config.pilotAutoAssign)}, automatic replies ${onOff(config.pilotUnattended)}.`;
  if (counts.live <= 0) return `No one is posting on Facebook yet. Test accounts run on testmarket, our test app. ${facebook}`;
  const warm = counts.warmUp > 0 ? `, ${counts.warmUp} in warm-up` : '';
  return `Live on Facebook Marketplace: ${counts.live} ${counts.live === 1 ? 'person' : 'people'} posting${warm}. ${facebook}`;
}

/** The label for a stored code, or the code itself while it has no label. */
export function wordFor(map: Readonly<Record<string, string>>, code: unknown): string {
  return lookupWord(map, code) ?? String(code ?? '');
}

export const JOB_STATES = ['QUEUED', 'CLAIMED', 'SENDING', 'VERIFIED', 'FAILED', 'UNKNOWN', 'CANCELLED'] as const;

export const JOB_STATE_WORDS: Readonly<Record<string, string>> = {
  QUEUED: 'Waiting',
  CLAIMED: 'Picked up',
  SENDING: 'Sending',
  VERIFIED: 'Verified',
  FAILED: 'Stopped',
  UNKNOWN: 'Checking',
  CANCELLED: 'Cancelled',
};

export const JOB_STATE_EXPLAINED: Readonly<Record<string, string>> = {
  QUEUED: 'Waiting for the dealership box to pick it up.',
  CLAIMED: 'The box has it and is getting ready. Nothing has been sent yet.',
  SENDING: 'The box may be making the change right now.',
  VERIFIED: 'Done, and the box checked the result on the platform.',
  FAILED: 'This job stopped. The reason is below.',
  UNKNOWN: 'Meta Lister is finding out whether it happened.',
  CANCELLED: 'This job was cancelled.',
};

export const UNKNOWN_HELP =
  'Meta Lister is finding out by itself whether this happened, and looks several times before it says no. Do not redo it by hand. "Check what happened" asks the box to look now, without changing anything.';

/** Issue #380: the button that stops one reply still waiting for the box (POST /admin/jobs/:jobId/cancel). */
export const DONT_SEND_LABEL = "Don't send";
export const DONT_SEND_HELP =
  `This reply is waiting for the box. Nothing has been sent yet. "Don't send" stops it for good, and the next inbox check can write a new reply to the buyer's message.`;

/** #374 (owner option A): the button that closes a reply whose result is unknown as not sent (POST /admin/jobs/:jobId/not-sent). */
export const NOT_SENT_LABEL = "It wasn't sent";
export const NOT_SENT_HELP =
  `For a reply only: open the buyer's chat and look first. If our reply is not there after the buyer's message, press "It wasn't sent". The next inbox check then writes a new reply. It is refused when an inbox check since then found a reply from us in that chat.`;

export const JOB_KIND_WORDS: Readonly<Record<string, string>> = {
  CREATE_LISTING: 'Create listing',
  UPDATE_LISTING: 'Update listing',
  RETIRE_LISTING: 'Retire listing',
  SYNC_INBOX: 'Check inbox',
  SEND_REPLY: 'Send reply',
  VERIFY_OPERATION: 'Check what happened',
  // D49 warm-up Phase 1 (task dsh-phase1-groups).
  SAVE_LISTING: 'Save a listing',
  JOIN_GROUP: 'Join a group',
};

/**
 * Every reason the worker (src/worker/executor.ts, src/worker/journal.ts) or the cloud (src/cloud/services/jobs.ts)
 * stores in jobs.failure_reason. A test keeps this list complete.
 */
export const FAILURE_WORDS: Readonly<Record<string, string>> = {
  // Nothing was sent.
  ACCOUNT_NOT_READY: 'The account needs its salesperson. The job waits until the account is ready again.',
  LEASE_EXPIRED_BEFORE_SEND: 'The box did not start in time. Nothing was sent.',
  BEGIN_SEND_UNACKED: 'The cloud did not confirm the start, so nothing was sent.',
  BEGIN_SEND_REFUSED: 'The cloud refused the start, so nothing was sent.',
  NETWORK_BEFORE_SEND: 'A network problem stopped the job before anything was sent.',
  BROWSER_ERROR_BEFORE_SEND: 'The browser had a problem before anything was sent.',
  PRECONDITION_FAILED: 'The platform did not look as expected, so nothing was sent.',
  INBOX_LAYOUT_UNSUPPORTED: 'The inbox page looks different than expected. Nothing was sent; the box tries again at the next inbox check.',
  EXTERNAL_GATE_NOT_PASSED: 'Facebook Marketplace is a separate gate that has not been passed for this work.',
  INVALID_PAYLOAD: "The job did not pass the box's checks, so nothing was sent.",
  UNSUPPORTED_JOB: 'The box does not know how to do this job. Nothing was sent.',
  WORKER_ERROR_BEFORE_SEND: 'The box had a problem before anything was sent.',
  WORKER_RESTART_BEFORE_SEND: 'The box restarted before sending. Nothing was sent.',
  NOT_SENT: 'Nothing was sent.',
  // It may or may not have happened (the job is UNKNOWN until "Check what happened" looks).
  LEASE_EXPIRED_DURING_SEND: 'The box went quiet while it was sending.',
  NO_CONFIRMATION_AFTER_SEND: 'The box tried to send it but could not confirm it went through.',
  NOT_VERIFIED_AFTER_SEND: 'The box sent it but the platform did not show the expected result.',
  VERIFICATION_FAILED_AFTER_SEND: 'The box may have sent it, then could not check the result.',
  WORKER_ERROR_AFTER_POSSIBLE_SEND: 'The box had a problem after it may have sent it.',
  WORKER_RESTART_AFTER_POSSIBLE_SEND: 'The box restarted after it may have sent it.',
  OUTCOME_UNKNOWN: 'The box could not tell whether it happened.',
  // Settled by a check: staff's "Check what happened" or Meta Lister's own looks (D94).
  NOT_PRESENT_AFTER_RECONCILE: 'Checked: it did not happen.',
  TARGET_SETTLED: 'Not needed any more: the answer was already known.',
  // Stopped by staff before the box picked it up (issue #380, src/cloud/services/reply-cancel.ts).
  CANCELLED_BY_STAFF: `Staff pressed "Don't send" before the box picked it up. Nothing was sent.`,
  // Closed by staff as not sent after the inbox checks showed no reply from us (#374, src/cloud/services/reply-cancel.ts).
  NOT_SENT_PER_STAFF: `Staff pressed "It wasn't sent": the inbox checks since showed no reply from us. A new reply can be written.`,
  // A reply no person approved, stopped because the salesperson's replies are not automatic (#458, #473): at a mode change
  // or at the next inbox read (src/cloud/services/reply-drafts.ts cancelUnapprovedQueuedReplies).
  REPLY_MODE_CHANGED:
    "Stopped before the box picked it up: no one approved it, and this salesperson's replies are not automatic (each needs approval, or replies are off). Nothing was sent.",
  TARGET_SETTLED_BY_STAFF: 'Not needed any more: staff settled the job this check was for.',
  TARGET_SETTLED_BY_READ: "Not needed any more: the inbox check found the reply this check was for in the buyer's chat.",
};

/**
 * fix-unattended-store-description-sha: why the box stopped a job before sending anything, from the code it reported
 * (jobs.result.code, set by the cloud for a FAILED not-sent job). Not a failure_reason, so not in FAILURE_WORDS. A code
 * not listed here shows as the code itself.
 */
export const NOT_SENT_CODE_WORDS: Readonly<Record<string, string>> = {
  STORE_DESCRIPTION_SHA_MISSING:
    'The job needed an approved description for this car and had none. A box or cloud from before 2026-12-03 does this for every unattended post: both need the new release.',
  STORE_UNATTENDED_DESCRIPTION_EMPTY: "The Store wrote no description for this car, so nothing was posted. Check the car's details.",
  STORE_UNATTENDED_DESCRIPTION_TOO_LONG: "The Store's description for this car is too long for Marketplace, so nothing was posted.",
  STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE:
    "The Store's description did not name this car (its year, make and model, or its VIN), so nothing was posted.",
  STORE_UNATTENDED_DESCRIPTION_NOT_WRITTEN: 'The Store did not finish writing the description in time, so nothing was posted.',
  STORE_ROW_UNREADABLE: "The box could not read this car's row in the Store, so nothing was posted.",
  STORE_ROW_AMBIGUOUS: 'The Store showed this car more than once, so nothing was posted.',
  STORE_ROW_ALREADY_POSTED: 'The Store says this car is already posted from this account, so nothing was posted again.',
  STORE_CREATE_TAB_ALREADY_OPEN: 'A Marketplace create page was already open in the browser, so nothing was posted.',
  STORE_EXTENSION_NOT_LOADED: 'The Store extension was not running in the browser, so nothing was posted.',
  STORE_LICENSE_NOT_ACTIVE: 'The Store licence is not active in the browser, so nothing was posted.',
  STORE_PANEL_NOT_OPENED: 'The Store panel did not open, so nothing was posted.',
  // #424: seen on live accounts 2026-12-09; the box checks the pickPhotos box of the pinned Store build (store_ui_facebook.ts).
  STORE_PHOTO_PICKER_ON:
    '"Choose photos before filling" is ticked in the Store panel of this browser, so nothing was posted. With Take control, open the Store panel in this salesperson\'s browser and untick it; until then every post stops here.',
  STORE_PICKER_NOT_OPENED: "The Store's photo picker did not open after Fill, so nothing was posted.",
  STORE_UI_ERROR_BEFORE_PUBLISH: "The box had a problem in the Store's steps before Publish, so nothing was posted.",
  STORE_FILL_TIMEOUT: 'The Store did not finish filling the form in time, so nothing was posted.',
  STORE_PREVIEW_DESCRIPTION_EMPTY: 'The Store showed no description for this car, so nothing was posted.',
  STORE_PREVIEW_DESCRIPTION_MISMATCH: 'The description the Store showed is not the approved one, so nothing was posted.',
  FACEBOOK_ACCOUNT_RESTRICTED: 'Facebook shows a restriction on this account, so nothing was posted. The account needs its owner.',
  // fix-inbox-layout-unsupported: why an inbox read stopped on the page layout (failure reason INBOX_LAYOUT_UNSUPPORTED).
  FACEBOOK_INBOX_LAYOUT_UNSUPPORTED: 'The inbox page did not show the Selling conversation list the box knows how to read.',
  FACEBOOK_INBOX_DIALOG_OPEN: 'A window stayed open over the inbox page, and the box only closes plain information windows.',
  FACEBOOK_INBOX_LIST_NOT_RENDERED: 'The inbox page opened, but its conversation list did not appear in time.',
  FACEBOOK_INBOX_WRONG_PAGE: 'Facebook showed a different page instead of the Marketplace inbox.',
};

/** Progress events the box sends during a job (src/worker/executor.ts). */
export const EVENT_WORDS: Readonly<Record<string, string>> = {
  PREFLIGHT_OK: 'Checked that the right account is signed in.',
  MAYBE_SENT: 'Starting the change. From here on it may have happened.',
  ACTION_CONFIRMED: 'The platform showed the page that follows the change.',
  ACTION_NOT_CONFIRMED: 'The platform did not show the page that follows the change.',
};

/** Job history: audit_events rows whose target is the job (src/cloud/services/jobs.ts). */
export const AUDIT_ACTION_WORDS: Readonly<Record<string, string>> = {
  JOB_CLAIMED: 'The box picked up the job.',
  JOB_BEGIN_SEND: 'The cloud allowed the box to make the change.',
  JOB_COMPLETED: 'The box reported the result.',
  RECONCILED_PRESENT: 'Checked: it happened.',
  RECONCILED_PRESENT_BY_READ: "Checked: the inbox check found this reply in the buyer's chat, so it was sent.",
  RECONCILED_ABSENT_REQUEUED: 'Checked: it did not happen. A new try was queued.',
  RECONCILED_ABSENT: 'Checked: it did not happen.',
  RECONCILE_INCONCLUSIVE: 'Checked: not certain yet.',
  REPLY_CANCELLED_BY_STAFF: `Staff pressed "Don't send": the reply was stopped before it was sent.`,
  REPLY_MARKED_NOT_SENT_BY_STAFF: `Staff pressed "It wasn't sent": the reply was closed as not sent.`,
  REPLY_CANCELLED_BY_MODE_CHANGE:
    "A reply no one approved was stopped before it was sent: this salesperson's replies are not automatic (each needs approval, or replies are off).",
  // Book and send (#482): the person's approval, the checked booking, a booking that did not go through, the switch.
  REPLY_BOOKING_APPROVED: 'Staff pressed "Book and send": the visit time and the reply were approved before anything was booked.',
  REPLY_BOOKING_VERIFIED: "The visit was booked on the dealership's calendar and checked there. Only then could the reply go to the buyer.",
  REPLY_BOOKING_FAILED: 'The visit could not be booked or checked, so no reply was sent to the buyer. The Replies page says why.',
  ACCOUNT_REVIEW_BOOKING_SET: 'An admin switched Book and send on or off for this salesperson.',
};

export const ACTOR_WORDS: Readonly<Record<string, string>> = { device: 'Box', staff: 'Staff' };

/** Staff roles (staff_users.role): the page header, and the remote sign-in page's list of who opened the live screen. */
export const ROLE_WORDS: Readonly<Record<string, string>> = { platform_admin: 'Dreidas admin', tenant_admin: 'Admin', operator: 'Operator' };

export const PLATFORM_WORDS: Readonly<Record<string, string>> = {
  testmarket: 'testmarket (test account)',
  facebook_marketplace: 'Facebook Marketplace',
};

/** The listing status the box saw on testmarket (observed_status in a job result; GONE means not found). */
export const OBSERVED_STATUS_WORDS: Readonly<Record<string, string>> = {
  ACTIVE: 'Active',
  SOLD: 'Marked sold (taken down)',
  GONE: 'Not found (gone)',
};

export const ACCOUNT_STATUS_WORDS: Readonly<Record<string, string>> = {
  PENDING_ENROLLMENT: 'Waiting for sign-in',
  ENROLLING: 'Signing in now',
  READY: 'Ready',
  NEEDS_ATTENTION: 'Needs the salesperson',
  DISABLED: 'Turned off',
};

export const STATUS_REASON_WORDS: Readonly<Record<string, string>> = {
  LOGGED_OUT: 'Signed out. The salesperson needs to sign in again.',
  CHALLENGED: 'The platform is asking for a security check. Only the salesperson can do it.',
  FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED:
    'Facebook wants the salesperson to confirm their identity before it publishes listings. They do it themselves on Marketplace > Selling; then check the sign-in again.',
  WRONG_ACCOUNT: 'A different account is signed in on this browser.',
  ACCOUNT_NOT_READY: 'The account was not ready to use.',
  ENROLLMENT_NOT_FINISHED: 'The last remote sign-in did not finish. Open "Sign in this account" to see why and start again.',
};

export const BROWSER_WORDS: Readonly<Record<string, string>> = {
  RUNNING: 'Browser running',
  STOPPED: 'Browser not running',
  CRASHED: 'Browser crashed',
};

export const SESSION_WORDS: Readonly<Record<string, string>> = {
  LOGGED_IN: 'signed in',
  LOGGED_OUT: 'signed out',
  CHALLENGED: 'security check',
  WRONG_ACCOUNT: 'wrong account signed in',
};

/**
 * #493: shown on the staff sign-in screen and the link page in place of the picture while the box hides the screen
 * (the salesperson's tab has left Facebook's sign-in, security-check and password-recovery pages). "I'm signed in"
 * still runs the real check; only its answer makes the account ready.
 */
export const SIGNED_IN_SCREEN = "You're signed in. Press I'm signed in to finish.";

export const LISTING_STATUS_WORDS: Readonly<Record<string, string>> = {
  PENDING_CREATE: 'Being created',
  LIVE: 'Live',
  RETIRING: 'Being retired',
  RETIRED: 'Retired',
  UNKNOWN: 'Checking',
};

export const LEAD_STATUS_WORDS: Readonly<Record<string, string>> = {
  NEW: 'New',
  REPLIED: 'Replied',
  // Issue #363: a lead needs a person when the assistant paused its conversation (a booking step, a failed turn) or its
  // listing was not matched; the lead page says which.
  NEEDS_REVIEW: 'Needs a person',
};

export const VEHICLE_STATUS_WORDS: Readonly<Record<string, string>> = { IN_STOCK: 'In stock', SOLD: 'Sold', IN_TRANSIT: 'In transit' };

/** Shown wherever an account is not on testmarket: live Marketplace is an unpassed external gate (O01, O02). */
export const ONLY_TESTMARKET = 'Only testmarket accounts can be used for now. Facebook Marketplace is a separate gate that has not been passed.';

/**
 * With META_LISTER_FACEBOOK_SIGN_IN on (sgn-3): why a Facebook account fails the Facebook account rules
 * (checkedFacebookAccount), shown on the accounts and enroll pages instead of ONLY_TESTMARKET. The address comes from
 * FACEBOOK_BASE_URL: src/shared/protocol.ts is the one file under src/ that may name a live host (the src/ tripwire in
 * test/shared.test-hosts.test.ts).
 */
export const FACEBOOK_ACCOUNT_RULE_WORDS: Readonly<Record<string, string>> = {
  FACEBOOK_ADDRESS_NOT_ALLOWED: `This Facebook account web address is not exactly ${FACEBOOK_BASE_URL}, so it cannot be signed in. Ask a Dreidas admin to correct the account.`,
  FACEBOOK_HANDLE_INVALID:
    'This Facebook account has no profile name or number Meta Lister can check (for example jane.doe.42), so it cannot be signed in. Ask a Dreidas admin to correct the account.',
};

/** A sold vehicle whose listing is still live. "Push update" never takes a listing down; only "Retire" does. */
export const SOLD_STILL_LISTED = 'Sold, still listed: press Retire to take it down.';

/** A vehicle the website shows in transit again whose listing is still live. The planner leaves it up; staff decide. */
export const IN_TRANSIT_STILL_LISTED = 'In transit on the website again, still listed: nothing is changed by itself. Press Retire to take it down if it should not be up.';

/*
 * The D48 warm-up in words (task dsh-warmup-phases). The phase itself comes from warmUpPhase in pilot-policy; a ramp
 * that is not exactly the D48 default or its skip variant is "Custom limits". These numbers are configuration, not a
 * proven safe rate.
 */
const PHASE_WORDS: Readonly<Record<1 | 2 | 3, string>> = {
  1: 'saving listings',
  2: 'first listings, 1 a day',
  3: 'two a day, 2 hours apart',
};

/** The warm-up label of an account: its phase and the day of it, done, or custom limits. */
export function warmUpLabel(p: WarmUpPhase, ramp: readonly Partial<Record<PolicyKind, number>>[]): { code: 'WARM_UP' | 'POSTING' | 'CUSTOM'; text: string } {
  const creates = (day: number) => (ramp.length === 0 ? 0 : (ramp[Math.min(day, ramp.length) - 1]!.CREATE_LISTING ?? 0));
  if (p.phase === null) return { code: 'CUSTOM', text: `Custom limits, day ${p.ramp_day}` };
  if (p.ramp_day > p.ramp_days) return { code: 'POSTING', text: `Warm-up done: up to ${creates(p.ramp_days)} a day` };
  if (p.phase === 4) {
    const days = p.ramp_days - (p.ramp_day - p.day_in_phase);
    return { code: 'WARM_UP', text: `Warm-up Phase 4 of 4: building up, ${creates(p.ramp_day)} today (day ${p.day_in_phase} of ${days})` };
  }
  // D90: the default Phase 1 joins no group; a ramp saved with joins that day (the D49 values) still says so.
  const joins = ramp.length > 0 && (ramp[Math.min(p.ramp_day, ramp.length) - 1]!.JOIN_GROUP ?? 0) > 0;
  const words = p.phase === 1 && joins ? `${PHASE_WORDS[1]} and joining groups` : PHASE_WORDS[p.phase];
  return { code: 'WARM_UP', text: `Warm-up Phase ${p.phase} of 4: ${words}, day ${p.day_in_phase} of ${p.phase_days}` };
}

/*
 * What happens in Phase 1 (D49, task dsh-phase1-groups): the box saves 2 car listings a day near the salesperson's city.
 * Nothing is posted. The salesperson may browse by themselves too. D90: the default joins none of the dealership's
 * Facebook groups until the box's join reader matches live group pages (#376), so no line here says it joins.
 */
export const PHASE_1_TITLE = "Phase 1 (2 days): nothing is posted. Each day the box saves 2 car listings near the salesperson's city. Joining the dealership's groups is skipped for now.";
export const PHASE_1_BROWSE_LINE = 'The salesperson may also browse Marketplace themselves if they like.';

/** The line under the group list on the setup page (D90: Phase 1 joins no group by default). */
export const GROUPS_STEP_NOTE = 'Joining these groups in Phase 1 is skipped for now. Cars will be posted in them in a later update.';
export const GROUP_NEEDS_PERSON_TEXT = "This group asks questions before letting someone in: open the salesperson's browser and join by hand, or remove the group";

/**
 * Why the listing planner's Phase 1 pass (listing-planner/phase1.ts) asked for no save or join for an account on this
 * pass: the planner returns these codes and stores none. A test keeps this list complete.
 */
export const PHASE1_HOLD_WORDS: Readonly<Record<string, string>> = {
  POSTING_OFF: 'Facebook posting is off for this account.',
  NOT_UNATTENDED: 'The warm-up has not started for this account.',
  IDENTITY_HOLD: 'Facebook asks the salesperson to confirm who they are.',
  NOT_READY: 'The salesperson is not signed in.',
  BOX_OFFLINE: 'The box is offline.',
  BOX_NOT_CAPABLE: 'The box needs an update before it can save listings or join groups.',
  NO_CITY: 'No city is set, so there is no place to save listings near.',
  NO_GROUPS: 'The dealership has no Facebook groups listed yet.',
  NO_GROUPS_LEFT: 'Every listed group has been tried for this salesperson.',
};

/** A spacing between two new listings in words: "at least 24 hours apart", "no spacing". */
export function spacingWords(minutes: number): string {
  if (minutes <= 0) return 'no spacing';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const parts = [h > 0 ? `${h} ${h === 1 ? 'hour' : 'hours'}` : '', m > 0 ? `${m} ${m === 1 ? 'minute' : 'minutes'}` : ''].filter(Boolean);
  return `at least ${parts.join(' ')} apart`;
}

export const ERROR_WORDS: Readonly<Record<string, string>> = {
  CSRF: 'This form has expired or did not come from this dashboard. Go back, reload the page and try again.',
  NOT_FOUND: 'We could not find that. It may not exist, or you may not have access to it.',
  LISTING_NOT_LIVE: 'That listing is not live, so it cannot be changed.',
  LISTING_UP_TO_DATE: 'That listing already shows the latest vehicle details.',
  VEHICLE_SOLD: 'That vehicle is marked sold, so it cannot be published.',
  VEHICLE_IN_TRANSIT: 'That vehicle is still in transit from the factory, so it cannot be published yet. It can be once the website shows it in stock.',
  VEHICLE_EXISTS: 'A vehicle with this VIN and stock number already exists at this dealership.',
  MILEAGE_MISSING:
    "That vehicle has no mileage, so it cannot be published. If it is a new vehicle the website lists without one, turn on 'list new vehicles without mileage' for its inventory source, or enter the mileage.",
  JOB_NOT_UNKNOWN: 'This job already has its answer. Reload the page to see it.',
  // "Don't send" (issue #380).
  JOB_NOT_QUEUED: 'Only a reply that is still waiting can be stopped. The box has already picked this one up, or it has finished. Reload the page to see where it is.',
  JOB_NOT_A_REPLY: `Only a reply that is still waiting can be stopped with "Don't send".`,
  OPERATION_NOT_PENDING: 'This reply cannot be stopped now. Reload the page to see where it is.',
  // "It wasn't sent" (#374).
  REPLY_NOT_UNKNOWN: `Only a reply that is still being checked can be marked "It wasn't sent". Reload the page to see where it is.`,
  CHECK_RUNNING: 'The box is checking this reply right now. Wait a minute and reload the page.',
  REPLY_HAS_NO_CHAT: 'This reply has no buyer chat on record, so it cannot be marked here.',
  NO_INBOX_CHECK_SINCE: 'No inbox check has finished since this reply. Wait for the next inbox check, then try again.',
  REPLY_SEEN_IN_CHAT: 'An inbox check found a reply from us in this chat after this reply was written, so it may have been sent. Nothing was changed.',
  OPERATION_NOT_IN_DOUBT: 'This reply cannot be marked now. Reload the page to see where it is.',
  OPERATION_KEY_PAYLOAD_MISMATCH: 'That request conflicts with an earlier one.',
  INVALID_FORM: 'The form could not be read. Reload the page and try again.',
  EXTERNAL_GATE_NOT_PASSED: ONLY_TESTMARKET,
  SOLD_STILL_LISTED: 'That vehicle is marked sold. "Push update" does not take a listing down: press "Retire" instead.',
  BODY_TOO_LARGE: 'That is too much to send at once. Vehicle photos can be 60 MB in total: use fewer or smaller photos.',
  PHOTO_TOO_LARGE: 'One photo is larger than 10 MB. Use a smaller photo.',
  // Dealership lifecycle (onb-1). The texts of ADMIN_ONLY and ALREADY_REVOKED match listing-words.ts.
  ADMIN_ONLY: 'Only an admin can do this. Ask an admin of your dealership group.',
  PLATFORM_ADMIN_ONLY: 'Only a Dreidas admin can do this.',
  // Start warm-up on the dealership setup page (dsh-dealership-setup-page, D47).
  WARM_UP_NOT_READY: 'This account is not ready for a warm-up yet. Open the setup page to see what is missing.',
  WARM_UP_ALREADY_STARTED: 'The warm-up of this account has already started. Use Back to supervised or pause the account instead.',
  // Refusals of the unattended posting limits (D48), for example when a request runs into them.
  PILOT_KIND_NOT_ALLOWED: 'This kind of work is not allowed for this account on its own. Allow it on the Posting page, or approve it first.',
  PILOT_OUTSIDE_ACTIVE_HOURS: 'This is outside the posting windows of this account. It runs in the next posting window.',
  PILOT_DAILY_LIMIT: 'This account has reached today\'s number of new listings for its warm-up day. More can run tomorrow.',
  PILOT_HOURLY_LIMIT: 'This account has reached the most new listings for one hour. The next can run once the oldest is an hour old.',
  PILOT_MIN_GAP: 'This account waits for the spacing between two new listings. The next can run once the spacing has passed.',
  PILOT_NOT_SENT_LIMIT: 'The box stopped several new listings on this account today before anything was sent. Look at Problems for the reason. It tries again tomorrow.',
  ALREADY_REVOKED: 'This box is already turned off (revoked). A revoked box cannot be turned back on.',
  AUTHORIZED_BY_REQUIRED: 'Say who authorized this account (name and role) in "Authorized by".',
  TESTMARKET_ADDRESS_NOT_ALLOWED: 'A salesperson account may only open our own test marketplace for now. Facebook Marketplace is a separate gate that has not been passed.',
  DEVICE_IN_ANOTHER_DEALERSHIP: 'That box belongs to another dealership. An account can only move to a box of its own dealership.',
  DEVICE_NOT_ACTIVE: 'That box is not turned on. Pick a box that is working.',
  DEVICE_REVOKED: 'That box is turned off (revoked). Pick a box that is working.',
  ALREADY_ON_THIS_DEVICE: 'The account is already on that box.',
  ACCOUNT_HAS_ACTIVE_JOB: 'The account has a job the box is working on or whose result is not known yet. Wait for it to finish or be checked, then try again.',
  ENROLLMENT_OPEN: 'A sign-in for this account is still open. Finish or cancel it first.',
  // Remote sign-in links (sgn-2).
  SIGN_IN_NOT_OPEN: 'This account has no sign-in open. Press "Sign in this account" and start the sign-in first, then make the link.',
  LINK_AUTHORIZED_BY_REQUIRED: 'Say who authorized this link (name and role) in "Authorized by".',
  // The dealership's Facebook groups (dsh-phase1-groups, D49).
  BAD_GROUP_URL: `Paste the address of a Facebook group, for example ${FACEBOOK_GROUPS_URL_PREFIX}your-group-name`,
  BAD_GROUP_NAME: 'The group name must be plain text of up to 120 characters, or left empty.',
  GROUP_ALREADY_LISTED: "That group is already in this dealership's list.",
  TOO_MANY_GROUPS: 'This dealership has as many groups as the list can hold. Remove one before adding another.',
};

export const ERROR_TITLES: Readonly<Record<number, string>> = {
  400: 'Please check the form',
  401: 'Please sign in',
  403: 'Not allowed',
  404: 'Not found',
  409: 'Cannot do that right now',
  413: 'Upload too large',
};

/** System health page (obs-1): how bad a dealership or a signal is. */
export const HEALTH_SEVERITY_WORDS: Readonly<Record<string, string>> = { critical: 'Needs action now', warning: 'Look soon', ok: 'Healthy' };

/** System health page (obs-1): short titles for the signal codes of src/cloud/services/health.ts. */
export const HEALTH_SIGNAL_WORDS: Readonly<Record<string, string>> = {
  DEVICE_OFFLINE: 'Box offline',
  WORKER_RESTARTED: 'Worker restarted',
  WORKER_CRASH_LOOP: 'Worker keeps restarting',
  BROWSER_CRASHED: 'Browser crashed',
  ACCOUNT_SIGNED_OUT: 'Account signed out',
  ACCOUNT_CHALLENGED: 'Security check',
  ACCOUNT_NEEDS_ATTENTION: 'Account needs attention',
  SESSION_CHECK_OVERDUE: 'No recent session check',
  SOURCE_FAILED: 'Inventory source failing',
  SOURCE_STALE: 'Inventory source stale',
  LISTING_JOB_STUCK: 'Listing job waiting too long',
  LISTING_JOB_FAILED: 'Listing job stopped',
  JOB_UNKNOWN: 'Checking a result',
  DEALERSHIP_PAUSED: 'Dealership paused',
  PLATFORM_PAUSED: 'Platform paused',
  GHL_AUTH: 'GHL sign-in problem',
  GHL_OPS_UNKNOWN: 'GHL result unknown',
  GHL_OPS_DIVERGED: 'GHL differs',
  GHL_OPS_REJECTED: 'GHL rejected a change',
  GHL_BOOKING_UNKNOWN: 'Booking result unknown',
  GHL_BOOKING_FAILED: 'Booking failed',
  GHL_VERIFY_FAILED: 'GHL check failed',
  GHL_ATTENTION: 'GHL needs attention',
  GHL_STATUS_UNREADABLE: 'GHL status unreadable',
  REPLY_BOOKING: 'Book and send needs a look',
  PILOT_ACCOUNT_NOT_LISTED: 'Jobs waiting for an account not in the pilot list',
  PILOT_JOBS_FAILED: 'Pilot jobs failing',
  PILOT_UNATTENDED_IN_EFFECT: 'Account posting unattended',
  PILOT_DAILY_LIMIT_REACHED: 'Daily limit reached',
  PILOT_HOURLY_LIMIT_REACHED: 'Hourly reply limit reached',
  PILOT_VEHICLE_NOT_ASSIGNED: 'Vehicles not assigned to the account',
  PILOT_WAITING_FOR_WINDOW: 'Waiting for the next posting window',
  PILOT_JOBS_HELD: 'Unattended jobs held',
  // #502: account-level messaging health (services/inbox-health.ts).
  INBOX_READS_FAILING: 'Inbox reads failing',
  INBOX_NOT_READ: 'Inbox not read',
};

/**
 * #502: why an inbox read failed, with what to do, for the messaging health signals (services/inbox-health.ts). Keyed
 * by the code the box reported (jobs.result.code) or, when it reported none, the failure reason. Each ends with a full
 * stop, so the reason built around it reads as sentences.
 */
export const INBOX_READ_PROBLEM_WORDS: Readonly<Record<string, string>> = {
  FACEBOOK_INBOX_DIALOG_OPEN:
    'A Facebook window is open over the inbox, and the box only closes plain information windows. Someone has to look at the browser (Browsers page) and close it.',
  FACEBOOK_INBOX_LAYOUT_UNSUPPORTED:
    'The inbox page did not show the Selling conversation list the box knows how to read. Someone has to look at the browser (Browsers page).',
  FACEBOOK_INBOX_LIST_NOT_RENDERED:
    'The inbox page opened, but its conversation list did not appear in time. If it keeps happening, look at the browser (Browsers page).',
  FACEBOOK_INBOX_WRONG_PAGE: 'Facebook showed a different page instead of the Marketplace inbox. Someone has to look at the browser (Browsers page).',
  FACEBOOK_ACCOUNT_RESTRICTED: 'Facebook shows a restriction on this account. The salesperson has to look at it.',
  // Failure reasons, when the box reported no code (any other reason uses FAILURE_WORDS).
  INBOX_LAYOUT_UNSUPPORTED: 'The inbox page looked different than expected. Someone has to look at the browser (Browsers page).',
};

/** What a failed inbox read says when the box gave neither a code nor a reason the cloud can show. */
const INBOX_READ_NO_REASON = 'The box did not say why.';
/** Only a code is ever shown: anything else in the row (free text, a token) stays out of the words. */
const READ_CODE = /^[A-Z0-9_]{1,64}$/;

/**
 * #502: the plain words for a failed inbox read: its result.code first (INBOX_READ_PROBLEM_WORDS, then the job page's
 * NOT_SENT_CODE_WORDS), then its failure reason (INBOX_READ_PROBLEM_WORDS, then FAILURE_WORDS). A code with no words
 * yet (a new one from the box) is named as it is; a value that is not a code is never shown.
 */
export function inboxReadProblemWords(code: unknown, reason: unknown): string {
  const c = typeof code === 'string' && READ_CODE.test(code) ? code : null;
  const r = typeof reason === 'string' && READ_CODE.test(reason) ? reason : null;
  const byCode = c === null ? undefined : (lookupWord(INBOX_READ_PROBLEM_WORDS, c) ?? lookupWord(NOT_SENT_CODE_WORDS, c));
  const byReason = r === null ? undefined : (lookupWord(INBOX_READ_PROBLEM_WORDS, r) ?? lookupWord(FAILURE_WORDS, r));
  if (byCode) return byCode;
  if (c !== null) return `${byReason ?? 'The box stopped with a code that has no words yet.'} Code: ${c}.`;
  return byReason ?? INBOX_READ_NO_REASON;
}
