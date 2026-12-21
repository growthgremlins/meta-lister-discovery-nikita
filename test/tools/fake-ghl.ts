/**
 * Fake GHL (GoHighLevel) server for tests: an in-memory stand-in for services.leadconnectorhq.com on 127.0.0.1. Every
 * GHL test talks to this server and never to the real host. Results against it are labelled SIMULATED.
 *
 * What it serves (spec 1.4 endpoint table, response shapes after spec Appendix A):
 *   GET  /locations/:id                         {location: {id, name, timezone}}
 *   GET  /locations/:id/customFields?model=      {customFields: [{id, name, fieldKey, dataType, model}]}
 *   GET  /contacts/search/duplicate              {contact | null, matchingField?}
 *   POST /contacts/search                        {contacts, total} (visible only after searchLagMs)
 *   GET  /contacts/:id   POST /contacts/   PUT /contacts/:id
 *   POST /contacts/:id/tags   POST /contacts/:id/notes   GET /contacts/:id/notes
 *   GET  /opportunities/pipelines   GET /opportunities/search   GET /opportunities/:id
 *   POST /opportunities/ (400 OPPORTUNITY_NO_DUPLICATE with meta.existingId)   PUT /opportunities/:id
 *   GET  /calendars/   GET /calendars/:id/free-slots (keyed by date, ISO slots with offset, timezone parameter)
 *   GET  /calendars/events   POST /calendars/events/appointments   GET|PUT /calendars/events/appointments/:id
 *   E-23 answers {appointment: {...}, traceId} and E-21 {events: [...], traceId}, exactly the LIVE shapes (2026-11-14,
 *   task ghl-8; LIVE_APPOINTMENT_KEYS, offset times, GHL's misspelled duplicate appoinmentStatus included). E-22 and
 *   E-24 answer the stored event (their response shapes stay UNVERIFIED).
 * Anything else answers 404 and is logged with endpoint null, so a test can prove the client never asked for it.
 *
 * Parameter names (task ghl-7): E-15 GET /opportunities/search is faithful to LIVE GHL (2026-11-13, Version v3): only
 * locationId, pipelineId, contactId and limit; anything else, snake_case included, answers 422 with the live message
 * array ("property location_id should not exist", ...), and a missing locationId answers 422 "locationId should not be
 * empty". LIVE GHL answered 200 to the names the read probes send on E-04, E-05 (model), E-06 (locationId, email),
 * E-14, E-19, E-20 (startDate, endDate, timezone), E-21 (locationId, calendarId, startTime, endTime) and E-25
 * (locationId) on 2026-11-13, and on E-07 (body locationId, pageLimit) on 2026-11-12; the fake serves them by those
 * names. Whether live GHL refuses OTHER names on those endpoints is UNVERIFIED, so their routes ignore unknown
 * properties. E-08 to E-13, E-16 to E-18 and E-22 to E-24, and E-06 by number: parameter names UNVERIFIED against
 * the live API (Stage 2 and Stage 3 are PENDING).
 *
 * Tokens: each location holds its own PIT tokens, each with its own scope set. An unknown or revoked token answers
 * 401 (CO27 body), a token without the endpoint's scope answers 403, and a token used for another location's id
 * answers 403. A request without the Version header answers 400.
 *
 * Rate limits: burst per token (default 100 per 10 s), daily per location (default 200,000). Every response carries
 * the X-RateLimit-* headers; over the limit answers 429 {statusCode: 429, message: "Too Many Requests"} and is not
 * counted, like GHL.
 *
 * FAULT SWITCHES (fake.inject(fault, match)); each matching request consumes one use (times, default 1):
 *   { kind: 'hang' }                    accept the request, never answer (the client's response timeout fires)
 *   { kind: 'reset-before-apply' }      destroy the socket before doing anything
 *   { kind: 'reset-after-apply' }       apply the write, then destroy the socket: the lost acknowledgement
 *   { kind: 'status-before-apply', status, body? }   answer status (such as 500, 502, 409, 401, 403, 422) without applying
 *   { kind: 'status-after-apply', status, body? }    apply the write, then answer status (such as 500)
 *   { kind: 'unparseable' }             answer 200 with a body that is not JSON
 *   { kind: 'rate-limit' }              answer 429 with Remaining 0
 *   match: { method?, path? (string prefix or RegExp on the path without query), endpoint? (E-xx), times? }
 * Other switches:
 *   fake.refuseConnections() / fake.acceptConnections()   stop or restart listening on the same port (ECONNREFUSED)
 *   options.searchLagMs                  how long a new or changed contact stays invisible to POST /contacts/search
 *   fake.duplicateLagMs                  how long a new contact stays invisible to GET /contacts/search/duplicate
 *   fake.onRequest = (entry) => …        called as each request arrives (tests check invariants there)
 *   fake.hangArmed()                     true while a 'hang' fault has uses left (the CRM harness then gives its client
 *                                        the strict response timeout, task ghl-9)
 *   fake.faultArmed()                    true while any fault has uses left, onRequest is set or connections are
 *                                        refused (the CRM harness then never re-runs a setup step, task ghl-11)
 *   fake.revokeToken(token)              the token now answers 401 (expire now)
 *   fake.addToken(locationId, token, scopes)
 *
 * Request log: fake.requests lists every request (endpoint id, method, path, the token's label and location, status,
 * whether a write was applied and to which object); fake.writes(filter) counts applied writes per object or endpoint.
 * The log never holds a token value, only the label the test gave it.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export type FakeScope =
  | 'locations.readonly'
  | 'locations/customFields.readonly'
  | 'contacts.readonly'
  | 'contacts.write'
  | 'opportunities.readonly'
  | 'opportunities.write'
  | 'calendars.readonly'
  | 'calendars/events.readonly'
  | 'calendars/events.write'
  | 'workflows.readonly'
  | 'conversations/message.write'
  | 'conversations/message.readonly'
  | 'users.readonly';

export const ALL_SCOPES: FakeScope[] = [
  'locations.readonly',
  'locations/customFields.readonly',
  'contacts.readonly',
  'contacts.write',
  'opportunities.readonly',
  'opportunities.write',
  'calendars.readonly',
  'calendars/events.readonly',
  'calendars/events.write',
  'workflows.readonly',
  'conversations/message.write',
  'conversations/message.readonly',
  'users.readonly',
];
export const READ_SCOPES: FakeScope[] = ALL_SCOPES.filter((s) => s.endsWith('readonly'));

export interface FakeTokenInput {
  token: string;
  /** Shown in the request log instead of the token. */
  label?: string;
  scopes?: FakeScope[];
}
export interface FakePipeline {
  id: string;
  name: string;
  stages: { id: string; name: string; position?: number }[];
}
export interface FakeCalendar {
  id: string;
  name: string;
  /** Slots start at these local hours (default 9 to 16) every day, slotMinutes long (default 60). */
  openHour?: number;
  closeHour?: number;
  slotMinutes?: number;
  /** #362: the GHL users who take bookings on it (E-19 teamMembers), its own timezone and active flag (E-19 isActive). */
  teamMembers?: { userId: string }[];
  timezone?: string;
  isActive?: boolean;
}
/** #362: a GHL user of the location (E-28). Only id and name: the fake keeps no staff email or phone. */
export interface FakeUser {
  id: string;
  name: string;
}
export interface FakeCustomField {
  id: string;
  name: string;
  fieldKey: string;
  dataType: string;
  model: 'contact' | 'opportunity';
}
export interface FakeLocationInput {
  id: string;
  name: string;
  timezone: string;
  tokens: FakeTokenInput[];
  pipelines?: FakePipeline[];
  calendars?: FakeCalendar[];
  customFields?: FakeCustomField[];
  /** The workflow list GET /workflows/ answers with (E-25; task ghl-5). Tests may change loc.workflows later. */
  workflows?: FakeWorkflow[];
  users?: FakeUser[];
}
export interface FakeWorkflow {
  id: string;
  name: string;
  status: 'draft' | 'published' | string;
}

