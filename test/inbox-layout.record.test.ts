// fix-inbox-layout-unsupported: the privacy-safe structural record of an inbox page the reader could not read. Pure
// functions, no browser. SIMULATED: the live page structure stays unknown until the first live read with the record.
import { describe, expect, it } from 'vitest';
import {
  FINAL_NOT_SENT_REASONS,
  INBOX_LAYOUT_NOT_SENT_REASON,
  INBOX_LAYOUT_READ_REASONS,
  InboxLayoutRecordSchema,
  inboxLayoutCode,
  sanitizeInboxLayout,
} from '../src/shared/protocol.js';

const raw = {
  read_reason: 'layout_unsupported',
  path: '/marketplace/inbox/',
  landmarks: { main: 1, tablist: 1, dialog: 0, button: 40, banner: 2 },
  tabs: [
    { label: 'Selling', selected: false, in_main: true },
    { label: 'Buying', selected: true, in_main: true },
    { label: 'Jane Doe', selected: false, in_main: false },
  ],
  dialogs: [{ label: 'Chat with Jane Doe about 2021 Honda', alert: false, close_button: true }],
  rows: 3,
  thread_links: 4,
  viewport: { width: 1280, height: 720 },
  clicks: { selling_tab: 1, dialog_close: 0 },
};

describe('the inbox layout record', () => {
  it('keeps the structure and drops every word outside the fixed lists', () => {
    const r = sanitizeInboxLayout(raw)!;
    expect(r).toEqual({
      v: 1,
      read_reason: 'layout_unsupported',
      path: '/marketplace/inbox/',
      landmarks: { main: 1, tablist: 1, banner: 2 },
      tabs: [
        { label: 'Selling', selected: false, in_main: true },
        { label: 'Buying', selected: true, in_main: true },
        { label: 'other', selected: false, in_main: false },
      ],
      selected_tab: 'Buying',
      dialogs: [{ label: 'chat with * about *', alert: false, close_button: true }],
      rows: 3,
      thread_links: 4,
      viewport: { width: 1280, height: 720 },
      clicks: { selling_tab: 1, dialog_close: 0 },
    });
    expect(JSON.stringify(r)).not.toMatch(/Jane|Doe|Honda|2021/);
    expect(InboxLayoutRecordSchema.parse(r)).toEqual(r);
  });

  it('is idempotent, so the cloud can sanitise again what a worker sent', () => {
    const once = sanitizeInboxLayout(raw);
    expect(sanitizeInboxLayout(once)).toEqual(once);
  });

  it('masks unknown and numeric path segments and keeps only known ones', () => {
    const path = (p: unknown) => sanitizeInboxLayout({ read_reason: 'wrong_page', path: p })!.path;
    expect(path('/marketplace/inbox/')).toBe('/marketplace/inbox/');
    expect(path('/messages/t/7100000000000001/')).toBe('/messages/t/:n/');
    expect(path('/jane.doe.123/posts')).toBe('/*/*');
    expect(path('/marketplace/you/selling/')).toBe('/marketplace/you/selling/');
    expect(path('https://evil.example/x')).toBe('*');
    expect(path('/')).toBe('/');
  });

  it('returns null for a read reason that is not about the layout, and survives garbage', () => {
    expect(sanitizeInboxLayout({ read_reason: 'read_time_exhausted' })).toBeNull();
    expect(sanitizeInboxLayout(null)).toBeNull();
    expect(sanitizeInboxLayout('dialog_open')).toBeNull();
    const r = sanitizeInboxLayout({ read_reason: 'dialog_open', landmarks: { main: -1, list: 'x', feed: 1e12 }, tabs: 'no', dialogs: [7], rows: -3, viewport: 'big' })!;
    expect(r).toMatchObject({ landmarks: { feed: 100_000 }, tabs: [], selected_tab: 'none', dialogs: [{ label: '', alert: false, close_button: false }], rows: 0, viewport: { width: 0, height: 0 } });
    expect(InboxLayoutRecordSchema.parse(r)).toEqual(r);
  });

  it('caps the lists and reports several selected tabs as several', () => {
    const tabs = Array.from({ length: 20 }, () => ({ label: 'Selling', selected: true, in_main: true }));
    const dialogs = Array.from({ length: 9 }, () => ({ label: 'Tips', alert: false, close_button: true }));
    const r = sanitizeInboxLayout({ read_reason: 'dialog_open', tabs, dialogs })!;
    expect(r.tabs).toHaveLength(12);
    expect(r.dialogs).toHaveLength(5);
    expect(r.selected_tab).toBe('several');
  });

  it('INBOX_LAYOUT_UNSUPPORTED is a final not-sent reason with one fixed code per read reason', () => {
    expect(INBOX_LAYOUT_NOT_SENT_REASON).toBe('INBOX_LAYOUT_UNSUPPORTED');
    expect(FINAL_NOT_SENT_REASONS.has('INBOX_LAYOUT_UNSUPPORTED')).toBe(true);
    expect(FINAL_NOT_SENT_REASONS.has('NETWORK_BEFORE_SEND')).toBe(false);
    expect(INBOX_LAYOUT_READ_REASONS.map(inboxLayoutCode)).toEqual([
      'FACEBOOK_INBOX_LAYOUT_UNSUPPORTED',
      'FACEBOOK_INBOX_DIALOG_OPEN',
      'FACEBOOK_INBOX_LIST_NOT_RENDERED',
      'FACEBOOK_INBOX_WRONG_PAGE',
    ]);
  });
});
