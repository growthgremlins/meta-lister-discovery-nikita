// End-to-end helpers for the GHL integration (task ghl-5): the localhost fake GHL as two sandbox locations, a GHL
// runtime attached to the stack's cloud, a runner with short timings, and a "cloud restart" that builds a new Cloud,
// runtime and cloud server on the same database. Everything here is SIMULATED GHL and TESTMARKET: no real GHL host,
// no Facebook, no real customer.
//
// Guards that the e2e test asserts on:
// - txCalls: GHL client calls made while a DB transaction was open in the same async context (G1; must stay empty).
// - sent: every GHL client call with its endpoint id and JSON body (so a test can read toNotify on every E-22).
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Cloud } from '../../src/cloud/context.js';
import type { Db } from '../../src/cloud/db/db.js';
import { ghlKeyFromBase64, type GhlKey } from '../../src/cloud/ghl/crypto.js';
import type { EndpointId } from '../../src/cloud/ghl/endpoints.js';
import { GhlRunner } from '../../src/cloud/ghl/runner.js';
import { createGhl, type GhlRuntime } from '../../src/cloud/ghl/runtime.js';
import { startCloudServer, type CloudServer } from '../../src/cloud/server.js';
import { silentLogger } from '../../src/shared/log.js';
import { FAST_TIMING } from './fake-ghl-crm.js';
import { startFakeGhl, type FakeGhl, type FakeLocationInput } from './fake-ghl.js';

// Synthetic ids and obviously fake tokens (TEST FIXTURES, never real GHL values).
export const LOC_A = 'locE2eAlpha001';
export const LOC_B = 'locE2eBravo002';
export const TOKEN_A = 'pit-fake-e2e-alpha-00000001';
export const TOKEN_B = 'pit-fake-e2e-bravo-00000001';

export interface LinkConfig {
  pipeline_id: string;
  stage_new_lead_id: string;
  stage_engaged_id: string;
  stage_appointment_booked_id: string;
  stage_appointment_completed_id: string;
  calendar_id: string;
  lead_ref_custom_field_id: string;
}

export function configOf(prefix: 'A' | 'B'): LinkConfig {
  return {
    pipeline_id: `pipeE2e${prefix}`,
    stage_new_lead_id: `stgE2e${prefix}New`,
    stage_engaged_id: `stgE2e${prefix}Engaged`,
    stage_appointment_booked_id: `stgE2e${prefix}Booked`,
    stage_appointment_completed_id: `stgE2e${prefix}Done`,
    calendar_id: `calE2e${prefix}Test`,
    lead_ref_custom_field_id: `cfE2e${prefix}LeadRef`,
  };
}

function location(id: string, prefix: 'A' | 'B', token: string, name: string): FakeLocationInput {
  const c = configOf(prefix);
  return {
    id,
    name,
    timezone: 'America/Chicago',
    tokens: [{ token, label: `e2e-${prefix.toLowerCase()}` }],
    pipelines: [
      {
        id: c.pipeline_id,
        name: 'Synthetic Marketplace Leads',
        stages: [
          { id: c.stage_new_lead_id, name: 'New Lead', position: 0 },
          { id: c.stage_engaged_id, name: 'Engaged', position: 1 },
          { id: c.stage_appointment_booked_id, name: 'Appointment Booked', position: 2 },
          { id: c.stage_appointment_completed_id, name: 'Appointment Completed', position: 3 },
        ],
      },
    ],
    calendars: [{ id: c.calendar_id, name: 'Synthetic Test Drive (TEST)', openHour: 8, closeHour: 17, slotMinutes: 30 }],
    customFields: [{ id: c.lead_ref_custom_field_id, name: 'Synthetic lead reference', fieldKey: 'contact.meta_lister_lead_ref', dataType: 'TEXT', model: 'contact' }],
  };
}

/** Two sandbox locations in America/Chicago, each with a pipeline, a 30-minute test calendar and a lead-ref field. */
export function e2eLocations(): FakeLocationInput[] {
  return [location(LOC_A, 'A', TOKEN_A, 'Synthetic Alpha Motors (SIMULATED)'), location(LOC_B, 'B', TOKEN_B, 'Synthetic Bravo Autos (SIMULATED)')];
}

export interface SentCall {
  endpoint: EndpointId;
  body: unknown;
}

