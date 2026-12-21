// The GHL endpoint table (spec 1.4, task ghl-1): every endpoint the integration may call, E-04 to E-25 (mode A, so no
// OAuth endpoint). One row holds the method, the path builder, the Version header, the scope, the effect (read or
// write) and the token kind. Anything not in this table cannot be called: the client builds requests only from it,
// and every built path is checked once more against the never-called list before any network I/O (T-G01, T-G02).

/** One Version value for the whole integration (spec 1.4, G8). Changing it means changing the builders and their tests. */
export const GHL_VERSION = 'v3';
/** The only GHL host the client talks to (spec 1.4 [AU01]). */
export const GHL_HOST = 'services.leadconnectorhq.com';
export const GHL_BASE_URL = `https://${GHL_HOST}`;

export type GhlScope =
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
  // Issue #363: the salesperson text (E-26) and its delivery status (E-27).
  | 'conversations/message.write'
  | 'conversations/message.readonly'
  // Issue #362: the location's users (E-28).
  | 'users.readonly';

export type GhlTokenKind = 'Location' | 'Company';
export type GhlMethod = 'GET' | 'POST' | 'PUT';
export type GhlEffect = 'read' | 'write';

export type EndpointId =
  | 'E-04' | 'E-05' | 'E-06' | 'E-07' | 'E-08' | 'E-09' | 'E-10' | 'E-11' | 'E-12' | 'E-13' | 'E-14'
  | 'E-15' | 'E-16' | 'E-17' | 'E-18' | 'E-19' | 'E-20' | 'E-21' | 'E-22' | 'E-23' | 'E-24'
  | 'E-25' | 'E-26' | 'E-27' | 'E-28';

export interface EndpointSpec {
  readonly id: EndpointId;
  readonly method: GhlMethod;
  /** The path with {placeholders}, for documentation and tests. */
  readonly template: string;
  /** The placeholders the path needs, in order. */
  readonly pathParams: readonly string[];
  readonly version: typeof GHL_VERSION;
  readonly scope: GhlScope;
  readonly effect: GhlEffect;
  readonly token: GhlTokenKind;
  /** Whether the request has a JSON body. */
  readonly body: boolean;
}

const row = (
  id: EndpointId,
  method: GhlMethod,
  template: string,
  scope: GhlScope,
  effect: GhlEffect,
  body = method !== 'GET',
): EndpointSpec => ({
  id,
  method,
  template,
  pathParams: [...template.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]!),
  version: GHL_VERSION,
  scope,
  effect,
  token: 'Location',
  body,
});

