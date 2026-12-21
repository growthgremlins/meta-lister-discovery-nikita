// Alert delivery (task obs-2-alert-delivery): webhook notices for critical health signals (obs-1), deduplicated in
// alert_state (migration 0016). Every notice goes to a local webhook receiver on 127.0.0.1. SIMULATED: synthetic
// dealerships and testmarket accounts; nothing talks to Facebook, the real GHL or a real chat or email service.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAlertDelivery, muteAlerts, readWebhookFile, unmuteAlerts, webhookUrlProblem, type AlertDelivery } from '../src/cloud/services/alerts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { createLogger, silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

// The secret part of the webhook address: it must never be logged, stored or sent.
const HOOK_PATH = '/hooks/SECRET-HOOK-PATH-7f3a9c';

interface Received {
  path: string;
  body: Record<string, unknown>;
  raw: string;
}

/** A local webhook receiver. status: what it answers; 'hang' never answers. */
class Receiver {
  received: Received[] = [];
  status: number | 'hang' = 200;
  private server!: Server;
  url = '';

  async start(): Promise<void> {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          /* recorded as raw */
        }
        this.received.push({ path: req.url ?? '', body, raw });
        if (this.status === 'hang') return;
        res.writeHead(this.status, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}${HOOK_PATH}`;
  }

  for(dealershipId: string): Received[] {
    return this.received.filter((r) => (r.body['dealership'] as { id?: string } | undefined)?.id === dealershipId);
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

let t: TestCloud;
let rx: Receiver;
let otherStaff: StaffPrincipal;
let otherDealershipId: string;
const logLines: string[] = [];
const logger = createLogger({ svc: 'test' }, (line) => logLines.push(line));
let seq = 0;

interface Dealer {
  dealershipId: string;
  device: DevicePrincipal;
  accountId: string;
}

beforeAll(async () => {
  t = await openTestCloud();
  rx = new Receiver();
  await rx.start();
  const tenant = await createTenant(t.cloud, 'Alerts Other Tenant');
  otherDealershipId = (await createDealership(t.cloud, tenant.tenant_id, 'Alerts Other Motors')).dealership_id;
  otherStaff = principalForUser(await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: 'alerts-other@synthetic.test', role: 'tenant_admin', password: 'alerts-other-1' }));
});

afterAll(async () => {
  await rx?.close();
  await t?.close();
});

const sql = (text: string, params: unknown[] = []) => t.cloud.db.query(text, params);

async function beat(device: DevicePrincipal, accountId: string) {
  await recordHeartbeat(t.cloud, device, {
    agent_version: '0.9.0',
    protocol_version: PROTOCOL_VERSION,
    accounts: [{ account_id: accountId, session_state: 'LOGGED_IN', browser: 'RUNNING' }],
    stats: { uptime_s: 1000 },
  });
}

async function healthyDealer(tenantId = t.tenantId): Promise<Dealer> {
  const dealershipId = (await createDealership(t.cloud, tenantId, `Alert Motors ${++seq}`)).dealership_id;
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  await beat(device, account.account_id);
  return { dealershipId, device, accountId: account.account_id };
}

/** DEVICE_OFFLINE, a critical signal: the box's last heartbeat is an hour old. */
const goOffline = (d: Dealer) => sql("UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE device_id = $1", [d.device.deviceId]);
const comeBack = (d: Dealer) => beat(d.device, d.accountId);

function delivery(opts: Partial<Parameters<typeof createAlertDelivery>[0]> = {}): AlertDelivery {
  return createAlertDelivery({ cloud: t.cloud, webhookUrl: rx.url, allowLoopbackHttp: true, intervalMs: 0, logger, ...opts });
}

const alertRows = (dealershipId: string) => sql('SELECT * FROM alert_state WHERE dealership_id = $1 ORDER BY opened_at, alert_id', [dealershipId]);

describe('the webhook address', () => {
  it('accepts https, and loopback http only where allowed', () => {
    expect(webhookUrlProblem('https://chat.example.com/hooks/abc')).toBeNull();
    expect(webhookUrlProblem('http://127.0.0.1:9000/hook', { allowLoopbackHttp: true })).toBeNull();
    expect(webhookUrlProblem('http://127.0.0.1:9000/hook')).toMatch(/https/);
    expect(webhookUrlProblem('http://chat.example.com/hooks/abc', { allowLoopbackHttp: true })).toMatch(/https/);
    expect(webhookUrlProblem('ftp://chat.example.com/x')).toMatch(/https/);
    expect(webhookUrlProblem('not a url')).toMatch(/https/);
    expect(webhookUrlProblem('https://user:pw@chat.example.com/x')).toMatch(/user name or password/);
  });

  it('never repeats the address in its message', () => {
    expect(webhookUrlProblem(`http://chat.example.com${HOOK_PATH}`)).not.toContain('SECRET-HOOK-PATH');
  });

  it('is read from a file, trimmed; an empty or missing file is a plain problem', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alerts-hook-'));
    const good = path.join(dir, 'good');
    writeFileSync(good, '  https://chat.example.com/hooks/abc\n');
    expect(readWebhookFile(good)).toEqual({ url: 'https://chat.example.com/hooks/abc' });
    const empty = path.join(dir, 'empty');
    writeFileSync(empty, '\n');
    expect(readWebhookFile(empty)).toMatchObject({ problem: expect.stringMatching(/empty/) });
    expect(readWebhookFile(path.join(dir, 'missing'))).toMatchObject({ problem: expect.stringMatching(/cannot be read/) });
  });

  it('startCloudServer refuses a plain-http address that is not loopback', async () => {
    await expect(startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, alerts: { webhookUrl: `http://chat.example.com${HOOK_PATH}` } })).rejects.toThrow(/https/);
  });

  it('main.ts refuses a plain-http address at start (exit 2), with a plain message and without the address', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'alerts-main-'));
    const file = path.join(dir, 'hook');
    writeFileSync(file, `http://chat.example.com${HOOK_PATH}`);
    const run = runEntry('src/cloud/main.ts', cleanEnv({ CLOUD_DATA_DIR: path.join(dir, 'data'), CLOUD_PORT: '0', META_LISTER_ALERT_WEBHOOK_FILE: file }));
    const err = (await run.then(() => null, (e: unknown) => e)) as { code: number; stderr: string; stdout: string } | null;
    expect(err).not.toBeNull();
    expect(err!.code).toBe(2);
    expect(err!.stderr).toMatch(/Not starting: META_LISTER_ALERT_WEBHOOK_FILE must hold an https:\/\/ address/);
    expect(`${err!.stderr}${err!.stdout}`).not.toContain('SECRET-HOOK-PATH');
  }, 60_000);
});

