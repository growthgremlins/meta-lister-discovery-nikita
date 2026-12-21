import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authenticateDevice,
  createPairingCode,
  deviceAuthText,
  issueChallenge,
  issueDeviceToken,
  pairDevice,
  revokeDevice,
} from '../src/cloud/services/devices.js';
import { generateEd25519, signB64 } from '../src/shared/crypto.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

describe('device pairing', () => {
  it('binds a device to the dealership its one-time code was made for', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'lot-box' });
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const paired = await pairDevice(t.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem });
    expect(paired.dealership_id).toBe(t.dealershipId);
    expect(paired.tenant_id).toBe(t.tenantId);
    expect(paired.cloud_signing_public_key_pem).toBe(t.cloud.config.signingKey.publicKeyPem);
  });

  it('refuses a code that was already used', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'once' });
    await pairDevice(t.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem });
    await expect(pairDevice(t.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem })).rejects.toMatchObject({
      code: 'INVALID_PAIRING_CODE',
    });
  });

  it('refuses an expired code', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'late' });
    await t.cloud.db.query("UPDATE pairing_codes SET expires_at = now() - interval '1 second' WHERE used_at IS NULL");
    await expect(pairDevice(t.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem })).rejects.toMatchObject({
      code: 'INVALID_PAIRING_CODE',
    });
  });

  it('refuses a public key that is not Ed25519', async () => {
    const { code } = await createPairingCode(t.cloud, t.admin, { dealershipId: t.dealershipId, deviceName: 'badkey' });
    await expect(pairDevice(t.cloud, { code, publicKeyPem: 'not a key' })).rejects.toMatchObject({ code: 'INVALID_PUBLIC_KEY' });
  });
});

describe('device sign-in', () => {
  it('issues a token only for a correctly signed challenge, and each challenge works once', async () => {
    const { device, keys } = await pairTestDevice(t);
    const { nonce } = await issueChallenge(t.cloud, device.deviceId);

    const wrongKey = signB64(generateEd25519().privateKeyPem, deviceAuthText(device.deviceId, nonce));
    await expect(issueDeviceToken(t.cloud, { deviceId: device.deviceId, nonce, signature: wrongKey })).rejects.toMatchObject({
      code: 'BAD_SIGNATURE',
    });

    const signature = signB64(keys.privateKeyPem, deviceAuthText(device.deviceId, nonce));
    const { token } = await issueDeviceToken(t.cloud, { deviceId: device.deviceId, nonce, signature });
    expect(await authenticateDevice(t.cloud, token)).toMatchObject({ deviceId: device.deviceId, tenantId: t.tenantId });

    await expect(issueDeviceToken(t.cloud, { deviceId: device.deviceId, nonce, signature })).rejects.toMatchObject({
      code: 'INVALID_CHALLENGE',
    });
  });

  it('stops accepting the tokens of a revoked device', async () => {
    const { device, keys } = await pairTestDevice(t);
    const { nonce } = await issueChallenge(t.cloud, device.deviceId);
    const { token } = await issueDeviceToken(t.cloud, {
      deviceId: device.deviceId,
      nonce,
      signature: signB64(keys.privateKeyPem, deviceAuthText(device.deviceId, nonce)),
    });
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    expect(await authenticateDevice(t.cloud, token)).toBeNull();
    await expect(issueChallenge(t.cloud, device.deviceId)).rejects.toMatchObject({ code: 'DEVICE_NOT_ACTIVE' });
  });
});
