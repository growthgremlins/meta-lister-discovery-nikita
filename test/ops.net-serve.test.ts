import { afterAll, describe, expect, it } from 'vitest';
import { CLOUD_LINE, CLOUD_TARGET, cleanUp, CLOUDHOST, newBox, readState, RSI_LINE, runCases, runs, tailscaleCalls } from './ops.net-stubs.js';

// STUB tests of ops/net/cloudhost-serve.sh (task net-1). tailscale, curl and id are stubs on a PATH limited to the
// stub folder plus /usr/bin and /bin; nothing touches cloudhost or a real tailnet.

const ON = `serve --bg --https=9444 ${CLOUD_TARGET}`;
const OFF = 'serve --https=9444 off';
const CLOUDHOST_STATE: Record<string, string | null> = {
  backend: 'Running',
  name: CLOUDHOST,
  tags: 'tag:dreidas-cloud',
  magic: null,
  certs: null,
  'serve.json': null,
};
const OK = { STUB_CURL_OK: `https://${CLOUDHOST}:9444/healthz` };

afterAll(cleanUp);

describe('cloudhost-serve.sh (STUB)', () => {
  it(
    'serves the cloud tailnet-only on 9444, is idempotent, and --off keeps the remote sign-in Funnel exactly as it was',
    () => {
      const b = newBox('net-serve');
      const results = runCases(
        b,
        'cloudhost-serve.sh',
        [
          { args: [], state: { ...CLOUDHOST_STATE, handlers: RSI_LINE } },
          { args: [] },
          { args: ['--off'] },
          { args: ['--off'] },
          { args: [], state: { handlers: '' } },
        ],
        OK,
      );
      const [on, again, off, offAgain, onWithoutFunnel] = results;
      expect(on?.status, on?.out).toBe(0);
      expect(tailscaleCalls(on?.calls ?? [])).toContain(ON);
      expect(on?.calls).toContain(`curl -fsS --proto =https --max-time 60 -o /dev/null https://${CLOUDHOST}:9444/healthz`);
      expect(on?.out).toContain('publicly trusted certificate');
      expect(on?.out).toContain('check-exposure.sh');

      expect(again?.status, again?.out).toBe(0);
      expect(again?.out).toContain('already serving');
      expect(tailscaleCalls(again?.calls ?? [])).not.toContain(ON);

      expect(off?.status, off?.out).toBe(0);
      expect(tailscaleCalls(off?.calls ?? [])).toContain(OFF);
      expect(offAgain?.status, offAgain?.out).toBe(0);
      expect(offAgain?.out).toContain('already off');
      expect(tailscaleCalls(offAgain?.calls ?? [])).not.toContain(OFF);

      expect(onWithoutFunnel?.status, onWithoutFunnel?.out).toBe(0);
      expect(readState(b, 'handlers')).toBe(CLOUD_LINE);

      for (const r of results) {
        expect(tailscaleCalls(r.calls).filter((c) => c.startsWith('funnel'))).toEqual([]);
        expect(r.calls.filter((c) => c.startsWith('curl')).join('\n')).not.toContain('--cacert');
      }
    },
    runs(1),
  );

  it(
    'leaves the /remote-sign-in/ handler and its Funnel in place after on and --off',
    () => {
      const b = newBox('net-serve-rsi');
      const [on] = runCases(b, 'cloudhost-serve.sh', [{ args: [], state: { ...CLOUDHOST_STATE, handlers: RSI_LINE } }], OK);
      expect(on?.status, on?.out).toBe(0);
      expect(readState(b, 'handlers')).toBe(RSI_LINE + CLOUD_LINE);
      const [off] = runCases(b, 'cloudhost-serve.sh', [{ args: ['--off'] }], OK);
      expect(off?.status, off?.out).toBe(0);
      expect(readState(b, 'handlers')).toBe(RSI_LINE);
    },
    runs(2),
  );

  it(
    'leaves another app on port 443 (tailnet only, as on the real cloudhost) exactly as it was after on and --off',
    () => {
      const b = newBox('net-serve-443');
      const otherproject = `${CLOUDHOST}:443\t/\thttp://127.0.0.1:8470\tfalse\n`;
      const [on] = runCases(b, 'cloudhost-serve.sh', [{ args: [], state: { ...CLOUDHOST_STATE, handlers: otherproject } }], OK);
      expect(on?.status, on?.out).toBe(0);
      expect(readState(b, 'handlers')).toBe(otherproject + CLOUD_LINE);
      const [off] = runCases(b, 'cloudhost-serve.sh', [{ args: ['--off'] }], OK);
      expect(off?.status, off?.out).toBe(0);
      expect(readState(b, 'handlers')).toBe(otherproject);
      for (const r of [on, off]) expect(tailscaleCalls(r?.calls ?? []).filter((c) => c.includes('--https=443'))).toEqual([]);
    },
    runs(2),
  );

  it(
    'refuses or undoes anything that would expose the cloud or disturb the Funnel',
    () => {
      const b = newBox('net-serve-refuse');
      const other = `${CLOUDHOST}:9444\t/\thttp://127.0.0.1:3000\tfalse\n`;
      const funnel9444 = `${CLOUDHOST}:9444\t/\t${CLOUD_TARGET}\ttrue\n`;
      const results = runCases(
        b,
        'cloudhost-serve.sh',
        [
          { args: [], state: { ...CLOUDHOST_STATE, handlers: RSI_LINE + other } },
          { args: [], state: { handlers: RSI_LINE + funnel9444 } },
          { args: [], state: { handlers: RSI_LINE }, env: { STUB_SERVE_TURNS_FUNNEL_ON: 'true' } },
          { args: ['--off'], state: { handlers: RSI_LINE + CLOUD_LINE }, env: { STUB_OFF_DROPS_ALL: '1' } },
          { args: [], state: { handlers: RSI_LINE, magic: 'false' } },
          { args: [], state: { magic: null, certs: '[]' } },
          { args: [], state: { certs: null, backend: 'Stopped' } },
          { args: ['--funnel'], state: { backend: 'Running' } },
        ],
        OK,
      );
      const [taken, funnelOn, turnedOn, offDropsAll, noMagic, noCerts, stopped, unknown] = results;
      expect(taken?.status, taken?.out).toBe(2);
      expect(taken?.out).toContain('already serves something else');
      expect(tailscaleCalls(taken?.calls ?? [])).not.toContain(ON);

      expect(funnelOn?.status, funnelOn?.out).toBe(2);
      expect(funnelOn?.out).toContain('Funnel is on for');
      expect(tailscaleCalls(funnelOn?.calls ?? [])).not.toContain(ON);

      expect(turnedOn?.status, turnedOn?.out).toBe(1);
      expect(turnedOn?.out).toContain('handler was removed again');
      expect(tailscaleCalls(turnedOn?.calls ?? [])).toEqual(expect.arrayContaining([ON, OFF]));

      expect(offDropsAll?.status, offDropsAll?.out).toBe(1);
      expect(offDropsAll?.out).toContain('remote sign-in Funnel on 10000 changed');

      for (const r of [noMagic, noCerts, stopped, unknown]) {
        expect(r?.status, r?.out).toBe(1);
        expect(tailscaleCalls(r?.calls ?? []).filter((c) => c.startsWith('serve --'))).toEqual([]);
      }
      expect(noMagic?.out).toContain('MagicDNS is off');
      expect(noCerts?.out).toContain('HTTPS certificates are off');
      for (const r of results) expect(tailscaleCalls(r.calls).filter((c) => c.startsWith('funnel'))).toEqual([]);
    },
    runs(1),
  );
});