export interface GhlE2e {
  fake: FakeGhl;
  key: GhlKey;
  /** The cloud the GHL routes run on now (the stack's, until restart()). */
  cloud: Cloud;
  /** The URL of the cloud server that serves GHL now. */
  url: string;
  runner: GhlRunner;
  txCalls: string[];
  sent: SentCall[];
  /** Stops the runner, builds a new Cloud with a new runtime on the same DB and a new cloud server, and starts a new runner. */
  restart(): Promise<void>;
  /** Ticks the runner until no row is PREPARED, SENT, ACKNOWLEDGED or due UNKNOWN on an ACTIVE link (or n ticks passed). */
  drain(n?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * Attaches SIMULATED GHL to a running stack cloud: the fake starts on 127.0.0.1, the stack's Cloud gets a runtime that
 * talks only to it, and a runner with short timings starts (no sweeps unless given).
 */
export async function attachGhl(stackCloud: Cloud, opts: { sweeps?: ((cloud: Cloud) => Promise<number>)[] } = {}): Promise<GhlE2e> {
  const fake = await startFakeGhl({ locations: e2eLocations(), burstMax: 100_000 });
  const key = ghlKeyFromBase64(randomBytes(32).toString('base64'));
  const db = stackCloud.db;
  const inTx = new AsyncLocalStorage<boolean>();
  const txCalls: string[] = [];
  const sent: SentCall[] = [];
  const originalTx = db.tx.bind(db);
  db.tx = <T>(fn: (d: Db) => Promise<T>): Promise<T> => (inTx.getStore() ? originalTx(fn) : originalTx((d) => inTx.run(true, () => fn(d))));

  const runtime = (): GhlRuntime => {
    const rt = createGhl(db, {
      key,
      simulatorBaseUrl: fake.url,
      client: { readRetry: { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 }, responseTimeoutMs: 500 },
    });
    const originalCall = rt.client.call.bind(rt.client);
    rt.client.call = async (id, input, ctx, options = {}) => {
      if (inTx.getStore()) txCalls.push(id);
      sent.push({ endpoint: id, body: input?.body === undefined ? null : JSON.parse(JSON.stringify(input.body)) });
      return originalCall(id, input, ctx, options);
    };
    return rt;
  };
  const newRunner = (cloud: Cloud) => {
    const r = new GhlRunner(cloud, { tickMs: 20, timing: FAST_TIMING, sweeps: opts.sweeps ?? [] });
    r.start();
    return r;
  };

  stackCloud.ghl = runtime();
  const servers: CloudServer[] = [];
  const h: GhlE2e = {
    fake,
    key,
    cloud: stackCloud,
    url: '',
    runner: newRunner(stackCloud),
    txCalls,
    sent,
    async restart() {
      await h.runner.stop();
      const old = h.cloud;
      // The old process is gone as far as GHL goes: its runtime (client, limiter, token cache) is dropped.
      old.ghl = undefined;
      const fresh: Cloud = { db, config: old.config, ghl: runtime() };
      const server = await startCloudServer({ cloud: fresh, reaperIntervalMs: 0, logger: silentLogger });
      servers.push(server);
      h.cloud = fresh;
      h.url = server.url;
      h.runner = newRunner(fresh);
    },
    async drain(n = 60) {
      for (let i = 0; i < n; i++) {
        const busy = await db.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM ghl_operations o JOIN ghl_location_links k ON k.link_id = o.link_id AND k.state = 'ACTIVE'
            WHERE o.state IN ('PREPARED', 'SENT', 'ACKNOWLEDGED') OR (o.state = 'UNKNOWN' AND o.next_reconcile_at <= now())`,
        );
        if (!busy || busy.n === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    async close() {
      await h.runner.stop();
      for (const s of servers) await s.close();
      await fake.close();
    },
  };
  return h;
}

export interface HttpAnswer {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

/** A staff API call that returns the status and body whatever the status (the stack's admin() throws on non-2xx). */
export async function staffCall(base: string, token: string, method: string, p: string, body?: unknown): Promise<HttpAnswer> {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** Signs a staff member in over HTTP and returns the session token. */
export async function staffLogin(base: string, email: string, password: string): Promise<string> {
  const r = await staffCall(base, '', 'POST', '/v1/admin/login', { email, password });
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status}`);
  return r.json.token as string;
}
