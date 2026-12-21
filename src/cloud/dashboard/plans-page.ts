import type { ServerResponse } from 'node:http';
import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { approveAllPlans, approvePlan, PlanApprovalRefused, planDealershipNow, rejectPlan } from '../services/listing-planner/index.js';
import { notFound } from '../services/util.js';
import { listingTitle, NEW_WITHOUT_MILEAGE_HOLD } from '../services/vehicles.js';
import type { DashboardKit, DashboardSession } from './kit.js';
import { adminPath, badge, codeText, esc, fmtTime, link, postButton, showPage, table, type Tone } from './layout.js';
import { listPlans, MAX_PLAN_ROWS, type PlanFilter } from './listing-queries.js';
import {
  APPROVAL_MODE_WORDS,
  HOLD_REASON_WORDS,
  PLAN_INTENT_WORDS,
  PLAN_INTENTS,
  PLAN_REFUSAL_WORDS,
  PLAN_STATE_WORDS,
  PLAN_STATES,
} from './listing-words.js';
import { listDealerships, tenantScope } from './queries.js';
import { JOB_STATE_WORDS, wordFor } from './words.js';

/*
 * Listing plans of the operator dashboard (tasks dsh-2-listing-exception-pages and lst-2-plan-approval): what the
 * listing planner wants to do with each vehicle (publish, update, take down), whether that is waiting, sent to the box
 * or done, and why a plan is held. The planner changes plans by itself. Staff may approve or reject a new vehicle's
 * plan that waits for approval, approve all of a dealership's, or run the planner for a dealership now. Each of those
 * is a POST with the CSRF field, goes through the listing-planner services (tenant check, every planner guard, audit)
 * and is open to every staff member of the tenant. Testmarket only.
 */

const STATE_TONE: Readonly<Record<string, Tone>> = {
  PROPOSED: 'warn',
  HELD: 'warn',
  QUEUED: 'plain',
  DONE: 'good',
  CANCELLED: 'plain',
  FAILED: 'bad',
  SUPERSEDED: 'plain',
};

export function planStateBadge(state: unknown): string {
  return badge(wordFor(PLAN_STATE_WORDS, state), STATE_TONE[String(state)] ?? 'plain');
}

/**
 * Every hold reason of a plan in plain words, the code in small print. With the plan's vehicle (its mileage and
 * condition), a new vehicle the website lists without a mileage says what staff can do about it.
 */
export function holdReasonsText(reasons: unknown, vehicle?: Row): string {
  const words =
    vehicle && vehicle['condition'] === 'NEW' && (vehicle['mileage'] === null || vehicle['mileage'] === undefined)
      ? { ...HOLD_REASON_WORDS, MILEAGE_MISSING: NEW_WITHOUT_MILEAGE_HOLD }
      : HOLD_REASON_WORDS;
  return Array.isArray(reasons) && reasons.length > 0 ? reasons.map((r) => codeText(words, r)).join('<br>') : '';
}

/** The newest job of the plan's business operation, with its state. */
export function planJobText(plan: Row): string {
  if (!plan['job_id']) return '—';
  return `${link(adminPath('jobs', String(plan['job_id'])), wordFor(JOB_STATE_WORDS, plan['job_state']))}<br><small>${esc(plan['job_id'])}</small>`;
}

export function planVehicleText(plan: Row): string {
  return `${link(adminPath('vehicles', String(plan['vehicle_id'])), listingTitle(plan))}<br><small>${esc(plan['stock_number'] ?? '')} ${esc(plan['vin'] ?? '')}</small>`;
}

/** Approve and reject buttons for a new vehicle's plan that waits for approval; nothing for any other plan. */
function planActions(plan: Row, csrf: string): string {
  if (plan['state'] !== 'PROPOSED' || plan['intent'] !== 'CREATE') return '';
  const id = String(plan['plan_id']);
  return `${postButton(adminPath('plans', id, 'approve'), 'Approve', csrf)} ${postButton(adminPath('plans', id, 'reject'), 'Reject', csrf)}`;
}

