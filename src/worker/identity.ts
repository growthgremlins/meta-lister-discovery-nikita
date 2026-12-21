import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** What a paired box knows about itself. The private key never leaves this file (mode 0600). */
export interface DeviceIdentity {
  device_id: string;
  tenant_id: string;
  dealership_id: string;
  cloud_url: string;
  private_key_pem: string;
  public_key_pem: string;
  /** Pinned at pairing: only leases signed with this key are trusted. */
  cloud_signing_public_key_pem: string;
  protocol_version: number;
  paired_at: string;
}

export const identityFile = (dataDir: string) => path.join(dataDir, 'identity.json');

export function loadIdentity(dataDir: string): DeviceIdentity | null {
  const file = identityFile(dataDir);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as DeviceIdentity) : null;
}

export function saveIdentity(dataDir: string, identity: DeviceIdentity): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = identityFile(dataDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(identity, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}