describe('with the setting absent', () => {
  it('sends nothing and writes no alert state', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await server.close();
    }
    expect(rx.for(d.dealershipId)).toEqual([]);
    expect(await alertRows(d.dealershipId)).toEqual([]);
  });
});

describe('a critical signal', () => {
  it('sends one notice when it opens, reminders at the interval, and one resolved notice when it clears', async () => {
    const d = await healthyDealer();
    const a = delivery();
    await a.tick();
    expect(rx.for(d.dealershipId)).toEqual([]); // healthy: nothing

    await goOffline(d);
    await a.tick();
    await a.tick(); // still open, reminder not due
    const opened = rx.for(d.dealershipId);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.path).toBe(HOOK_PATH);
    expect(opened[0]!.body).toMatchObject({
      event: 'opened',
      severity: 'critical',
      code: 'DEVICE_OFFLINE',
      dealership: { id: d.dealershipId, name: expect.stringMatching(/^Alert Motors/) },
      link: '/admin/devices',
    });
    expect(typeof opened[0]!.body['reason']).toBe('string');
    expect(opened[0]!.body['since']).toEqual(expect.any(String));
    expect(opened[0]!.body['text']).toMatch(/DEVICE_OFFLINE/);

    // An hour later: one reminder, then quiet again.
    await sql("UPDATE alert_state SET last_notified_at = now() - interval '61 minutes' WHERE dealership_id = $1", [d.dealershipId]);
    await a.tick();
    await a.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened', 'reminder']);

    await comeBack(d);
    await a.tick();
    await a.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened', 'reminder', 'resolved']);
    const rows = await alertRows(d.dealershipId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ signal_code: 'DEVICE_OFFLINE', subject_id: d.device.deviceId, notices_sent: 2, tenant_id: t.tenantId });
    expect(rows[0]!['closed_at']).not.toBeNull();
    expect(rows[0]!['resolved_notified_at']).not.toBeNull();

    // Opening again later is a new alert.
    await goOffline(d);
    await a.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened', 'reminder', 'resolved', 'opened']);
    expect(await alertRows(d.dealershipId)).toHaveLength(2);
    await comeBack(d);
    await a.tick();
  });

  it('the reminder interval is configurable', async () => {
    const d = await healthyDealer();
    const a = delivery({ reminderMinutes: 5 });
    await goOffline(d);
    await a.tick();
    await sql("UPDATE alert_state SET last_notified_at = now() - interval '6 minutes' WHERE dealership_id = $1", [d.dealershipId]);
    await a.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened', 'reminder']);
    await comeBack(d);
    await a.tick();
  });

  it('a cloud restart sends no duplicate', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    const first = delivery();
    await first.tick();
    await first.close();
    const second = delivery(); // a new process: nothing in memory, only the table
    await second.tick();
    await second.tick();
    expect(rx.for(d.dealershipId)).toHaveLength(1);
    await comeBack(d);
    await second.tick();
    await second.close();
    const third = delivery();
    await third.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened', 'resolved']);
  });

  it('a signal that clears before its first notice was delivered closes without a notice', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    rx.status = 500;
    try {
      await delivery().tick();
    } finally {
      rx.status = 200;
    }
    await comeBack(d);
    await delivery().tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened']); // the one failed attempt
    const rows = await alertRows(d.dealershipId);
    expect(rows[0]!['closed_at']).not.toBeNull();
    expect(rows[0]!['notices_sent']).toBe(0);
  });

  it('runs on its own timer inside startCloudServer', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, alerts: { webhookUrl: rx.url, allowLoopbackHttp: true, intervalMs: 100 } });
    try {
      const deadline = Date.now() + 5000;
      while (rx.for(d.dealershipId).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise((resolve) => setTimeout(resolve, 400)); // several more ticks
    } finally {
      await server.close();
    }
    expect(rx.for(d.dealershipId)).toHaveLength(1);
    await comeBack(d);
    await delivery().tick();
  });
});