type Obj = Record<string, unknown>;
interface Location {
  id: string;
  name: string;
  timezone: string;
  pipelines: FakePipeline[];
  calendars: FakeCalendar[];
  customFields: FakeCustomField[];
  workflows: FakeWorkflow[];
  users: FakeUser[];
  contacts: Map<string, Obj & { visibleAt: number }>;
  notes: Map<string, Obj[]>;
  opportunities: Map<string, Obj>;
  events: Map<string, Obj>;
  /** Issue #363: the messages E-26 accepted, by id (type, contactId, message text, status). */
  messages: Map<string, Obj>;
  daily: { start: number; used: number };
}
interface Token {
  token: string;
  label: string;
  locationId: string;
  scopes: Set<FakeScope>;
  valid: boolean;
  burst: { start: number; used: number };
}

export type Fault =
  | { kind: 'hang' }
  | { kind: 'reset-before-apply' }
  | { kind: 'reset-after-apply' }
  | { kind: 'status-before-apply'; status: number; body?: unknown }
  | { kind: 'status-after-apply'; status: number; body?: unknown }
  | { kind: 'unparseable' }
  | { kind: 'rate-limit' };
export interface FaultMatch {
  method?: string;
  path?: string | RegExp;
  endpoint?: string;
  times?: number;
}

export interface FakeRequest {
  seq: number;
  method: string;
  path: string;
  query: Record<string, string>;
  endpoint: string | null;
  version: string | null;
  tokenLabel: string | null;
  tokenLocation: string | null;
  status: number | null;
  applied: boolean;
  objectId: string | null;
  fault: Fault['kind'] | null;
  /** performance.now() when the request reached the fake's handler (task ghl-9: how long the fake took to answer). */
  receivedAt: number;
  /** performance.now() when the fake wrote its answer; null while unanswered (a hang, a reset). */
  answeredAt: number | null;
}

export interface FakeGhlOptions {
  locations: FakeLocationInput[];
  burstMax?: number;
  intervalMs?: number;
  dailyMax?: number;
  searchLagMs?: number;
  now?: () => number;
}

interface Route {
  endpoint: string;
  method: string;
  re: RegExp;
  scope: FakeScope;
  write: boolean;
  handle: (c: Call) => Answer;
}
interface Call {
  loc: Location;
  params: string[];
  query: Record<string, string>;
  body: Obj;
  now: number;
  /** The Version header the request carried. */
  version: string;
}
interface Answer {
  status: number;
  body: unknown;
  /** The write changed state (a create or update ran). */
  applied?: boolean;
  objectId?: string;
}

const err = (status: number, message: string | string[], extra: Obj = {}): Answer => ({
  status,
  body: status === 422 ? { statusCode: 422, message, error: 'Unprocessable Entity', ...extra } : { statusCode: status, message, ...extra },
});
const notFound = (what: string) => err(404, `${what} not found`);
/** The E-15 query names LIVE GHL answered 200 for under Version v3 on 2026-11-13 (task ghl-7). */
const E15_V3_QUERY = new Set(['locationId', 'pipelineId', 'contactId', 'limit']);

export class FakeGhl {
  readonly requests: FakeRequest[] = [];
  url = '';
  port = 0;
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly locations = new Map<string, Location>();
  private readonly tokens = new Map<string, Token>();
  private readonly faults: { fault: Fault; match: FaultMatch; left: number }[] = [];
  private seq = 0;
  private ids = 0;
  private readonly routes: Route[];
  readonly burstMax: number;
  readonly intervalMs: number;
  readonly dailyMax: number;
  searchLagMs: number;
  /** How long a new contact stays invisible to GET /contacts/search/duplicate (E11's worst case). */
  duplicateLagMs = 0;
  /** Called for every request as it arrives, before any fault or answer (tests check invariants here). */
  onRequest: ((entry: FakeRequest) => void) | undefined = undefined;
  /** Events GET /calendars/events/appointments/:id answers 404 for (a read-back that lags or is hidden). */
  readonly hiddenEvents = new Set<string>();
  /** Every new appointment starts hidden from E-23 (see hiddenEvents) until a test reveals it. */
  hideNewEvents = false;
  /**
   * How E-20 misbehaves: 'ignore-timezone' answers in the location's zone whatever the request asks; 'wrong-offset'
   * labels every slot +00:00 off by an hour; 'bad-slot' adds one unparseable slot; 'junk-keys' adds non-date keys.
   */
  freeSlotsMode: 'normal' | 'ignore-timezone' | 'wrong-offset' | 'bad-slot' | 'junk-keys' = 'normal';
  private readonly now: () => number;

