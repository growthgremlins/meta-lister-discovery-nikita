import type { ServerResponse } from 'node:http';
import { HttpError, sendHtml } from '../../shared/http.js';
import type { StaffPrincipal } from '../context.js';
import { ERROR_TITLES, ERROR_WORDS, lookupWord, ROLE_WORDS, TESTMARKET_LINE, wordFor } from './words.js';

export type Tone = 'good' | 'warn' | 'bad' | 'plain';

export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** No scripts at all; styles only inline on our pages; images only from this site; forms post back here only. */
export const DASHBOARD_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export function sendPage(res: ServerResponse, status: number, html: string): void {
  res.setHeader('content-security-policy', DASHBOARD_CSP);
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'same-origin');
  sendHtml(res, status, html);
}

export function showPage(
  res: ServerResponse,
  who: { staff: StaffPrincipal; csrf: string; path?: string; platformStatus?: string; replyCount?: number },
  title: string,
  body: string,
  status = 200,
): void {
  sendPage(res, status, renderPage({ title, staff: who.staff, csrf: who.csrf, body, path: who.path, platformStatus: who.platformStatus, replyCount: who.replyCount }));
}

/** A refusal in plain words with its status (for refusals whose code has no entry in ERROR_WORDS). */
export function showProblem(
  res: ServerResponse,
  who: { staff: StaffPrincipal; csrf: string; path?: string; platformStatus?: string; replyCount?: number },
  status: number,
  text: string,
): void {
  showPage(res, who, ERROR_TITLES[status] ?? 'That did not work', `<p class="problem">${esc(text)}</p><p>${backLink(who.path)}</p>`, status);
}

/** Back to the section of the page the person came from (its menu entry), or to Overview (dsh-4). */
export function backLink(path: string | undefined): string {
  const href = path ? activeNavHref(path) : '';
  const entry = ALL_NAV.find((e) => e.href === href);
  return entry ? `<a href="${esc(entry.href)}">Back to ${esc(entry.label)}</a>` : `<a href="${HOME_PATH}">Back to Overview</a>`;
}

/** Admins of a tenant and Dreidas admins; not operators. */
export function isAdmin(staff: StaffPrincipal): boolean {
  return staff.role === 'platform_admin' || staff.role === 'tenant_admin';
}

/** Where /admin and sign-in lead (dsh-3). */
export const HOME_PATH = '/admin/overview';

const ACCENT = '#7851A9';

