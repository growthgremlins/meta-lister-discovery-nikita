import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type Box, cleanUp, newBox, posix, runCases, runs } from './ops.net-stubs.js';

// STUB tests of ops/net/set-worker-cloud-url.sh (task net-1). systemctl, curl, id and runuser are stubs on a PATH
// limited to the stub folder plus /usr/bin and /bin; every file sits under a temp folder (META_LISTER_TEST_FS_ROOT)
// and the real node edits a fake identity.json. Nothing touches a worker VM.

const LAN = 'https://192.168.1.50:8443';
const TAILNET = 'https://cloudhost.tail1234.ts.net:9444';
const PILOT_CA_CONF = '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=/etc/meta-lister/pilot-ca.crt\n';
const FAKE_PEM = '-----BEGIN PRIVATE KEY-----\nSTUB-NOT-A-KEY\n-----END PRIVATE KEY-----\n';

afterAll(cleanUp);

interface Fs {
  root: string;
  identity: string;
  dropin: string;
  pilotConf: string;
  record: string;
}

function fakeVm(b: Box): Fs {
  const root = path.join(b.dir, 'fs');
  const data = path.join(root, 'var', 'lib', 'meta-lister-worker');
  const unitDir = path.join(root, 'etc', 'systemd', 'system', 'meta-lister-worker.service.d');
  const etc = path.join(root, 'etc', 'meta-lister');
  for (const d of [data, unitDir, etc]) mkdirSync(d, { recursive: true });
  const identity = path.join(data, 'identity.json');
  writeFileSync(identity, JSON.stringify({ device_id: 'dev-stub-1', cloud_url: LAN, private_key_pem: FAKE_PEM }, null, 2));
  const pilotConf = path.join(unitDir, 'pilot-ca.conf');
  writeFileSync(pilotConf, PILOT_CA_CONF);
  writeFileSync(path.join(etc, 'pilot-ca.crt'), 'stub certificate\n');
  return { root, identity, dropin: path.join(unitDir, '30-tailnet.conf'), pilotConf, record: path.join(etc, 'worker-cloud-url.lan') };
}

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;

