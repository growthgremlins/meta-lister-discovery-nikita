import { HttpError, redirect } from '../../shared/http.js';
import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { getControls, pauseDealership, pausePlatform, resumeDealership, resumePlatform, type ControlView } from '../services/controls.js';
import { addDealershipOrigin, listDealershipOrigins, removeDealershipOrigin } from '../services/dealership-origins.js';
import { createDealershipChecked, createTenantChecked, listDealerships, listTenants } from '../services/onboarding.js';
import { renameDealership, setDealershipHidden } from '../services/tenancy.js';
import { formText, type DashboardKit, type DashboardSession } from './kit.js';
import { adminPath, badge, csrfField, esc, fmtTime, isAdmin, link, showPage, showProblem, table } from './layout.js';
import { ADMIN_ONLY } from './listing-words.js';
import { getDealershipForStaff } from './queries.js';

/** The end of a dealership id, enough to tell two rows apart next to their names. */
export const shortId = (id: unknown): string => String(id ?? '').slice(-6);

/** The names of a dealership's active boxes from a listDealershipsWithBoxes row (read defensively: it is a JSON column). */
export function boxNamesOf(dealership: Row): string[] {
  let raw: unknown = dealership['box_names'];
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = [];
    }
  }
  return Array.isArray(raw) ? raw.map((name) => String(name)) : [];
}

/**
 * What a dealership picker shows for one dealership: its name, the end of its id and the names of its boxes, so two
 * similarly named dealerships cannot be confused. Plain text; the caller escapes it.
 */
export function dealershipPickerLabel(dealership: Row): string {
  const boxes = boxNamesOf(dealership);
  const box = boxes.length === 0 ? 'no box' : `${boxes.length === 1 ? 'box' : 'boxes'}: ${boxes.join(', ')}`;
  return `${String(dealership['name'])} (id …${shortId(dealership['dealership_id'])} · ${box})`;
}

/** The options of a dealership picker (rows of listDealershipsWithBoxes), with one preselected when given. */
export function dealershipOptions(dealerships: Row[], selectedId = ''): string {
  return dealerships
    .map((d) => `<option value="${esc(d['dealership_id'])}"${d['dealership_id'] === selectedId ? ' selected' : ''}>${esc(dealershipPickerLabel(d))}</option>`)
    .join('');
}

/** Where the list of website addresses of one dealership is edited. */
export const originsPath = (dealershipId: string, ...rest: string[]): string => adminPath('dealerships', dealershipId, 'origins', ...rest);

const ORIGINS_EXPLAINED =
  "When the box posts a vehicle, it opens that vehicle's page on the dealership's website. It opens pages only on the addresses listed here. " +
  'An address is https:// and the site name, with nothing after it, for example https://www.example-motors.com. ' +
  'With no address listed, the box opens no vehicle page for this dealership.';

const ORIGIN_FORMAT_HELP =
  'Write the address as https:// and the site name, with nothing after it, for example https://www.example-motors.com. A page address (with a path or a question mark) is not accepted.';

/** Where a pause or resume form may send the browser back to: dashboard pages it knows, never an address from the form. */
const BACK_PAGES = new Set(['/admin/dealerships', '/admin/devices']);
const backTo = (value: string): string => (BACK_PAGES.has(value) ? value : '/admin/dealerships');

const DEFAULT_TIME_ZONE = 'America/Chicago';

/** One pause or resume form with a required reason. `back` is the page to return to (checked again on the server). */
function controlForm(action: string, label: string, csrf: string, back: string): string {
  return `<form method="post" action="${esc(action)}">${csrfField(csrf)}<input type="hidden" name="back" value="${esc(back)}">
<label>Reason <input name="reason" maxlength="500" required></label>
<button type="submit">${esc(label)}</button></form>`;
}

function pausedText(control: ControlView): string {
  return `${badge('Paused', 'bad')}<br><small>since ${fmtTime(control.paused_at)}</small><br>${esc(control.reason)}`;
}

/**
 * The work controls (ops-3) for the dealerships the caller may see: the state of each, and pause/resume forms for an
 * admin (the platform pause for a platform admin only). An operator sees the state without forms.
 */
