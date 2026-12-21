import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { listAccounts } from '../services/accounts.js';
import { getListingPolicy, setListingPolicy } from '../services/listing-planner/index.js';
import { assertTenantAccess, notFound } from '../services/util.js';
import { formText, type DashboardKit } from './kit.js';
import { adminPath, csrfField, esc, facts, fmtTime, isAdmin, link, showPage, showProblem, table } from './layout.js';
import { policiesByDealership } from './listing-queries.js';
import { ADMIN_ONLY, APPROVAL_MODE_WORDS, DEFAULT_BACKGROUND_WORDS, SHARED_PHOTOS_WORDS, STRATEGY_WORDS, VEHICLE_CONDITION_WORDS, VEHICLE_ORDER_WORDS } from './listing-words.js';
import { wordFor } from './words.js';

/*
 * The listing policy of each dealership (task dsh-2-listing-exception-pages): how the planner picks an account for a
 * vehicle, the caps that keep a new account slow, and whether staff approve each new vehicle before it is published
 * (lst-2-plan-approval). Everyone in the tenant may read it; only an admin may change it.
 * The form is checked here in plain words, then again by setListingPolicy (zod), which also audits the change.
 * Testmarket only.
 */

interface NumberField {
  name: string;
  label: string;
  min: number;
  max: number;
  help: string;
  /** Blank means "no ramp" (null). */
  blankIsNull?: boolean;
}

const FIELDS: readonly NumberField[] = [
  { name: 'listings_per_vehicle', label: 'Accounts per vehicle', min: 1, max: 10, help: 'How many accounts list each vehicle.' },
  { name: 'max_open_listings_per_account', label: 'Most open listings per account', min: 0, max: 1000, help: 'Listings an account may hold that are not taken down.' },
  { name: 'daily_create_cap_per_account', label: 'New listings per account per day', min: 0, max: 100, help: 'Once the ramp is over, in any 24 hours.' },
  {
    name: 'ramp_initial_daily_cap',
    label: 'New listings on the first day',
    min: 0,
    max: 100,
    help: 'A new account starts here and grows by the step below. Leave empty to turn the ramp off.',
    blankIsNull: true,
  },
  { name: 'ramp_step', label: 'Ramp step', min: 0, max: 100, help: 'How much the daily number grows per step.' },
  { name: 'ramp_step_days', label: 'Days per ramp step', min: 1, max: 365, help: 'How many days each step lasts.' },
];

/** A whole number in a range, or a 400 in plain words. */
function wholeIn(form: FormData, field: NumberField): number | null {
  const raw = formText(form, field.name);
  if (raw === '' && field.blankIsNull) return null;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < field.min || value > field.max) {
    throw new HttpError(400, 'INVALID_INPUT', `${field.label} must be a whole number between ${field.min} and ${field.max}.`);
  }
  return value;
}

function valueText(policy: Row, name: string): string {
  const value = policy[name];
  return value === null || value === undefined ? '' : String(value);
}

function policyFacts(policy: Row, accounts: Row[]): string {
  const pinned = accounts.find((a) => a['account_id'] === policy['pinned_account_id']);
  return facts([
    ['Cars to post', esc(wordFor(VEHICLE_CONDITION_WORDS, policy['vehicle_condition']))],
    ['Posting order', esc(wordFor(VEHICLE_ORDER_WORDS, policy['vehicle_order']))],
    ['Cover background for cars without one', esc(wordFor(DEFAULT_BACKGROUND_WORDS, policy['default_background']))],
    ['Ad pictures that several cars share', esc(wordFor(SHARED_PHOTOS_WORDS, policy['leave_out_shared_photos'] ? 'LEAVE_OUT' : 'KEEP'))],
    ['New vehicles', esc(wordFor(APPROVAL_MODE_WORDS, policy['approval_mode'] ?? 'AUTO'))],
    ['How accounts are chosen', esc(wordFor(STRATEGY_WORDS, policy['assignment_strategy']))],
    ...(policy['assignment_strategy'] === 'PINNED' ? [['Pinned account', esc(pinned?.['display_name'] ?? policy['pinned_account_id'] ?? '—')] as [string, string]] : []),
    ...FIELDS.map((f): [string, string] => [f.label, esc(valueText(policy, f.name) || (f.blankIsNull ? 'No ramp' : '—'))]),
  ]);
}

