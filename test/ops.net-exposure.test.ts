import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type Box, type Case, CLOUD_LINE, CLOUD_TARGET, cleanUp, CLOUDHOST, newBox, readState, RSI_LINE, RSI_TARGET, runCases, runs, tailscaleCalls } from './ops.net-stubs.js';

// STUB tests of ops/net/check-exposure.sh (tasks net-1, net-2): read-only, passes only when the Funnel carries nothing but
// /remote-sign-in/ on port 10000 and the cloud sits tailnet-only on 9444. Port 443 may carry other tailnet-only apps
// (the real cloudhost's otherproject dashboard) but never a Funnel. The tailscale stub prints the serve config from state files.

const OTHER_TARGET = 'http://127.0.0.1:8470';
const OTHER_APP_443 = `${CLOUDHOST}:443\t/\t${OTHER_TARGET}\tfalse\n`;
const BASE: Record<string, string | null> = { backend: 'Running', name: CLOUDHOST, tags: 'tag:dreidas-cloud', 'serve.json': null };
const line = (port: number, mount: string, target: string, funnel: boolean) => `${CLOUDHOST}:${port}\t${mount}\t${target}\t${funnel}\n`;
const READ_ONLY = ['status --json --peers=false', 'serve status --json', 'funnel status --json'];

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
    if [ -f "$S/docker_container" ]; then echo '[{}]'; exit 0; fi
    if [ -f "$S/docker_down" ]; then echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' >&2; exit 1; fi
    echo 'Error: No such container: meta-lister-cloud' >&2; exit 1 ;;
  'port meta-lister-cloud '*)
    if [ -s "$S/docker_ports" ]; then cat "$S/docker_ports"; exit 0; fi
    echo "Error: No public port '$3' published for meta-lister-cloud" >&2; exit 1 ;;