export async function workControlsSection(cloud: Cloud, s: DashboardSession, back: string): Promise<string> {
  const controls = await getControls(cloud, s.staff);
  const dealerships = await listDealerships(cloud, s.staff);
  const pauseOf = new Map(controls.dealerships.map((c) => [c.dealership_id, c]));
  const admin = isAdmin(s.staff);
  const rows = dealerships.map((d) => {
    const id = String(d['dealership_id']);
    const control = pauseOf.get(id);
    const state = control ? pausedText(control) : badge('Running', 'good');
    const form = !admin
      ? '<small>An admin can pause or resume this dealership.</small>'
      : control
        ? controlForm(adminPath('dealerships', id, 'resume'), 'Resume work', s.csrf, back)
        : controlForm(adminPath('dealerships', id, 'pause'), 'Pause work', s.csrf, back);
    return [`${esc(d['name'])}<br><small>${esc(id)}</small>`, state, form];
  });
  let platform = '';
  if (s.staff.role === 'platform_admin') {
    const p = controls.platform;
    platform = `<h3>Whole platform</h3><p>${p ? pausedText(p) : badge('Running', 'good')}</p>
${p ? controlForm('/admin/controls/platform/resume', 'Resume the whole platform', s.csrf, back) : controlForm('/admin/controls/platform/pause', 'Pause the whole platform', s.csrf, back)}`;
  } else if (controls.platform) {
    platform = `<p class="callout">The Dreidas team has paused work on the whole platform: ${esc(controls.platform.reason)}</p>`;
  }
  return `<h2>Pause and resume work</h2>
<p>A pause stops new listing and message work from being handed to the boxes; a job a box already started finishes or is settled as usual. ${esc(controls.ghl_runner)}</p>
${platform}${table(['Dealership', 'Work', 'Change'], rows, 'No dealerships yet.')}`;
}

function tenantForm(csrf: string): string {
  return `<h2>Add a dealership group (tenant)</h2><form method="post" action="/admin/tenants/add">${csrfField(csrf)}
<label>Name <input name="name" maxlength="120" required></label>
<button type="submit">Add group</button></form>`;
}

function dealershipForm(tenants: Row[], csrf: string): string {
  if (tenants.length === 0) return '';
  const options = tenants.map((t) => `<option value="${esc(t['tenant_id'])}">${esc(t['name'])}</option>`).join('');
  return `<h2>Add a dealership</h2><form method="post" action="/admin/dealerships/add">${csrfField(csrf)}
<label>Dealership group <select name="tenant_id">${options}</select></label>
<label>Name <input name="name" maxlength="120" required></label>
<label>Time zone <input name="timezone" maxlength="64" value="${esc(DEFAULT_TIME_ZONE)}"></label>
<button type="submit">Add dealership</button></form>`;
}

