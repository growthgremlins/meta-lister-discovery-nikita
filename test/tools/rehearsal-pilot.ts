import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { call } from './rehearsal-tls.js';

/**
 * Helpers for the real-docker cloud upgrade in the VM rehearsal (test/vm.rehearsal.test.ts): the pilot folder
 * ~/meta-lister-pilot exactly as deploy.sh leaves it, on a THROWAWAY GitHub runner. REHEARSAL (GitHub runner) only;
 * testmarket only. Never pointed at a real host.
 */

export const PILOT = path.join(process.env['HOME'] ?? '/home/runner', 'meta-lister-pilot');
export const CLOUD = 'meta-lister-cloud';
export const TESTMARKET = 'meta-lister-testmarket';

/** This runner's first private IPv4 address (pilot-ca.sh only certifies private ones); docker0 as the fallback. */
export function lanIp(): string {
  const out = spawnSync('hostname', ['-I'], { encoding: 'utf8' }).stdout ?? '';
  const ip = out
    .split(/\s+/)
    .find((a) => /^(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(a));
  return ip ?? '172.17.0.1';
}

/** One value of ~/meta-lister-pilot/secrets.env (made by deploy.sh). Kept in memory only, never written to evidence. */
export function secret(name: string): string {
  const line = readFileSync(path.join(PILOT, 'secrets.env'), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith(`${name}=`))
    .pop();
  if (!line) throw new Error(`secrets.env has no ${name}`);
  return line.slice(name.length + 1);
}

/** `docker inspect -f <format> <name>`, trimmed; '' when there is no such container. */
export function inspect(format: string, name: string): string {
  const r = spawnSync('docker', ['inspect', '-f', format, name], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

/** testmarket's container id and start time: what upgrade-cloud.sh compares to show it was not touched. */
export const testmarketState = (): string => inspect('{{.Id}} {{.State.StartedAt}}', TESTMARKET);
export const cloudImage = (): string => inspect('{{.Config.Image}}', CLOUD);

/**
 * deploy.sh and the upgrade scripts keep the backup line in the user's crontab. A runner image without cron gets a
 * small stand-in on PATH that keeps "the crontab" in a file, so the scripts run unchanged. Returns what was done.
 */
export function ensureCrontab(binDir: string): string {
  if (spawnSync('bash', ['-c', 'command -v crontab'], { encoding: 'utf8' }).status === 0) return 'the runner has crontab';
  mkdirSync(binDir, { recursive: true });
  const stub = path.join(binDir, 'crontab');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      '# REHEARSAL stand-in for crontab(1) on a runner without cron: the "crontab" is a file.',
      'f="$HOME/.rehearsal-crontab"',
      'case "${1:-}" in',
      '  -l) [ -f "$f" ] && cat "$f" || { echo "no crontab for $(id -un)" >&2; exit 1; } ;;',
      '  -|"") cat >"$f" ;;',
      '  *) cat "$1" >"$f" ;;',
      'esac',
      '',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  process.env['PATH'] = `${binDir}:${process.env['PATH'] ?? ''}`;
  return `no crontab on this runner: a file-backed stand-in is first on PATH (${stub})`;
}

/** Signs a TEST user in to testmarket over HTTP; returns the tm_sid cookie. */
export async function testmarketLogin(baseUrl: string, username: string, password: string): Promise<string> {
  const r = await call(`${baseUrl}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }).toString(),
  });
  const setCookie = ([] as string[]).concat(r.headers['set-cookie'] ?? []);
  const sid = setCookie.map((c) => /^tm_sid=([^;]+)/.exec(c)?.[1]).find(Boolean);
  if (r.status !== 302 && r.status !== 303) throw new Error(`testmarket login answered ${r.status}`);
  if (!sid) throw new Error('testmarket login set no tm_sid cookie');
  return `tm_sid=${sid}`;
}

/** GET /listings/mine with the cookie: 200 while the session lives, a redirect to /login once it is gone. */
export async function testmarketMine(baseUrl: string, cookie: string): Promise<number> {
  return (await call(`${baseUrl}/listings/mine`, { headers: { cookie } })).status;
}

/** The data.failed-* folders rollback-cloud.sh left, oldest first. */
export function failedDataDirs(): string[] {
  const out = spawnSync('bash', ['-c', `cd '${PILOT}' && ls -1d data.failed-* 2>/dev/null || true`], { encoding: 'utf8' }).stdout;
  return out.split('\n').filter(Boolean).sort();
}

export const pilotFile = (rel: string): boolean => existsSync(path.join(PILOT, rel));
