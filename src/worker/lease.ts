import { canonicalJson, sha256Hex, verifyB64 } from '../shared/crypto.js';
import type { JobEnvelope, Lease, LeaseFields } from '../shared/protocol.js';
import { leaseSigningText } from '../shared/signing.js';

export type EnvelopeCheck = { ok: true } | { ok: false; reason: string };

/** A job is only trusted if the cloud key we pinned at pairing signed its lease, for this device, for this exact payload. */
export function verifyEnvelope(envelope: JobEnvelope, cloudPublicKeyPem: string, deviceId: string): EnvelopeCheck {
  if (envelope.envelope_version !== 1) return { ok: false, reason: 'UNSUPPORTED_ENVELOPE' };
  if (envelope.device_id !== deviceId || envelope.lease.device_id !== deviceId) return { ok: false, reason: 'WRONG_DEVICE' };
  if (sha256Hex(canonicalJson(envelope.payload)) !== envelope.payload_hash) return { ok: false, reason: 'PAYLOAD_HASH_MISMATCH' };
  const mismatch = leaseMismatch(envelope.lease, envelope);
  if (mismatch) return { ok: false, reason: mismatch };
  if (!verifyB64(cloudPublicKeyPem, leaseSigningText(envelope.lease), envelope.lease.signature)) return { ok: false, reason: 'BAD_LEASE_SIGNATURE' };
  return { ok: true };
}

/** Checks a lease (for example the fresh one returned by begin-send) belongs to this envelope and is genuine. */
export function verifyLeaseFor(lease: Lease, envelope: JobEnvelope, cloudPublicKeyPem: string): EnvelopeCheck {
  const mismatch = leaseMismatch(lease, envelope);
  if (mismatch) return { ok: false, reason: mismatch };
  if (!verifyB64(cloudPublicKeyPem, leaseSigningText(lease), lease.signature)) return { ok: false, reason: 'BAD_LEASE_SIGNATURE' };
  return { ok: true };
}

function leaseMismatch(lease: LeaseFields, envelope: JobEnvelope): string | null {
  const same =
    lease.job_id === envelope.job_id &&
    lease.attempt_no === envelope.attempt_no &&
    lease.account_id === envelope.account_id &&
    lease.operation_id === envelope.operation_id &&
    lease.payload_hash === envelope.payload_hash &&
    lease.device_id === envelope.device_id;
  return same ? null : 'LEASE_MISMATCH';
}

/**
 * Local deadline on the monotonic clock: arrival time + lease length. Using the length (expires - issued, both cloud
 * times) instead of comparing wall clocks means a box with a wrong clock still stops on time (blueprint E05).
 */
export function leaseDeadline(lease: LeaseFields, receivedAtMonoMs: number): number {
  return receivedAtMonoMs + (Date.parse(lease.expires_at) - Date.parse(lease.issued_at));
}

export function leaseStillValid(deadlineMonoMs: number, marginMs: number, nowMonoMs: number = performance.now()): boolean {
  return nowMonoMs + marginMs < deadlineMonoMs;
}
