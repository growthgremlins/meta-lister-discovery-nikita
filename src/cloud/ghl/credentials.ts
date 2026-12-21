// GHL private integration tokens (PIT, mode A) of a link (task ghl-1, safety rules 3 and 5).
//
// - setCredential validates a token first, with read-only probes and outside any transaction: E-04 must return the
//   link's own location, then E-05, E-14, E-19 and E-07 (pageLimit 1) tell which read scopes the token has. A missing
//   scope is recorded and opens GHL_SCOPE_MISSING; it does not reject the token.
// - Only then one transaction seals the token (AES-256-GCM, AAD ghl-pit|<link_id>|<location_id>, key id recorded) and
//   swaps it in: the new row is written as ROTATING, every older row of the link becomes REVOKED (ciphertext erased)
//   and the new one ACTIVE. The old token stays usable until that commit.
// - loadToken decrypts the link's ACTIVE token. A ciphertext that does not open (another key, another row's AAD, a
//   failed GCM check) marks the credential INVALID and opens GHL_AUTH_REQUIRED; it is never sent.
// - A 401 from GHL marks the credential INVALID and opens GHL_AUTH_REQUIRED. Operations are not failed here.
// - Audit rows, errors and views carry the fingerprint (12 hex characters of sha256), never the token.
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { isUniqueViolation } from '../db/db.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Logger } from '../../shared/log.js';
import { audit, iso } from '../services/util.js';
import { openAttention, resolveAttention, type AttentionScope } from './attention.js';
import type { CallOutcome, RateScope } from './client.js';
import { AccessToken, decryptToken, encryptToken, type StoredCiphertext } from './crypto.js';
import type { EndpointId, GhlScope, RequestInput } from './endpoints.js';
import { loadLinkFor, requireAdmin, type LinkRow } from './links.js';
import type { GhlRuntime } from './runtime.js';

export const ROTATION_DAYS = 90;

export function requireGhl(cloud: Cloud): GhlRuntime {
  if (!cloud.ghl) throw new HttpError(503, 'GHL_NOT_ENABLED', 'the GHL integration is not enabled on this cloud');
  return cloud.ghl;
}

export const linkScope = (link: Pick<LinkRow, 'tenant_id' | 'dealership_id' | 'link_id'>): AttentionScope => ({
  tenantId: link.tenant_id,
  dealershipId: link.dealership_id,
  linkId: link.link_id,
});

export const rateScope = (link: Pick<LinkRow, 'tenant_id' | 'dealership_id' | 'link_id' | 'ghl_location_id'>, credentialId: string): RateScope => ({
  ...linkScope(link),
  locationId: link.ghl_location_id,
  credentialId,
});

/** The read probes after E-04, one per scope the integration reads with. */
const SCOPE_PROBES: { scope: GhlScope; endpoint: EndpointId; input: (loc: string) => RequestInput }[] = [
  { scope: 'locations/customFields.readonly', endpoint: 'E-05', input: (loc) => ({ path: { locationId: loc }, query: { model: 'contact' } }) },
  { scope: 'opportunities.readonly', endpoint: 'E-14', input: (loc) => ({ query: { locationId: loc } }) },
  { scope: 'calendars.readonly', endpoint: 'E-19', input: (loc) => ({ query: { locationId: loc } }) },
  { scope: 'contacts.readonly', endpoint: 'E-07', input: (loc) => ({ body: { locationId: loc, pageLimit: 1 } }) },
];

export type ProbeResult =
  | { ok: true; scopes: GhlScope[]; missing: GhlScope[]; location: { name: string | null; timezone: string | null } }
  | { ok: false; code: 'GHL_TOKEN_INVALID' | 'GHL_TOKEN_WRONG_LOCATION' | 'GHL_UNAVAILABLE'; outcome: CallOutcome['kind'] };

