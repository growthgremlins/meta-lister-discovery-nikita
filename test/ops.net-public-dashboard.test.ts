import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type Box, type Case, CLOUD_LINE, cleanUp, FORBIDDEN_FLAGS, CLOUDHOST, newBox, readState, RSI_LINE, RSI_TARGET, runCases, runs, tailscaleCalls } from './ops.net-stubs.js';

// STUB tests of ops/net/public-dashboard.sh (task acc-1, owner decision D45, docs/ops/PUBLIC_DASHBOARD.md). The script
// publishes the cloud's public listener (127.0.0.1:8480) with Funnel on cloudhost's port 10000, /admin/ and
// /remote-sign-in/ together as one origin, and switches it off again. It never touches 443 (another app on the real
// cloudhost) or 9444 (the cloud's tailnet-only handler), and checks both before and after. Every result is STUB: the
// tailscale and curl stubs keep the serve config in files; nothing touched Tailscale, cloudhost, the G10 or its VM.

const OTHER_APP_443 = `${CLOUDHOST}:443\t/\thttp://127.0.0.1:8470\tfalse\n`;
const line = (port: number, mount: string, target: string, funnel: boolean) => `${CLOUDHOST}:${port}\t${mount}\t${target}\t${funnel}\n`;
const ADMIN_LINE = line(10000, '/admin/', 'http://127.0.0.1:8480/admin/', true);
const PUBLIC_RSI_LINE = line(10000, '/remote-sign-in/', 'http://127.0.0.1:8480/remote-sign-in/', true);
const BASE: Record<string, string | null> = { backend: 'Running', name: CLOUDHOST, tags: 'tag:dreidas-cloud', 'serve.json': null };
const START = RSI_LINE + CLOUD_LINE + OTHER_APP_443;
/** The public listener answers its login page and 404 to everything else; Funnel answers from outside. */
const PUBLIC_LISTENER = `http://127.0.0.1:8480/admin/login=200 http://127.0.0.1:8480/healthz=404 https://${CLOUDHOST}:10000/admin/login=200`;
const READS = new Set(['status --json --peers=false', 'serve status --json', 'funnel status --json', 'funnel --help']);
const writes = (calls: string[]) => tailscaleCalls(calls).filter((c) => !READS.has(c));

/**
 * Task pub-2: a docker stub in the box. `docker container inspect meta-lister-cloud` succeeds when the state file
 * docker_container exists (docker_down: the daemon cannot be reached); `docker port meta-lister-cloud <port>/tcp`
 * prints the state file docker_ports, or fails like docker when the port is not published.
 */
const DOCKER_STUB = String.raw`#!/usr/bin/env bash
{ printf 'docker'; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$STUB_LOG"
S="$STUB_STATE"
case "$*" in
  'container inspect meta-lister-cloud')
    if [ -f "$S/docker_noperm" ]; then echo 'permission denied while trying to connect to the Docker daemon socket' >&2; exit 1; fi
    if [ -f "$S/docker_container" ]; then echo '[{}]'; exit 0; fi
    if [ -f "$S/docker_down" ]; then echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' >&2; exit 1; fi
    echo 'Error: No such container: meta-lister-cloud' >&2; exit 1 ;;
  'port meta-lister-cloud') exit 0 ;;
  'port meta-lister-cloud '*)
    if [ -s "$S/docker_ports" ]; then cat "$S/docker_ports"; exit 0; fi
    echo "Error: No public port '$3' published for meta-lister-cloud" >&2; exit 1 ;;
esac
echo "stub docker: unexpected call: $*" >&2
exit 64
`;
const addDocker = (b: Box) => writeFileSync(path.join(b.bin, 'docker'), DOCKER_STUB, { mode: 0o755 });

afterAll(cleanUp);