describe('a failed delivery', () => {
  it('is tried once per tick, retried on the next tick, and logged without the address', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    const a = delivery();
    rx.status = 503;
    logLines.length = 0;
    const result = await a.tick();
    rx.status = 200;
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(rx.for(d.dealershipId)).toHaveLength(1); // one attempt, no retry within the tick
    expect((await alertRows(d.dealershipId))[0]!['last_notified_at']).toBeNull();
    const failLine = logLines.find((l) => l.includes('alert delivery failed') && l.includes(d.dealershipId));
    expect(failLine).toBeDefined();
    expect(failLine).toMatch(/"status":503/);

    await a.tick(); // the retry
    expect(rx.for(d.dealershipId)).toHaveLength(2);
    await a.tick(); // delivered: nothing more
    expect(rx.for(d.dealershipId)).toHaveLength(2);
    expect((await alertRows(d.dealershipId))[0]!['notices_sent']).toBe(1);

    for (const line of logLines) {
      expect(line).not.toContain('SECRET-HOOK-PATH');
      expect(line).not.toContain(rx.url);
    }
    await comeBack(d);
    await a.tick();
  });

  it('times out a webhook that does not answer', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    rx.status = 'hang';
    logLines.length = 0;
    try {
      const result = await delivery({ timeoutMs: 200 }).tick();
      expect(result.failed).toBeGreaterThanOrEqual(1);
    } finally {
      rx.status = 200;
    }
    expect(logLines.some((l) => l.includes('alert delivery failed') && l.includes('TimeoutError'))).toBe(true);
    for (const line of logLines) expect(line).not.toContain('SECRET-HOOK-PATH');
    await comeBack(d);
    await delivery().tick();
  });
});

