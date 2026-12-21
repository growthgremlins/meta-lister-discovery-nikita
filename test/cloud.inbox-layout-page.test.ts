import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAILURE_WORDS, NOT_SENT_CODE_WORDS } from '../src/cloud/dashboard/words.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { claimJob, completeJob, requestInboxSync } from '../src/cloud/services/jobs.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * fix-inbox-layout-unsupported: the Problems page and the job page show an inbox read that stopped on the page layout in
 * plain words, with the structural record of the page (no message text, no names). SIMULATED: the job is completed by
 * the test as a worker would; nothing talks to Facebook. Testmarket only.
 */

let t: TestCloud;
let server: CloudServer;
const OWNER = { email: 'owner@inbox-layout.test', password: 'owner-pass-SECRET-layout' };

beforeAll(async () => {
  t = await openTestCloud();
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: OWNER.email, role: 'tenant_admin', password: OWNER.password });
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

async function signIn(): Promise<CookieClient> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
  const res = await client.postForm('/admin/login', { email: OWNER.email, password: OWNER.password, csrf, next: '' });
  expect(res.status).toBe(303);
  return client;
}

async function failedInboxRead(result: Record<string, unknown>, reason = 'INBOX_LAYOUT_UNSUPPORTED'): Promise<string> {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] });
  await requestInboxSync(t.cloud, t.admin, String(account['account_id']));
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope.kind).toBe('SYNC_INBOX');
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'FAILED_NOT_SENT', reason, result });
  return envelope.job_id;
}

const html = (s: string) => s.replace(/'/g, '&#39;');

describe('an inbox page that looks different than expected, on the dashboard', () => {
  it('the Problems page and the job page say so in plain words and show the record, with no names', async () => {
    const jobId = await failedInboxRead({
      error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:dialog_open',
      code: 'FACEBOOK_INBOX_DIALOG_OPEN',
      inbox_layout: {
        read_reason: 'dialog_open',
        path: '/marketplace/inbox/',
        landmarks: { main: 1, dialog: 1, tablist: 1 },
        tabs: [{ label: 'Selling', selected: true, in_main: true }],
        dialogs: [{ label: 'Message from Jane Doe <script>', alert: false, close_button: true }],
        rows: 2,
        thread_links: 2,
        viewport: { width: 1280, height: 720 },
        clicks: { selling_tab: 0, dialog_close: 2 },
      },
    });
    const client = await signIn();
    const problems = await (await client.request('/admin/exceptions')).text();
    expect(problems).toContain(`href="/admin/jobs/${jobId}"`);
    expect(problems).toContain(html(FAILURE_WORDS['INBOX_LAYOUT_UNSUPPORTED']!));
    expect(problems).toContain('The inbox page looks different than expected');
    expect(problems).toContain(html(NOT_SENT_CODE_WORDS['FACEBOOK_INBOX_DIALOG_OPEN']!));
    expect(problems).toContain('Page: /marketplace/inbox/');
    expect(problems).toContain('Selling (selected)');
    expect(problems).toContain('message from *, has a Close button');
    expect(problems).toContain('Close 2');

    const page = await (await client.request(`/admin/jobs/${jobId}`)).text();
    expect(page).toContain('What the box saw on the inbox page');
    expect(page).toContain('1280 × 720');
    expect(page).toContain('main 1, dialog 1, tablist 1');
    expect(page).toContain('2 rows, 2 conversation links');
    for (const body of [problems, page]) {
      expect(body).not.toMatch(/Jane|Doe|<script>/);
    }
  });

  it('an old worker\'s report shows the plain words without a record section', async () => {
    const jobId = await failedInboxRead({ error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:layout_unsupported' }, 'NETWORK_BEFORE_SEND');
    const client = await signIn();
    const page = await (await client.request(`/admin/jobs/${jobId}`)).text();
    expect(page).toContain(html(FAILURE_WORDS['INBOX_LAYOUT_UNSUPPORTED']!));
    expect(page).toContain('(FACEBOOK_INBOX_LAYOUT_UNSUPPORTED)');
    expect(page).not.toContain('What the box saw on the inbox page');
  });
});
