import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Box,
  type CaseResult,
  cleanUp,
  DNS_SUFFIX,
  filesUnder,
  FORBIDDEN_FLAGS,
  newBox,
  posix,
  readState,
  run,
  runCases,
  runs,
  tailscaleCalls,
} from './ops.net-stubs.js';

// STUB tests of ops/net/enroll-vm.sh and enroll-host.sh (task net-1). tailscale, systemctl and id are stubs on a PATH
// limited to the stub folder plus /usr/bin and /bin; nothing joins a real tailnet.

/** A fake key with the shape of a Tailscale auth key. It must never show up anywhere but its own file. */
const KEY = 'tskey-auth-kStubNet1Secret-Q7wXyZ0123456789abcdef';
const UP = `up --reset --auth-key=file:/dev/stdin --hostname=dreidas-pat-vm --advertise-tags=tag:dreidas-box`;
/** A device that never joined: the state files each case starts from. */
const FRESH: Record<string, string | null> = {
  backend: 'NeedsLogin',
  name: null,
  tags: null,
  exit_in_use: null,
  exit_option: null,
  primary_routes: null,
  exit_node_id: null,
  exit_node_ip: null,
  advertise_routes: null,
  route_all: null,
  'tailscaled.enabled': null,
  'up.log': null,
};
const ENROLLED: Record<string, string | null> = { ...FRESH, backend: 'Running', name: `dreidas-pat-vm.${DNS_SUFFIX}`, tags: 'tag:dreidas-box' };

afterAll(cleanUp);

function keyFile(b: Box): string {
  const dir = path.join(b.dir, 'secret');
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'authkey');
  writeFileSync(f, `${KEY}\n`, { mode: 0o600 });
  return f;
}

/** No tailscale call of a run carries an exit-node or route flag. */
function expectNoRoutingFlags(results: CaseResult[]): void {
  for (const r of results) for (const c of tailscaleCalls(r.calls)) expect(c).not.toMatch(FORBIDDEN_FLAGS);
}