  constructor(opts: FakeGhlOptions) {
    this.burstMax = opts.burstMax ?? 100;
    this.intervalMs = opts.intervalMs ?? 10_000;
    this.dailyMax = opts.dailyMax ?? 200_000;
    this.searchLagMs = opts.searchLagMs ?? 0;
    this.now = opts.now ?? Date.now;
    for (const l of opts.locations) {
      this.locations.set(l.id, {
        id: l.id,
        name: l.name,
        timezone: l.timezone,
        pipelines: l.pipelines ?? [],
        calendars: l.calendars ?? [],
        customFields: l.customFields ?? [],
        workflows: l.workflows ?? [],
        users: l.users ?? [],
        contacts: new Map(),
        notes: new Map(),
        opportunities: new Map(),
        events: new Map(),
        messages: new Map(),
        daily: { start: 0, used: 0 },
      });
      for (const t of l.tokens) this.addToken(l.id, t.token, t.scopes ?? ALL_SCOPES, t.label);
    }
    this.routes = this.buildRoutes();
  }

  async start(port = 0): Promise<this> {
    const server = createServer((req, res) => void this.handle(req, res));
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${this.port}`;
    return this;
  }

  /** Stops listening (new connections are refused) but keeps every object; acceptConnections listens again. */
  async refuseConnections(): Promise<void> {
    await this.stopServer();
  }
  async acceptConnections(): Promise<void> {
    await this.start(this.port);
  }
  async close(): Promise<void> {
    await this.stopServer();
  }
  private async stopServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  addToken(locationId: string, token: string, scopes: FakeScope[], label?: string): void {
    this.tokens.set(token, {
      token,
      label: label ?? `token-${this.tokens.size + 1}`,
      locationId,
      scopes: new Set(scopes),
      valid: true,
      burst: { start: 0, used: 0 },
    });
  }
  revokeToken(token: string): void {
    const t = this.tokens.get(token);
    if (t) t.valid = false;
  }
  inject(fault: Fault, match: FaultMatch = {}): void {
    this.faults.push({ fault, match, left: match.times ?? 1 });
  }
  clearFaults(): void {
    this.faults.length = 0;
  }
  /** True while a 'hang' fault still has uses left: a request may be about to go unanswered on purpose. */
  hangArmed(): boolean {
    return this.faults.some((f) => f.left > 0 && f.fault.kind === 'hang');
  }
  /**
   * True while a test is deliberately making requests fail (task ghl-11): any fault with uses left (hang, reset,
   * status, unparseable, 429), an onRequest hook, or the fake refusing connections. The CRM harness never re-runs a
   * setup step while this is true.
   */
  faultArmed(): boolean {
    return this.faults.some((f) => f.left > 0) || this.onRequest !== undefined || this.server === null;
  }
  location(id: string): Location {
    const loc = this.locations.get(id);
    if (!loc) throw new Error(`fake GHL has no location ${id}`);
    return loc;
  }
  /** Applied writes, optionally only those to one object or of one endpoint. */
  writes(filter: { objectId?: string; endpoint?: string } = {}): FakeRequest[] {
    return this.requests.filter(
      (r) => r.applied && (!filter.objectId || r.objectId === filter.objectId) && (!filter.endpoint || r.endpoint === filter.endpoint),
    );
  }
  /** Requests that reached a route (not refused by a fault before routing), optionally of one endpoint. */
  calls(endpoint?: string): FakeRequest[] {
    return this.requests.filter((r) => !endpoint || r.endpoint === endpoint);
  }

  /** Adds a calendar to a location (twoLocations stays as other tests expect it). */
  addCalendar(locationId: string, cal: FakeCalendar): void {
    this.location(locationId).calendars.push(cal);
  }
  /** #362: a GHL user of the location, listed by E-28. */
  addUser(locationId: string, user: FakeUser): void {
    this.location(locationId).users.push(user);
  }
  /** Every appointment in a location, deleted ones included. */
  /** Issue #363: the status a new message (E-26) starts with; E-27 answers it until setMessageStatus changes it. */
  messageStatusOnSend = 'delivered';
  /** Issue #363: every message E-26 accepted on this location, oldest first. */
  messagesOf(locationId: string): Obj[] {
    return [...this.location(locationId).messages.values()];
  }
  /** Issue #363: the carrier's answer arriving later (sent, delivered, failed, undelivered...). */
  setMessageStatus(locationId: string, messageId: string, status: string): void {
    const m = this.location(locationId).messages.get(messageId);
    if (!m) throw new Error(`fake GHL has no message ${messageId}`);
    m['status'] = status;
  }
  eventsOf(locationId: string): Obj[] {
    return [...this.location(locationId).events.values()];
  }
  /** Staff changing an appointment's status in GHL (cancelled, showed, noshow, invalid...). */
  setEventStatus(locationId: string, eventId: string, status: string): void {
    const e = this.location(locationId).events.get(eventId);
    if (!e) throw new Error(`fake GHL has no event ${eventId}`);
    e['appointmentStatus'] = status;
  }
  /** Staff deleting an appointment: E-23 still answers with deleted true, E-21 no longer lists it. */
  deleteEvent(locationId: string, eventId: string): void {
    const e = this.location(locationId).events.get(eventId);
    if (!e) throw new Error(`fake GHL has no event ${eventId}`);
    e['deleted'] = true;
  }
  /** An appointment GHL no longer has at all: E-23 answers 404 and E-21 no longer lists it. */
  purgeEvent(locationId: string, eventId: string): void {
    if (!this.location(locationId).events.delete(eventId)) throw new Error(`fake GHL has no event ${eventId}`);
  }
  /** Staff deleting a calendar: E-19 no longer lists it and E-20 answers 404 (its events stay). Returns it, to add back. */
  removeCalendar(locationId: string, calendarId: string): FakeCalendar {
    const cals = this.location(locationId).calendars;
    const i = cals.findIndex((c) => c.id === calendarId);
    if (i < 0) throw new Error(`fake GHL has no calendar ${calendarId}`);
    return cals.splice(i, 1)[0]!;
  }
  /** Staff booking a slot directly in GHL (someone else takes it). */
  addStaffEvent(locationId: string, calendarId: string, startMs: number, endMs: number, title = 'Walk-in'): string {
    const id = this.newId('evt');
    this.location(locationId).events.set(id, {
      id,
      title,
      calendarId,
      locationId,
      contactId: 'staffContact',
      appointmentStatus: 'confirmed',
      startTime: new Date(startMs).toISOString(),
      endTime: new Date(endMs).toISOString(),
      dateAdded: new Date(this.now()).toISOString(),
    });
    return id;
  }

  private newId(prefix: string): string {
    this.ids += 1;
    return `${prefix}${String(this.ids).padStart(6, '0')}fake`;
  }

  private rateHeaders(token: Token | null, loc: Location | null, now: number): Record<string, string> {
    const burstLeft = token && now - token.burst.start < this.intervalMs ? Math.max(0, this.burstMax - token.burst.used) : this.burstMax;
    const dayMs = 86_400_000;
    const dailyRunning = loc && now - loc.daily.start < dayMs;
    const dailyLeft = dailyRunning ? Math.max(0, this.dailyMax - loc.daily.used) : this.dailyMax;
    return {
      'x-ratelimit-limit-daily': String(this.dailyMax),
      'x-ratelimit-daily-remaining': String(dailyLeft),
      'x-ratelimit-daily-reset': String(dailyRunning ? loc.daily.start + dayMs - now : dayMs),
      'x-ratelimit-max': String(this.burstMax),
      'x-ratelimit-remaining': String(burstLeft),
      'x-ratelimit-interval-milliseconds': String(this.intervalMs),
    };
  }

  /** Counts one request against the token's burst and the location's daily window; false when over a limit. */
  private count(token: Token, loc: Location, now: number): boolean {
    if (now - token.burst.start >= this.intervalMs) token.burst = { start: now, used: 0 };
    if (now - loc.daily.start >= 86_400_000) loc.daily = { start: now, used: 0 };
    if (token.burst.used >= this.burstMax || loc.daily.used >= this.dailyMax) return false;
    token.burst.used += 1;
    loc.daily.used += 1;
    return true;
  }

  private takeFault(method: string, path: string, endpoint: string | null): Fault | null {
    for (const f of this.faults) {
      if (f.left <= 0) continue;
      const m = f.match;
      if (m.method && m.method.toUpperCase() !== method) continue;
      if (m.endpoint && m.endpoint !== endpoint) continue;
      if (m.path && !(typeof m.path === 'string' ? path.startsWith(m.path) : m.path.test(path))) continue;
      f.left -= 1;
      return f.fault;
    }
    return null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const receivedAt = performance.now();
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const now = this.now();
    const url = new URL(req.url ?? '/', 'http://fake');
    const method = (req.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    let route: Route | undefined;
    let params: string[] = [];
    for (const r of this.routes) {
      const m = r.method === method ? r.re.exec(path) : null;
      if (m) {
        route = r;
        params = m.slice(1).map(decodeURIComponent);
        break;
      }
    }
    const auth = /^Bearer (.+)$/.exec(String(req.headers['authorization'] ?? ''));
    const token = auth ? this.tokens.get(auth[1]!) ?? null : null;
    const entry: FakeRequest = {
      seq: ++this.seq,
      method,
      path,
      query,
      endpoint: route?.endpoint ?? null,
      version: typeof req.headers['version'] === 'string' ? req.headers['version'] : null,
      tokenLabel: token?.label ?? null,
      tokenLocation: token?.locationId ?? null,
      status: null,
      applied: false,
      objectId: null,
      fault: null,
      receivedAt,
      answeredAt: null,
    };
    this.requests.push(entry);
    this.onRequest?.(entry);
    const loc = token ? this.locations.get(token.locationId) ?? null : null;
    const send = (status: number, body: unknown, raw?: string) => {
      entry.status = status;
      entry.answeredAt = performance.now();
      const text = raw ?? JSON.stringify(body);
      res.writeHead(status, { 'content-type': raw ? 'text/html' : 'application/json', ...this.rateHeaders(token, loc, now) });
      res.end(text);
    };
    const fault = this.takeFault(method, path, entry.endpoint);
    entry.fault = fault?.kind ?? null;
    if (fault?.kind === 'hang') return; // never answered
    if (fault?.kind === 'reset-before-apply') {
      req.socket.destroy();
      return;
    }
    if (fault?.kind === 'status-before-apply') return send(fault.status, fault.body ?? { statusCode: fault.status, message: 'Injected failure' });
    if (fault?.kind === 'unparseable') return send(200, null, '<html>gateway</html>');
    if (fault?.kind === 'rate-limit') {
      entry.status = 429;
      entry.answeredAt = performance.now();
      res.writeHead(429, { 'content-type': 'application/json', ...this.rateHeaders(token, loc, now), 'x-ratelimit-remaining': '0' });
      res.end(JSON.stringify({ statusCode: 429, message: 'Too Many Requests' }));
      return;
    }

    if (!entry.version) return send(400, { statusCode: 400, message: 'Version header was not found' });
    if (!token || !token.valid || !loc) return send(401, { statusCode: 401, message: 'Invalid token: access token is invalid', error: 'Unauthorized' });
    if (!route) return send(404, { statusCode: 404, message: `Cannot ${method} ${path}`, error: 'Not Found' });
    if (!this.count(token, loc, now)) return send(429, { statusCode: 429, message: 'Too Many Requests' });
    if (!token.scopes.has(route.scope)) return send(403, { statusCode: 403, message: 'The token is not authorized for this scope.' });
    let body: Obj = {};
    if (chunks.length > 0) {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Obj) : {};
      } catch {
        return send(400, { statusCode: 400, message: 'Unexpected token in JSON' });
      }
    }
    // A token works only for its own location: every locationId the request names must be the token's. location_id is
    // checked too, as a guard only: no client request names it (E-15 under v3 refuses it with 422, LIVE 2026-11-13).
    const named = [params[0] && route.re.source.startsWith('^\\/locations') ? params[0] : undefined, query['locationId'], query['location_id'], body['locationId']];
    if (named.some((id) => id !== undefined && id !== loc.id)) return send(403, { statusCode: 403, message: 'The token does not have access to this location' });

    const answer = route.handle({ loc, params, query, body, now, version: entry.version });
    if (answer.applied) {
      entry.applied = true;
      entry.objectId = answer.objectId ?? null;
    }
    if (fault?.kind === 'reset-after-apply') {
      entry.status = null;
      req.socket.destroy();
      return;
    }
    if (fault?.kind === 'status-after-apply') return send(fault.status, fault.body ?? { statusCode: fault.status, message: 'Injected failure' });
    send(answer.status, answer.body);
  }

  private buildRoutes(): Route[] {
    const id = '([A-Za-z0-9_-]+)';
    const r = (endpoint: string, method: string, path: string, scope: FakeScope, write: boolean, handle: (c: Call) => Answer): Route => ({
      endpoint,
      method,
      re: new RegExp(`^${path.replace(/\//g, '\\/').replace(/:id/g, id)}\\/?$`),
      scope,
      write,
      handle,
    });
    const contactOf = (c: Call) => c.loc.contacts.get(c.params[0]!);
    const publicContact = (x: Obj) => {
      const { visibleAt: _hidden, createdMs: _created, ...rest } = x;
      return rest;
    };
    return [
      r('E-06', 'GET', '/contacts/search/duplicate', 'contacts.readonly', false, (c) => {
        const email = c.query['email']?.toLowerCase();
        const number = c.query['number'];
        for (const x of c.loc.contacts.values()) {
          // duplicateLagMs: how long a new contact stays invisible to this lookup (spec E11, worst case).
          if (typeof x['createdMs'] === 'number' && x['createdMs'] + this.duplicateLagMs > c.now) continue;
          if (email && String(x['email'] ?? '').toLowerCase() === email) return { status: 200, body: { contact: publicContact(x), matchingField: 'email' } };
          if (number && x['phone'] === number) return { status: 200, body: { contact: publicContact(x), matchingField: 'phone' } };
        }
        return { status: 200, body: { contact: null } };
      }),
      r('E-07', 'POST', '/contacts/search', 'contacts.readonly', false, (c) => {
        const pageLimit = Number(c.body['pageLimit']);
        if (!c.body['locationId'] || !Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 500) {
          return err(422, ['locationId should not be empty', 'pageLimit must be between 1 and 500']);
        }
        const filters = Array.isArray(c.body['filters']) ? (c.body['filters'] as Obj[]) : [];
        const found = [...c.loc.contacts.values()].filter((x) => {
          if (x.visibleAt > c.now) return false;
          return filters.every((f) => {
            const field = String(f['field'] ?? '');
            const value = f['value'];
            // eq (the default) compares exactly; contains is a substring match, as GHL documents for custom fields.
            const contains = f['operator'] === 'contains';
            const matches = (stored: unknown) =>
              contains ? typeof stored === 'string' && typeof value === 'string' && stored.includes(value) : stored === value;
            if (field.startsWith('customFields.')) {
              const fid = field.slice('customFields.'.length);
              // A create body stores { id, fieldValue }; older fixtures store { id, value }.
              const cf = (x['customFields'] as { id: string; value?: unknown; fieldValue?: unknown }[] | undefined) ?? [];
              return cf.some((v) => v.id === fid && matches(v.fieldValue ?? v.value));
            }
            return matches(x[field]);
          });
        });
        return { status: 200, body: { contacts: found.slice(0, pageLimit).map(publicContact), total: found.length } };
      }),
      r('E-13', 'GET', '/contacts/:id/notes', 'contacts.readonly', false, (c) =>
        contactOf(c) ? { status: 200, body: { notes: c.loc.notes.get(c.params[0]!) ?? [] } } : notFound('Contact'),
      ),
      r('E-12', 'POST', '/contacts/:id/notes', 'contacts.write', true, (c) => {
        if (!contactOf(c)) return notFound('Contact');
        if (typeof c.body['body'] !== 'string' || c.body['body'] === '') return err(422, ['body should not be empty']);
        const note = { id: this.newId('note'), body: c.body['body'], contactId: c.params[0], dateAdded: new Date(c.now).toISOString() };
        c.loc.notes.set(c.params[0]!, [...(c.loc.notes.get(c.params[0]!) ?? []), note]);
        return { status: 201, body: { note }, applied: true, objectId: c.params[0] };
      }),
      r('E-11', 'POST', '/contacts/:id/tags', 'contacts.write', true, (c) => {
        const x = contactOf(c);
        if (!x) return notFound('Contact');
        if (!Array.isArray(c.body['tags'])) return err(422, ['tags must be an array']);
        const tags = [...new Set([...((x['tags'] as string[]) ?? []), ...(c.body['tags'] as string[])])];
        x['tags'] = tags;
        return { status: 201, body: { tags }, applied: true, objectId: c.params[0] };
      }),
      r('E-08', 'GET', '/contacts/:id', 'contacts.readonly', false, (c) => {
        const x = contactOf(c);
        return x ? { status: 200, body: { contact: publicContact(x) } } : notFound('Contact');
      }),
      r('E-09', 'POST', '/contacts', 'contacts.write', true, (c) => {
        if (!c.body['locationId']) return err(422, ['locationId should not be empty']);
        for (const x of c.loc.contacts.values()) {
          if ((c.body['email'] && x['email'] === c.body['email']) || (c.body['phone'] && x['phone'] === c.body['phone'])) {
            return err(400, 'This location does not allow duplicated contacts.', { meta: { contactId: x['id'], matchingField: c.body['email'] ? 'email' : 'phone' } });
          }
        }
        const contact = { ...c.body, id: this.newId('ct'), locationId: c.loc.id, dateAdded: new Date(c.now).toISOString(), visibleAt: c.now + this.searchLagMs, createdMs: c.now };
        c.loc.contacts.set(contact.id, contact);
        return { status: 201, body: { contact: publicContact(contact) }, applied: true, objectId: contact.id };
      }),
      r('E-10', 'PUT', '/contacts/:id', 'contacts.write', true, (c) => {
        const x = contactOf(c);
        if (!x) return notFound('Contact');
        Object.assign(x, c.body, { id: x['id'], locationId: c.loc.id, visibleAt: c.now + this.searchLagMs });
        return { status: 200, body: { succeded: true, contact: publicContact(x) }, applied: true, objectId: c.params[0] };
      }),
      r('E-14', 'GET', '/opportunities/pipelines', 'opportunities.readonly', false, (c) => ({ status: 200, body: { pipelines: c.loc.pipelines } })),
      r('E-15', 'GET', '/opportunities/search', 'opportunities.readonly', false, (c) => {
        // LIVE GHL, 2026-11-13 (task ghl-7): under Version v3 only the camelCase names work. Any other property answers
        // 422 "property <name> should not exist" (in query order), and a missing locationId adds "locationId must be a
        // string" and "locationId should not be empty". The fake accepts only the four names LIVE-verified with 200;
        // live GHL documents more (status, pipelineStageId, page, ...), UNVERIFIED and never sent by the client.
        // Under another Version (2021-07-28 documents the snake_case names, OP06) the fake keeps both spellings: UNVERIFIED.
        const v3 = c.version === 'v3';
        let pipelineId = c.query['pipelineId'];
        let contactId = c.query['contactId'];
        if (v3) {
          const messages = Object.keys(c.query)
            .filter((k) => !E15_V3_QUERY.has(k))
            .map((k) => `property ${k} should not exist`);
          if (!c.query['locationId']) messages.push('locationId must be a string', 'locationId should not be empty');
          if (messages.length > 0) return err(422, messages);
        } else {
          pipelineId = c.query['pipeline_id'] ?? pipelineId;
          contactId = c.query['contact_id'] ?? contactId;
        }
        const limit = Math.min(Number(c.query['limit'] ?? 20), 100);
        const found = [...c.loc.opportunities.values()].filter(
          (o) => (!pipelineId || o['pipelineId'] === pipelineId) && (!contactId || o['contactId'] === contactId),
        );
        return { status: 200, body: { opportunities: found.slice(0, limit), meta: { total: found.length }, traceId: 'fake-trace' } };
      }),
      r('E-16', 'GET', '/opportunities/:id', 'opportunities.readonly', false, (c) => {
        const o = c.loc.opportunities.get(c.params[0]!);
        return o ? { status: 200, body: { opportunity: o } } : notFound('Opportunity');
      }),
      r('E-17', 'POST', '/opportunities', 'opportunities.write', true, (c) => {
        const missing = ['pipelineId', 'locationId', 'name', 'status'].filter((k) => !c.body[k]);
        if (missing.length > 0) return err(422, missing.map((k) => `${k} should not be empty`));
        if (!c.loc.pipelines.some((p) => p.id === c.body['pipelineId'])) return err(400, 'Pipeline not found');
        const dup = [...c.loc.opportunities.values()].find((o) => c.body['contactId'] && o['contactId'] === c.body['contactId'] && o['pipelineId'] === c.body['pipelineId']);
        if (dup) return err(400, 'Can not create duplicate opportunity for the contact.', { code: 'OPPORTUNITY_NO_DUPLICATE', meta: { existingId: dup['id'] } });
        const o = { ...c.body, id: this.newId('opp'), locationId: c.loc.id, createdAt: new Date(c.now).toISOString() };
        c.loc.opportunities.set(o.id, o);
        return { status: 201, body: { opportunity: o }, applied: true, objectId: o.id };
      }),
      r('E-18', 'PUT', '/opportunities/:id', 'opportunities.write', true, (c) => {
        const o = c.loc.opportunities.get(c.params[0]!);
        if (!o) return notFound('Opportunity');
        Object.assign(o, c.body, { id: o['id'], locationId: c.loc.id, updatedAt: new Date(c.now).toISOString() });
        return { status: 200, body: { opportunity: o }, applied: true, objectId: c.params[0] };
      }),
      r('E-21', 'GET', '/calendars/events', 'calendars/events.readonly', false, (c) => {
        const start = Number(c.query['startTime']);
        const end = Number(c.query['endTime']);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return err(422, ['startTime and endTime are required']);
        const events = [...c.loc.events.values()].filter(
          (e) =>
            e['deleted'] !== true &&
            (!c.query['calendarId'] || e['calendarId'] === c.query['calendarId']) &&
            Date.parse(String(e['startTime'])) < end &&
            Date.parse(String(e['endTime'])) > start,
        );
        return { status: 200, body: { events: events.map((e) => liveAppointment(c.loc.timezone, e)), traceId: 'fake-trace' } };
      }),
      r('E-22', 'POST', '/calendars/events/appointments', 'calendars/events.write', true, (c) => {
        const missing = ['calendarId', 'locationId', 'contactId', 'startTime'].filter((k) => !c.body[k]);
        if (missing.length > 0) return err(422, missing.map((k) => `${k} should not be empty`));
        const cal = c.loc.calendars.find((x) => x.id === c.body['calendarId']);
        if (!cal) return err(400, 'Calendar not found');
        const start = Date.parse(String(c.body['startTime']));
        const end = c.body['endTime'] ? Date.parse(String(c.body['endTime'])) : start + (cal.slotMinutes ?? 60) * 60_000;
        if (!Number.isFinite(start) || !Number.isFinite(end)) return err(422, ['startTime must be a valid ISO 8601 date']);
        if (this.busy(c.loc, cal.id, start, end)) return err(400, 'The slot you have selected is no longer available.');
        const event = {
          id: this.newId('evt'),
          title: c.body['title'] ?? 'Appointment',
          calendarId: cal.id,
          locationId: c.loc.id,
          contactId: c.body['contactId'],
          appointmentStatus: c.body['appointmentStatus'] ?? 'confirmed',
          startTime: new Date(start).toISOString(),
          endTime: new Date(end).toISOString(),
          notes: c.body['notes'],
          description: c.body['description'],
          address: c.body['address'],
          // ghl-13: the salesperson a booking is assigned to (the live field name is UNVERIFIED).
          ...(c.body['assignedUserId'] !== undefined ? { assignedUserId: c.body['assignedUserId'] } : {}),
          dateAdded: new Date(c.now).toISOString(),
        };
        c.loc.events.set(event.id, event);
        if (this.hideNewEvents) this.hiddenEvents.add(event.id);
        return { status: 201, body: event, applied: true, objectId: event.id };
      }),
      r('E-23', 'GET', '/calendars/events/appointments/:id', 'calendars/events.readonly', false, (c) => {
        const e = c.loc.events.get(c.params[0]!);
        return e && !this.hiddenEvents.has(String(e['id'])) ? { status: 200, body: { appointment: liveAppointment(c.loc.timezone, e), traceId: 'fake-trace' } } : notFound('Event');
      }),
      r('E-24', 'PUT', '/calendars/events/appointments/:id', 'calendars/events.write', true, (c) => {
        const e = c.loc.events.get(c.params[0]!);
        if (!e) return notFound('Event');
        Object.assign(e, c.body, { id: e['id'], locationId: c.loc.id });
        return { status: 200, body: e, applied: true, objectId: c.params[0] };
      }),
      r('E-20', 'GET', '/calendars/:id/free-slots', 'calendars.readonly', false, (c) => {
        const cal = c.loc.calendars.find((x) => x.id === c.params[0]);
        if (!cal) return notFound('Calendar');
        const start = Number(c.query['startDate']);
        const end = Number(c.query['endDate']);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return err(422, ['startDate and endDate must be epoch milliseconds']);
        if (end - start > 31 * 86_400_000) return err(422, ['The date range cannot be more than 31 days']);
        const tz = this.freeSlotsMode === 'ignore-timezone' ? c.loc.timezone : c.query['timezone'] || c.loc.timezone;
        const days = this.freeSlots(c.loc, cal, start, end, tz);
        if (this.freeSlotsMode === 'wrong-offset') {
          for (const d of Object.values(days)) d.slots = d.slots.map((x) => x.replace(/[+-]\d{2}:\d{2}$/, '+00:00'));
        }
        if (this.freeSlotsMode === 'bad-slot') {
          const first = Object.values(days)[0];
          if (first) first.slots.push('not-a-time');
        }
        const junk = this.freeSlotsMode === 'junk-keys' ? { '_dates_': { slots: ['nonsense'] }, meta: 1 } : {};
        return { status: 200, body: { ...days, ...junk, traceId: 'fake-trace' } };
      }),
      // Issue #363: an SMS to a contact of this location (the contact must exist), and its delivery status.
      r('E-26', 'POST', '/conversations/messages', 'conversations/message.write', true, (c) => {
        if (c.body['type'] !== 'SMS') return err(422, ['type must be a valid enum value']);
        const contact = c.loc.contacts.get(String(c.body['contactId'] ?? ''));
        if (!contact) return err(400, 'Contact not found');
        if (typeof c.body['message'] !== 'string' || c.body['message'] === '') return err(422, ['message should not be empty']);
        const id = this.newId('msg');
        const conversationId = `conv${String(contact['id'])}`;
        c.loc.messages.set(id, { id, conversationId, contactId: contact['id'], locationId: c.loc.id, type: 'SMS', messageType: 'TYPE_SMS', direction: 'outbound', body: c.body['message'], status: this.messageStatusOnSend, dateAdded: new Date(c.now).toISOString() });
        return { status: 201, body: { conversationId, messageId: id, msg: 'Message queued successfully.' }, applied: true, objectId: id };
      }),
      r('E-27', 'GET', '/conversations/messages/:id', 'conversations/message.readonly', false, (c) => {
        const m = c.loc.messages.get(c.params[0]!);
        return m ? { status: 200, body: { message: m } } : notFound('Message');
      }),
      r('E-25', 'GET', '/workflows', 'workflows.readonly', false, (c) => ({
        status: 200,
        body: { workflows: c.loc.workflows.map((w) => ({ ...w, locationId: c.loc.id })) },
      })),
      r('E-19', 'GET', '/calendars', 'calendars.readonly', false, (c) => ({
        status: 200,
        body: {
          calendars: c.loc.calendars.map((x) => ({
            id: x.id,
            name: x.name,
            locationId: c.loc.id,
            isActive: x.isActive ?? true,
            teamMembers: (x.teamMembers ?? []).map((m) => ({ userId: m.userId, priority: 0.5, meetingLocationType: 'custom' })),
            ...(x.timezone ? { timezone: x.timezone } : {}),
          })),
        },
      })),
      // #362: the location's users (GET /users/?locationId=). The live shape is UNVERIFIED; the fake answers id and name only.
      r('E-28', 'GET', '/users', 'users.readonly', false, (c) => ({
        status: 200,
        body: { users: c.loc.users.map((u) => ({ id: u.id, name: u.name, firstName: u.name.split(' ')[0], lastName: u.name.split(' ').slice(1).join(' '), roles: { type: 'account', role: 'user', locationIds: [c.loc.id] } })) },
      })),
      r('E-05', 'GET', '/locations/:id/customFields', 'locations/customFields.readonly', false, (c) => {
        const model = c.query['model'] ?? 'contact';
        return { status: 200, body: { customFields: c.loc.customFields.filter((f) => f.model === model) } };
      }),
      r('E-04', 'GET', '/locations/:id', 'locations.readonly', false, (c) => ({
        status: 200,
        body: { location: { id: c.loc.id, name: c.loc.name, timezone: c.loc.timezone, companyId: 'companyFake001' } },
      })),
    ];
  }

