import { signB64 } from '../../shared/crypto.js';
import type { Lease, LeaseFields } from '../../shared/protocol.js';
import { leaseSigningText } from '../../shared/signing.js';
import type { CloudConfig } from '../context.js';

export { leaseSigningText };

export function signLease(config: CloudConfig, fields: LeaseFields): Lease {
  return { ...fields, signature: signB64(config.signingKey.privateKeyPem, leaseSigningText(fields)) };
}
