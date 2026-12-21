import { canonicalJson } from './crypto.js';
import type { LeaseFields } from './protocol.js';

/** Exact text the cloud signs for an execution lease; the worker rebuilds it to verify the signature. */
export function leaseSigningText(lease: LeaseFields): string {
  const { job_id, attempt_no, device_id, account_id, operation_id, payload_hash, issued_at, expires_at } = lease;
  return `meta-lister-lease:v1:${canonicalJson({ job_id, attempt_no, device_id, account_id, operation_id, payload_hash, issued_at, expires_at })}`;
}

/** Who a profile grant names: one account's browser profile on one paired device of one dealership. */
export interface ProfileGrantFields {
  tenant_id: string;
  dealership_id: string;
  device_id: string;
  account_id: string;
}

/**
 * Exact text the cloud signs (with its lease key) to say that this device may hold this account's browser profile. Root
 * on the box checks it, against the cloud key it pinned at pairing, before it provisions that profile's lock anchor
 * (src/ops/profile-anchor.ts): defence in depth, so a worker cannot get anchors for accounts the cloud never gave this
 * device. It does not expire and is not tied to one sign-in (docs/ops/PROFILE_LOCKS.md says what that leaves open).
 */
export function profileGrantText(grant: ProfileGrantFields): string {
  const { tenant_id, dealership_id, device_id, account_id } = grant;
  return `meta-lister-profile-grant:v1:${canonicalJson({ tenant_id, dealership_id, device_id, account_id })}`;
}

/** Exact text a device signs to prove it holds its private key when asking for a token. */
export function deviceAuthText(deviceId: string, nonce: string): string {
  return `meta-lister-device-auth:v1:${deviceId}:${nonce}`;
}
