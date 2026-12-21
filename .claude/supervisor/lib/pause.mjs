// What holds new launches. Three conditions, each with its own record, so one never overwrites, shortens or lifts
// another:
//   auth           a session could not sign in: supervisor.owner_pause, until `unpause` (waits for the owner)
//   auth_expiring  the sign-in expires within CREDENTIAL_STOP_MS: computed from meta.credential; lifts when a session
//                  reports a later expiry, or with `unpause` (it acknowledges that expiry) (waits for the owner)
//   usage_limit    supervisor.paused_until / pause_reason: lifts by itself at paused_until (decide() bounds it by
//                  maxPauseHours); a later limit only moves the end later
import { now, parseJson } from './util.mjs';

export const FOREVER = 8.64e15;
/** Sign-in expiry: under CREDENTIAL_WARN_MS left one owner escalation, under CREDENTIAL_STOP_MS no new launches. */
export const CREDENTIAL_WARN_MS = 24 * 3_600_000;
export const CREDENTIAL_STOP_MS = 3_600_000;

/** True while the reported sign-in expiry is under CREDENTIAL_STOP_MS away and `unpause` has not acknowledged it. */
export const credentialStops = (c, at = now()) =>
  Boolean(c?.expiresAt) && c.expiresAt - at < CREDENTIAL_STOP_MS && c.acknowledged !== c.expiresAt;

/** The pauses in force, the owner's first: [{ reason, until (null: until the owner or a later expiry lifts it), owner }]. */
export function activePauses(store, at = now()) {
  const sup = store.supervisorRow();
  const list = [];
  const owner = parseJson(sup.owner_pause);
  if (owner) list.push({ reason: owner.reason ?? 'auth', until: null, owner: true, since: owner.at ?? null });
  const c = store.metaJson('credential');
  if (credentialStops(c, at)) list.push({ reason: 'auth_expiring', until: null, owner: true, expiresAt: c.expiresAt });
  if (sup.paused_until && sup.paused_until > at) list.push({ reason: sup.pause_reason ?? 'usage_limit', until: sup.paused_until, owner: false });
  return list;
}

/** One status line per pause. */
export const pauseLine = (p, iso) => `paused: ${p.reason} until ${p.until != null ? iso(p.until)
  : p.reason === 'auth_expiring' ? 'a session reports a later sign-in expiry, or unpause' : 'unpause'}`;