/** Read-only probes with a token that is not stored yet. Never inside a transaction (G1). */
export async function probeToken(rt: GhlRuntime, link: LinkRow, token: AccessToken, credentialId: string): Promise<ProbeResult> {
  const loc = link.ghl_location_id;
  const ctx = { locationId: loc, tokenLocationId: loc, token, tokenKind: 'Location' as const, rate: rateScope(link, credentialId), priority: 1 as const };
  const first = await rt.client.call('E-04', { path: { locationId: loc } }, ctx);
  if (first.kind === 'AUTH') return { ok: false, code: 'GHL_TOKEN_INVALID', outcome: first.kind };
  // A token of another location is refused (403) or shows another location; either way it is not this link's token.
  if (first.kind === 'FORBIDDEN' || first.kind === 'NOT_FOUND') return { ok: false, code: 'GHL_TOKEN_WRONG_LOCATION', outcome: first.kind };
  if (first.kind !== 'OK') return { ok: false, code: 'GHL_UNAVAILABLE', outcome: first.kind };
  const location = (first.body as { location?: { id?: unknown; name?: unknown; timezone?: unknown } } | null)?.location;
  if (!location || location.id !== loc) return { ok: false, code: 'GHL_TOKEN_WRONG_LOCATION', outcome: first.kind };

  const scopes: GhlScope[] = ['locations.readonly'];
  const missing: GhlScope[] = [];
  for (const probe of SCOPE_PROBES) {
    const out = await rt.client.call(probe.endpoint, probe.input(loc), ctx);
    if (out.kind === 'OK') scopes.push(probe.scope);
    else if (out.kind === 'FORBIDDEN') missing.push(probe.scope);
    else if (out.kind === 'AUTH') return { ok: false, code: 'GHL_TOKEN_INVALID', outcome: out.kind };
    else return { ok: false, code: 'GHL_UNAVAILABLE', outcome: out.kind };
  }
  return {
    ok: true,
    scopes,
    missing,
    location: { name: typeof location.name === 'string' ? location.name : null, timezone: typeof location.timezone === 'string' ? location.timezone : null },
  };
}

const REJECTION: Record<Exclude<ProbeResult, { ok: true }>['code'], { status: number; message: string }> = {
  GHL_TOKEN_INVALID: { status: 400, message: 'GHL did not accept the token' },
  GHL_TOKEN_WRONG_LOCATION: { status: 400, message: "the token does not open this link's GHL location" },
  GHL_UNAVAILABLE: { status: 503, message: 'GHL could not be asked right now; nothing was stored, try again' },
};

export interface CredentialView {
  credential_id: string;
  state: string;
  fingerprint: string;
  key_id: string;
  verified_scopes: string[];
  missing_scopes: string[];
  last_validated_at: string | null;
  rotation_due_at: string | null;
  last_auth_error: string | null;
  created_at: string;
}

interface CredentialRow extends StoredCiphertext {
  credential_id: string;
  tenant_id: string;
  dealership_id: string;
  state: string;
  token_fingerprint: string;
  verified_scopes: string[];
  last_validated_at: unknown;
  rotation_due_at: unknown;
  last_auth_error: string | null;
  details: Record<string, unknown>;
  created_at: unknown;
}

function credentialView(r: CredentialRow): CredentialView {
  return {
    credential_id: r.credential_id,
    state: r.state,
    fingerprint: r.token_fingerprint,
    key_id: r.key_id,
    verified_scopes: r.verified_scopes ?? [],
    missing_scopes: Array.isArray(r.details?.['missing_scopes']) ? (r.details['missing_scopes'] as string[]) : [],
    last_validated_at: r.last_validated_at ? iso(r.last_validated_at) : null,
    rotation_due_at: r.rotation_due_at ? iso(r.rotation_due_at) : null,
    last_auth_error: r.last_auth_error,
    created_at: iso(r.created_at),
  };
}

/**
 * Validates and stores (or rotates) the link's token. Admins of the tenant only. The token is never echoed: every
 * error has a fixed message.
 */