export const ENDPOINTS: Readonly<Record<EndpointId, EndpointSpec>> = Object.freeze({
  'E-04': row('E-04', 'GET', '/locations/{locationId}', 'locations.readonly', 'read'),
  'E-05': row('E-05', 'GET', '/locations/{locationId}/customFields', 'locations/customFields.readonly', 'read'),
  'E-06': row('E-06', 'GET', '/contacts/search/duplicate', 'contacts.readonly', 'read'),
  // A read-only POST: the search body carries the filters.
  'E-07': row('E-07', 'POST', '/contacts/search', 'contacts.readonly', 'read', true),
  'E-08': row('E-08', 'GET', '/contacts/{contactId}', 'contacts.readonly', 'read'),
  'E-09': row('E-09', 'POST', '/contacts/', 'contacts.write', 'write'),
  'E-10': row('E-10', 'PUT', '/contacts/{contactId}', 'contacts.write', 'write'),
  'E-11': row('E-11', 'POST', '/contacts/{contactId}/tags', 'contacts.write', 'write'),
  'E-12': row('E-12', 'POST', '/contacts/{contactId}/notes', 'contacts.write', 'write'),
  'E-13': row('E-13', 'GET', '/contacts/{contactId}/notes', 'contacts.readonly', 'read'),
  'E-14': row('E-14', 'GET', '/opportunities/pipelines', 'opportunities.readonly', 'read'),
  'E-15': row('E-15', 'GET', '/opportunities/search', 'opportunities.readonly', 'read'),
  'E-16': row('E-16', 'GET', '/opportunities/{opportunityId}', 'opportunities.readonly', 'read'),
  'E-17': row('E-17', 'POST', '/opportunities/', 'opportunities.write', 'write'),
  'E-18': row('E-18', 'PUT', '/opportunities/{opportunityId}', 'opportunities.write', 'write'),
  'E-19': row('E-19', 'GET', '/calendars/', 'calendars.readonly', 'read'),
  'E-20': row('E-20', 'GET', '/calendars/{calendarId}/free-slots', 'calendars.readonly', 'read'),
  'E-21': row('E-21', 'GET', '/calendars/events', 'calendars/events.readonly', 'read'),
  'E-22': row('E-22', 'POST', '/calendars/events/appointments', 'calendars/events.write', 'write'),
  'E-23': row('E-23', 'GET', '/calendars/events/appointments/{eventId}', 'calendars/events.readonly', 'read'),
  'E-24': row('E-24', 'PUT', '/calendars/events/appointments/{eventId}', 'calendars/events.write', 'write'),
  // The workflow list (task ghl-5), read only by the live verification tool to check D33 precondition 2. UNVERIFIED
  // against the live API: the tool treats any error or unexpected shape as NOT_CHECKED and never guesses.
  'E-25': row('E-25', 'GET', '/workflows/', 'workflows.readonly', 'read'),
  // Issue #363: one SMS to a recorded Dreidas staff contact (the salesperson), and the read of its delivery status. The
  // gateway allows E-26 only for a contact in ghl_staff_contacts that is no lead's contact, and E-27 only for a message
  // id our own SALESPERSON_NOTIFY operation recorded (gateway.ts). UNVERIFIED against the live API: request and answer
  // shapes follow GHL's public documentation; an unexpected answer is UNKNOWN or not delivered, never a resend.
  'E-26': row('E-26', 'POST', '/conversations/messages', 'conversations/message.write', 'write'),
  'E-27': row('E-27', 'GET', '/conversations/messages/{messageId}', 'conversations/message.readonly', 'read'),
  // The location's users (#362): verifyLink checks that each salesperson route's GHL user exists, and the dashboard
  // offers them as a picker. Only id and name are kept. The live response shape is UNVERIFIED.
  'E-28': row('E-28', 'GET', '/users/', 'users.readonly', 'read'),
});

/** The only message type the integration ever sends (E-26). */
export const SMS_TYPE = 'SMS';

/**
 * Requests the integration never makes (spec 1.4), checked against every built request: upserts (they can merge or
 * overwrite records), opportunity status (GD12), any pipeline change, deletes, block slots, conversations, users and
 * OAuth. A table row can never produce one of these, and this list proves it again at run time. Conversations stay walled
 * except exactly two calls (issue #363): POST /conversations/messages and GET /conversations/messages/{id}.
 */
const NEVER_CALLED: { method: RegExp; path: RegExp; why: string; unless?: (method: string, bare: string) => boolean }[] = [
  { method: /^POST$/, path: /^\/contacts\/upsert\/?$/, why: 'contact upsert' },
  { method: /^POST$/, path: /^\/opportunities\/upsert\/?$/, why: 'opportunity upsert' },
  { method: /^PUT$/, path: /^\/opportunities\/[^/]+\/status\/?$/, why: 'opportunity status' },
  { method: /^(POST|PUT|DELETE|PATCH)$/, path: /^\/opportunities\/pipelines(\/|$)/, why: 'pipeline change' },
  { method: /^DELETE$/, path: /.*/, why: 'delete' },
  { method: /^POST$/, path: /^\/calendars\/events\/block-slots\/?$/, why: 'block slots' },
  { method: /.*/, path: /^\/conversations(\/|$)/, why: 'conversations', unless: (m, p) => conversationsOpening(m, p) },
  { method: /^POST$/, path: /^\/users\/?$/, why: 'user create' },
  { method: /.*/, path: /^\/oauth(\/|$)/, why: 'OAuth' },
];

/** Words GHL uses under /conversations/messages/ that are not message ids (exports, uploads, inbound, status...). */
const MESSAGE_PATH_WORDS = /^(export|inbound|outbound|upload|email|status|recording|recordings|transcription|transcriptions|attachments)$/i;

