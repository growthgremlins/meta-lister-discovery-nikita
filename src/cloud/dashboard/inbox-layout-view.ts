import { sanitizeInboxLayout, type InboxLayoutRecord } from '../../shared/protocol.js';
import { esc } from './layout.js';

/**
 * fix-inbox-layout-unsupported: the structural record of an inbox page the box could not read (jobs.result.inbox_layout),
 * for the Problems page and the job page. It holds no message text and no names; it is sanitised again before it is shown,
 * so a row written by anything else shows only the fixed words. SIMULATED until the first live read sends one.
 */
export function inboxLayoutRecord(result: unknown): InboxLayoutRecord | null {
  const raw = result && typeof result === 'object' ? (result as Record<string, unknown>)['inbox_layout'] : undefined;
  return raw === undefined || raw === null ? null : sanitizeInboxLayout(raw);
}

const list = (items: string[]) => (items.length ? items.join(', ') : 'none');

/** The record as label/value rows, each value already escaped. */
export function inboxLayoutFacts(r: InboxLayoutRecord): [string, string][] {
  const tabs = r.tabs.map((t) => `${t.label}${t.selected ? ' (selected)' : ''}${t.in_main ? '' : ' (outside the main area)'}`);
  const dialogs = r.dialogs.map((d) => `${d.label || 'no label'}${d.alert ? ', alert' : ''}${d.close_button ? ', has a Close button' : ', no Close button'}`);
  const landmarks = Object.entries(r.landmarks).map(([role, n]) => `${role} ${n}`);
  return [
    ['Page', esc(r.path)],
    ['Selected tab', esc(r.selected_tab)],
    ['Tabs', esc(list(tabs))],
    ['Open windows', esc(list(dialogs))],
    ['Page areas', esc(list(landmarks))],
    ['Conversation rows', esc(`${r.rows} rows, ${r.thread_links} conversation links`)],
    ['Browser window', esc(r.viewport ? `${r.viewport.width} × ${r.viewport.height}` : 'unknown')],
    ['Clicks the box tried', esc(`Selling tab ${r.clicks.selling_tab}, Close ${r.clicks.dialog_close}`)],
  ];
}

/** One short line for a table cell, escaped. */
export function inboxLayoutLine(r: InboxLayoutRecord): string {
  return `<small>${inboxLayoutFacts(r)
    .map(([k, v]) => `${esc(k)}: ${v}`)
    .join(' · ')}</small>`;
}