export async function setCredential(
  cloud: Cloud,
  staff: StaffPrincipal,
  linkId: string,
  token: AccessToken,
): Promise<CredentialView & { rotated: boolean; replaced_fingerprints: string[] }> {
  const link = await loadLinkFor(cloud.db, staff, linkId);
  requireAdmin(staff);
  const rt = requireGhl(cloud);
  if (link.state !== 'ACTIVE') throw new HttpError(409, 'GHL_LINK_NOT_ACTIVE', 'resume the link before putting a token');
  const credentialId = newId('gcr');

  const probe = await probeToken(rt, link, token, credentialId);
  if (!probe.ok) {
    await audit(cloud.db, {
      tenantId: link.tenant_id,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'GHL_CREDENTIAL_REJECTED',
      target: link.link_id,
      data: { fingerprint: token.fingerprint, code: probe.code, outcome: probe.outcome, target: rt.target },
    });
    rt.logger?.log('warn', 'GHL token rejected', { link_id: link.link_id, fingerprint: token.fingerprint, code: probe.code, outcome: probe.outcome, target: rt.target });
    const r = REJECTION[probe.code];
    throw new HttpError(r.status, probe.code, r.message);
  }

  const sealed = encryptToken(rt.key, link.link_id, link.ghl_location_id, token);
  try {
    const stored = await cloud.db.tx(async (db) => {
      const locked = await loadLinkFor(db, staff, linkId, true);
      if (locked.state !== 'ACTIVE' || locked.ghl_location_id !== link.ghl_location_id) {
        throw new HttpError(409, 'GHL_LINK_NOT_ACTIVE', 'the link changed while the token was checked; nothing was stored');
      }
      await db.query(
        `INSERT INTO ghl_credentials (credential_id, tenant_id, dealership_id, link_id, ghl_location_id, token_ciphertext, token_iv,
                                      token_auth_tag, key_id, aad, token_fingerprint, state, verified_scopes, last_validated_at, created_by, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'ROTATING', $12::jsonb, now(), $13, $14::jsonb)`,
        [
          credentialId,
          link.tenant_id,
          link.dealership_id,
          link.link_id,
          link.ghl_location_id,
          sealed.ciphertext,
          sealed.iv,
          sealed.tag,
          sealed.keyId,
          sealed.aad,
          token.fingerprint,
          JSON.stringify(probe.scopes),
          staff.userId,
          JSON.stringify({ missing_scopes: probe.missing, validated_against: rt.target }),
        ],
      );
      const replaced = await db.query<{ token_fingerprint: string }>(
        `UPDATE ghl_credentials SET state = 'REVOKED', token_ciphertext = NULL, token_iv = NULL, token_auth_tag = NULL,
                revoked_at = now(), replaced_by = $2, updated_at = now()
          WHERE link_id = $1 AND dealership_id = $3 AND credential_id <> $2 AND state <> 'REVOKED' RETURNING token_fingerprint`,
        [link.link_id, credentialId, link.dealership_id],
      );
      const row = await db.one<CredentialRow>(
        `UPDATE ghl_credentials SET state = 'ACTIVE', rotation_due_at = now() + make_interval(days => $2), updated_at = now()
          WHERE credential_id = $1 RETURNING *`,
        [credentialId, ROTATION_DAYS],
      );
      const scope = linkScope(link);
      await resolveAttention(db, scope, 'GHL_AUTH_REQUIRED', 'a new token was validated', staff.userId);
      if (probe.missing.length > 0) {
        await openAttention(db, scope, 'GHL_SCOPE_MISSING', `The GHL token lacks ${probe.missing.length} read scope(s) the integration needs.`, {
          missing_scopes: probe.missing,
        });
      } else {
        await resolveAttention(db, scope, 'GHL_SCOPE_MISSING', 'the new token has every read scope', staff.userId);
      }
      const rotated = replaced.length > 0;
      await audit(db, {
        tenantId: link.tenant_id,
        actorType: 'staff',
        actorId: staff.userId,
        action: rotated ? 'GHL_CREDENTIAL_ROTATED' : 'GHL_CREDENTIAL_SET',
        target: link.link_id,
        data: {
          credential_id: credentialId,
          fingerprint: token.fingerprint,
          replaced_fingerprints: replaced.map((r) => r.token_fingerprint),
          key_id: sealed.keyId,
          verified_scopes: probe.scopes,
          missing_scopes: probe.missing,
          target: rt.target,
        },
      });
      return { ...credentialView(row!), rotated, replaced_fingerprints: replaced.map((r) => r.token_fingerprint) };
    });
    rt.logger?.log('info', stored.rotated ? 'GHL token rotated' : 'GHL token set', {
      link_id: link.link_id,
      credential_id: credentialId,
      fingerprint: token.fingerprint,
      replaced_fingerprints: stored.replaced_fingerprints,
      missing_scopes: probe.missing,
      target: rt.target,
    });
    return stored;
  } catch (err) {
    if (isUniqueViolation(err)) throw new HttpError(409, 'GHL_CREDENTIAL_BUSY', 'another token for this location is being stored; try again');
    throw err;
  } finally {
    sealed.ciphertext.fill(0);
  }
}