  private busy(loc: Location, calendarId: string, start: number, end: number): boolean {
    for (const e of loc.events.values()) {
      if (e['calendarId'] !== calendarId || e['deleted'] === true) continue;
      if (['cancelled', 'invalid', 'noshow'].includes(String(e['appointmentStatus']))) continue;
      if (Date.parse(String(e['startTime'])) < end && Date.parse(String(e['endTime'])) > start) return true;
    }
    return false;
  }

  private freeSlots(loc: Location, cal: FakeCalendar, start: number, end: number, tz: string): Record<string, { slots: string[] }> {
    const out: Record<string, { slots: string[] }> = {};
    const minutes = cal.slotMinutes ?? 60;
    const [y, m, d] = localDate(start, tz);
    for (let day = 0; day < 40; day += 1) {
      const date = new Date(Date.UTC(y, m - 1, d + day));
      const dy = date.getUTCFullYear();
      const dm = date.getUTCMonth() + 1;
      const dd = date.getUTCDate();
      if (zonedToUtc(dy, dm, dd, 0, 0, tz) >= end) break;
      const slots: string[] = [];
      for (let minute = (cal.openHour ?? 9) * 60; minute < (cal.closeHour ?? 17) * 60; minute += minutes) {
        const at = zonedToUtc(dy, dm, dd, Math.floor(minute / 60), minute % 60, tz);
        if (at < start || at >= end || this.busy(loc, cal.id, at, at + minutes * 60_000)) continue;
        slots.push(isoWithOffset(at, tz));
      }
      if (slots.length > 0) out[`${dy}-${String(dm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`] = { slots };
    }
    return out;
  }
}