describe('the payload', () => {
  it('never carries a planted secret, token, buyer name, phone, email or message text', async () => {
    const planted = {
      secret: 'PLANTED-SECRET-91c2',
      token: 'tok_PLANTED_TOKEN_55aa',
      buyer: 'Planted Buyername',
      phone: '+1 555 0100 9876',
      email: 'planted.buyer@synthetic.test',
      message: 'PLANTED MESSAGE TEXT is the car still for sale',
    };
    const d = await healthyDealer();
    // Planted where the health signals read: the account's status reason and name, the box's name.
    await sql("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = $2, display_name = $3 WHERE account_id = $1", [
      d.accountId,
      `${planted.secret} ${planted.token} ${planted.email}`,
      planted.buyer,
    ]);
    await sql('UPDATE devices SET name = $2 WHERE device_id = $1', [d.device.deviceId, `${planted.phone} ${planted.message}`]);
    // A lead with buyer data for the same dealership.
    await sql(
      `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, buyer_handle, first_external_message_id, first_message_body, status)
       VALUES ($1, $2, $3, $4, 'thr_planted', $5, 'msg_planted', $6, 'NEW')`,
      [`lead_planted_${seq}`, t.tenantId, d.dealershipId, d.accountId, `${planted.buyer} ${planted.phone} ${planted.email}`, planted.message],
    );
    await goOffline(d);
    const a = delivery();
    await a.tick();
    const notices = rx.for(d.dealershipId);
    expect(notices.map((n) => n.body['code']).sort()).toEqual(['ACCOUNT_NEEDS_ATTENTION', 'DEVICE_OFFLINE']);
    for (const n of notices) {
      for (const value of Object.values(planted)) expect(n.raw).not.toContain(value);
      expect(n.raw).not.toContain('SECRET-HOOK-PATH');
    }
    const stored = JSON.stringify(await alertRows(d.dealershipId));
    for (const value of Object.values(planted)) expect(stored).not.toContain(value);
    await sql("UPDATE accounts SET status = 'READY', status_reason = NULL WHERE account_id = $1", [d.accountId]);
    await comeBack(d);
    await a.tick();
  });

  it('links to the dashboard address when one is set', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    await delivery({ dashboardUrl: 'https://cloud.example.com/' }).tick();
    expect(rx.for(d.dealershipId)[0]!.body['link']).toBe('https://cloud.example.com/admin/devices');
    await comeBack(d);
    await delivery().tick();
  });
});

describe('muting a dealership', () => {
  it('holds notices while in force, is audited, and expires', async () => {
    const d = await healthyDealer();
    const quiet = await healthyDealer(); // another dealership of the same tenant keeps its alerts
    const muted = await muteAlerts(t.cloud, t.admin, d.dealershipId, { minutes: 30, reason: 'staff replacing the box' });
    expect(muted).toMatchObject({ dealership_id: d.dealershipId, reason: 'staff replacing the box' });
    const audits = await sql("SELECT data FROM audit_events WHERE action = 'ALERTS_MUTED' AND target = $1", [d.dealershipId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['data']).toMatchObject({ dealership_id: d.dealershipId, minutes: 30, reason: 'staff replacing the box' });

    await goOffline(d);
    await goOffline(quiet);
    const a = delivery();
    await a.tick();
    expect(rx.for(d.dealershipId)).toEqual([]);
    expect(rx.for(quiet.dealershipId)).toHaveLength(1);
    expect(await alertRows(d.dealershipId)).toHaveLength(1); // tracked, not sent

    // The mute ran out: the held notice goes now.
    await sql("UPDATE alert_mutes SET muted_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' WHERE dealership_id = $1", [d.dealershipId]);
    await a.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened']);

    // Muted again and ended early by staff: audited, and notices flow again.
    await muteAlerts(t.cloud, t.admin, d.dealershipId, { minutes: 60, reason: 'second look' });
    await comeBack(d);
    await a.tick();
    expect(rx.for(d.dealershipId)).toHaveLength(1); // the resolved notice waits for the mute
    const ended = await unmuteAlerts(t.cloud, t.admin, d.dealershipId, 'done');
    expect(ended.ended).toBe(1);
    expect(await sql("SELECT 1 FROM audit_events WHERE action = 'ALERTS_UNMUTED' AND target = $1", [d.dealershipId])).toHaveLength(1);
    await a.tick();
    expect(rx.for(d.dealershipId).map((r) => r.body['event'])).toEqual(['opened', 'resolved']);
    await comeBack(quiet);
    await a.tick();
  });

  it('needs a reason and a duration from 1 minute to 24 hours', async () => {
    await expect(muteAlerts(t.cloud, t.admin, t.dealershipId, { minutes: 30, reason: '' })).rejects.toMatchObject({ status: 400 });
    await expect(muteAlerts(t.cloud, t.admin, t.dealershipId, { minutes: 0, reason: 'x' })).rejects.toMatchObject({ status: 400 });
    await expect(muteAlerts(t.cloud, t.admin, t.dealershipId, { minutes: 1441, reason: 'x' })).rejects.toMatchObject({ status: 400 });
  });

  it("is 404 for another tenant's dealership, and its mute does not touch another tenant", async () => {
    const d = await healthyDealer();
    await expect(muteAlerts(t.cloud, otherStaff, d.dealershipId, { minutes: 30, reason: 'not mine' })).rejects.toMatchObject({ status: 404 });
    await expect(unmuteAlerts(t.cloud, otherStaff, d.dealershipId, 'not mine')).rejects.toMatchObject({ status: 404 });
    expect(await sql('SELECT 1 FROM alert_mutes WHERE dealership_id = $1', [d.dealershipId])).toEqual([]);
    // The other tenant mutes its own dealership; ours still alerts.
    await muteAlerts(t.cloud, otherStaff, otherDealershipId, { minutes: 30, reason: 'our own' });
    await goOffline(d);
    await delivery().tick();
    expect(rx.for(d.dealershipId)).toHaveLength(1);
    await comeBack(d);
    await delivery().tick();
  });

  it('an operator may not mute (403)', async () => {
    const operator = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'alerts-op@synthetic.test', role: 'operator', password: 'alerts-op-123' }));
    await expect(muteAlerts(t.cloud, operator, t.dealershipId, { minutes: 30, reason: 'x' })).rejects.toMatchObject({ status: 403 });
  });
});