describe('public-dashboard.sh (STUB)', () => {
  it(
    'switches the public dashboard on and off on 10000 only, idempotently, and refuses everything unsafe',
    () => {
      const b = newBox('net-public');
      const cases: Case[] = [
        /* 0 */ { args: ['status'], state: { ...BASE, handlers: START } },
        /* 1 */ { args: ['on'] },
        /* 2 */ { args: ['on', '--owner-approved'], env: { STUB_CURL_CODES: 'http://127.0.0.1:8480/admin/login=200 http://127.0.0.1:8480/healthz=200' } },
        /* 3 */ { args: ['on', '--owner-approved'], env: { STUB_CURL_CODES: '' } },
        /* 4 */ { args: ['on', '--owner-approved'] },
        /* 5 */ { args: ['on', '--owner-approved'] },
        /* 6 */ { args: ['status'] },
        /* 7 */ { args: ['off'] },
        /* 8 */ { args: ['off'] },
        /* 9 */ { args: ['on', '--owner-approved'], state: { handlers: START + line(10000, '/x', 'http://127.0.0.1:3000', true) } },
        /* 10 */ { args: ['on', '--owner-approved'], state: { handlers: START }, env: { STUB_FUNNEL_WRONG_TARGET_FOR: '/admin/' } },
        /* 11 */ { args: ['on', '--owner-approved'], state: { handlers: START } },
        /* 12 */ { args: ['off', '--keep-remote-sign-in'] },
        /* 13 */ { args: ['on', '--owner-approved', '--port', '8490'] },
        /* 14 */ { args: ['on', '--owner-approved'], state: { handlers: CLOUD_LINE + OTHER_APP_443 } },
        /* 15 */ { args: ['on', '--owner-approved'], state: { handlers: START.replace(OTHER_APP_443, OTHER_APP_443.replace('\tfalse', '\ttrue')) } },
        /* 16 */ { args: ['on', '--owner-approved', '--port', '0'], state: { handlers: START } },
        /* 17 */ { args: ['on', '--owner-approved'], state: { handlers: START }, env: { STUB_FUNNEL_FAIL: '/admin/' } },
      ];
      const r = runCases(b, 'public-dashboard.sh', cases, { STUB_CURL_CODES: PUBLIC_LISTENER });
      const [statusOff, noApproval, notPublicListener, listenerDown, on, onAgain, statusOn, off, offAgain, foreign, wrongTarget, onFromRsi, offKeep, wrongPort, onFromEmpty, funnelOn443, badPort, funnelFails] = r;

      expect(statusOff?.status, statusOff?.out).toBe(0);
      expect(statusOff?.out).toContain('PUBLIC DASHBOARD: OFF');

      // Switching on is an owner-approved live step; the local listener must be the public one (404 on /healthz).
      expect(noApproval?.status, noApproval?.out).toBe(2);
      expect(noApproval?.out).toContain('--owner-approved');
      expect(notPublicListener?.status, notPublicListener?.out).toBe(2);
      expect(notPublicListener?.out).toContain("is not the cloud's public listener");
      expect(listenerDown?.status, listenerDown?.out).toBe(2);
      expect(listenerDown?.out).toContain('127.0.0.1:8480');
      for (const x of [noApproval, notPublicListener, listenerDown]) expect(writes(x!.calls)).toEqual([]);

      expect(on?.status, on?.out).toBe(0);
      expect(on?.out).toContain(`https://${CLOUDHOST}:10000/admin`);
      expect(writes(on!.calls)).toEqual([
        'serve --https=10000 off',
        'funnel --bg --https=10000 --set-path=/admin/ http://127.0.0.1:8480/admin/',
        'funnel --bg --https=10000 --set-path=/remote-sign-in/ http://127.0.0.1:8480/remote-sign-in/',
      ]);
      expect(onAgain?.status, onAgain?.out).toBe(0);
      expect(onAgain?.out).toContain('already on');
      expect(writes(onAgain!.calls)).toEqual([]);
      expect(statusOn?.status, statusOn?.out).toBe(0);
      expect(statusOn?.out).toContain('PUBLIC DASHBOARD: ON');
      expect(statusOn?.out).toContain('127.0.0.1:8480');

      // Off: the whole port 10000 goes; 443 and 9444 stay.
      expect(off?.status, off?.out).toBe(0);
      expect(writes(off!.calls)).toEqual(['serve --https=10000 off']);
      expect(offAgain?.status, offAgain?.out).toBe(0);
      expect(offAgain?.out).toContain('already off');
      expect(writes(offAgain!.calls)).toEqual([]);

      expect(foreign?.status, foreign?.out).toBe(2);
      expect(foreign?.out).toContain('carries something else');
      expect(writes(foreign!.calls)).toEqual([]);

      // A wrong handler after the change: everything on 10000 is put back exactly as it was (the remote sign-in Funnel).
      expect(wrongTarget?.status, wrongTarget?.out).toBe(1);
      expect(wrongTarget?.out).toContain('put back');
      expect(writes(wrongTarget!.calls).slice(-2)).toEqual(['serve --https=10000 off', `funnel --bg --https=10000 --set-path=/remote-sign-in/ ${RSI_TARGET}`]);

      expect(onFromRsi?.status, onFromRsi?.out).toBe(0);
      expect(offKeep?.status, offKeep?.out).toBe(0);
      expect(writes(offKeep!.calls)).toEqual(['serve --https=10000 off', `funnel --bg --https=10000 --set-path=/remote-sign-in/ ${RSI_TARGET}`]);
      expect(offKeep?.out).toContain('/remote-sign-in/');

      expect(wrongPort?.status, wrongPort?.out).toBe(2);
      expect(wrongPort?.out).toContain('127.0.0.1:8490');
      expect(writes(wrongPort!.calls)).toEqual([]);

      expect(onFromEmpty?.status, onFromEmpty?.out).toBe(0);
      expect(writes(onFromEmpty!.calls)).toEqual([
        'funnel --bg --https=10000 --set-path=/admin/ http://127.0.0.1:8480/admin/',
        'funnel --bg --https=10000 --set-path=/remote-sign-in/ http://127.0.0.1:8480/remote-sign-in/',
      ]);

      // A Funnel on 443 (another app on the real cloudhost) is a problem this script does not touch: it refuses.
      expect(funnelOn443?.status, funnelOn443?.out).toBe(2);
      expect(funnelOn443?.out).toContain(`${CLOUDHOST}:443`);
      expect(writes(funnelOn443!.calls)).toEqual([]);
      expect(badPort?.status, badPort?.out).not.toBe(0);
      expect(writes(badPort!.calls)).toEqual([]);

      // The funnel command fails: the remote sign-in Funnel is put back as it was.
      expect(funnelFails?.status, funnelFails?.out).toBe(1);
      expect(writes(funnelFails!.calls).slice(-1)).toEqual([`funnel --bg --https=10000 --set-path=/remote-sign-in/ ${RSI_TARGET}`]);
      expect(readState(b, 'handlers')).toBe(CLOUD_LINE + OTHER_APP_443 + RSI_LINE);

      for (const x of r) {
        for (const c of tailscaleCalls(x.calls)) {
          expect(c).not.toMatch(/--https=(443|9444|8443)\b/);
          expect(c).not.toMatch(/\breset\b|--yes/);
          expect(c).not.toMatch(FORBIDDEN_FLAGS);
        }
      }
    },
    runs(1),
  );

  it(
    'with --with-sold-page (sold-2): adds /sold/ to the same origin only when the cloud serves it, and puts 10000 back on failure',
    () => {
      const b = newBox('net-public-sold');
      const SOLD_LINE = line(10000, '/sold/', 'http://127.0.0.1:8480/sold/', true);
      const soldOn = `http://127.0.0.1:8480/sold/=200 ${PUBLIC_LISTENER} https://${CLOUDHOST}:10000/sold/=200`;
      const soldOff = `http://127.0.0.1:8480/sold/=404 ${PUBLIC_LISTENER}`;
      const on = ['on', '--owner-approved', '--with-sold-page'];
      const cases: Case[] = [
        /* 0 */ { args: ['on', '--with-sold-page'], state: { ...BASE, handlers: START } },
        /* 1 */ { args: on, env: { STUB_CURL_CODES: soldOff } },
        /* 2 */ { args: on },
        /* 3 */ { args: ['status'] },
        /* 4 */ { args: on },
        /* 5 */ { args: ['on', '--owner-approved'] },
        /* 6 */ { args: ['status', '--with-sold-page'] },
        /* 7 */ { args: ['off', '--with-sold-page'] },
        /* 8 */ { args: ['off'] },
        /* 9 */ { args: on, state: { handlers: START }, env: { STUB_FUNNEL_FAIL: '/sold/' } },
        /* 10 */ { args: ['on', '--owner-approved'], state: { handlers: START } },
        /* 11 */ { args: on },
      ];
      const r = runCases(b, 'public-dashboard.sh', cases, { STUB_CURL_CODES: soldOn });
      const [noApproval, cloudWithout, soldUp, statusSold, again, withoutFlag, statusFlag, offFlag, off, soldFails, plainOn, addSold] = r;

      expect(noApproval?.status, noApproval?.out).toBe(2);
      expect(noApproval?.out).toContain('--owner-approved');
      // The cloud must serve the Sold page (META_LISTER_SOLD_PAGE_ORIGIN) before it is published.
      expect(cloudWithout?.status, cloudWithout?.out).toBe(2);
      expect(cloudWithout?.out).toContain('META_LISTER_SOLD_PAGE_ORIGIN');
      for (const x of [noApproval, cloudWithout]) expect(writes(x!.calls)).toEqual([]);

      expect(soldUp?.status, soldUp?.out).toBe(0);
      expect(writes(soldUp!.calls)).toEqual([
        'serve --https=10000 off',
        'funnel --bg --https=10000 --set-path=/admin/ http://127.0.0.1:8480/admin/',
        'funnel --bg --https=10000 --set-path=/remote-sign-in/ http://127.0.0.1:8480/remote-sign-in/',
        'funnel --bg --https=10000 --set-path=/sold/ http://127.0.0.1:8480/sold/',
      ]);
      expect(soldUp?.out).toContain(`https://${CLOUDHOST}:10000/sold/`);
      expect(soldUp?.out).toContain('--expect-sold-page');
      expect(statusSold?.status, statusSold?.out).toBe(0);
      expect(statusSold?.out).toContain('PUBLIC DASHBOARD: ON');
      expect(statusSold?.out).toContain('with the Sold page');
      expect(again?.status, again?.out).toBe(0);
      expect(again?.out).toContain('already on');
      expect(writes(again!.calls)).toEqual([]);
      // Taking the Sold page away (or adding it) is off, then on again: never a silent change of what is public.
      expect(withoutFlag?.status, withoutFlag?.out).toBe(2);
      expect(withoutFlag?.out).toContain('Sold page');
      expect(writes(withoutFlag!.calls)).toEqual([]);
      for (const x of [statusFlag, offFlag]) {
        expect(x?.status, x?.out).toBe(1);
        expect(x?.out).toContain("--with-sold-page is for 'on' only");
        expect(writes(x!.calls)).toEqual([]);
      }
      expect(off?.status, off?.out).toBe(0);
      expect(writes(off!.calls)).toEqual(['serve --https=10000 off']);

      // The /sold/ funnel fails: port 10000 is put back exactly as it was (the remote sign-in Funnel alone).
      expect(soldFails?.status, soldFails?.out).toBe(1);
      expect(soldFails?.out).toContain('put back');
      expect(writes(soldFails!.calls).slice(-2)).toEqual(['serve --https=10000 off', `funnel --bg --https=10000 --set-path=/remote-sign-in/ ${RSI_TARGET}`]);

      // On without the Sold page, then asked to add it: refused, nothing changed.
      expect(plainOn?.status, plainOn?.out).toBe(0);
      expect(writes(plainOn!.calls)).not.toContain('funnel --bg --https=10000 --set-path=/sold/ http://127.0.0.1:8480/sold/');
      expect(addSold?.status, addSold?.out).toBe(2);
      expect(addSold?.out).toContain('Sold page');
      expect(writes(addSold!.calls)).toEqual([]);
      expect(readState(b, 'handlers')).toBe(CLOUD_LINE + OTHER_APP_443 + ADMIN_LINE + PUBLIC_RSI_LINE);

      // What stays published after a good on: exactly the three handlers on 10000; 443 and 9444 untouched.
      const fresh = newBox('net-public-sold-state');
      const [only] = runCases(fresh, 'public-dashboard.sh', [{ args: on, state: { ...BASE, handlers: START } }], { STUB_CURL_CODES: soldOn });
      expect(only?.status, only?.out).toBe(0);
      expect(readState(fresh, 'handlers')).toBe(CLOUD_LINE + OTHER_APP_443 + ADMIN_LINE + PUBLIC_RSI_LINE + SOLD_LINE);

      for (const x of r) {
        for (const c of tailscaleCalls(x.calls)) {
          expect(c).not.toMatch(/--https=(443|9444|8443)\b/);
          expect(c).not.toMatch(/\breset\b|--yes/);
        }
      }
    },
    runs(2),
  );

  it(
    'leaves 443 and 9444 exactly as they were after on and off',
    () => {
      const b = newBox('net-public-states');
      const states: string[] = [];
      const steps = [
        { args: ['on', '--owner-approved'], state: { ...BASE, handlers: START } },
        { args: ['status'] },
        { args: ['off', '--keep-remote-sign-in'] },
      ];
      steps.forEach((step, i) => {
        const [res] = runCases(b, 'public-dashboard.sh', [step], { STUB_CURL_CODES: PUBLIC_LISTENER });
        expect(res?.status, `step ${i}: ${res?.out}`).toBe(0);
        states.push(readState(b, 'handlers'));
      });
      expect(states[0]).toBe(CLOUD_LINE + OTHER_APP_443 + ADMIN_LINE + PUBLIC_RSI_LINE);
      expect(states[1]).toBe(states[0]);
      expect(states[2]).toBe(CLOUD_LINE + OTHER_APP_443 + RSI_LINE);
    },
    runs(3),
  );

  it(
    'runs as root or as the Tailscale operator user; any other user is refused as before',
    () => {
      const b = newBox('net-public-operator');
      addDocker(b);
      const on = ['on', '--owner-approved'];
      const operator = { STUB_UID: '1000', STUB_USER: 'opsuser' };
      const cases: Case[] = [
        /* 0 */ { args: on, state: { ...BASE, handlers: START, operator_user: 'opsuser' } },
        /* 1 */ { args: ['off'] },
        /* 2 */ { args: on, env: operator },
        /* 3 */ { args: ['off'], env: operator },
        /* 4 */ { args: on, env: { STUB_UID: '1001', STUB_USER: 'other' } },
        /* 5 */ { args: on, env: operator, state: { operator_user: '' } },
        /* 6 */ { args: on, env: operator, state: { operator_user: 'opsuser', docker_container: '1', docker_ports: '127.0.0.1:8480\n' } },
        /* 7 */ { args: ['off'], env: operator },
        /* 8 */ { args: on, env: operator, state: { docker_noperm: '1', docker_container: null } },
        /* 9 */ { args: on, env: operator, state: { docker_noperm: null } },
      ];
      const r = runCases(b, 'public-dashboard.sh', cases, { STUB_CURL_CODES: PUBLIC_LISTENER });
      const [rootOn, rootOff, opOn, opOff, other, noOperator, opDocker, opDockerOff, opNoDocker, opNoContainer] = r;
      for (const [i, x] of [rootOn, rootOff, opOn, opOff, opDocker, opDockerOff, opNoContainer].entries()) expect(x?.status, `${i}: ${x?.out}`).toBe(0);
      expect(writes(opOn!.calls).filter((c) => c !== 'debug prefs').filter((c) => c.startsWith('funnel'))).toEqual(writes(rootOn!.calls).filter((c) => c.startsWith('funnel')));
      for (const x of [other, noOperator]) {
        expect(x?.status, x?.out).toBe(1);
        expect(x?.out).toContain('run this with sudo, for example: sudo bash');
        expect(writes(x!.calls).filter((c) => c !== 'debug prefs')).toEqual([]);
      }
      expect(opNoDocker?.status, opNoDocker?.out).toBe(1);
      expect(opNoDocker?.out).toContain('cannot run docker port');
      expect(writes(opNoDocker!.calls).filter((c) => c !== 'debug prefs')).toEqual([]);
    },
    runs(1),
  );

  it(
    'in Docker (pub-2): refuses unless the container publishes the public port on host loopback only, with the same port',
    () => {
      const b = newBox('net-public-docker');
      addDocker(b);
      const on = ['on', '--owner-approved'];
      const cases: Case[] = [
        /* 0 */ { args: on, state: { ...BASE, handlers: START, docker_container: '1', docker_ports: '0.0.0.0:8480\n[::]:8480\n' } },
        /* 1 */ { args: on, state: { docker_ports: '127.0.0.1:8480\n0.0.0.0:8480\n' } },
        /* 2 */ { args: on, state: { docker_ports: '127.0.0.1:8490\n' } },
        /* 3 */ { args: on, state: { docker_ports: null } },
        /* 4 */ { args: on, state: { docker_container: null, docker_down: '1' } },
        /* 5 */ { args: on, state: { docker_down: null, docker_container: '1', docker_ports: '127.0.0.1:8480\n[::1]:8480\n' } },
        /* 6 */ { args: ['off'] },
        /* 7 */ { args: on, state: { docker_container: null, handlers: START } },
      ];
      const r = runCases(b, 'public-dashboard.sh', cases, { STUB_CURL_CODES: PUBLIC_LISTENER });
      const [anyAddress, mixed, otherHostPort, notPublished, dockerDown, loopback, off, noContainer] = r;

      for (const x of [anyAddress, mixed, otherHostPort, notPublished, dockerDown]) {
        expect(x?.status, x?.out).toBe(2);
        expect(x?.out).toContain('Nothing was changed');
        expect(writes(x!.calls)).toEqual([]);
      }
      expect(anyAddress?.out).toContain('publishes 8480/tcp on 0.0.0.0:8480, [::]:8480');
      expect(anyAddress?.out).toContain('-p 127.0.0.1:8480:8480');
      expect(mixed?.out).toContain('publishes 8480/tcp on 0.0.0.0:8480');
      expect(mixed?.out).not.toContain('on 127.0.0.1:8480,');
      expect(otherHostPort?.out).toContain('127.0.0.1:8490');
      expect(notPublished?.out).toContain('does not publish 8480/tcp');
      expect(dockerDown?.out).toContain('cannot read the Docker container meta-lister-cloud');
      expect(anyAddress!.calls).toContain('docker port meta-lister-cloud 8480/tcp');

      expect(loopback?.status, loopback?.out).toBe(0);
      expect(writes(loopback!.calls)).toEqual([
        'serve --https=10000 off',
        'funnel --bg --https=10000 --set-path=/admin/ http://127.0.0.1:8480/admin/',
        'funnel --bg --https=10000 --set-path=/remote-sign-in/ http://127.0.0.1:8480/remote-sign-in/',
      ]);
      expect(off?.status, off?.out).toBe(0);
      expect(off!.calls.filter((c) => c.startsWith('docker '))).toEqual([]);
      // Docker is installed but there is no cloud container: exactly as without Docker.
      expect(noContainer?.status, noContainer?.out).toBe(0);
      expect(noContainer!.calls.filter((c) => c.startsWith('docker '))).toEqual(['docker container inspect meta-lister-cloud']);
    },
    runs(1),
  );
});