describe('set-worker-cloud-url.sh (STUB)', () => {
  it(
    'switches to the tailnet (drop-in, cloud_url, LAN record, restart) and rolls back to the LAN',
    () => {
      const b = newBox('net-cloud-url');
      const fs = fakeVm(b);
      const env = { META_LISTER_TEST_FS_ROOT: posix(fs.root), META_LISTER_NODE: posix(process.execPath), STUB_CURL_OK: `${TAILNET}/healthz ${LAN}/healthz` };
      const [tailnet, again, status, lan, lanAgain, back] = runCases(
        b,
        'set-worker-cloud-url.sh',
        [{ args: ['tailnet', '--url', `${TAILNET}/`] }, { args: ['tailnet', '--url', TAILNET] }, { args: ['status'] }, { args: ['lan'] }, { args: ['lan'] }, { args: ['tailnet', `--url=${TAILNET}`] }],
        env,
      );
      expect(tailnet?.status, tailnet?.out).toBe(0);
      expect(tailnet?.calls).toContain(`curl -fsS --proto =https --max-time 20 -o /dev/null ${TAILNET}/healthz`);
      expect(tailnet?.calls).toEqual(expect.arrayContaining(['systemctl daemon-reload', 'systemctl restart meta-lister-worker.service']));
      expect(tailnet?.out).toContain(`cloud_url: ${LAN} -> ${TAILNET}`);
      expect(tailnet?.out).toContain('Rollback: sudo bash');

      expect(again?.status, again?.out).toBe(0);
      expect(again?.out).toContain('already set');
      expect(again?.calls).not.toContain('systemctl restart meta-lister-worker.service');

      expect(status?.status, status?.out).toBe(0);
      expect(status?.out).toContain(`cloud_url: ${TAILNET}`);
      expect(status?.out).toContain('(tailnet)');
      expect(status?.out).toContain(`recorded LAN address: ${LAN}`);

      expect(lan?.status, lan?.out).toBe(0);
      expect(lan?.calls.filter((c) => c.startsWith('curl'))).toEqual([
        `curl -fsS --proto =https --max-time 20 --cacert ${posix(fs.root)}/etc/meta-lister/pilot-ca.crt -o /dev/null ${LAN}/healthz`,
      ]);
      expect(lan?.calls).toContain('systemctl restart meta-lister-worker.service');
      expect(lan?.out).toContain(`cloud_url: ${TAILNET} -> ${LAN}`);
      expect(lanAgain?.status, lanAgain?.out).toBe(0);
      expect(back?.status, back?.out).toBe(0);

      // After the last switch: the drop-in, the identity (other fields kept), the record, the pilot CA drop-in.
      const dropin = readFileSync(fs.dropin, 'utf8');
      expect(dropin).toContain('[Unit]\nWants=tailscaled.service\nAfter=tailscaled.service\n');
      expect(dropin).toContain(`[Service]\n`);
      expect(dropin).toContain(`\nEnvironment=META_LISTER_CLOUD_URL=${TAILNET}\n`);
      expect(dropin).toContain('set-worker-cloud-url.sh lan');
      expect(readJson(fs.identity)).toEqual({ device_id: 'dev-stub-1', cloud_url: TAILNET, private_key_pem: FAKE_PEM });
      expect(readFileSync(fs.record, 'utf8')).toBe(`${LAN}\n`);
      expect(readFileSync(fs.pilotConf, 'utf8')).toBe(PILOT_CA_CONF);
      for (const r of [tailnet, again, status, lan, lanAgain, back]) expect(r?.out).not.toContain('STUB-NOT-A-KEY');
    },
    runs(1),
  );

  it(
    'after lan: no drop-in, cloud_url back on the LAN address, record and pilot CA kept',
    () => {
      const b = newBox('net-cloud-url-lan');
      const fs = fakeVm(b);
      const env = { META_LISTER_TEST_FS_ROOT: posix(fs.root), META_LISTER_NODE: posix(process.execPath), STUB_CURL_OK: `${TAILNET}/healthz` };
      const [tailnet, lan] = runCases(b, 'set-worker-cloud-url.sh', [{ args: ['tailnet', '--url', TAILNET] }, { args: ['lan'] }], env);
      expect(tailnet?.status, tailnet?.out).toBe(0);
      expect(lan?.status, lan?.out).toBe(0);
      expect(lan?.out).toContain('does not answer from here');
      expect(existsSync(fs.dropin)).toBe(false);
      expect(readJson(fs.identity)['cloud_url']).toBe(LAN);
      expect(readJson(fs.identity)['private_key_pem']).toBe(FAKE_PEM);
      expect(readFileSync(fs.record, 'utf8')).toBe(`${LAN}\n`);
      expect(readFileSync(fs.pilotConf, 'utf8')).toBe(PILOT_CA_CONF);
    },
    runs(1),
  );

  it(
    'refuses bad addresses, an unreachable or untrusted tailnet address and a stopped tailscaled, changing nothing',
    () => {
      const b = newBox('net-cloud-url-refuse');
      const fs = fakeVm(b);
      const env = { META_LISTER_TEST_FS_ROOT: posix(fs.root), META_LISTER_NODE: posix(process.execPath) };
      const ok = { STUB_CURL_OK: `${TAILNET}/healthz` };
      const results = runCases(
        b,
        'set-worker-cloud-url.sh',
        [
          { args: ['tailnet', '--url', 'https://cloudhost.example.com:9444'], env: ok },
          { args: ['tailnet', '--url', 'http://cloudhost.tail1234.ts.net:9444'], env: ok },
          { args: ['tailnet', '--url', `${TAILNET}/admin`], env: ok },
          { args: ['tailnet', '--url', 'https://100.64.0.7:9444'], env: ok },
          { args: ['tailnet'], env: ok },
          { args: ['tailnet', '--url', TAILNET] },
          { args: ['tailnet', '--url', TAILNET], env: { ...ok, STUB_TAILSCALED_DOWN: '1' } },
          { args: ['lan'], env: ok },
          { args: ['lan', '--url', LAN], env: ok },
          { args: ['bogus'], env: ok },
          { args: [], env: ok },
        ],
        env,
      );
      results.forEach((r, i) => {
        expect(r.status, `case ${i}: ${r.out}`).toBe(1);
        expect(r.calls.filter((c) => c.startsWith('systemctl restart') || c === 'systemctl daemon-reload')).toEqual([]);
      });
      expect(results[0]?.out).toContain('.ts.net');
      expect(results[5]?.out).toContain('does not answer with a trusted certificate');
      expect(results[5]?.out).toContain('Nothing was changed');
      expect(results[6]?.out).toContain('tailscaled is not running');
      expect(results[7]?.out).toContain('no recorded LAN address');
      expect(existsSync(fs.dropin)).toBe(false);
      expect(existsSync(fs.record)).toBe(false);
      expect(readJson(fs.identity)['cloud_url']).toBe(LAN);
      expect(readFileSync(fs.pilotConf, 'utf8')).toBe(PILOT_CA_CONF);
    },
    runs(1),
  );

  it(
    'says how to roll back when the worker does not come back after the switch',
    () => {
      const b = newBox('net-cloud-url-down');
      const fs = fakeVm(b);
      const env = { META_LISTER_TEST_FS_ROOT: posix(fs.root), META_LISTER_NODE: posix(process.execPath), STUB_CURL_OK: `${TAILNET}/healthz` };
      const [r] = runCases(b, 'set-worker-cloud-url.sh', [{ args: ['tailnet', '--url', TAILNET], env: { STUB_WORKER_DOWN: '1' } }], env);
      expect(r?.status, r?.out).toBe(1);
      expect(r?.out).toContain('the worker is not active after the restart');
      expect(r?.out).toContain('Roll back with: sudo bash');
      expect(r?.out).toContain(' lan');
      expect(readFileSync(fs.record, 'utf8')).toBe(`${LAN}\n`);
    },
    runs(1),
  );
});