export type LoadedToken =
  | { ok: true; token: AccessToken; credentialId: string; tokenLocationId: string }
  | { ok: false; reason: 'NO_CREDENTIAL' | 'CREDENTIAL_INVALID' | 'CIPHERTEXT_UNREADABLE' };

/**
 * The link's ACTIVE token, decrypted, or why there is none. A ciphertext that does not open is marked INVALID at once
 * and GHL_AUTH_REQUIRED is opened: it is never retried and never sent.
 */
export async function loadToken(rt: GhlRuntime, db: Db, link: LinkRow): Promise<LoadedToken> {
  const rows = await db.query<CredentialRow>(
    `SELECT * FROM ghl_credentials WHERE link_id = $1 AND dealership_id = $2 AND tenant_id = $3 AND ghl_location_id = $4
        AND state IN ('ACTIVE', 'INVALID') ORDER BY created_at DESC, credential_id`,
    [link.link_id, link.dealership_id, link.tenant_id, link.ghl_location_id],
  );
  const active = rows.find((r) => r.state === 'ACTIVE');
  if (!active) return { ok: false, reason: rows.length > 0 ? 'CREDENTIAL_INVALID' : 'NO_CREDENTIAL' };
  const opened = decryptToken(rt.key, active);
  if (!opened.ok) {
    await markInvalid(db, link, active.credential_id, `CIPHERTEXT_UNREADABLE: ${opened.reason}`, rt.logger);
    return { ok: false, reason: 'CIPHERTEXT_UNREADABLE' };
  }
  return { ok: true, token: opened.token, credentialId: active.credential_id, tokenLocationId: active.ghl_location_id };
}

/** GHL answered 401 to this credential: it is INVALID until staff put a new token. */
export async function markAuthFailure(db: Db, link: LinkRow, credentialId: string, status: number, logger?: Logger): Promise<void> {
  await markInvalid(db, link, credentialId, `HTTP ${status}`, logger);
}

async function markInvalid(db: Db, link: LinkRow, credentialId: string, error: string, logger?: Logger): Promise<void> {
  const fingerprint = await db.tx(async (tx) => {
    const marked = await tx.one<{ token_fingerprint: string }>(
      `UPDATE ghl_credentials SET state = 'INVALID', last_auth_error = $4, updated_at = now()
        WHERE credential_id = $1 AND link_id = $2 AND dealership_id = $3 AND state = 'ACTIVE' RETURNING token_fingerprint`,
      [credentialId, link.link_id, link.dealership_id, error],
    );
    if (!marked) return null;
    await openAttention(tx, linkScope(link), 'GHL_AUTH_REQUIRED', 'The GHL token of this link no longer works; staff need to put a new one.', {
      credential_id: credentialId,
      error,
    });
    await audit(tx, {
      tenantId: link.tenant_id,
      actorType: 'system',
      actorId: null,
      action: 'GHL_CREDENTIAL_INVALID',
      target: link.link_id,
      data: { credential_id: credentialId, fingerprint: marked.token_fingerprint, error },
    });
    return marked.token_fingerprint;
  });
  if (fingerprint) logger?.log('warn', 'GHL credential marked INVALID', { link_id: link.link_id, credential_id: credentialId, fingerprint, error });
}

/** The credentials of the link, newest first, without any secret. */
export async function credentialsOf(db: Db, link: LinkRow): Promise<CredentialView[]> {
  const rows = await db.query<CredentialRow>(
    'SELECT * FROM ghl_credentials WHERE link_id = $1 AND dealership_id = $2 AND tenant_id = $3 ORDER BY created_at DESC, credential_id LIMIT 20',
    [link.link_id, link.dealership_id, link.tenant_id],
  );
  return rows.map(credentialView);
}