export function registerDealershipPages(kit: DashboardKit, cloud: Cloud): void {
  kit.page('/admin/dealerships', async (ctx, s) => {
    const platformAdmin = s.staff.role === 'platform_admin';
    const tenants = await listTenants(cloud, s.staff);
    const dealerships = await listDealerships(cloud, s.staff);
    const tenantTable = platformAdmin
      ? `<h2>Dealership groups (tenants)</h2>${table(
          ['Group', 'Dealerships', 'Added'],
          tenants.map((t) => [`${esc(t['name'])}<br><small>${esc(t['tenant_id'])}</small>`, esc(t['dealership_count']), fmtTime(t['created_at'])]),
          'No dealership groups yet.',
        )}`
      : '';
    const admin = isAdmin(s.staff);
    const manage = (d: Row): string => {
      if (!admin) return '';
      const id = String(d['dealership_id']);
      const hidden = Boolean(d['hidden_at']);
      return `<form method="post" action="${esc(adminPath('dealerships', id, 'rename'))}" data-rename="${esc(id)}">${csrfField(s.csrf)}<input name="name" maxlength="120" required value="${esc(d['name'])}" aria-label="Dealership name"> <button type="submit">Rename</button></form>
<form method="post" action="${esc(adminPath('dealerships', id, hidden ? 'show' : 'hide'))}" data-hide="${esc(id)}">${csrfField(s.csrf)}<button type="submit">${hidden ? 'Show in lists' : 'Hide from lists'}</button></form>`;
    };
    const row = (d: Row) => [
      `${esc(d['name'])}<br><small>${esc(d['dealership_id'])}</small>`,
      esc(d['tenant_name'] ?? d['tenant_id']),
      esc(d['timezone'] ?? '—'),
      `${link(adminPath('dealerships', String(d['dealership_id']), 'setup'), 'Set up')}<br>${link(originsPath(String(d['dealership_id'])), 'Website addresses')}`,
      ...(admin ? [manage(d)] : []),
    ];
    const heads = ['Dealership', 'Group', 'Time zone', 'Setup', ...(admin ? ['Name and lists'] : [])];
    const dealershipRows = dealerships.filter((d) => !d['hidden_at']).map(row);
    const hiddenRows = dealerships.filter((d) => d['hidden_at']).map(row);
    const hiddenSection = hiddenRows.length
      ? `<details data-section="hidden-dealerships"><summary>Hidden dealerships (${hiddenRows.length})</summary><p>Hidden from the Overview and this list only. Their boxes, accounts and jobs keep working.</p>${table(heads, hiddenRows, '')}</details>`
      : '';
    showPage(
      ctx.res,
      s,
      'Dealerships',
      `${tenantTable}<h2>Dealerships</h2>${table(heads, dealershipRows, 'No dealerships yet.')}${hiddenSection}
${await workControlsSection(cloud, s, '/admin/dealerships')}
${platformAdmin ? tenantForm(s.csrf) : ''}${isAdmin(s.staff) ? dealershipForm(tenants, s.csrf) : ''}
<p>Open "Set up" on a dealership for its setup checklist, from the box to Start warm-up (docs/ops/OPERATOR_GUIDE.md). The steps to set up a new dealership are in docs/ops/DEALERSHIP_ONBOARDING.md. Everything runs on testmarket only.</p>`,
    );
  });

  kit.action('/admin/tenants/add', async (ctx, s, form) => {
    await createTenantChecked(cloud, s.staff, formText(form, 'name'));
    redirect(ctx.res, '/admin/dealerships');
  });

  kit.action('/admin/dealerships/add', async (ctx, s, form) => {
    const timezone = formText(form, 'timezone');
    let dealership: Row;
    try {
      dealership = await createDealershipChecked(cloud, s.staff, {
        tenantId: formText(form, 'tenant_id'),
        name: formText(form, 'name'),
        ...(timezone ? { timezone } : {}),
      });
    } catch (err) {
      // A name the group already uses: the service's sentence names the existing dealership, so it is shown as it is.
      if (err instanceof HttpError && err.code === 'DEALERSHIP_NAME_TAKEN') return showProblem(ctx.res, s, 409, err.message);
      throw err;
    }
    // D47: a new dealership goes straight to its setup checklist.
    redirect(ctx.res, adminPath('dealerships', String(dealership['dealership_id']), 'setup'));
  });

  // The website addresses this dealership's box may open (dealership_origins). Everyone of the tenant may read the
  // list; adding and removing are for admins and go through services/dealership-origins.ts, which audits both.
  kit.page('/admin/dealerships/:dealershipId/origins', async (ctx, s) => {
    const dealership = await getDealershipForStaff(cloud, s.staff, ctx.params['dealershipId']!);
    const id = String(dealership['dealership_id']);
    const admin = isAdmin(s.staff);
    const origins = await listDealershipOrigins(cloud.db, String(dealership['tenant_id']), id);
    const rows = origins.map((o) => [
      `<span data-origin="${esc(o.origin)}">${esc(o.origin)}</span>`,
      esc(o.note ?? '—'),
      fmtTime(o.added_at),
      ...(admin
        ? [`<form method="post" action="${esc(originsPath(id, 'remove'))}" class="inline">${csrfField(s.csrf)}<input type="hidden" name="origin" value="${esc(o.origin)}"><button type="submit">Remove</button></form>`]
        : []),
    ]);
    const form = admin
      ? `<h2>Add an address</h2><form method="post" action="${esc(originsPath(id))}">${csrfField(s.csrf)}
<label>Website address <input name="origin" maxlength="300" inputmode="url" placeholder="https://www.example-motors.com" required></label>
<label>Note (optional; for example who asked for it) <input name="note" maxlength="300"></label>
<button type="submit">Add address</button></form>`
      : '<p><small>Only an admin can add or remove an address.</small></p>';
    showPage(
      ctx.res,
      s,
      `Website addresses: ${String(dealership['name'])}`,
      `<h2>Website addresses this dealership's box may open</h2><p>${esc(ORIGINS_EXPLAINED)}</p>
${table(['Address', 'Note', 'Added', ...(admin ? [''] : [])], rows, 'No address is listed yet.')}${form}
<p><small>The box learns a change with its next check-in. Dealership ${esc(id)}.</small></p>
<p>${link(adminPath('dealerships', id, 'setup'), 'Back to the setup checklist')} · ${link('/admin/dealerships', 'All dealerships')}</p>`,
    );
  });

  kit.action('/admin/dealerships/:dealershipId/origins', async (ctx, s, form) => {
    const dealership = await getDealershipForStaff(cloud, s.staff, ctx.params['dealershipId']!);
    if (!isAdmin(s.staff)) return showProblem(ctx.res, s, 403, ADMIN_ONLY);
    const id = String(dealership['dealership_id']);
    try {
      await addDealershipOrigin(cloud.db, { tenantId: String(dealership['tenant_id']), userId: s.staff.userId }, id, formText(form, 'origin'), formText(form, 'note'));
    } catch (err) {
      if (err instanceof HttpError && err.code === 'INVALID_ORIGIN') return showProblem(ctx.res, s, 400, ORIGIN_FORMAT_HELP);
      throw err;
    }
    redirect(ctx.res, originsPath(id));
  });

  kit.action('/admin/dealerships/:dealershipId/origins/remove', async (ctx, s, form) => {
    const dealership = await getDealershipForStaff(cloud, s.staff, ctx.params['dealershipId']!);
    if (!isAdmin(s.staff)) return showProblem(ctx.res, s, 403, ADMIN_ONLY);
    const id = String(dealership['dealership_id']);
    await removeDealershipOrigin(cloud.db, String(dealership['tenant_id']), id, formText(form, 'origin'), { userId: s.staff.userId });
    redirect(ctx.res, originsPath(id));
  });

  kit.action('/admin/dealerships/:dealershipId/rename', async (ctx, s, form) => {
    try {
      await renameDealership(cloud, s.staff, ctx.params['dealershipId']!, formText(form, 'name'));
    } catch (err) {
      if (err instanceof HttpError && (err.code === 'DEALERSHIP_NAME_TAKEN' || err.code === 'INVALID_INPUT')) return showProblem(ctx.res, s, err.status, err.message);
      throw err;
    }
    redirect(ctx.res, '/admin/dealerships');
  });

  kit.action('/admin/dealerships/:dealershipId/hide', async (ctx, s) => {
    await setDealershipHidden(cloud, s.staff, ctx.params['dealershipId']!, true);
    redirect(ctx.res, '/admin/dealerships');
  });

  kit.action('/admin/dealerships/:dealershipId/show', async (ctx, s) => {
    await setDealershipHidden(cloud, s.staff, ctx.params['dealershipId']!, false);
    redirect(ctx.res, '/admin/dealerships');
  });

  kit.action('/admin/dealerships/:dealershipId/pause', async (ctx, s, form) => {
    await pauseDealership(cloud, s.staff, ctx.params['dealershipId']!, formText(form, 'reason'));
    redirect(ctx.res, backTo(formText(form, 'back')));
  });

  kit.action('/admin/dealerships/:dealershipId/resume', async (ctx, s, form) => {
    await resumeDealership(cloud, s.staff, ctx.params['dealershipId']!, formText(form, 'reason'));
    redirect(ctx.res, backTo(formText(form, 'back')));
  });

  kit.action('/admin/controls/platform/pause', async (ctx, s, form) => {
    await pausePlatform(cloud, s.staff, formText(form, 'reason'));
    redirect(ctx.res, backTo(formText(form, 'back')));
  });

  kit.action('/admin/controls/platform/resume', async (ctx, s, form) => {
    await resumePlatform(cloud, s.staff, formText(form, 'reason'));
    redirect(ctx.res, backTo(formText(form, 'back')));
  });
}
