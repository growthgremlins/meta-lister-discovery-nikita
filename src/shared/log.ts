/** JSON-lines logger that never writes secrets (blueprint O02: no secrets in telemetry or ordinary errors). */

const SECRET_KEYS = new Set([
  'password',
  'token',
  'authorization',
  'cookie',
  'set-cookie',
  'signature',
  'private_key_pem',
  'privatekeypem',
  'code',
  'secret',
  'control_token',
  // GHL (task ghl-1): private integration tokens and OAuth-style names.
  'pit',
  'accesstoken',
  'refreshtoken',
  'client_secret',
]);

/** A key is secret when it is listed above, or ends in token (_token, accessToken), secret (_secret) or password. */
function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEYS.has(lower) || lower.endsWith('token') || lower.endsWith('secret') || lower.endsWith('password');
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKey(key) ? '[redacted]' : redact(item, depth + 1);
  }
  return out;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export function createLogger(base: Record<string, unknown> = {}, write: (line: string) => void = (l) => process.stdout.write(l)): Logger {
  return {
    log(level, msg, fields = {}) {
      const record = { ts: new Date().toISOString(), level, msg, ...base, ...(redact(fields) as Record<string, unknown>) };
      write(`${JSON.stringify(record)}\n`);
    },
    child(fields) {
      return createLogger({ ...base, ...fields }, write);
    },
  };
}

export const silentLogger: Logger = { log: () => undefined, child: () => silentLogger };