function policyForm(dealershipId: string, policy: Row, accounts: Row[], csrf: string): string {
  const strategies = Object.entries(STRATEGY_WORDS)
    .map(([value, words]) => `<option value="${esc(value)}"${value === policy['assignment_strategy'] ? ' selected' : ''}>${esc(words)}</option>`)
    .join('');
  const pins = [['', 'None'], ...accounts.map((a) => [String(a['account_id']), String(a['display_name'])])]
    .map(([value, text]) => `<option value="${esc(value)}"${value === (policy['pinned_account_id'] ?? '') ? ' selected' : ''}>${esc(text)}</option>`)
    .join('');
  const modes = Object.entries(APPROVAL_MODE_WORDS)
    .map(([value, words]) => `<option value="${esc(value)}"${value === (policy['approval_mode'] ?? 'AUTO') ? ' selected' : ''}>${esc(words)}</option>`)
    .join('');
  const choices = (words: Readonly<Record<string, string>>, name: string, current: unknown = policy[name]) =>
    Object.entries(words)
      .map(([value, text]) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(text)}</option>`)
      .join('');
  const numbers = FIELDS.map(
    (f) =>
      `<label>${esc(f.label)} <input name="${esc(f.name)}" value="${esc(valueText(policy, f.name))}" inputmode="numeric" pattern="[0-9]*"${f.blankIsNull ? '' : ' required'}> <small>${esc(f.help)} (${f.min} to ${f.max})</small></label>`,
  ).join('\n');
  return `<form method="post" action="${esc(adminPath('policies', dealershipId))}">${csrfField(csrf)}
<label>Cars to post <select name="vehicle_condition">${choices(VEHICLE_CONDITION_WORDS, 'vehicle_condition')}</select> <small>New listings only. A car that is already listed keeps its updates and take-down.</small></label>
<label>Posting order <select name="vehicle_order">${choices(VEHICLE_ORDER_WORDS, 'vehicle_order')}</select></label>
<label>Cover background for cars without one <select name="default_background">${choices(DEFAULT_BACKGROUND_WORDS, 'default_background')}</select> <small>Used on the first photo of a new listing. It must be the background set in Market Lister on the box, or the car is not posted.</small></label>
<label>Ad pictures that several cars share <select name="shared_photos">${choices(SHARED_PHOTOS_WORDS, 'shared_photos', policy['leave_out_shared_photos'] ? 'LEAVE_OUT' : 'KEEP')}</select> <small>New listings only. They are left out of cars with a background; a car with no other photo waits until it has its own.</small></label>
<label>New vehicles <select name="approval_mode">${modes}</select> <small>Updates and take-downs of listings that are out never wait.</small></label>
<label>How accounts are chosen <select name="assignment_strategy">${strategies}</select></label>
<label>Pinned account <select name="pinned_account_id">${pins}</select> <small>Only used when "${esc(STRATEGY_WORDS['PINNED']!)}" is picked.</small></label>
${numbers}
<button type="submit">Save policy</button></form>`;
}

async function loadDealership(cloud: Cloud, staff: Parameters<typeof assertTenantAccess>[0], dealershipId: string): Promise<Row> {
  const dealership = await cloud.db.one('SELECT dealership_id, tenant_id, name FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  return dealership;
}

export function registerPolicyPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/policies', async (ctx, s) => {
    const rows = [...(await policiesByDealership(cloud, s.staff)).values()].map((p) => [
      link(adminPath('policies', String(p['dealership_id'])), p['dealership_name']),
      esc(wordFor(STRATEGY_WORDS, p['assignment_strategy'])),
      esc(p['listings_per_vehicle']),
      esc(p['max_open_listings_per_account']),
      esc(p['daily_create_cap_per_account']),
      esc(p['ramp_initial_daily_cap'] === null ? 'No ramp' : `${p['ramp_initial_daily_cap']}, +${p['ramp_step']} every ${p['ramp_step_days']} days`),
      p['stored'] ? fmtTime(p['updated_at']) : 'Default',
    ]);
    showPage(
      ctx.res,
      s,
      'Listing policy',
      `<p>How the listing planner picks an account for each vehicle, and how many listings an account may hold and start per day.</p>
${table(['Dealership', 'How accounts are chosen', 'Accounts per vehicle', 'Most open per account', 'New per day', 'First-day ramp', 'Last change'], rows, 'No dealerships yet.')}`,
    );
  });

  kit.page('/admin/policies/:dealershipId', async (ctx, s) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    const id = String(dealership['dealership_id']);
    const policy = await getListingPolicy(cloud, s.staff, id);
    const accounts = (await listAccounts(cloud, s.staff)).filter((a) => a['dealership_id'] === id);
    const body = isAdmin(s.staff) ? policyForm(id, policy, accounts, s.csrf) : `${policyFacts(policy, accounts)}<p>${esc(ADMIN_ONLY)}</p>`;
    showPage(
      ctx.res,
      s,
      `Listing policy: ${String(dealership['name'])}`,
      `<p>The planner uses this for every new plan of this dealership, on whichever platform each account is on.</p>
${body}
<p><a href="/admin/policies">Back to listing policies</a></p>`,
    );
  });

  kit.action('/admin/policies/:dealershipId', async (ctx, s, form) => {
    const dealership = await loadDealership(cloud, s.staff, ctx.params['dealershipId']!);
    if (!isAdmin(s.staff)) return showProblem(ctx.res, s, 403, ADMIN_ONLY);
    const [listingsPerVehicle, maxOpen, dailyCap, rampInitial, rampStep, rampStepDays] = FIELDS.map((f) => wholeIn(form, f));
    const strategy = formText(form, 'assignment_strategy');
    if (!Object.hasOwn(STRATEGY_WORDS, strategy)) throw new HttpError(400, 'INVALID_INPUT', 'Pick how accounts are chosen from the list.');
    // A form without the field (an older page still open) keeps the dealership's mode as it is.
    const approvalMode = form.has('approval_mode') ? formText(form, 'approval_mode') : undefined;
    if (approvalMode !== undefined && !Object.hasOwn(APPROVAL_MODE_WORDS, approvalMode)) {
      throw new HttpError(400, 'INVALID_INPUT', 'Pick how new vehicles are handled from the list.');
    }
    const picked = (name: string, words: Readonly<Record<string, string>>, label: string): string | undefined => {
      if (!form.has(name)) return undefined;
      const value = formText(form, name);
      if (!Object.hasOwn(words, value)) throw new HttpError(400, 'INVALID_INPUT', `Pick ${label} from the list.`);
      return value;
    };
    const vehicleCondition = picked('vehicle_condition', VEHICLE_CONDITION_WORDS, 'which cars to post');
    const vehicleOrder = picked('vehicle_order', VEHICLE_ORDER_WORDS, 'the posting order');
    const defaultBackground = picked('default_background', DEFAULT_BACKGROUND_WORDS, 'the cover background');
    const sharedPhotos = picked('shared_photos', SHARED_PHOTOS_WORDS, 'what to do with ad pictures');
    const pinned = strategy === 'PINNED' ? formText(form, 'pinned_account_id') || null : null;
    if (strategy === 'PINNED' && pinned === null) throw new HttpError(400, 'INVALID_INPUT', 'Pick the account to pin, or choose another way to pick accounts.');
    // setListingPolicy re-checks the tenant, refuses an account of another dealership (404) and audits the change.
    await setListingPolicy(cloud, s.staff, String(dealership['dealership_id']), {
      assignmentStrategy: strategy,
      pinnedAccountId: pinned,
      listingsPerVehicle,
      maxOpenListingsPerAccount: maxOpen,
      dailyCreateCapPerAccount: dailyCap,
      rampInitialDailyCap: rampInitial,
      rampStep,
      rampStepDays,
      ...(approvalMode !== undefined ? { approvalMode } : {}),
      ...(vehicleCondition !== undefined ? { vehicleCondition } : {}),
      ...(vehicleOrder !== undefined ? { vehicleOrder } : {}),
      ...(defaultBackground !== undefined ? { defaultBackground } : {}),
      ...(sharedPhotos !== undefined ? { leaveOutSharedPhotos: sharedPhotos === 'LEAVE_OUT' } : {}),
    });
    redirect(ctx.res, adminPath('policies', String(dealership['dealership_id'])));
  });
}