/** Minutes the zone is ahead of UTC at this instant. */
export function tzOffsetMinutes(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60_000);
}
function localDate(utcMs: number, tz: string): [number, number, number] {
  const local = new Date(utcMs + tzOffsetMinutes(utcMs, tz) * 60_000);
  return [local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate()];
}
function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const first = guess - tzOffsetMinutes(guess, tz) * 60_000;
  const second = guess - tzOffsetMinutes(first, tz) * 60_000;
  return second;
}
/**
 * One event as LIVE GHL serves it on E-23 (`appointment`) and E-21 (`events` entries), LIVE-verified 2026-11-14: exactly
 * these fields, the times ISO with the location's offset, and GHL's misspelled duplicate `appoinmentStatus` beside
 * `appointmentStatus` (the client must never read it). The store keeps UTC times; only the wire carries offsets.
 */
export const LIVE_APPOINTMENT_KEYS = [
  'id', 'calendarId', 'locationId', 'contactId', 'title', 'startTime', 'endTime', 'appointmentStatus', 'appoinmentStatus',
  'statusId', 'state', 'address', 'notes', 'description', 'assignedResources', 'isRecurring', 'createdBy',
  'appointmentMeta', 'deleted', 'dateAdded', 'dateUpdated',
] as const;
function liveAppointment(tz: string, e: Record<string, unknown>): Record<string, unknown> {
  const at = (v: unknown) => (Number.isFinite(Date.parse(String(v))) ? isoWithOffset(Date.parse(String(v)), tz) : v);
  const status = e['appointmentStatus'] ?? 'confirmed';
  return {
    id: e['id'],
    calendarId: e['calendarId'],
    locationId: e['locationId'],
    contactId: e['contactId'],
    title: e['title'] ?? '',
    startTime: at(e['startTime']),
    endTime: at(e['endTime']),
    appointmentStatus: status,
    appoinmentStatus: status,
    statusId: 'fakeStatus01',
    state: 'booked',
    address: e['address'] ?? '',
    notes: e['notes'] ?? '',
    description: e['description'] ?? '',
    assignedResources: [],
    isRecurring: false,
    createdBy: { source: 'third_party', userId: null },
    appointmentMeta: { slotType: 'default' },
    deleted: e['deleted'] === true,
    dateAdded: at(e['dateAdded']),
    dateUpdated: at(e['dateUpdated'] ?? e['dateAdded']),
    // #362: the assigned salesperson, as GHL's documented appointment schema names it. The 2026-11-14 live read had no
    // assigned user, so whether live GHL echoes this name is UNVERIFIED.
    ...(e['assignedUserId'] !== undefined ? { assignedUserId: e['assignedUserId'] } : {}),
  };
}

