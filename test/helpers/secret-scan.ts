import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Looks through everything an end-to-end run wrote (logs, events, summaries) for secrets. A finding says WHERE, never
 * WHAT, so a failing test cannot leak the secret into its own output.
 */
export interface SecretFinding {
  /** Path relative to the scanned folder, with / separators. */
  file: string;
  line: number;
  kind: 'known-secret' | 'private-key' | 'session-cookie' | 'bearer-token' | 'password-field';
}

/**
 * Files that hold secrets on purpose. They are never evidence: never scanned, never copied. A run with more than one
 * box keeps each box's data in worker-data or worker-data-<name>.
 */
export const NEVER_EVIDENCE: RegExp[] = [
  /^worker-data(?:-[a-z0-9-]+)?\/identity\.json$/,
  /^worker-data(?:-[a-z0-9-]+)?\/profiles\//,
  /^worker-data(?:-[a-z0-9-]+)?\/journal\.db/,
  /^worker-data(?:-[a-z0-9-]+)?\/photo-cache\//,
];

const TEXT_FILE = /\.(log|jsonl|json|md|txt|csv|html)$/i;

const PATTERNS: { kind: SecretFinding['kind']; re: RegExp }[] = [
  { kind: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: 'session-cookie', re: /tm_sid=[^;\s"']{8,}/ },
  { kind: 'bearer-token', re: /Bearer\s+[A-Za-z0-9._~+/-]{16,}/i },
  { kind: 'password-field', re: /"[A-Za-z_]*password"\s*:\s*"(?!\[redacted\]")[^"]+"/i },
];

/** A run of exactly 43 base64url characters: the shape of a token from randomToken() (32 bytes). */
const TOKEN_LIKE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

export function scanForSecrets(root: string, opts: { knownSecrets?: string[]; knownSecretHashes?: string[] } = {}): SecretFinding[] {
  const needles = (opts.knownSecrets ?? []).filter((secret) => secret.length >= 8);
  const hashes = new Set(opts.knownSecretHashes ?? []);
  const findings: SecretFinding[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      const isDir = statSync(full).isDirectory();
      if (NEVER_EVIDENCE.some((re) => re.test(isDir ? `${rel}/` : rel))) continue;
      if (isDir) {
        walk(full);
        continue;
      }
      if (!TEXT_FILE.test(name)) continue;
      readFileSync(full, 'utf8')
        .split('\n')
        .forEach((text, index) => {
          const kinds = new Set<SecretFinding['kind']>();
          for (const { kind, re } of PATTERNS) if (re.test(text)) kinds.add(kind);
          if (hashes.size > 0 && (text.match(TOKEN_LIKE) ?? []).some((candidate) => hashes.has(sha256(candidate)))) kinds.add('bearer-token');
          if (needles.some((needle) => text.includes(needle))) kinds.add('known-secret');
          for (const kind of kinds) findings.push({ file: rel, line: index + 1, kind });
        });
    }
  };
  walk(root);
  return findings;
}