// The design system (dsh-redesign-shell). Inline styles only and no script: the Browsers pages send their own strict
// policy and must work in this shell too. Three status colours everywhere: good (working), warn (needs a person), bad
// (stopped); grey is off. The narrow-screen menu is a checkbox and its label (no script).
// [hidden] wins over every display rule below (button, input, .row...): pages show and hide parts with the attribute.
const STYLE = `*{box-sizing:border-box}[hidden]{display:none!important}
:root{--ink:#1c1a27;--soft:#6b6780;--line:#e7e4ee;--bg:#f7f6fa;--card:#fff;--accent:${ACCENT};--accent-d:#5d3d88;--accent-l:#f1ebf8;--good:#1f9d57;--good-l:#e3f6ea;--good-d:#12693a;--warn:#c98a00;--warn-l:#fff4d6;--warn-d:#7a5400;--bad:#c93a2e;--bad-l:#fde6e3;--bad-d:#8f241b;--off:#a5a1b3}
body{font:16px/1.5 "Segoe UI",system-ui,-apple-system,Roboto,sans-serif;margin:0;background:var(--bg);color:var(--ink)}
a{color:var(--accent)}a:hover{color:var(--accent-d)}
.top{display:none;background:#fff;border-bottom:1px solid var(--line);padding:10px 16px;gap:12px;align-items:center}
.brand{font-weight:700;font-size:20px;color:var(--accent);letter-spacing:-.01em}.brand strong{font-weight:700}
.navtoggle{position:absolute;opacity:0;width:1px;height:1px;pointer-events:none}
.menu{border:1px solid #d6c9ea;border-radius:8px;padding:6px 14px;cursor:pointer;color:var(--accent);font-weight:600;margin:0}
.navtoggle:focus-visible+.top .menu{outline:2px solid var(--accent);outline-offset:2px}
.wrap{display:flex;align-items:flex-start;min-height:100vh}
.side{flex:0 0 236px;background:#fff;border-right:1px solid var(--line);padding:22px 14px 16px;position:sticky;top:0;height:100vh;overflow-y:auto;display:flex;flex-direction:column}
.side .brand{display:block;padding:0 10px 20px}
.side ul{list-style:none;margin:0;padding:0}
.side li a{display:flex;align-items:center;gap:12px;padding:10px 12px;border-radius:9px;color:#3a3749;text-decoration:none;font-weight:500;margin-bottom:2px}
.side li a:hover{background:var(--accent-l);color:#3a3749}.side li a[aria-current=page]{background:var(--accent);color:#fff}
.side li a svg{width:20px;height:20px;flex:0 0 20px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.side details.adv{margin-top:14px;border-top:1px solid var(--line);padding-top:10px}
.side details.adv summary{cursor:pointer;color:var(--soft);font-size:14px;padding:8px 12px;border-radius:9px}
.side details.adv summary:hover{background:var(--accent-l)}
.side details.adv li a{font-size:14px;font-weight:400;padding:6px 12px 6px 22px}
.side .grow{flex:1;min-height:16px}
.side .who{border-top:1px solid var(--line);padding:12px 12px 0;font-size:14px;color:var(--soft)}
.side .who button{margin:8px 0 0;padding:5px 12px;font-size:14px;display:block}
main{flex:1;min-width:0;padding:30px 40px 40px;max-width:1080px}
body>main{margin:0 auto;max-width:520px;padding-top:4vh}.pub{text-align:center;padding:8vh 16px 0}
h1{font-size:30px;line-height:1.2;margin:0 0 22px;letter-spacing:-.02em}h2{font-size:19px;margin:28px 0 10px;letter-spacing:-.01em}h3{font-size:16px;margin:20px 0 8px}
.note{margin:28px 0 0;padding:14px 0 0;border-top:1px solid var(--line);color:var(--soft);font-size:13px}
.problem{background:var(--bad-l);color:var(--bad-d);padding:12px 16px;border-radius:10px}
.callout{background:var(--accent-l);color:#43305f;padding:12px 16px;border-radius:10px}.callout p{margin:.3em 0}
.scroll{overflow-x:auto;background:#fff;border:1px solid var(--line);border-radius:12px;margin:10px 0}
table{border-collapse:collapse;width:100%;background:#fff}th,td{padding:11px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
tr:last-child>td,tr:last-child>th{border-bottom:0}
thead th{font-size:12px;letter-spacing:.07em;text-transform:uppercase;color:var(--soft);font-weight:600;background:#fbfafd}
table.facts th{width:32%;font-weight:600}
td input,td select,td textarea{display:inline-block;width:auto;max-width:240px;margin:0;padding:6px 9px}td label{margin:4px 0}td form{margin:0 0 6px}td button{padding:6px 12px}
.navcount{display:inline-block;min-width:1.4em;margin-left:auto;padding:1px 8px;border-radius:10px;background:var(--bad);color:#fff;font-size:12px;font-weight:600;text-align:center}
a[aria-current=page] .navcount{background:#fff;color:var(--accent)}
.badge{display:inline-block;padding:2px 11px;border-radius:12px;background:#eeecf3;color:#4d495e;white-space:nowrap;font-size:14px;font-weight:600}
.badge.good{background:var(--good-l);color:var(--good-d)}.badge.warn{background:var(--warn-l);color:var(--warn-d)}.badge.bad{background:var(--bad-l);color:var(--bad-d)}
form.inline{display:inline}label{display:block;margin:12px 0;font-weight:500}
input,select,textarea{display:block;width:100%;max-width:520px;padding:9px 11px;font:inherit;border:1px solid #cfc9dc;border-radius:8px;background:#fff;margin-top:4px}
input:focus,select:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
input[type=checkbox],input[type=radio]{display:inline;width:auto;margin:0 6px 0 0}
button,a.btn{display:inline-block;font:inherit;font-weight:600;padding:8px 16px;margin:2px 0;cursor:pointer;border-radius:9px;border:1.5px solid #d6c9ea;background:#fff;color:var(--accent);text-decoration:none;white-space:nowrap}
button:hover,a.btn:hover{background:var(--accent-l);color:var(--accent-d)}
button.primary,a.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}button.primary:hover,a.btn.primary:hover{background:var(--accent-d);border-color:var(--accent-d);color:#fff}
button.big,a.btn.big{padding:12px 24px;font-size:17px}
button:disabled{opacity:.5;cursor:default}
pre{white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid var(--line);border-radius:10px;padding:10px;font-size:13px}
.photos img{margin:0 8px 8px 0;border:1px solid var(--line);border-radius:8px}.code{font:700 1.6em ui-monospace,monospace;letter-spacing:.08em}
ol.messages{padding-left:1.2em}ol.messages li{background:#fff;margin:6px 0;padding:10px 14px;border-radius:14px;white-space:pre-wrap}
ol.messages li.out{background:var(--accent-l)}small{color:var(--soft)}
.crumb{font-size:14px;color:var(--soft);margin:0 0 6px}
.head{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin:0 0 24px}.head h2{margin:0;font-size:22px}
.pill{display:inline-flex;align-items:center;gap:9px;padding:8px 18px;border-radius:24px;font-weight:600;white-space:nowrap;background:#eeecf3;color:#5d596e}
.pill.good{background:var(--good-l);color:var(--good-d)}.pill.warn{background:var(--warn-l);color:var(--warn-d)}.pill.bad{background:var(--bad-l);color:var(--bad-d)}
.dot{display:inline-block;width:11px;height:11px;border-radius:50%;flex:0 0 11px;background:var(--off)}
.dot.good{background:var(--good)}.dot.warn{background:var(--warn)}.dot.bad{background:var(--bad)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;margin:0 0 20px;overflow:hidden}
.card>h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:var(--soft);margin:0;padding:18px 24px 6px;font-weight:600}
.card>p{margin:0;padding:14px 24px;color:var(--soft)}
.row{display:flex;align-items:center;gap:14px;padding:15px 24px;border-top:1px solid var(--line);color:inherit;text-decoration:none}
.card>h2+.row,.card>.row:first-child{border-top:0}a.row:hover{background:#fbfafd;color:inherit}
.row .t{flex:1;min-width:0}.row .t b{font-weight:600;display:block}.row .t small{font-size:14px}
.row .val{color:var(--soft);font-size:15px;text-align:right}.row .chev{color:#c3bfd1;font-size:20px}
.row .logo{width:46px;height:46px;border-radius:12px;background:var(--accent-l);color:var(--accent);display:grid;place-items:center;font-weight:700;flex:0 0 46px}
.card.need{border-color:#f1d98a;background:#fffbee}.card.need>h2{color:var(--warn-d)}.card.need .row{border-top-color:#f3e6b8}
.card.clear>p{color:var(--good-d);display:flex;align-items:center;gap:10px;padding:18px 24px}
.stats{display:grid;grid-template-columns:repeat(3,1fr)}
.stat{padding:8px 24px 20px;border-left:1px solid var(--line)}.stat:first-child{border-left:0}
.stat b{font-size:30px;display:block;letter-spacing:-.02em;line-height:1.3}.stat span{color:var(--soft);font-size:14px}
.act .row{padding:12px 24px;align-items:baseline}.act time{flex:0 0 150px;color:var(--soft);font-size:14px}
ol.steps{display:flex;margin:0 0 26px;padding:0;list-style:none;counter-reset:stp}
ol.steps li{flex:1;text-align:center;position:relative;font-size:14px;color:var(--soft);font-weight:500}
ol.steps li a{color:inherit;text-decoration:none;display:block}
ol.steps li a::before{counter-increment:stp;content:counter(stp);display:grid;place-items:center;width:36px;height:36px;border-radius:50%;margin:0 auto 8px;background:#fff;border:2px solid var(--line);font-weight:700;color:var(--soft);position:relative;z-index:1}
ol.steps li::after{content:"";position:absolute;top:18px;left:-50%;width:100%;height:2px;background:var(--line)}
ol.steps li:first-child::after{display:none}
ol.steps li.done{color:var(--ink)}ol.steps li.done a::before{content:"\\2713";background:var(--good);border-color:var(--good);color:#fff}
ol.steps li.done::after,ol.steps li.now::after{background:var(--good)}
ol.steps li.now{color:var(--accent);font-weight:700}ol.steps li.now a::before{background:var(--accent);border-color:var(--accent);color:#fff;box-shadow:0 0 0 5px var(--accent-l)}
details.step{background:#fff;border:1px solid var(--line);border-radius:14px;margin:0 0 14px}
details.step[open]{border-color:#d6c9ea;box-shadow:0 2px 10px rgba(120,81,169,.08)}
details.step>summary{cursor:pointer;padding:16px 22px;list-style:none}details.step>summary::-webkit-details-marker{display:none}
details.step>summary h2{margin:0;font-size:18px;display:flex;align-items:center;justify-content:space-between;gap:12px}
details.step>section{padding:0 22px 20px;border-top:1px solid var(--line)}
details.step .lead{color:var(--soft);font-size:16px;margin:14px 0}
.next{background:var(--accent-l);border-radius:14px;padding:18px 22px;margin:0 0 22px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.next .t{flex:1;min-width:220px}.next .t b{display:block;font-size:18px}.next .t span{color:#43305f}
.ov-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
@media (max-width:820px){body{font-size:15px}.top{display:flex}.wrap{display:block}
.side{display:none;position:static;height:auto;border-right:0;border-bottom:1px solid var(--line)}.side .brand{display:none}
.navtoggle:checked~.wrap .side{display:flex}main{padding:16px}h1{font-size:24px}th,td{padding:8px}
.stats{grid-template-columns:1fr}.stat{border-left:0;border-top:1px solid var(--line);padding:10px 24px}.stat:first-child{border-top:0}
.row{flex-wrap:wrap;padding:13px 16px}.row .chev{display:none}.row .val{text-align:left;flex-basis:100%;padding-left:25px}.act time{flex-basis:100%}
ol.steps li{font-size:12px}}`;