/** The plans table: also used by the listing detail page. With the CSRF value it adds approve and reject buttons. */
export function plansTable(plans: Row[], empty: string, csrf?: string): string {
  const rows = plans.map((p) => [
    planVehicleText(p),
    esc(p['dealership_name']),
    esc(wordFor(PLAN_INTENT_WORDS, p['intent'])),
    planStateBadge(p['state']),
    esc(p['account_name'] ?? '—'),
    holdReasonsText(p['hold_reasons'], p),
    planJobText(p),
    fmtTime(p['updated_at']),
    ...(csrf === undefined ? [] : [planActions(p, csrf)]),
  ]);
  const headers = ['Vehicle', 'Dealership', 'What', 'State', 'Account', 'Why it waits', 'Job', 'Last change'];
  return table(csrf === undefined ? headers : [...headers, 'Approval'], rows, empty);
}

function pick(name: string, label: string, current: string | undefined, options: [string, string][]): string {
  const opts = [['', 'All'] as [string, string], ...options]
    .map(([value, text]) => `<option value="${esc(value)}"${value === (current ?? '') ? ' selected' : ''}>${esc(text)}</option>`)
    .join('');
  return `<label>${esc(label)} <select name="${esc(name)}">${opts}</select></label>`;
}

/** A filter value from the address: empty means "all"; anything not on the list is refused in plain words. */
function choice(value: string | null, allowed: readonly string[], label: string): string | undefined {
  if (value === null || value === '') return undefined;
  if (!allowed.includes(value)) throw new HttpError(400, 'INVALID_INPUT', `Pick a ${label} from the list.`);
  return value;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const plansOf = (dealershipId: string) => `/admin/plans?dealership=${encodeURIComponent(dealershipId)}`;

/** Each dealership's approval mode, how many plans wait for approval, and its "Plan now" and "Approve all" buttons. */
async function dealershipActions(cloud: Cloud, s: DashboardSession, dealerships: Row[]): Promise<string> {
  const scope = tenantScope(s.staff);
  const modes = new Map(
    (await cloud.db.query('SELECT dealership_id, approval_mode FROM listing_policies WHERE ($1::text IS NULL OR tenant_id = $1)', [scope])).map((r) => [
      r['dealership_id'],
      r['approval_mode'],
    ]),
  );
  const waiting = new Map(
    (
      await cloud.db.query(
        "SELECT dealership_id, count(*)::int AS n FROM listing_plans WHERE state = 'PROPOSED' AND intent = 'CREATE' AND ($1::text IS NULL OR tenant_id = $1) GROUP BY dealership_id",
        [scope],
      )
    ).map((r) => [r['dealership_id'], r['n'] as number]),
  );
  const rows = dealerships.map((d) => {
    const id = String(d['dealership_id']);
    const n = waiting.get(id) ?? 0;
    const buttons = [postButton(adminPath('plans', 'dealership', id, 'plan-now'), 'Plan now', s.csrf)];
    if (n > 0) buttons.push(postButton(adminPath('plans', 'dealership', id, 'approve-all'), `Approve all (${n})`, s.csrf));
    return [esc(d['name']), esc(wordFor(APPROVAL_MODE_WORDS, modes.get(id) ?? 'AUTO')), esc(n), buttons.join(' ')];
  });
  return `<h2>Dealerships</h2>${table(['Dealership', 'New vehicles', 'Waiting for approval', 'Actions'], rows, 'No dealerships yet.')}`;
}

/** A refused approval or rejection in plain words, the codes in small print. */
function showRefusal(res: ServerResponse, s: DashboardSession, reasons: string[], back: string): void {
  const items = reasons.map((r) => `<li>${codeText(PLAN_REFUSAL_WORDS, r)}</li>`).join('');
  showPage(
    res,
    s,
    'Not approved',
    `<div class="problem"><p>Nothing was changed and nothing was sent.</p><ul>${items}</ul></div><p>${link(back, 'Back to plans')}</p>`,
    409,
  );
}

/** Read after the service has checked the tenant of the plan. */
async function dealershipOfPlan(cloud: Cloud, planId: string): Promise<string> {
  return String((await cloud.db.one('SELECT dealership_id FROM listing_plans WHERE plan_id = $1', [planId]))?.['dealership_id'] ?? '');
}

export function registerPlanPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/plans', async (ctx, s) => {
    const q = ctx.url.searchParams;
    const dealerships = await listDealerships(cloud, s.staff);
    const filter: PlanFilter = {
      state: choice(q.get('state'), PLAN_STATES, 'state'),
      intent: choice(q.get('intent'), PLAN_INTENTS, 'kind of plan'),
    };
    const dealership = q.get('dealership');
    if (dealership) {
      // Only a dealership the signed-in staff member may see; any other answers "not found".
      if (!dealerships.some((d) => d['dealership_id'] === dealership)) throw notFound('NO_SUCH_DEALERSHIP');
      filter.dealershipId = dealership;
    }
    const plans = await listPlans(cloud, s.staff, filter);
    const form = `<form method="get" action="/admin/plans">
${pick('state', 'State', filter.state, PLAN_STATES.map((v) => [v, PLAN_STATE_WORDS[v]!]))}
${pick('intent', 'What', filter.intent, PLAN_INTENTS.map((v) => [v, PLAN_INTENT_WORDS[v]!]))}
${pick('dealership', 'Dealership', filter.dealershipId, dealerships.map((d) => [String(d['dealership_id']), String(d['name'])]))}
<button type="submit">Show</button></form>`;
    const visible = filter.dealershipId ? dealerships.filter((d) => d['dealership_id'] === filter.dealershipId) : dealerships;
    const actions = await dealershipActions(cloud, s, visible);
    const more = plans.length >= MAX_PLAN_ROWS ? `<p><small>Only the ${MAX_PLAN_ROWS} most recently changed plans are shown. Use the filters to narrow it down.</small></p>` : '';
    showPage(
      ctx.res,
      s,
      'Listing plans',
      `<p>What the listing planner wants to do with each vehicle on testmarket, and why a plan waits. The planner runs by itself; fix the reason shown and it tries again. A dealership set to approve new vehicles first waits for you to approve each one here.</p>
${actions}
<h2>Plans</h2>
${form}${plansTable(plans, 'No plans match.', s.csrf)}${more}`,
    );
  });

  kit.action('/admin/plans/:planId/approve', async (ctx, s) => {
    const planId = ctx.params['planId']!;
    try {
      await approvePlan(cloud, s.staff, planId);
    } catch (err) {
      if (!(err instanceof PlanApprovalRefused)) throw err;
      return showRefusal(ctx.res, s, err.reasons, plansOf(await dealershipOfPlan(cloud, planId)));
    }
    redirect(ctx.res, plansOf(await dealershipOfPlan(cloud, planId)));
  });

  kit.action('/admin/plans/:planId/reject', async (ctx, s) => {
    const planId = ctx.params['planId']!;
    try {
      await rejectPlan(cloud, s.staff, planId);
    } catch (err) {
      if (!(err instanceof HttpError && err.code === 'PLAN_NOT_PROPOSED')) throw err;
      return showRefusal(ctx.res, s, ['NOT_PROPOSED'], plansOf(await dealershipOfPlan(cloud, planId)));
    }
    redirect(ctx.res, plansOf(await dealershipOfPlan(cloud, planId)));
  });

  kit.action('/admin/plans/dealership/:dealershipId/approve-all', async (ctx, s) => {
    const dealershipId = ctx.params['dealershipId']!;
    const result = await approveAllPlans(cloud, s.staff, dealershipId);
    const refused = result.refused.map((r) => [esc(r.planId), r.reasons.map((code) => codeText(PLAN_REFUSAL_WORDS, code)).join('<br>')]);
    const notApproved =
      result.refused.length > 0
        ? `<p>${esc(plural(result.refused.length, 'plan was', 'plans were'))} not approved and still wait:</p>${table(['Plan', 'Why'], refused, '')}`
        : '';
    showPage(
      ctx.res,
      s,
      'Plans approved',
      `<p>${esc(plural(result.approved.length, 'plan', 'plans'))} sent to the box.</p>
${notApproved}
<p>${link(plansOf(dealershipId), 'Back to plans')}</p>`,
    );
  });

  kit.action('/admin/plans/dealership/:dealershipId/plan-now', async (ctx, s) => {
    const dealershipId = ctx.params['dealershipId']!;
    const run = await planDealershipNow(cloud, s.staff, dealershipId);
    showPage(
      ctx.res,
      s,
      'Planner run',
      `<p>The planner looked at every vehicle of this dealership once.</p>
<ul><li>${esc(plural(run.queued.length, 'plan', 'plans'))} sent to the box.</li>
<li>${esc(plural(run.proposed.length, 'plan waits', 'plans wait'))} for approval.</li>
<li>${esc(plural(run.held.length, 'plan is', 'plans are'))} held.</li></ul>
<p>${link(plansOf(dealershipId), 'Back to plans')}</p>`,
    );
  });
}