export function isoWithOffset(utcMs: number, tz: string): string {
  const off = tzOffsetMinutes(utcMs, tz);
  const local = new Date(utcMs + off * 60_000).toISOString().slice(0, 19);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

export async function startFakeGhl(opts: FakeGhlOptions): Promise<FakeGhl> {
  return new FakeGhl(opts).start();
}

/** Two synthetic locations, as most GHL tests need. The tokens are obviously fake test values. */
export function twoLocations(): FakeLocationInput[] {
  return [
    {
      id: 'locFakeAlpha01',
      name: 'Alpha Synthetic Motors',
      timezone: 'America/Chicago',
      tokens: [{ token: 'pit-fake-alpha-0000000001', label: 'alpha-1' }],
      pipelines: [
        {
          id: 'pipeAlphaSales',
          name: 'Sales',
          stages: [
            { id: 'stgAlphaNew', name: 'New Lead', position: 0 },
            { id: 'stgAlphaEngaged', name: 'Engaged', position: 1 },
            { id: 'stgAlphaBooked', name: 'Appointment Booked', position: 2 },
            { id: 'stgAlphaDone', name: 'Appointment Completed', position: 3 },
          ],
        },
      ],
      calendars: [{ id: 'calAlphaSales', name: 'Sales Appointments' }],
      customFields: [
        { id: 'cfAlphaLeadRef', name: 'Meta Lister lead reference', fieldKey: 'contact.meta_lister_lead_ref', dataType: 'TEXT', model: 'contact' },
        { id: 'cfAlphaVehicle', name: 'Vehicle', fieldKey: 'opportunity.vehicle', dataType: 'TEXT', model: 'opportunity' },
      ],
    },
    {
      id: 'locFakeBravo02',
      name: 'Bravo Synthetic Autos',
      timezone: 'America/New_York',
      tokens: [{ token: 'pit-fake-bravo-0000000001', label: 'bravo-1' }],
    },
  ];
}