describe('the alerts API', () => {
  let server: CloudServer;
  let adminToken: string;
  let otherToken: string;

  beforeAll(async () => {
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
    otherToken = (await staffLogin(t.cloud, 'alerts-other@synthetic.test', 'alerts-other-1'))!.token;
  });
  afterAll(async () => server?.close());

  const call = async (method: string, route: string, token: string | null, body?: unknown) => {
    const res = await fetch(`${server.url}${route}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  it('mutes, lists and unmutes, scoped to the tenant', async () => {
    const d = await healthyDealer();
    expect((await call('POST', '/v1/admin/alerts/mute', null, { dealership_id: d.dealershipId, minutes: 10, reason: 'x' })).status).toBe(401);
    expect((await call('POST', '/v1/admin/alerts/mute', otherToken, { dealership_id: d.dealershipId, minutes: 10, reason: 'x' })).status).toBe(404);
    const muted = await call('POST', '/v1/admin/alerts/mute', adminToken, { dealership_id: d.dealershipId, minutes: 10, reason: 'box swap' });
    expect(muted.status).toBe(200);
    expect(muted.body).toMatchObject({ dealership_id: d.dealershipId, reason: 'box swap' });

    const mine = await call('GET', '/v1/admin/alerts', adminToken);
    expect(mine.status).toBe(200);
    expect((mine.body['mutes'] as { dealership_id: string }[]).map((m) => m.dealership_id)).toContain(d.dealershipId);
    const theirs = await call('GET', '/v1/admin/alerts', otherToken);
    expect((theirs.body['mutes'] as { dealership_id: string }[]).map((m) => m.dealership_id)).not.toContain(d.dealershipId);
    expect((theirs.body['alerts'] as { tenant_id: string }[]).every((a) => a.tenant_id !== t.tenantId)).toBe(true);
    expect((theirs.body['mutes'] as { tenant_id: string }[]).every((m) => m.tenant_id !== t.tenantId)).toBe(true);

    const unmuted = await call('POST', '/v1/admin/alerts/unmute', adminToken, { dealership_id: d.dealershipId, reason: 'done' });
    expect(unmuted).toMatchObject({ status: 200, body: { ended: 1 } });
  });

  it('lists open alerts of the own tenant only', async () => {
    const d = await healthyDealer();
    await goOffline(d);
    await delivery().tick();
    const mine = await call('GET', '/v1/admin/alerts', adminToken);
    expect((mine.body['alerts'] as { dealership_id: string }[]).map((a) => a.dealership_id)).toContain(d.dealershipId);
    const theirs = await call('GET', '/v1/admin/alerts', otherToken);
    expect((theirs.body['alerts'] as { dealership_id: string }[]).map((a) => a.dealership_id)).not.toContain(d.dealershipId);
    await comeBack(d);
    await delivery().tick();
  });
});