esac
echo "stub docker: unexpected call: $*" >&2
exit 64
`;
const addDocker = (b: Box) => writeFileSync(path.join(b.bin, 'docker'), DOCKER_STUB, { mode: 0o755 });

afterAll(cleanUp);

describe('check-exposure.sh (STUB)', () => {
  it(
    'passes on the intended config and fails on every exposure, listing each problem; changes nothing',
    () => {
      const b = newBox('net-exposure');
      const cases = [
        /* 0 */ { args: [], state: { ...BASE, handlers: RSI_LINE + CLOUD_LINE } },
        /* 1 */ { args: [], state: { handlers: RSI_LINE.replace('\ttrue', '\tfalse') + CLOUD_LINE } },
        /* 2 */ { args: [], state: { handlers: RSI_LINE + line(10000, '/admin', 'https+insecure://127.0.0.1:8443/admin', true) + CLOUD_LINE } },
        /* 3 */ { args: [], state: { handlers: RSI_LINE + line(10000, '/', CLOUD_TARGET, true) + CLOUD_LINE } },
        /* 4 */ { args: [], state: { handlers: RSI_LINE + line(9444, '/', CLOUD_TARGET, true) } },
        /* 5 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE + line(8443, '/', CLOUD_TARGET, true) } },
        /* 6 */ { args: [], state: { handlers: RSI_LINE } },
        /* 7 */ { args: ['--expect-cloud-off'], state: { handlers: RSI_LINE } },
        /* 8 */ { args: ['--expect-cloud-off'], state: { handlers: RSI_LINE + CLOUD_LINE } },
        /* 9 */ { args: [], state: { handlers: RSI_LINE + line(9444, '/', 'http://127.0.0.1:3000', false) } },
        /* 10 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE + line(10001, '/x', RSI_TARGET, false) } },
        /* 11 */ { args: [], state: { handlers: line(10000, '/remote-sign-in/', 'https+insecure://127.0.0.1:8443/', true) + CLOUD_LINE } },
        /* 12 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE + OTHER_APP_443 } },
        /* 13 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE + line(443, '/', OTHER_TARGET, true) } },
        /* 14 */ { args: [], state: { handlers: line(443, '/remote-sign-in/', RSI_TARGET, true) + CLOUD_LINE } },
        /* 15 */ { args: [], state: { handlers: CLOUD_LINE + OTHER_APP_443 } },
        /* 16 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE + line(10000, '/x', 'http://127.0.0.1:3000', false) } },
        /* 17 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE + OTHER_APP_443.replace('\tfalse', '\ttrue') + line(8443, '/', CLOUD_TARGET, false) } },
      ];
      const results = runCases(b, 'check-exposure.sh', cases);
      const handlersAfter = readState(b, 'handlers');
      const [
        ok,
        funnelOff,
        adminOnFunnel,
        rootOnFunnel,
        funnelOnCloud,
        funnel8443,
        cloudMissing,
        offOk,
        offButThere,
        otherOn9444,
        extraPort,
        wrongTarget,
        otherAppOn443,
        funnelOnOtherApp443,
        rsiOnFunnel443,
        noFunnelAtAll,
        extraOnFunnelPort,
        funnel443And8443Tailnet,
      ] = results;

      for (const r of [ok, funnelOff, offOk, otherAppOn443, noFunnelAtAll]) {
        expect(r?.status, r?.out).toBe(0);
        expect(r?.out).toContain(`exposure PASS on ${CLOUDHOST}`);
      }
      expect(ok?.out).toContain('tailnet-only on 9444');

      for (const r of [
        adminOnFunnel,
        rootOnFunnel,
        funnelOnCloud,
        funnel8443,
        cloudMissing,
        offButThere,
        otherOn9444,
        extraPort,
        wrongTarget,
        funnelOnOtherApp443,
        rsiOnFunnel443,
        extraOnFunnelPort,
        funnel443And8443Tailnet,
      ]) {
        expect(r?.status, r?.out).toBe(2);
        expect(r?.out).toContain('exposure FAIL');
      }
      // Both outputs are checked, so each problem shows for serve and for funnel.
      expect(adminOnFunnel?.out).toContain(`FAIL: serve: Funnel port ${CLOUDHOST}:10000 carries`);
      expect(adminOnFunnel?.out).toContain(`FAIL: funnel: Funnel port ${CLOUDHOST}:10000 carries`);
      expect(adminOnFunnel?.out).toContain('/admin');
      expect(rootOnFunnel?.out).toContain('Funnel makes every handler of its port public');
      expect(funnelOnCloud?.out).toContain("Funnel is on for the cloud's port 9444");
      expect(funnel8443?.out).toContain(`Funnel is on for ${CLOUDHOST}:8443`);
      expect(funnel8443?.out).toContain('Funnel is on for 2 ports');
      expect(funnel8443?.out).toContain('unexpected port 8443');
      expect(cloudMissing?.out).toContain('is [missing]');
      expect(offButThere?.out).toContain('is still there');
      expect(otherOn9444?.out).toContain('http://127.0.0.1:3000');
      expect(extraPort?.out).toContain(`unexpected handler is served on ${CLOUDHOST}:10001`);
      expect(wrongTarget?.out).toContain('it may carry only');
      // 443 carries another app on the real cloudhost: tailnet-only is fine, a Funnel there never is.
      expect(otherAppOn443?.out).toContain('Funnel carries at most /remote-sign-in/ on 10000');
      expect(funnelOnOtherApp443?.out).toContain(`Funnel is on for ${CLOUDHOST}:443`);
      expect(funnelOnOtherApp443?.out).toContain('the only Funnel allowed is');
      expect(rsiOnFunnel443?.out).toContain(`Funnel is on for ${CLOUDHOST}:443`);
      expect(extraOnFunnelPort?.out).toContain(`port ${CLOUDHOST}:10000 carries`);
      expect(funnel443And8443Tailnet?.out).toContain(`Funnel is on for ${CLOUDHOST}:443`);
      expect(funnel443And8443Tailnet?.out).toContain('unexpected handler is served on');

      for (const r of results) expect([...new Set(tailscaleCalls(r.calls))].sort()).toEqual([...READ_ONLY].sort());
      expect(handlersAfter).toBe(cases[cases.length - 1]!.state.handlers);
    },
    runs(1),
  );

  it(
    'fails on TCP forwarding, a service or a foreground session, and stops with 1 when tailscale cannot be read',
    () => {
      const b = newBox('net-exposure-json');
      const rsi = `"${CLOUDHOST}:10000":{"Handlers":{"/remote-sign-in/":{"Proxy":"${RSI_TARGET}"}}}`;
      const cloud = `"${CLOUDHOST}:9444":{"Handlers":{"/":{"Proxy":"${CLOUD_TARGET}"}}}`;
      const intended = (extra: string, tcp = '') =>
        `{\n "TCP": {"10000": {"HTTPS": true}, "9444": {"HTTPS": true}${tcp}},\n "Web": {${rsi}, ${cloud}},\n "AllowFunnel": {"${CLOUDHOST}:10000": true}${extra}\n}\n`;
      const results = runCases(b, 'check-exposure.sh', [
        { args: [], state: { ...BASE, handlers: '', 'serve.json': intended('') } },
        { args: [], state: { 'serve.json': intended('', ', "22": {"TCPForward": "127.0.0.1:22"}') } },
        { args: [], state: { 'serve.json': intended(',\n "Services": {"svc:admin": {"TCP": {"443": {"HTTPS": true}}}}') } },
        { args: [], state: { 'serve.json': intended(',\n "Foreground": {"sess1": {"TCP": {"8443": {"HTTPS": true}}}}') } },
        { args: [], state: { 'serve.json': intended(',\n "Services": {}') } },
        { args: [], state: { 'serve.json': '{}' } },
        { args: [], env: { STUB_TS_DOWN: '1' } },
      ]);
      const [ok, tcpForward, service, foreground, emptyServices, empty, down] = results;
      expect(ok?.status, ok?.out).toBe(0);
      expect(emptyServices?.status, emptyServices?.out).toBe(0);
      expect(tcpForward?.status, tcpForward?.out).toBe(2);
      expect(tcpForward?.out).toContain('unexpected port 22');
      expect(service?.status, service?.out).toBe(2);
      expect(service?.out).toContain('a Tailscale service is configured');
      expect(foreground?.status, foreground?.out).toBe(2);
      expect(foreground?.out).toContain('foreground serve or funnel session');
      expect(empty?.status, empty?.out).toBe(2);
      expect(empty?.out).toContain('is [missing]');
      expect(down?.status, down?.out).toBe(1);
    },
    runs(1),
  );

  it(
    'with --expect-public-dashboard: passes only on /admin/ and /remote-sign-in/ to the public listener on 10000, probes it from outside; fails without the flag',
    () => {
      // Task acc-1 (D45, docs/ops/PUBLIC_DASHBOARD.md): the public dashboard shape that public-dashboard.sh makes.
      const b = newBox('net-exposure-public');
      const pub = (mount: string, port = 8480, funnel = true) => line(10000, mount, `http://127.0.0.1:${port}${mount}`, funnel);
      const PUBLIC = pub('/admin/') + pub('/remote-sign-in/');
      const ORIGIN = `https://${CLOUDHOST}:10000`;
      const outside = (deviceCode = '404') =>
        `${ORIGIN}/admin/login=200 ${ORIGIN}/v1/device=${deviceCode} ${ORIGIN}/v1/admin=404 ${ORIGIN}/healthz=404 ${ORIGIN}/sold/=404 https://${CLOUDHOST}:9444/healthz=200`;
      const flag = ['--expect-public-dashboard'];
      const cases = [
        /* 0 */ { args: [], state: { ...BASE, handlers: PUBLIC + CLOUD_LINE + OTHER_APP_443 } },
        /* 1 */ { args: flag },
        /* 2 */ { args: flag, env: { STUB_CURL_CODES: outside('200') } },
        /* 3 */ { args: flag, state: { handlers: RSI_LINE + CLOUD_LINE + OTHER_APP_443 } },
        /* 4 */ { args: flag, state: { handlers: pub('/admin/', 8480, false) + pub('/remote-sign-in/', 8480, false) + CLOUD_LINE } },
        /* 5 */ { args: flag, state: { handlers: pub('/admin/') + RSI_LINE + CLOUD_LINE } },
        /* 6 */ { args: flag, state: { handlers: line(10000, '/admin/', 'https+insecure://127.0.0.1:8443/admin/', true) + RSI_LINE + CLOUD_LINE } },
        /* 7 */ { args: flag, state: { handlers: PUBLIC + CLOUD_LINE + line(443, '/', 'http://127.0.0.1:8470', true) } },
        /* 8 */ { args: flag, state: { handlers: PUBLIC + CLOUD_LINE }, env: { STUB_CURL_CODES: '' } },
        /* 9 */ { args: flag, state: { handlers: PUBLIC + line(10000, '/', 'http://127.0.0.1:8480', true) + CLOUD_LINE } },
        /* 10 */ { args: flag, state: { handlers: PUBLIC + CLOUD_LINE + line(9444, '/x', 'http://127.0.0.1:3000', false) } },
        /* 11 */ { args: [...flag, '--expect-cloud-off'], state: { handlers: PUBLIC } },
        /* 12 */ { args: flag, state: { handlers: pub('/admin/') + pub('/remote-sign-in/', 8481) + CLOUD_LINE } },
      ];
      const results = runCases(b, 'check-exposure.sh', cases, { STUB_CURL_CODES: outside() });
      const [noFlag, ok, deviceAnswers, rsiOnly, funnelOff, mixedTargets, privateAdmin, funnel443, unreachable, rootToo, extra9444, cloudOff, twoPorts] = results;

      expect(noFlag?.status, noFlag?.out).toBe(2);
      expect(noFlag?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);
      expect(noFlag?.out).toContain('--expect-public-dashboard');

      for (const r of [ok, cloudOff]) {
        expect(r?.status, r?.out).toBe(0);
        expect(r?.out).toContain(`exposure PASS on ${CLOUDHOST}`);
        expect(r?.out).toContain('public dashboard');
      }
      expect(ok?.out).toContain(`${ORIGIN}/admin/login answers 200`);
      // From outside: the login page, then 404 for the device and admin APIs and the health check, and 9444 still serves.
      const probed = (r: (typeof results)[number] | undefined) => r!.calls.filter((c) => c.startsWith('curl ')).map((c) => c.split(' ').pop());
      // The Sold page (sold-2) is not published without --expect-sold-page: /sold/ must answer 404 from outside.
      expect(probed(ok)).toEqual([`${ORIGIN}/admin/login`, `${ORIGIN}/v1/device`, `${ORIGIN}/v1/admin`, `${ORIGIN}/healthz`, `${ORIGIN}/sold/`, `https://${CLOUDHOST}:9444/healthz`]);
      expect(probed(cloudOff)).toEqual([`${ORIGIN}/admin/login`, `${ORIGIN}/v1/device`, `${ORIGIN}/v1/admin`, `${ORIGIN}/healthz`, `${ORIGIN}/sold/`]);

      for (const r of [deviceAnswers, rsiOnly, funnelOff, mixedTargets, privateAdmin, funnel443, unreachable, rootToo, extra9444, twoPorts]) {
        expect(r?.status, r?.out).toBe(2);
        expect(r?.out).toContain('exposure FAIL');
      }
      expect(deviceAnswers?.out).toContain(`${ORIGIN}/v1/device answered 200, expected 404`);
      expect(rsiOnly?.out).toContain('the public dashboard is not published');
      expect(funnelOff?.out).toContain('the public dashboard is not published');
      expect(mixedTargets?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);
      expect(privateAdmin?.out).toContain('https+insecure://127.0.0.1:8443/admin/');
      expect(funnel443?.out).toContain(`Funnel is on for ${CLOUDHOST}:443`);
      expect(unreachable?.out).toContain(`${ORIGIN}/admin/login answered 000, expected 200`);
      expect(rootToo?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);
      expect(extra9444?.out).toContain('http://127.0.0.1:3000');
      expect(twoPorts?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);

      for (const r of results) expect([...new Set(tailscaleCalls(r.calls))].sort()).toEqual([...READ_ONLY].sort());
      expect(readState(b, 'handlers')).toBe(cases[cases.length - 1]!.state!.handlers);
    },
    runs(1),
  );

  it(
    'with --expect-sold-page (sold-2): passes only when /sold/ joins /admin/ and /remote-sign-in/ and answers from outside; fails on /sold/ without the flag',
    () => {
      const b = newBox('net-exposure-sold');
      const pub = (mount: string, port = 8480, funnel = true) => line(10000, mount, `http://127.0.0.1:${port}${mount}`, funnel);
      const PUBLIC = pub('/admin/') + pub('/remote-sign-in/');
      const SOLD = PUBLIC + pub('/sold/');
      const ORIGIN = `https://${CLOUDHOST}:10000`;
      const outside = (soldCode: string) =>
        `${ORIGIN}/admin/login=200 ${ORIGIN}/v1/device=404 ${ORIGIN}/v1/admin=404 ${ORIGIN}/healthz=404 ${ORIGIN}/sold/=${soldCode} https://${CLOUDHOST}:9444/healthz=200`;
      const both = ['--expect-public-dashboard', '--expect-sold-page'];
      const cases: Case[] = [
        /* 0 */ { args: ['--expect-public-dashboard'], state: { ...BASE, handlers: SOLD + CLOUD_LINE + OTHER_APP_443 } },
        /* 1 */ { args: both },
        /* 2 */ { args: ['--expect-sold-page'] },
        /* 3 */ { args: both, state: { handlers: PUBLIC + CLOUD_LINE } },
        /* 4 */ { args: both, state: { handlers: PUBLIC + pub('/sold/', 8481) + CLOUD_LINE } },
        /* 5 */ { args: both, state: { handlers: SOLD + CLOUD_LINE }, env: { STUB_CURL_CODES: outside('404') } },
        /* 6 */ { args: ['--expect-public-dashboard'], state: { handlers: PUBLIC + CLOUD_LINE }, env: { STUB_CURL_CODES: outside('200') } },
        /* 7 */ { args: [], state: { handlers: RSI_LINE + line(10000, '/sold/', 'https+insecure://127.0.0.1:8443/sold/', true) + CLOUD_LINE } },
        /* 8 */ { args: [...both, '--expect-cloud-off'], state: { handlers: SOLD } },
      ];
      const results = runCases(b, 'check-exposure.sh', cases, { STUB_CURL_CODES: outside('200') });
      const [noSoldFlag, ok, soldAlone, soldMissing, soldOtherPort, soldNotAnswering, soldLeaks, rsiPlusSold, cloudOff] = results;

      expect(noSoldFlag?.status, noSoldFlag?.out).toBe(2);
      expect(noSoldFlag?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);
      expect(noSoldFlag?.out).toContain('--expect-sold-page');

      for (const r of [ok, cloudOff]) {
        expect(r?.status, r?.out).toBe(0);
        expect(r?.out).toContain(`exposure PASS on ${CLOUDHOST}`);
        expect(r?.out).toContain('/sold/');
      }
      expect(ok?.out).toContain(`${ORIGIN}/sold/ answers 200`);
      const probed = (r: (typeof results)[number] | undefined) => r!.calls.filter((c) => c.startsWith('curl ')).map((c) => c.split(' ').pop());
      expect(probed(ok)).toEqual([`${ORIGIN}/admin/login`, `${ORIGIN}/v1/device`, `${ORIGIN}/v1/admin`, `${ORIGIN}/healthz`, `${ORIGIN}/sold/`, `https://${CLOUDHOST}:9444/healthz`]);

      expect(soldAlone?.status, soldAlone?.out).toBe(1);
      expect(soldAlone?.out).toContain('--expect-sold-page needs --expect-public-dashboard');
      expect(soldAlone!.calls.filter((c) => c.startsWith('curl '))).toEqual([]);

      for (const r of [soldMissing, soldOtherPort, soldNotAnswering, soldLeaks, rsiPlusSold]) {
        expect(r?.status, r?.out).toBe(2);
        expect(r?.out).toContain('exposure FAIL');
      }
      expect(soldMissing?.out).toContain('the public dashboard is not published');
      expect(soldOtherPort?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);
      expect(soldNotAnswering?.out).toContain(`${ORIGIN}/sold/ answered 404, expected 200`);
      expect(soldLeaks?.out).toContain(`${ORIGIN}/sold/ answered 200, expected 404`);
      expect(rsiPlusSold?.out).toContain(`Funnel port ${CLOUDHOST}:10000 carries`);

      for (const r of results) expect([...new Set(tailscaleCalls(r.calls))].every((c) => READ_ONLY.includes(c))).toBe(true);
      expect(readState(b, 'handlers')).toBe(SOLD);
    },
    runs(1),
  );

  it(
    'with --expect-public-dashboard in Docker (pub-2): fails unless the container publishes the public port on host loopback only',
    () => {
      const b = newBox('net-exposure-docker');
      addDocker(b);
      const pub = (mount: string) => line(10000, mount, `http://127.0.0.1:8480${mount}`, true);
      const ORIGIN = `https://${CLOUDHOST}:10000`;
      const outside = `${ORIGIN}/admin/login=200 ${ORIGIN}/v1/device=404 ${ORIGIN}/v1/admin=404 ${ORIGIN}/healthz=404 ${ORIGIN}/sold/=404 https://${CLOUDHOST}:9444/healthz=200`;
      const flag = ['--expect-public-dashboard'];
      const cases: Case[] = [
        /* 0 */ { args: flag, state: { ...BASE, handlers: pub('/admin/') + pub('/remote-sign-in/') + CLOUD_LINE, docker_container: '1', docker_ports: '127.0.0.1:8480\n' } },
        /* 1 */ { args: flag, state: { docker_ports: '0.0.0.0:8480\n[::]:8480\n' } },
        /* 2 */ { args: flag, state: { docker_ports: '[::1]:8481\n' } },
        /* 3 */ { args: flag, state: { docker_ports: null } },
        /* 4 */ { args: flag, state: { docker_container: null, docker_down: '1' } },
        /* 5 */ { args: flag, state: { docker_down: null } },
        /* 6 */ { args: [], state: { handlers: RSI_LINE + CLOUD_LINE, docker_container: '1', docker_ports: '0.0.0.0:8480\n' } },
      ];
      const results = runCases(b, 'check-exposure.sh', cases, { STUB_CURL_CODES: outside });
      const [loopback, anyAddress, otherHostPort, notPublished, dockerDown, noContainer, withoutFlag] = results;

      for (const r of [loopback, noContainer]) {
        expect(r?.status, r?.out).toBe(0);
        expect(r?.out).toContain(`exposure PASS on ${CLOUDHOST}`);
      }
      expect(loopback!.calls).toContain('docker port meta-lister-cloud 8480/tcp');
      expect(noContainer!.calls.filter((c) => c.startsWith('docker '))).toEqual(['docker container inspect meta-lister-cloud']);
      for (const r of [anyAddress, otherHostPort, notPublished, dockerDown]) {
        expect(r?.status, r?.out).toBe(2);
        expect(r?.out).toContain('FAIL: docker:');
        expect(r?.out).toContain('exposure FAIL');
      }
      expect(anyAddress?.out).toContain('publishes 8480/tcp on 0.0.0.0:8480, [::]:8480');
      expect(otherHostPort?.out).toContain('[::1]:8481');
      expect(notPublished?.out).toContain('does not publish 8480/tcp');
      expect(dockerDown?.out).toContain('cannot read the Docker container meta-lister-cloud');
      // Without the flag there is no public listener to check: unchanged.
      expect(withoutFlag?.status, withoutFlag?.out).toBe(0);
      expect(withoutFlag!.calls.filter((c) => c.startsWith('docker '))).toEqual([]);
      for (const r of results) expect([...new Set(tailscaleCalls(r.calls))].sort()).toEqual([...READ_ONLY].sort());
    },
    runs(1),
  );
});