/** The two conversations calls the wall lets through (issue #363); everything else under /conversations stays refused. */
function conversationsOpening(method: string, bare: string): boolean {
  if (method === 'POST') return /^\/conversations\/messages\/?$/.test(bare);
  if (method !== 'GET') return false;
  // A built path holds a safe id; the table's own template holds the {messageId} placeholder.
  const m = /^\/conversations\/messages\/([A-Za-z0-9_-]{1,100}|\{messageId\})$/.exec(bare);
  return m !== null && !MESSAGE_PATH_WORDS.test(m[1]!);
}

/** The reason a request is never made, or null when it is not on the never-called list. */
export function neverCalledReason(method: string, path: string): string | null {
  const bare = path.split('?')[0]!;
  const upper = method.toUpperCase();
  for (const rule of NEVER_CALLED) {
    if (rule.method.test(upper) && rule.path.test(bare) && !rule.unless?.(upper, bare)) return rule.why;
  }
  return null;
}

/** Thrown before any network I/O when a request breaks a rule of the table (X3, X6, the never-called list). */
export class GhlRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GhlRefusedError';
  }
}

/** GHL ids in paths and queries: letters, digits, _ and -, as the links table checks location ids. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export type QueryValue = string | number | boolean | undefined;

export interface RequestInput {
  path?: Record<string, string>;
  query?: Record<string, QueryValue>;
  body?: Record<string, unknown>;
}

export interface BuiltRequest {
  spec: EndpointSpec;
  method: GhlMethod;
  /** Path and query, starting with /. */
  pathAndQuery: string;
  body: string | undefined;
}

/**
 * Builds one request from the table. Throws GhlRefusedError for an unknown endpoint, a missing or unsafe path value,
 * a body on a GET, or anything that lands on the never-called list.
 */
export function buildRequest(id: EndpointId, input: RequestInput = {}): BuiltRequest {
  const spec = (ENDPOINTS as Record<string, EndpointSpec | undefined>)[id];
  if (!spec) throw new GhlRefusedError('UNKNOWN_ENDPOINT', `endpoint ${String(id)} is not in the table`);
  let path = spec.template;
  for (const name of spec.pathParams) {
    const value = input.path?.[name];
    if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new GhlRefusedError('BAD_PATH_PARAM', `${spec.id}: ${name} is missing or not a GHL id`);
    path = path.replace(`{${name}}`, encodeURIComponent(value));
  }
  const extra = Object.keys(input.path ?? {}).filter((k) => !spec.pathParams.includes(k));
  if (extra.length > 0) throw new GhlRefusedError('BAD_PATH_PARAM', `${spec.id}: unexpected path values ${extra.join(', ')}`);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input.query ?? {})) {
    if (value === undefined) continue;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key)) throw new GhlRefusedError('BAD_QUERY', `${spec.id}: query key ${key} is not allowed`);
    query.set(key, String(value));
  }
  if (!spec.body && input.body !== undefined) throw new GhlRefusedError('BODY_NOT_ALLOWED', `${spec.id} takes no body`);
  // Issue #363: E-26 sends only an SMS; any other message type (email, WhatsApp, a call...) is refused here.
  if (spec.id === 'E-26' && input.body?.['type'] !== SMS_TYPE) throw new GhlRefusedError('NOT_SMS', 'E-26 sends only type SMS');
  const qs = query.toString();
  const pathAndQuery = qs ? `${path}?${qs}` : path;
  const why = neverCalledReason(spec.method, pathAndQuery);
  if (why) throw new GhlRefusedError('NEVER_CALLED', `${spec.method} ${path} is never called (${why})`);
  return { spec, method: spec.method, pathAndQuery, body: spec.body ? JSON.stringify(input.body ?? {}) : undefined };
}

/** Every locationId a request names, in its path, query and top-level body (rule X3 compares them with the link's). */
export function locationIdsIn(input: RequestInput): string[] {
  const found: string[] = [];
  const take = (v: unknown) => {
    if (v !== undefined) found.push(String(v));
  };
  take(input.path?.['locationId']);
  take(input.query?.['locationId']);
  take(input.query?.['location_id']);
  take(input.body?.['locationId']);
  take(input.body?.['location_id']);
  return found;
}
