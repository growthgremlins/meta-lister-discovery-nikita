import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/** Git Bash on Windows (PowerShell's PATH has neither bash nor openssl), plain bash elsewhere. META_LISTER_BASH overrides. */
export function findBash(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform === 'win32') {
    for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'bash';
}

/** Git Bash reads C:/paths/like/this; to it a backslash is an escape character. */
export const bashPath = (p: string): string => p.replace(/\\/g, '/');

export interface PilotTls {
  dir: string;
  caCertFile: string;
  certFile: string;
  keyFile: string;
  caPem: string;
  stdout: string;
}

/** Runs scripts/pilot-ca.sh exactly as the operator does. */
export async function runPilotCa(dir: string, ip: string, ...dnsNames: string[]): Promise<PilotTls> {
  const script = bashPath(path.resolve('scripts', 'pilot-ca.sh'));
  const { stdout } = await execFileAsync(findBash(), [script, bashPath(dir), ip, ...dnsNames], { cwd: process.cwd() });
  return {
    dir,
    caCertFile: path.join(dir, 'ca.crt'),
    certFile: path.join(dir, 'server.crt'),
    keyFile: path.join(dir, 'server.key'),
    caPem: readFileSync(path.join(dir, 'ca.crt'), 'utf8'),
    stdout,
  };
}

/** A fresh pilot CA and server certificate in a new temporary folder. */
export function makePilotTls(ip = '127.0.0.1'): Promise<PilotTls> {
  return runPilotCa(mkdtempSync(path.join(tmpdir(), 'meta-lister-tls-')), ip);
}

/** `openssl verify` of one certificate against exactly one CA file. */
export async function opensslVerify(caCertFile: string, certFile: string): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(findBash(), ['-c', 'openssl verify -CAfile "$1" "$2"', 'verify', bashPath(caCertFile), bashPath(certFile)]);
    return { ok: true, output: `${stdout}${stderr}` };
  } catch (err) {
    const failed = err as { stdout?: string; stderr?: string };
    return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

// A certificate request and extensions for whatever subjectAltName ($3) the caller wants, signed straight with ca.key.
const FORGE = [
  'set -euo pipefail',
  'dir="$1"; label="$2"; san="$3"',
  'printf "[req]\\ndistinguished_name = dn\\nprompt = no\\n[dn]\\nCN = Forged test certificate\\n[v3]\\nbasicConstraints = critical, CA:FALSE\\nkeyUsage = critical, digitalSignature\\nextendedKeyUsage = serverAuth\\nsubjectAltName = %s\\n" "$san" >"$dir/forged-$label.cnf"',
  'openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -config "$dir/forged-$label.cnf" -keyout "$dir/forged-$label.key" -out "$dir/forged-$label.csr"',
  'openssl x509 -req -in "$dir/forged-$label.csr" -CA "$dir/ca.crt" -CAkey "$dir/ca.key" -set_serial 0x01 -days 30 -sha256 -extfile "$dir/forged-$label.cnf" -extensions v3 -out "$dir/forged-$label.crt"',
].join('\n');

/**
 * TEST ONLY. What someone holding ca.key could make without pilot-ca.sh's checks: a certificate for `san` (for example
 * `DNS:example.com`) signed by the pilot CA. Tests use it to prove that the CA's name limits make such a certificate
 * useless to openssl, to Node and so to the worker.
 */
export async function forgeCertificate(tls: PilotTls, san: string): Promise<{ certFile: string; keyFile: string }> {
  const label = san.replace(/[^A-Za-z0-9]+/g, '-');
  await execFileAsync(findBash(), ['-c', FORGE, 'forge', bashPath(tls.dir), label, san]);
  return { certFile: path.join(tls.dir, `forged-${label}.crt`), keyFile: path.join(tls.dir, `forged-${label}.key`) };
}

/** HTTPS request from this process trusting exactly `caPem` (this process's own fetch does not know the pilot CA). */
export function httpsRequest(
  url: string,
  opts: { caPem: string; method?: string; body?: unknown; token?: string; servername?: string },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = {};
    if (payload !== undefined) headers['content-type'] = 'application/json';
    if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
    const req = request(url, { method: opts.method ?? 'GET', ca: opts.caPem, headers, servername: opts.servername, timeout: 15_000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

export async function httpsJson(url: string, opts: { caPem: string; method?: string; body?: unknown; token?: string }): Promise<{ status: number; json: Json }> {
  const { status, text } = await httpsRequest(url, opts);
  return { status, json: text ? JSON.parse(text) : null };
}
