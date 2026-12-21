// The one way cloud code calls GHL for a link (task ghl-1). It enforces the program rules before any I/O:
//
// - rule 1: nothing happens unless GHL is enabled AND the link is ACTIVE AND its write mode allows the write;
// - rule 2: testmarket subjects go only to sandbox links in TESTMARKET mode; production accepts writes only in
//   SYNTHETIC_ONLY mode, for synthetic subjects;
// - issue #363: the staff subject (the salesperson's text) goes only to sandbox links in TESTMARKET mode, and may only
//   create the staff contact (E-09) and send the SMS (E-26); E-26 takes no other subject. Before any I/O, E-26 must name
//   a recorded staff contact that is no lead's contact, and E-27 a message our own text sent (staff-contacts.ts);
// - the token is the link's own ACTIVE credential, bound to the link's location (a credential of link A is never used
//   for location B: the client refuses a token location that differs from the request's);
// - a 401 marks the credential INVALID and opens GHL_AUTH_REQUIRED. The outcome is returned as it is; the caller
//   decides what it means for its operation (an UNKNOWN write is never re-sent, rule 4).
//
// Callers must not hold a database transaction while calling (G1).
import type { Cloud } from '../context.js';
import type { CallOptions, CallOutcome, Priority } from './client.js';
import { markAuthFailure, loadToken, rateScope } from './credentials.js';
import { ENDPOINTS, GhlRefusedError, type EndpointId, type RequestInput } from './endpoints.js';
import type { LinkRow } from './links.js';
import { assertStaffCallAllowed } from './staff-contacts.js';

/**
 * What a write is about: a synthetic test subject, a testmarket lead, or (issue #363) a Dreidas staff contact, the
 * salesperson a booking's text goes to. Real customer data is not written in ghl-1.
 */
export type WriteSubject = 'synthetic' | 'testmarket' | 'staff';

/** The only writes the staff subject may make: create the staff contact, send the text. */
const STAFF_WRITES: readonly EndpointId[] = ['E-09', 'E-26'];

export interface GatewayOptions extends CallOptions {
  priority?: Priority;
  write?: { subject: WriteSubject };
}

/** Throws GhlRefusedError when the link may not be called (or may not take this write); no I/O happens then. */
export function assertCallAllowed(cloud: Cloud, link: LinkRow, endpoint: EndpointId, write?: { subject: WriteSubject }): void {
  if (!cloud.ghl) throw new GhlRefusedError('GHL_DISABLED', 'the GHL integration is not enabled');
  if (link.state !== 'ACTIVE') throw new GhlRefusedError('LINK_NOT_ACTIVE', `the link is ${link.state}`);
  if (ENDPOINTS[endpoint].effect !== 'write') return;
  if (!write) throw new GhlRefusedError('WRITE_NOT_ALLOWED', `${endpoint} is a write and needs a subject`);
  if (link.write_mode === 'OFF') throw new GhlRefusedError('WRITE_NOT_ALLOWED', 'the link write mode is OFF');
  if (link.environment === 'production' && !(link.write_mode === 'SYNTHETIC_ONLY' && write.subject === 'synthetic')) {
    throw new GhlRefusedError('WRITE_NOT_ALLOWED', 'a production location takes only synthetic writes in SYNTHETIC_ONLY mode');
  }
  if (write.subject === 'testmarket' && !(link.write_mode === 'TESTMARKET' && link.environment === 'sandbox')) {
    throw new GhlRefusedError('WRITE_NOT_ALLOWED', 'testmarket leads go only to a sandbox link in TESTMARKET mode');
  }
  if (endpoint === 'E-26' && write.subject !== 'staff') throw new GhlRefusedError('WRITE_NOT_ALLOWED', 'E-26 sends only the salesperson text');
  if (write.subject === 'staff') {
    if (!STAFF_WRITES.includes(endpoint)) throw new GhlRefusedError('WRITE_NOT_ALLOWED', `the staff subject may not call ${endpoint}`);
    if (!(link.write_mode === 'TESTMARKET' && link.environment === 'sandbox')) {
      throw new GhlRefusedError('WRITE_NOT_ALLOWED', 'the salesperson text goes only through a sandbox link in TESTMARKET mode');
    }
  }
}

export async function callForLink(cloud: Cloud, link: LinkRow, endpoint: EndpointId, input: RequestInput, options: GatewayOptions = {}): Promise<CallOutcome> {
  assertCallAllowed(cloud, link, endpoint, options.write);
  await assertStaffCallAllowed(cloud.db, link, endpoint, input, options.write?.subject === 'staff');
  const rt = cloud.ghl!;
  const loaded = await loadToken(rt, cloud.db, link);
  if (!loaded.ok) {
    throw new GhlRefusedError(loaded.reason === 'NO_CREDENTIAL' ? 'NO_CREDENTIAL' : 'NO_USABLE_CREDENTIAL', `the link has no usable token (${loaded.reason})`);
  }
  const { priority, write: _write, ...callOptions } = options;
  const outcome = await rt.client.call(
    endpoint,
    input,
    {
      locationId: link.ghl_location_id,
      token: loaded.token,
      tokenLocationId: loaded.tokenLocationId,
      tokenKind: 'Location',
      rate: rateScope(link, loaded.credentialId),
      priority: priority ?? 2,
    },
    callOptions,
  );
  if (outcome.kind === 'AUTH') await markAuthFailure(cloud.db, link, loaded.credentialId, outcome.status, rt.logger);
  return outcome;
}