describe('enroll-vm.sh / enroll-host.sh (STUB)', () => {
  it(
    'refuses every exit-node, route and command-line key option before touching anything',
    () => {
      const b = newBox('net-enroll-refuse');
      const kf = posix(keyFile(b));
      const bad = [
        ['--exit-node=100.64.0.9'],
        ['--exit-node', '100.64.0.9'],
        ['--exit-node-allow-lan-access'],
        ['--auto-exit-node'],
        ['--advertise-exit-node'],
        ['--advertise-routes=10.0.0.0/24'],
        ['--accept-routes'],
        ['--accept-routes=true'],
        ['--snat-subnet-routes=false'],
        ['--auth-key', KEY],
        [`--auth-key=${KEY}`],
        [`--authkey=${KEY}`],
        [KEY],
      ];
      const results = runCases(
        b,
        'enroll-vm.sh',
        bad.map((extra) => ({ args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf, ...extra], state: FRESH })),
      );
      results.forEach((r, i) => {
        expect(r.status, `${bad[i]?.join(' ')}: ${r.out}`).toBe(2);
        expect(r.out).toContain('REFUSED');
        expect(r.calls, 'nothing is called before the refusal').toEqual([]);
        expect(r.out).not.toContain(KEY);
      });
      expect(results[0]?.out).toContain('owner decision D39');
      expect(results[5]?.out).toContain('no subnet routes');
      expect(results[9]?.out).toContain('process list');
    },
    runs(1),
  );

  it(
    'enrolls with the key from a file: tag, name, tailscaled at boot, --reset, no routing flag, status at the end; then is idempotent',
    () => {
      const b = newBox('net-enroll-file');
      const kf = posix(keyFile(b));
      const [first, again] = runCases(b, 'enroll-vm.sh', [
        { args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf], state: FRESH },
        { args: ['--hostname=dreidas-pat-vm', `--auth-key-file=${kf}`] },
      ]);
      expect(first?.status, first?.out).toBe(0);
      expect(first?.calls).toContain('systemctl enable --now tailscaled.service');
      expect(first?.calls).toContain('systemctl is-enabled tailscaled.service');
      expect(tailscaleCalls(first?.calls ?? [])).toEqual(['status --json --peers=false', UP, 'status --json --peers=false', 'debug prefs', 'status']);
      expect(readState(b, 'up.log')).toBe('authkey=ok\n');
      expect(first?.out).toContain(`enrolled as dreidas-pat-vm.${DNS_SUFFIX}`);
      expect(first?.out).toContain('dreidas-pat-vm');
      expect(first?.out).not.toContain('WARNING');

      expect(again?.status, again?.out).toBe(0);
      expect(again?.out).toContain('already enrolled');
      expect(tailscaleCalls(again?.calls ?? [])).not.toContain(UP);
      expect(readState(b, 'up.log')).toBe('authkey=ok\n');
      expectNoRoutingFlags([first!, again!]);
    },
    runs(1),
  );

  it(
    'takes the key on standard input',
    () => {
      const b = newBox('net-enroll-stdin');
      const r = run(b, 'enroll-host.sh', ['--hostname', 'dreidas-pat-host', '--auth-key-stdin'], {}, `${KEY}\r\n`);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(tailscaleCalls(r.calls)).toContain(UP.replace('dreidas-pat-vm', 'dreidas-pat-host'));
      expect(readState(b, 'up.log')).toBe('authkey=ok\n');
      expect(r.stdout + r.stderr).not.toContain(KEY);
      for (const c of tailscaleCalls(r.calls)) expect(c).not.toMatch(FORBIDDEN_FLAGS);
    },
    runs(1),
  );

  it(
    'never lets the key reach argv, stdout, stderr or any file but its own, even when tailscale echoes it',
    () => {
      const b = newBox('net-enroll-leak');
      const kfWin = keyFile(b);
      const kf = posix(kfWin);
      const r = run(b, 'enroll-vm.sh', ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf], {
        STUB_UP_ECHOES_KEY: '1',
        STUB_STATUS_SAYS_KEY: '1',
      });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const all = r.stdout + r.stderr;
      expect(all).toContain('tskey-REDACTED');
      expect(all).not.toMatch(/tskey-auth-kStub/);
      expect(readFileSync(b.log, 'utf8')).not.toContain(KEY);
      const others = filesUnder(b.dir, [kfWin]);
      expect(others.length).toBeGreaterThan(3);
      for (const f of others) expect(readFileSync(f, 'utf8'), f).not.toContain(KEY);
      expect(readFileSync(kfWin, 'utf8')).toBe(`${KEY}\n`);
    },
    runs(1),
  );

  it(
    'refuses a device that already uses or offers an exit node or routes, and stops tailscale if one appears after joining',
    () => {
      const b = newBox('net-enroll-state');
      const kf = posix(keyFile(b));
      const args = ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf];
      const states: Record<string, string>[] = [
        { exit_in_use: '1' },
        { exit_option: 'true' },
        { primary_routes: '["10.0.0.0/24"]' },
        { exit_node_id: 'nExit' },
        { exit_node_ip: '100.64.0.9' },
        { advertise_routes: '["0.0.0.0/0","::/0"]' },
        { route_all: 'true' },
      ];
      const results = runCases(b, 'enroll-vm.sh', [
        ...states.map((s) => ({ args, state: { ...ENROLLED, ...s } })),
        { args, state: FRESH, env: { STUB_UP_SETS_EXIT: '1' } },
      ]);
      states.forEach((s, i) => {
        const r = results[i]!;
        expect(r.status, `${JSON.stringify(s)}: ${r.out}`).toBe(2);
        expect(r.out).toContain('already uses or offers routes');
        expect(tailscaleCalls(r.calls).filter((c) => c.startsWith('up') || c === 'down')).toEqual([]);
      });
      const after = results[states.length]!;
      expect(after.status, after.out).toBe(1);
      expect(after.out).toContain('prefs: ExitNodeID');
      expect(tailscaleCalls(after.calls)).toContain('down');
      expect(readState(b, 'backend').trim()).toBe('Stopped');
      expectNoRoutingFlags(results);
    },
    runs(1),
  );

  it(
    'checks names, keys and the device before joining',
    () => {
      const b = newBox('net-enroll-checks');
      const kf = posix(keyFile(b));
      const notKey = path.join(b.dir, 'secret', 'not-a-key');
      writeFileSync(notKey, 'hunter2-not-a-tailscale-key\n');
      const results = runCases(b, 'enroll-vm.sh', [
        { args: ['--hostname', 'dreidas-pat-host', '--auth-key-file', kf], state: FRESH },
        { args: ['--hostname', 'Dreidas_Pat-vm', '--auth-key-file', kf] },
        { args: ['--auth-key-file', kf] },
        { args: ['--hostname', 'dreidas-pat-vm'] },
        { args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', posix(notKey)] },
        { args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', `${kf}.missing`] },
        { args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf], state: { ...ENROLLED, name: `other-box-vm.${DNS_SUFFIX}` } },
        { args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf], state: { ...ENROLLED, tags: null } },
        { args: ['--hostname', 'dreidas-pat-vm', '--auth-key-file', kf, '--verbose'], state: FRESH },
      ]);
      const [wrongRole, badName, noName, noKey, notAKey, missing, otherName, noTag, unknown] = results;
      expect(wrongRole?.status).toBe(1);
      expect(wrongRole?.out).toContain('must end in -vm');
      expect(badName?.status).toBe(1);
      expect(noName?.status).toBe(1);
      expect(noKey?.status).toBe(1);
      expect(noKey?.out).toContain('--auth-key-file FILE or --auth-key-stdin');
      expect(notAKey?.status).toBe(1);
      expect(notAKey?.out).not.toContain('hunter2');
      expect(missing?.status).toBe(1);
      expect(otherName?.status).toBe(2);
      expect(otherName?.out).toContain('tailscale logout');
      expect(noTag?.status).toBe(2);
      expect(unknown?.status).toBe(1);
      for (const r of results) expect(tailscaleCalls(r.calls).filter((c) => c.startsWith('up'))).toEqual([]);
      expect(readState(b, 'up.log')).toBe('');
    },
    runs(1),
  );
});
