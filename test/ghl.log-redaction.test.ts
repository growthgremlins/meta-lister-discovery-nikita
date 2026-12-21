import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '../src/shared/log.js';

// Task ghl-1: log redaction covers every GHL secret field name (part of T-G27). SIMULATED: no GHL server involved.
const SECRET = 'synthetic-secret-value-not-a-token';

describe('log redaction (ghl-1)', () => {
  it('redacts authorization, token, pit, accessToken, refreshToken, client_secret and every *_secret or *Token key', () => {
    const keys = [
      'authorization', 'Authorization', 'token', 'pit', 'PIT', 'accessToken', 'refreshToken', 'access_token', 'refresh_token',
      'client_secret', 'clientSecret', 'webhook_secret', 'idToken', 'newToken', 'ghlToken', 'control_token', 'password',
    ];
    for (const key of keys) {
      expect(redact({ [key]: SECRET }), key).toEqual({ [key]: '[redacted]' });
    }
  });

  it('redacts nested objects and arrays, and keeps ordinary fields', () => {
    const out = redact({ link: { linkId: 'gll_1', creds: [{ pit: SECRET, fingerprint: 'abcd1234' }] }, tokens: 3, status: 'ok' });
    expect(out).toEqual({ link: { linkId: 'gll_1', creds: [{ pit: '[redacted]', fingerprint: 'abcd1234' }] }, tokens: 3, status: 'ok' });
  });

  it('keeps the existing behaviour, including the known over-redaction of a field named code', () => {
    expect(redact({ code: 'E1', cookie: 'c', signature: 's', private_key_pem: 'k', name: 'n' })).toEqual({
      code: '[redacted]', cookie: '[redacted]', signature: '[redacted]', private_key_pem: '[redacted]', name: 'n',
    });
  });

  it('never writes a secret value through the logger', () => {
    const lines: string[] = [];
    const log = createLogger({ svc: 'ghl-test' }, (line) => lines.push(line));
    log.log('info', 'credential set', { headers: { Authorization: `Bearer ${SECRET}` }, accessToken: SECRET, client_secret: SECRET });
    expect(lines.join('\n')).not.toContain(SECRET);
  });
});