export interface NavEntry {
  href: string;
  label: string;
  /** Shown indented under the entry before it. */
  sub?: boolean;
  /** The drawing of the entry's icon (24 by 24, stroked). Only the everyday pages have one. */
  icon?: string;
}

export const SETUP_NAV_PATH = '/admin/dealerships';
export const PROBLEMS_PATH = '/admin/exceptions';

/** The five pages staff use every day (dsh-redesign-shell). Everything else is under Advanced. */
const PRIMARY_NAV: NavEntry[] = [
  { href: HOME_PATH, label: 'Overview', icon: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>' },
  { href: SETUP_NAV_PATH, label: 'Setup', icon: '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10"/>' },
  { href: '/admin/replies', label: 'Replies', icon: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>' },
  {
    href: '/admin/listings',
    label: 'Cars and listings',
    icon: '<path d="M5 17h14M6 17l1.5-6h9L18 17M7 11l1-4h8l1 4"/><circle cx="8" cy="18" r="1.5"/><circle cx="16" cy="18" r="1.5"/>',
  },
  {
    href: PROBLEMS_PATH,
    label: 'Problems',
    icon: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 4.3L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z"/>',
  },
];

/** The detail and technical pages, under Advanced. Labels match the page titles. */
const SECONDARY_NAV: NavEntry[] = [
  { href: '/admin/accounts', label: 'Accounts' },
  { href: '/admin/browsers', label: 'Browsers' },
  { href: '/admin/leads', label: 'Leads' },
  { href: '/admin/ghl', label: 'Appointments' },
  { href: '/admin/health', label: 'System health' },
  { href: '/admin/alerts', label: 'Alerts' },
  { href: '/admin/devices', label: 'Devices' },
  { href: '/admin/vehicles', label: 'Vehicles' },
  { href: '/admin/inventory', label: 'Inventory' },
  { href: '/admin/inventory/sources', label: 'Inventory sources' },
  { href: '/admin/inventory/issues', label: 'Data issues' },
  { href: '/admin/policies', label: 'Listing policy' },
  { href: '/admin/jobs', label: 'Jobs' },
  { href: '/admin/plans', label: 'Listing plans' },
];

const STAFF_NAV: NavEntry = { href: '/admin/staff', label: 'Staff' };
const PASSWORD_NAV: NavEntry = { href: '/admin/password', label: 'Password' };

/** The navigation this staff member sees. Staff (dsh-1a) only for admins; every user may change their own password. */
export function navEntries(staff: StaffPrincipal): { primary: NavEntry[]; secondary: NavEntry[] } {
  return { primary: PRIMARY_NAV, secondary: [...SECONDARY_NAV, ...(isAdmin(staff) ? [STAFF_NAV] : []), PASSWORD_NAV] };
}

const ALL_NAV = [...PRIMARY_NAV, ...SECONDARY_NAV, STAFF_NAV, PASSWORD_NAV];
const ALL_HREFS = ALL_NAV.map((e) => e.href);

/** The nav entry a path belongs to: the longest href that is the path or a parent of it ('' when none). */
export function activeNavHref(path: string): string {
  let best = '';
  for (const href of ALL_HREFS) {
    if ((path === href || path.startsWith(`${href}/`)) && href.length > best.length) best = href;
  }
  return best;
}

/** The product is Meta Lister; "Dreidas" is used only for the company (the "Dreidas admin" role, "the Dreidas team"). */
const PRODUCT = 'Meta Lister';

function shell(title: string, top: string, body: string, close = '', foot = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${PRODUCT}</title><style>${STYLE}${SOLD_STYLE}</style></head><body>${top}<main><h1>${esc(title)}</h1>${body}${foot}</main>${close}</body></html>`;
}

/** Extra styles of the salesperson's Sold page (sold-2): big tap targets on a phone, the same look as the dashboard. */
const SOLD_STYLE = `.sold-who{margin:4px 0 18px;color:var(--soft);font-size:15px;text-align:center}
.sold .row .ph{width:64px;height:48px;border-radius:8px;object-fit:cover;flex:0 0 64px;background:var(--accent-l)}
.sold .row{min-height:44px}.sold form.find{display:flex;gap:8px;margin:0 0 16px}.sold form.find input{flex:1;min-width:0}
.sold .picks{display:flex;flex-wrap:wrap;gap:10px;margin:8px 0 14px}.sold .picks label{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:6px 16px;border:1px solid var(--line);border-radius:24px;background:#fff;cursor:pointer;font-weight:600}
.sold .picks input{width:20px;height:20px;margin:0}.sold .picks label:has(input:checked){border-color:var(--accent);background:var(--accent-l)}
.sold button.mark{display:block;width:100%;min-height:56px;font-size:19px;margin:18px 0 8px}
.sold .hero{width:100%;max-height:240px;object-fit:cover;border-radius:12px;margin:0 0 12px}
.sold .pub{padding:18px 16px 0}.sold input[type=text],.sold input[type=search]{width:100%;min-height:44px;font-size:16px}`;

/**
 * The salesperson's Sold page shell (sold-2): no dashboard menu, the dashboard's styles, a home-screen manifest and icon,
 * and an optional script allowed by the response's nonce.
 */
export function renderSoldShell(opts: { title: string; body: string; nonce?: string; script?: string }): string {
  const script = opts.script && opts.nonce ? `<script nonce="${esc(opts.nonce)}">${opts.script}</script>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)}</title><meta name="theme-color" content="${ACCENT}"><link rel="manifest" href="/sold/manifest.webmanifest">
<link rel="icon" href="/sold/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/sold/icon-192.png">
<meta name="apple-mobile-web-app-title" content="Sold"><style>${STYLE}${SOLD_STYLE}</style></head>
<body class="sold"><header class="pub"><span class="brand"><strong>Sold</strong></span></header><main><h1>${esc(opts.title)}</h1>${opts.body}</main>${script}</body></html>`;
}

/** The Replies menu entry carries the number of replies waiting for a person (dsh-reply-review). */
export const REPLIES_HREF = '/admin/replies';

function navCount(e: NavEntry, replyCount: number | undefined): string {
  if (e.href !== REPLIES_HREF || !replyCount || replyCount <= 0) return '';
  const n = replyCount > 99 ? '99+' : String(replyCount);
  return ` <span class="navcount" data-testid="replies-count" aria-label="${esc(`${replyCount} waiting`)}">${n}</span>`;
}

function navList(entries: NavEntry[], current: string, replyCount?: number): string {
  const items = entries.map((e) => {
    const icon = e.icon ? `<svg viewBox="0 0 24 24" aria-hidden="true">${e.icon}</svg>` : '';
    return `<li${e.sub ? ' class="sub"' : ''}><a href="${esc(e.href)}"${e.href === current ? ' aria-current="page"' : ''}>${icon}${esc(e.label)}${navCount(e, replyCount)}</a></li>`;
  });
  return `<ul>${items.join('')}</ul>`;
}

/**
 * A signed-in page. platformStatus is the line computed from the cloud's settings (facebookStatusLine, set on the
 * session); a page rendered without it shows only the testmarket sentence and makes no Facebook claim at all. The line
 * sits in small print at the foot of the page. The menu has the five everyday pages; the rest is under Advanced, which
 * is open while one of its pages is shown.
 */
export function renderPage(opts: {
  title: string;
  staff: StaffPrincipal;
  csrf: string;
  body: string;
  path?: string;
  platformStatus?: string;
  /** Replies waiting for a person: the badge on the Replies menu entry. */
  replyCount?: number;
}): string {
  const { primary, secondary } = navEntries(opts.staff);
  // Pages that render without a path (the Browsers pages) are marked by their title.
  const current = (opts.path ? activeNavHref(opts.path) : '') || ([...primary, ...secondary].find((e) => e.label === opts.title)?.href ?? '');
  const advancedOpen = secondary.some((e) => e.href === current);
  const top = `<input type="checkbox" id="nav-toggle" class="navtoggle" aria-label="Show the menu">
<header class="top"><label for="nav-toggle" class="menu">Menu</label><span class="brand"><strong>${PRODUCT}</strong></span></header>
<div class="wrap"><nav class="side" aria-label="Pages"><span class="brand">${PRODUCT}</span>${navList(primary, current, opts.replyCount)}
<details class="adv"${advancedOpen ? ' open' : ''}><summary>Advanced</summary>${navList(secondary, current)}</details>
<div class="grow"></div><div class="who"><span class="role">${esc(wordFor(ROLE_WORDS, opts.staff.role))}</span>
<form method="post" action="/admin/logout">${csrfField(opts.csrf)}<button type="submit">Sign out</button></form></div></nav>`;
  const foot = `<p class="note" data-testid="platform-status">${esc(opts.platformStatus ?? TESTMARKET_LINE)}</p>`;
  return shell(opts.title, top, opts.body, '</div>', foot);
}

export function renderPublicPage(opts: { title: string; body: string }): string {
  return shell(opts.title, `<header class="pub"><span class="brand"><strong>${PRODUCT}</strong></span></header>`, opts.body);
}

export function csrfField(csrf: string): string {
  return `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
}

/** A one-button POST form. Every change in the dashboard is a POST that carries the CSRF field. */
export function postButton(action: string, label: string, csrf: string): string {
  return `<form method="post" action="${esc(action)}" class="inline">${csrfField(csrf)}<button type="submit">${esc(label)}</button></form>`;
}

/** /admin/<segment>/<segment>..., each segment URL-encoded. */
export function adminPath(...segments: string[]): string {
  return `/admin/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
}

export function link(href: string, text: unknown): string {
  return `<a href="${esc(href)}">${esc(text)}</a>`;
}

/** Addresses that come from outside (the box, the platform) are clickable only when they are http or https. */
export function externalLink(url: unknown, text?: unknown): string {
  const value = typeof url === 'string' ? url : '';
  if (!/^https?:\/\//i.test(value)) return value ? esc(value) : '—';
  return `<a href="${esc(value)}" rel="noopener noreferrer" target="_blank">${esc(text ?? value)}</a>`;
}

/** Cells are HTML: escape every value before it goes in. */
export function table(headers: string[], rows: string[][], empty: string): string {
  if (rows.length === 0) return `<p>${esc(empty)}</p>`;
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join('');
  const body = rows.map((cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('');
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** Label/value rows. Values are HTML: escape them before they go in. */
export function facts(rows: [string, string][]): string {
  return `<div class="scroll"><table class="facts"><tbody>${rows.map(([label, html]) => `<tr><th>${esc(label)}</th><td>${html}</td></tr>`).join('')}</tbody></table></div>`;
}

export function badge(text: string, tone: Tone = 'plain'): string {
  return `<span class="badge ${tone}">${esc(text)}</span>`;
}

export function fmtTime(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return esc(value);
  return esc(`${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`);
}

export function numberText(value: unknown, unit = ''): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  return Number.isFinite(n) ? esc(`${n.toLocaleString('en-US')}${unit}`) : '—';
}

export function jsonBlock(value: unknown): string {
  return `<pre>${esc(JSON.stringify(value ?? null, null, 2))}</pre>`;
}

/** Plain words for a stored code, then the code itself in small print for support. An unknown code is shown as it is. */
export function codeText(map: Readonly<Record<string, string>>, code: unknown): string {
  if (code === null || code === undefined || code === '') return '';
  const words = lookupWord(map, code);
  return words === undefined ? esc(code) : `${esc(words)} <small>(${esc(code)})</small>`;
}

export function describeError(err: unknown): { status: number; title: string; text: string } {
  if (err instanceof HttpError) {
    const known = lookupWord(ERROR_WORDS, err.code);
    const text =
      known ??
      (err.status === 404 ? ERROR_WORDS['NOT_FOUND']! : err.status === 400 ? `Please check the form: ${err.message}` : `That did not work (${err.code}).`);
    return { status: err.status, title: ERROR_TITLES[err.status] ?? 'That did not work', text };
  }
  return {
    status: 500,
    title: 'Something went wrong',
    text: 'Something went wrong on our side. Reload the page to see the current state before you try again.',
  };
}
