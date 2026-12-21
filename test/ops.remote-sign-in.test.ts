import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * STUB tests for ops/pilot-linux/remote-sign-in.sh (task ops-6): the Tailscale Funnel on cloudhost for
 * /remote-sign-in/ only. Nothing here touches Tailscale, cloudhost or any real host. The scripts run in Git Bash with
 * PATH limited to stub commands plus /usr/bin and /bin, so the real tailscale of this PC is never found:
 * - tailscale keeps the serve config as handler lines (host:port, path, target, funnel) and prints it as JSON;
 * - curl answers the local cloud (127.0.0.1:8443) and the node's origin (a .invalid name) from that config, the way
 *   tailscaled matches the cleaned path against its handlers;
 * - systemctl, systemd-run, loginctl and sleep keep or print a small state.
 * Every call goes to a log, one line per call. Every result here is STUB, not a cloudhost run.
 *
 * Each test makes at most a few script runs and gets a time limit sized to them: on a loaded Windows PC one Git Bash
 * run can take a minute or more. The stubs use bash builtins only (no cat, sed or awk per call) to keep runs short.
 */

const root = process.cwd();
const posix = (p: string) => p.split(path.sep).join('/');
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Git Bash on Windows (never the WSL bash.exe stub), plain bash elsewhere. META_LISTER_BASH overrides both. */
function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

/** One script run may take this long before it is stopped. */
const SPAWN_LIMIT = 240_000;
/** The time limit of a test that makes n script runs: every run may use its whole limit. */
const runs = (n: number) => n * SPAWN_LIMIT + 60_000;

const DNS = 'cloudhost.tail-stub.invalid';
const ORIGIN = `https://${DNS}`;
const TARGET = 'https+insecure://127.0.0.1:8443/remote-sign-in/';
const UNIT = 'meta-lister-remote-sign-in-off';
const ON_CALL = `tailscale funnel --bg --https=443 --set-path=/remote-sign-in/ ${TARGET}`;
const OFF_CALL = 'tailscale funnel --https=443 --set-path=/remote-sign-in/ off';
const OUR_LINE = `${DNS}:443\t/remote-sign-in/\t${TARGET}\ttrue\n`;
const FORBIDDEN = ['/', '/admin/accounts', '/admin/login', '/v1/admin/accounts', '/healthz', '/remote-sign-in/../admin', '/remote-sign-in/%2e%2e/admin/accounts'];
const SECRETS = { PILOT_ADMIN_PASSWORD: 'adminPw7Qz1Lm9XcV2bN4kR8tY6', TESTMARKET_CONTROL_TOKEN: 'tmToken9Pl2Ok4Ij6Uh8Yg1Tf3Rd5Es7Wa0Qz' };

/** The only tailscale calls the script (and its auto-off timer) may ever make. */
const ALLOWED_TAILSCALE = new Set([
  'tailscale version',
  'tailscale status --json --peers=false',
  'tailscale serve status --json',
  'tailscale funnel status --json',
  'tailscale funnel status',
  'tailscale funnel --help',
  ON_CALL,
  OFF_CALL,
]);

const LOG_CALL = String.raw`{ printf '%s' "${'$'}{0##*/}"; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$STUB_LOG"`;
const EMIT = String.raw`emit() { local l; while IFS= read -r l || [ -n "$l" ]; do printf '%s\n' "$l"; done <"$1"; }`;

const TAILSCALE_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
H="$S/handlers"
LOG_CALL
EMIT
: >>"$H"
read -r DNS <"$S/ts.dns"
# The config cannot be read while STUB_TS_DOWN is set, or for the next n reads when down.count holds n.
down() {
  [ -z "$STUB_TS_DOWN" ] || return 0
  local n=0
  if [ -f "$S/down.count" ]; then read -r n <"$S/down.count"; fi
  [ "$n" -gt 0 ] || return 1
  printf '%s\n' "$((n - 1))" >"$S/down.count"
  return 0
}
render() {
  if [ ! -s "$H" ]; then if [ -n "$STUB_EMPTY_NULL" ]; then echo null; else echo '{}'; fi; return 0; fi
  awk -F'\t' '
  { n++; h[n] = $1; p[n] = $2; t[n] = $3; f[n] = $4 }
  END {
    printf "{\n  \"TCP\": {"
    sep = ""
    for (i = 1; i <= n; i++) { port = h[i]; sub(/.*:/, "", port); if (!(port in sp)) { sp[port] = 1; printf "%s\n    \"%s\": {\n      \"HTTPS\": true\n    }", sep, port; sep = "," } }
    printf "\n  },\n  \"Web\": {"
    sep = ""
    for (i = 1; i <= n; i++) if (!(h[i] in sh)) {
      sh[h[i]] = 1; printf "%s\n    \"%s\": {\n      \"Handlers\": {", sep, h[i]; s2 = ""
      for (j = 1; j <= n; j++) if (h[j] == h[i]) { printf "%s\n        \"%s\": {\n          \"Proxy\": \"%s\"\n        }", s2, p[j], t[j]; s2 = "," }
      printf "\n      }\n    }"; sep = ","
    }
    printf "\n  }"
    sep = ""; any = 0
    for (i = 1; i <= n; i++) if (f[i] == "true" && !(h[i] in sf)) { if (!any) printf ",\n  \"AllowFunnel\": {"; any = 1; sf[h[i]] = 1; printf "%s\n    \"%s\": true", sep, h[i]; sep = "," }
    if (any) printf "\n  }"
    printf "\n}\n"
  }' "$H"
}
setpath=""
last=""
for a in "$@"; do
  case "$a" in --set-path=*) setpath="${'$'}{a#--set-path=}" ;; esac
  last="$a"
done
case "$*" in
  version) emit "$S/ts.version" ;;
  'status --json --peers=false') emit "$S/ts.status" ;;
  'serve status --json' | 'funnel status --json')
    if down; then echo 'stub tailscale: failed to connect to local tailscaled' >&2; exit 1; fi
    render ;;
  'funnel status') if [ -s "$H" ]; then render; else echo 'No serve config'; fi ;;
  'funnel --help') emit "$S/ts.help" >&2 ;;
  'funnel --bg --https=443 --set-path='*)
    if [ -n "$STUB_FUNNEL_FAIL" ]; then echo 'stub tailscale: funnel failed' >&2; exit 1; fi
    printf '%s:443\t%s\t%s\ttrue\n' "$DNS" "$setpath" "$last" >>"$H"
    echo "Available on the internet: https://$DNS$setpath" ;;
  'funnel --https=443 --set-path='*' off')
    if [ -n "$STUB_OFF_FAIL" ]; then echo 'stub tailscale: off failed' >&2; exit 1; fi
    kept=""
    while IFS= read -r l; do
      rest="${'$'}{l#*$'\t'}"
      [ "${'$'}{rest%%$'\t'*}" = "$setpath" ] || kept="$kept$l"$'\n'
    done <"$H"
    printf '%s' "$kept" >"$H" ;;
  *) echo "stub tailscale: unexpected call: $*" >&2; exit 64 ;;
esac
`
  .replace('LOG_CALL', LOG_CALL)
  .replace('EMIT', EMIT);

const CURL_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
LOG_CALL
out=/dev/stdout
w=""
url=""
prev=""
for a in "$@"; do
  case "$prev" in -o) out="$a" ;; -w) w="$a" ;; esac
  case "$a" in http://* | https://*) url="$a" ;; esac
  prev="$a"
done
read -r DNS <"$S/ts.dns"
PAGE='<p class="note" data-testid="link-explain">This is a browser on the dealership device.</p>'
answer() {
  printf '%s' "$2" >"$out"
  if [ -n "$w" ]; then printf '%s' "$1"; fi
  exit 0
}
# noanswer <curl exit> <message>: no HTTP answer at all (code 000), the way curl fails.
noanswer() {
  if [ -n "$w" ]; then printf '000'; fi
  echo "curl: ($1) $2" >&2
  exit "$1"
}
listed() { case " $1 " in *" $2 "*) return 0 ;; *) return 1 ;; esac; }
case "$url" in
  https://127.0.0.1:8443/remote-sign-in/)
    read -r code <"$S/local.code"
    case "$code" in 000) noanswer 7 'Failed to connect' ;; 200) answer 200 "$PAGE" ;; *) answer "$code" 'not here' ;; esac ;;
  "https://$DNS"/*)
    p="${'$'}{url#"https://$DNS"}"
    funnel=""
    while IFS=$'\t' read -r hp mount target f; do
      if [ "$hp" = "$DNS:443" ] && [ "$f" = true ]; then funnel=1; fi
    done <"$S/handlers"
    [ -n "$funnel" ] || noanswer 7 'Failed to connect'
    if listed "$STUB_PUBLIC_OPEN" "$p"; then answer 200 '<html>staff page</html>'; fi
    if listed "$STUB_PUBLIC_HANG" "$p"; then noanswer 28 'Operation timed out after 20000 milliseconds'; fi
    if listed "$STUB_PUBLIC_REFUSED" "$p"; then noanswer 7 'Failed to connect'; fi
    # tailscaled matches the cleaned path: a dot segment never stays under a mount point.
    case "$p" in *..* | *%2e* | *%2E*) answer 404 '404 page not found' ;; esac
    best=""
    while IFS=$'\t' read -r hp mount target f; do
      [ "$hp" = "$DNS:443" ] || continue
      case "$p" in "$mount"*) best="$mount" ;; esac
    done <"$S/handlers"
    case "$best" in
      '') answer 404 '404 page not found' ;;
      /remote-sign-in/) if [ -n "$STUB_PUBLIC_PAGE_CODE" ]; then answer "$STUB_PUBLIC_PAGE_CODE" 'bad gateway'; fi; answer 200 "$PAGE" ;;
      *) answer 200 '<html>another service</html>' ;;
    esac ;;
  *) echo "stub curl: unexpected URL $url" >&2; exit 1 ;;
esac
`.replace('LOG_CALL', LOG_CALL);

const SYSTEMCTL_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
LOG_CALL
case "$*" in
  '--user show-environment') if [ -n "$STUB_NO_USER_MANAGER" ]; then echo 'Failed to connect to bus' >&2; exit 1; fi; echo 'HOME=/stub' ;;
  '--user is-active UNIT.timer') if [ -f "$S/timer" ]; then echo active; else echo inactive; exit 3; fi ;;
  '--user is-active UNIT.service') if [ -f "$S/service" ]; then echo active; else echo inactive; exit 3; fi ;;
  '--user stop UNIT.timer') rm -f "$S/timer" ;;
  '--user stop UNIT.timer UNIT.service') rm -f "$S/timer" "$S/service" ;;
  '--user reset-failed UNIT.timer UNIT.service') ;;
  *) echo "stub systemctl: unexpected call: $*" >&2; exit 64 ;;
esac
`
  .replace('LOG_CALL', LOG_CALL)
  .replace(/UNIT/g, UNIT);

/** Keeps the timer's arguments, one per line, so a test can run the command the timer would run. */
const SYSTEMD_RUN_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
LOG_CALL
if [ -n "$STUB_SYSTEMD_RUN_FAIL" ]; then echo 'Failed to start transient timer unit' >&2; exit 1; fi
printf '%s\n' "$@" >"$S/timer"
echo 'Running timer as unit: UNIT.timer'
`
  .replace('LOG_CALL', LOG_CALL)
  .replace(/UNIT/g, UNIT);

const LOGINCTL_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
LOG_CALL
read -r l <"$S/linger"
printf '%s\n' "$l"
`.replace('LOG_CALL', LOG_CALL);

const SLEEP_STUB = String.raw`#!/usr/bin/env bash
LOG_CALL
`.replace('LOG_CALL', LOG_CALL);

const HELP = `USAGE
  tailscale funnel <target>
FLAGS
  --bg, --bg=false
    \tRun the command as a background process (default false)
  --https value
    \tExpose an HTTPS server at the specified port (default mode)
  --set-path value
    \tAppends the specified path to the base URL for accessing the underlying service
  --yes, --yes=false
    \tUpdate without interactive prompts (default false)
`;

interface StatusOpts {
  magic?: boolean;
  certs?: boolean;
  funnel?: boolean;
  backend?: string;
}
function statusJson(o: StatusOpts = {}): string {
  const caps = ['"https": null', ...(o.funnel === false ? [] : ['"funnel": null', '"https://tailscale.com/cap/funnel-ports?ports=443,8443,10000": null'])];
  return `{
  "Version": "1.80.1-stub",
  "BackendState": "${o.backend ?? 'Running'}",
  "Self": {
    "ID": "nStub",
    "HostName": "cloudhost",
    "DNSName": "${DNS}.",
    "Capabilities": [],
    "CapMap": {
      ${caps.join(',\n      ')}
    }
  },
  "Health": [],
  "MagicDNSSuffix": "tail-stub.invalid",
  "CurrentTailnet": {
    "Name": "stub",
    "MagicDNSSuffix": "tail-stub.invalid",
    "MagicDNSEnabled": ${o.magic === false ? 'false' : 'true'}
  },
  "CertDomains": ${o.certs === false ? 'null' : `["${DNS}"]`}
}
`;
}

const scratch: string[] = [];
/** Runs that never started: Windows could not start bash.exe (STATUS_DLL_INIT_FAILED on a saturated PC). */
const notStarted: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  if (notStarted.length > 0) console.warn(`[ops.remote-sign-in] ${notStarted.length} run(s) were started again because bash.exe did not start: ${notStarted.join('; ')}`);
});

interface Box {
  dir: string;
  home: string;
  pilot: string;
  state: string;
  bin: string;
  log: string;
}

function newBox(): Box {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-funnel-'));
  scratch.push(dir);
  const home = path.join(dir, 'home');
  const pilot = path.join(home, 'meta-lister-pilot');
  const state = path.join(dir, 'stub-state');
  const bin = path.join(dir, 'stub-bin');
  for (const d of [path.join(pilot, 'data', 'tls'), state, bin]) mkdirSync(d, { recursive: true });
  const stubs: Record<string, string> = {
    tailscale: TAILSCALE_STUB,
    curl: CURL_STUB,
    systemctl: SYSTEMCTL_STUB,
    'systemd-run': SYSTEMD_RUN_STUB,
    loginctl: LOGINCTL_STUB,
    sleep: SLEEP_STUB,
  };
  for (const [name, text] of Object.entries(stubs)) writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  const log = path.join(state, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(path.join(state, 'ts.version'), '1.80.1\n  tailscale commit: stub\n');
  writeFileSync(path.join(state, 'ts.help'), HELP);
  writeFileSync(path.join(state, 'ts.status'), statusJson());
  writeFileSync(path.join(state, 'ts.dns'), `${DNS}\n`);
  writeFileSync(path.join(state, 'handlers'), '');
  writeFileSync(path.join(state, 'local.code'), '200\n');
  writeFileSync(path.join(state, 'linger'), 'yes\n');
  writeFileSync(path.join(pilot, 'cloud.env'), `META_LISTER_INVENTORY_SYNC=1\nMETA_LISTER_REMOTE_SIGN_IN_ORIGIN=${ORIGIN}\n`);
  writeFileSync(path.join(pilot, 'data', 'tls', 'ca.crt'), 'stub pilot CA\n');
  writeFileSync(path.join(pilot, 'secrets.env'), Object.entries(SECRETS).map(([k, v]) => `${k}=${v}\n`).join(''));
  return { dir, home, pilot, state, bin, log };
}

const setState = (b: Box, name: string, text: string) => writeFileSync(path.join(b.state, name), text);
const handlers = (b: Box) => readFileSync(path.join(b.state, 'handlers'), 'utf8');
const stateFile = (b: Box) => path.join(b.pilot, 'remote-sign-in.state');
const timerArmed = (b: Box) => existsSync(path.join(b.state, 'timer'));
const history = (b: Box) => (existsSync(path.join(b.pilot, 'upgrade-history.log')) ? readFileSync(path.join(b.pilot, 'upgrade-history.log'), 'utf8') : '');

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[];
}

const allCalls: string[] = [];
const allOutput: string[] = [];

/** Windows STATUS_DLL_INIT_FAILED: bash.exe itself could not start, so nothing of the run happened. */
const DLL_INIT_FAILED = 0xc0000142;

/**
 * Runs `<tail>` in Git Bash with HOME, the stub state and PATH set. A run is started again (at most twice) only when
 * Windows could not start bash.exe at all: then the status is that NTSTATUS, which a bash script cannot return, and no
 * stub was called. Any other result, including a timeout, is the run's result.
 */
function spawnIn(b: Box, tail: string, env: Record<string, string>, sweep: boolean, limit = SPAWN_LIMIT): Run {
  const vars = { STUB_STATE: posix(b.state), STUB_LOG: posix(b.log), ...env };
  const cmd = [
    `export HOME="$(cd ${quote(posix(b.home))} && pwd -P)"`,
    ...Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}`),
    `export PATH="$(cd ${quote(posix(b.bin))} && pwd -P):/usr/bin:/bin"`,
    tail,
  ].join('; ');
  for (let attempt = 1; ; attempt++) {
    const before = readFileSync(b.log, 'utf8').length;
    const r = spawnSync(bashPath(), ['-c', cmd], { cwd: root, encoding: 'utf8', timeout: limit });
    const calls = readFileSync(b.log, 'utf8').slice(before).split('\n').filter((l) => l !== '');
    if (r.status === DLL_INIT_FAILED && calls.length === 0 && attempt < 3) {
      notStarted.push(tail.slice(0, 80));
      continue;
    }
    // A mutated copy may call what the real script never does: only the real script feeds the sweep below.
    if (sweep) allCalls.push(...calls);
    allOutput.push(r.stdout ?? '', r.stderr ?? '');
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', calls };
  }
}

const defaultScript = path.join(root, 'ops', 'pilot-linux', 'remote-sign-in.sh');
function run(b: Box, args: string[], env: Record<string, string> = {}, script = defaultScript): Run {
  return spawnIn(b, `bash ${quote(posix(script))} ${args.map(quote).join(' ')}`, env, script === defaultScript);
}

/** The command the auto-off timer runs, from the arguments `on` gave systemd-run: [bash, -c, text, $0, $1]. */
function timerCommand(b: Box): string[] {
  const argv = readFileSync(path.join(b.state, 'timer'), 'utf8').split('\n').filter((l) => l !== '');
  const at = argv.indexOf('-c');
  expect(at, argv.join(' ')).toBeGreaterThan(0);
  return argv.slice(at - 1);
}
/** Runs the timer's command the way systemd would, with the script path it was given (or another one). */
function runTimer(b: Box, env: Record<string, string> = {}, scriptPath?: string): Run {
  const [bash, c, text, name, script] = timerCommand(b);
  const words = [bash!, c!, text!, name!, scriptPath ?? script!];
  return spawnIn(b, words.map(quote).join(' '), env, true, 3 * SPAWN_LIMIT);
}

const out = (r: Run) => r.stdout + r.stderr;
/** Calls that change something: funnel on/off, the timer, anything stopping a unit. */
const changing = (r: Run) => r.calls.filter((c) => c.startsWith('tailscale funnel --') && c !== 'tailscale funnel --help').concat(r.calls.filter((c) => c.startsWith('systemd-run') || c.includes(' stop ')));
const funnelCalls = (r: Run) => r.calls.filter((c) => c.startsWith('tailscale funnel --') && c !== 'tailscale funnel --help');
const publicPaths = (r: Run) =>
  r.calls
    .filter((c) => c.startsWith('curl ') && c.includes(ORIGIN))
    .map((c) => c.split(' ').find((a) => a.startsWith(ORIGIN))!.slice(ORIGIN.length));

/** A copy of the script folder layout, with one line of remote-sign-in.sh replaced. */
function mutatedScript(from: string, to: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-funnel-mut-'));
  scratch.push(dir);
  mkdirSync(path.join(dir, 'ops', 'pilot-linux'), { recursive: true });
  mkdirSync(path.join(dir, 'ops', 'lib'), { recursive: true });
  copyFileSync(path.join(root, 'ops', 'lib', 'common.sh'), path.join(dir, 'ops', 'lib', 'common.sh'));
  // cloud-lib.sh sources backup-drive.sh (#451): copy every library the script loads, as the real src-<sha7> has them.
  for (const lib of ['cloud-lib.sh', 'backup-drive.sh']) {
    copyFileSync(path.join(root, 'ops', 'pilot-linux', lib), path.join(dir, 'ops', 'pilot-linux', lib));
  }
  const text = readFileSync(path.join(root, 'ops', 'pilot-linux', 'remote-sign-in.sh'), 'utf8');
  expect(text, `mutation source line: ${from}`).toContain(from);
  const file = path.join(dir, 'ops', 'pilot-linux', 'remote-sign-in.sh');
  writeFileSync(file, text.replace(from, to));
  return file;
}

function expectRefusedUnchanged(b: Box, r: Run, message: RegExp, handlersBefore = ''): void {
  expect(r.status, out(r)).toBe(2);
  expect(r.stderr).toMatch(/REFUSED/);
  expect(out(r)).toMatch(message);
  expect(changing(r), out(r)).toEqual([]);
  expect(handlers(b)).toBe(handlersBefore);
  expect(existsSync(stateFile(b))).toBe(false);
  expect(timerArmed(b)).toBe(false);
}

describe('remote-sign-in.sh usage (STUB)', () => {
  it.each([[], ['start'], ['on', '--minutes'], ['on', '--minutes', '0'], ['on', '--minutes', '181'], ['on', '--minutes', '1h'], ['on', '--other'], ['off', 'now'], ['status', 'x']])(
    'refuses %j, changing nothing',
    (...args: string[]) => {
      const b = newBox();
      const r = run(b, args);
      expect(r.status, `${args.join(' ')}: ${out(r)}`).toBe(2);
      expect(r.calls.filter((c) => c.startsWith('tailscale') || c.startsWith('systemd-run'))).toEqual([]);
    },
    runs(1),
  );

  it(
    '--help prints the three commands',
    () => {
      const help = run(newBox(), ['--help']);
      expect(help.status).toBe(0);
      expect(help.stdout).toMatch(/status/);
      expect(help.stdout).toMatch(/on \[--minutes N\]/);
      expect(help.stdout).toMatch(/off/);
    },
    runs(1),
  );
});

describe('remote-sign-in.sh on: every refusal changes nothing (STUB)', () => {
  it(
    'refuses when tailscale is not installed',
    () => {
      const b = newBox();
      rmSync(path.join(b.bin, 'tailscale'));
      expectRefusedUnchanged(b, run(b, ['on']), /tailscale is not installed/);
    },
    runs(1),
  );

  it.each(['1.38.2', '1.36.0', '0.99.9', 'unknown'])(
    'refuses tailscale %s (older than 1.38.3 or unreadable)',
    (v) => {
      const b = newBox();
      setState(b, 'ts.version', `${v}\n  tailscale commit: stub\n`);
      expectRefusedUnchanged(b, run(b, ['on']), /1\.38\.3/);
    },
    runs(1),
  );

  it(
    'accepts exactly tailscale 1.38.3',
    () => {
      const b = newBox();
      setState(b, 'ts.version', '1.38.3\n');
      const r = run(b, ['on']);
      expect(r.status, out(r)).toBe(0);
    },
    runs(1),
  );

  it.each(['--bg', '--https', '--set-path'])(
    'refuses when tailscale funnel --help does not list %s',
    (flag) => {
      const b = newBox();
      setState(b, 'ts.help', HELP.split('\n').filter((l) => !l.trimStart().startsWith(flag)).join('\n'));
      expectRefusedUnchanged(b, run(b, ['on']), new RegExp(`${flag}`));
    },
    runs(1),
  );

  it.each<[string, StatusOpts, RegExp]>([
    ['the node is not running', { backend: 'NeedsLogin' }, /not running/],
    ['MagicDNS is off', { magic: false }, /MagicDNS/],
    ['HTTPS certificates are off', { certs: false }, /HTTPS certificates/],
    ['the funnel attribute is missing', { funnel: false }, /funnel/],
  ])(
    'refuses when %s',
    (_name, opts, message) => {
      const b = newBox();
      setState(b, 'ts.status', statusJson(opts));
      expectRefusedUnchanged(b, run(b, ['on']), message);
    },
    runs(1),
  );

  it.each(['', `META_LISTER_REMOTE_SIGN_IN_ORIGIN=http://${DNS}`, `META_LISTER_REMOTE_SIGN_IN_ORIGIN=${ORIGIN}/remote-sign-in/`, 'META_LISTER_REMOTE_SIGN_IN_ORIGIN=https://other.tail-stub.invalid', `# META_LISTER_REMOTE_SIGN_IN_ORIGIN=${ORIGIN}`])(
    'refuses unless cloud.env has exactly this node https origin: %j',
    (line) => {
      const b = newBox();
      writeFileSync(path.join(b.pilot, 'cloud.env'), `META_LISTER_INVENTORY_SYNC=1\n${line}\n`);
      expectRefusedUnchanged(b, run(b, ['on']), /META_LISTER_REMOTE_SIGN_IN_ORIGIN/);
    },
    runs(1),
  );

  it(
    'refuses when cloud.env is missing',
    () => {
      const b = newBox();
      rmSync(path.join(b.pilot, 'cloud.env'));
      expectRefusedUnchanged(b, run(b, ['on']), /META_LISTER_REMOTE_SIGN_IN_ORIGIN/);
    },
    runs(1),
  );

  it.each(['404', '000', '502'])(
    'refuses unless the running cloud answers https://127.0.0.1:8443/remote-sign-in/ with the link page (HTTP %s)',
    (code) => {
      const b = newBox();
      setState(b, 'local.code', `${code}\n`);
      expectRefusedUnchanged(b, run(b, ['on']), /127\.0\.0\.1:8443\/remote-sign-in\//);
    },
    runs(1),
  );

  it(
    'refuses when the pilot CA is missing',
    () => {
      const b = newBox();
      rmSync(path.join(b.pilot, 'data', 'tls', 'ca.crt'));
      expectRefusedUnchanged(b, run(b, ['on']), /ca\.crt/);
    },
    runs(1),
  );

  it.each([`${DNS}:443\t/\thttp://127.0.0.1:3000\tfalse\n`, `${DNS}:8443\t/grafana/\thttp://127.0.0.1:3001\ttrue\n`, OUR_LINE])(
    'refuses a foreign serve or funnel config, prints it and never touches it: %j',
    (lines) => {
      const b = newBox();
      setState(b, 'handlers', lines);
      const r = run(b, ['on']);
      expectRefusedUnchanged(b, r, /not made by this script/, lines);
      expect(out(r)).toContain(lines.split('\t')[2]!);
    },
    runs(1),
  );

  it(
    'refuses when the serve config cannot be read (it never assumes an empty one)',
    () => {
      const b = newBox();
      expectRefusedUnchanged(b, run(b, ['on'], { STUB_TS_DOWN: '1' }), /cannot read/);
    },
    runs(1),
  );

  it(
    'refuses when its state file already exists, and leaves it as it is',
    () => {
      const b = newBox();
      writeFileSync(stateFile(b), 'host=x\n');
      const r = run(b, ['on']);
      expect(r.status).toBe(2);
      expect(out(r)).toMatch(/already/);
      expect(changing(r)).toEqual([]);
      expect(readFileSync(stateFile(b), 'utf8')).toBe('host=x\n');
    },
    runs(1),
  );

  it(
    'refuses without lingering',
    () => {
      const b = newBox();
      setState(b, 'linger', 'no\n');
      expectRefusedUnchanged(b, run(b, ['on']), /loginctl enable-linger/);
    },
    runs(1),
  );

  it(
    'refuses without a systemd user manager',
    () => {
      const b = newBox();
      expectRefusedUnchanged(b, run(b, ['on'], { STUB_NO_USER_MANAGER: '1' }), /systemd user manager/);
    },
    runs(1),
  );

  it(
    'refuses while an earlier auto-off is still running (it retries until the Funnel is off)',
    () => {
      const b = newBox();
      setState(b, 'service', 'running\n');
      expectRefusedUnchanged(b, run(b, ['on']), /still running/);
    },
    runs(1),
  );
});

describe('remote-sign-in.sh on, status, off: happy path (STUB)', () => {
  it(
    'exposes only /remote-sign-in/ on 443, records it, arms the auto-off first and self-tests through the public origin',
    () => {
      const b = newBox();
      const r = run(b, ['on']);
      expect(r.status, out(r)).toBe(0);
      expect(funnelCalls(r)).toEqual([ON_CALL]);
      expect(handlers(b)).toBe(OUR_LINE);

      const state = readFileSync(stateFile(b), 'utf8');
      expect(state).toContain(`host=${DNS}`);
      expect(state).toContain('path=/remote-sign-in/');
      expect(state).toContain(`target=${TARGET}`);
      expect(state).toContain('minutes=60');
      expect(state).toMatch(/off_by=\d{4}-\d\d-\d\dT/);

      const timer = r.calls.filter((c) => c.startsWith('systemd-run'));
      expect(timer).toHaveLength(1);
      expect(timer[0]).toContain('--user');
      expect(timer[0]).toContain(`--unit=${UNIT}`);
      expect(timer[0]).toContain('--on-active=60min');
      expect(timer[0]).toContain('remote-sign-in.sh');
      expect(timerArmed(b)).toBe(true);
      // The auto-off is armed (and checked) before the Funnel is turned on, so no kill can leave it on without one.
      const armedAt = r.calls.findIndex((c) => c.startsWith('systemd-run'));
      const checkedAt = r.calls.indexOf(`systemctl --user is-active ${UNIT}.timer`, armedAt);
      const onAt = r.calls.indexOf(ON_CALL);
      expect(armedAt).toBeGreaterThan(-1);
      expect(checkedAt).toBeGreaterThan(armedAt);
      expect(onAt).toBeGreaterThan(checkedAt);
      const firstPublic = r.calls.findIndex((c) => c.startsWith('curl ') && c.includes(ORIGIN));
      expect(firstPublic).toBeGreaterThan(onAt);

      expect(publicPaths(r)).toEqual(['/remote-sign-in/', ...FORBIDDEN]);
      for (const c of r.calls.filter((x) => x.startsWith('curl ') && x.includes(ORIGIN))) expect(c).toContain('--path-as-is');
      expect(r.stdout).toMatch(/self-test passed/);
      expect(r.stdout).toContain(`${ORIGIN}/remote-sign-in/`);
      expect(history(b)).toMatch(/remote-sign-in on host=/);
      expect(history(b)).toMatch(/remote-sign-in self-test-passed/);

      const s = run(b, ['status']);
      expect(s.status).toBe(0);
      expect(s.stdout).toMatch(/REMOTE SIGN-IN FUNNEL: ON/);
      expect(s.stdout).not.toMatch(/PASSED/);
      expect(s.stdout).toContain(`META_LISTER_REMOTE_SIGN_IN_ORIGIN=${ORIGIN}`);
      expect(s.stdout).toMatch(/answers the link page/);
      expect(changing(s)).toEqual([]);

      const off = run(b, ['off']);
      expect(off.status, out(off)).toBe(0);
      expect(funnelCalls(off)).toEqual([OFF_CALL]);
      // A manual off also stops an auto-off that may be retrying, so it cannot turn off a later window.
      expect(off.calls).toContain(`systemctl --user stop ${UNIT}.timer ${UNIT}.service`);
      expect(handlers(b)).toBe('');
      expect(existsSync(stateFile(b))).toBe(false);
      expect(timerArmed(b)).toBe(false);
      expect(off.stdout).toMatch(/REMOTE SIGN-IN FUNNEL: OFF/);

      const again = run(b, ['off']);
      expect(again.status, out(again)).toBe(0);
      expect(funnelCalls(again)).toEqual([]);
      expect(again.stdout).toMatch(/REMOTE SIGN-IN FUNNEL: OFF/);
    },
    runs(4),
  );

  it.each([15, 180])(
    '--minutes %i sets the auto-off (default 60, at most 180)',
    (n) => {
      const b = newBox();
      const r = run(b, ['on', '--minutes', String(n)]);
      expect(r.status, out(r)).toBe(0);
      expect(r.calls.find((c) => c.startsWith('systemd-run'))).toContain(`--on-active=${n}min`);
      expect(readFileSync(stateFile(b), 'utf8')).toContain(`minutes=${n}`);
    },
    runs(1),
  );

  it(
    'status with nothing on changes nothing and says OFF',
    () => {
      const b = newBox();
      writeFileSync(path.join(b.pilot, 'cloud.env'), 'META_LISTER_INVENTORY_SYNC=1\n');
      setState(b, 'local.code', '404\n');
      const s = run(b, ['status']);
      expect(s.status, out(s)).toBe(0);
      expect(s.stdout).toMatch(/REMOTE SIGN-IN FUNNEL: OFF/);
      expect(s.stdout).toMatch(/META_LISTER_REMOTE_SIGN_IN_ORIGIN is not set/);
      expect(s.stdout).toMatch(/does not answer/);
      expect(changing(s)).toEqual([]);
      rmSync(path.join(b.bin, 'tailscale'));
      const n = run(b, ['status']);
      expect(n.status).toBe(0);
      expect(n.stdout).toMatch(/tailscale is not installed/);
    },
    runs(2),
  );

  it(
    'status says when the auto-off time has passed and the Funnel is still on',
    () => {
      const b = newBox();
      setState(b, 'handlers', OUR_LINE);
      writeFileSync(stateFile(b), `created=2000-01-01T00:00:00Z\nhost=${DNS}\nport=443\npath=/remote-sign-in/\ntarget=${TARGET}\nminutes=60\noff_by=2000-01-01T01:00:00Z\ntimer=${UNIT}.timer\n`);
      const s = run(b, ['status']);
      expect(s.status, out(s)).toBe(0);
      expect(s.stdout).toMatch(/REMOTE SIGN-IN FUNNEL: ON/);
      expect(s.stdout).toMatch(/2000-01-01T01:00:00Z has PASSED/);
      expect(s.stdout).toMatch(/bash remote-sign-in\.sh off/);
      expect(changing(s)).toEqual([]);
    },
    runs(1),
  );

  it(
    'an empty config printed as null counts as empty (status, on, off)',
    () => {
      const b = newBox();
      const env = { STUB_EMPTY_NULL: '1' };
      const s = run(b, ['status'], env);
      expect(s.status, out(s)).toBe(0);
      expect(s.stdout).toMatch(/REMOTE SIGN-IN FUNNEL: OFF\n/);
      expect(out(s)).not.toMatch(/not made by this script/);
      const r = run(b, ['on'], env);
      expect(r.status, out(r)).toBe(0);
      const off = run(b, ['off'], env);
      expect(off.status, out(off)).toBe(0);
      expect(handlers(b)).toBe('');
      expect(out(off)).not.toMatch(/not made by this script/);
    },
    runs(3),
  );

  it(
    'off leaves a foreign config alone: only the handler this script made is removed',
    () => {
      const b = newBox();
      expect(run(b, ['on']).status).toBe(0);
      const foreign = `${DNS}:8443\t/grafana/\thttp://127.0.0.1:3001\tfalse\n`;
      writeFileSync(path.join(b.state, 'handlers'), handlers(b) + foreign);
      const off = run(b, ['off']);
      expect(off.status, out(off)).toBe(0);
      expect(handlers(b)).toBe(foreign);
      expect(existsSync(stateFile(b))).toBe(false);
    },
    runs(2),
  );

  it.each([`${DNS}:8443\t/grafana/\thttp://127.0.0.1:3001\tfalse\n`, `${DNS}:443\t/remote-sign-in/\thttp://127.0.0.1:9999/\ttrue\n`])(
    'off without a state file makes no tailscale change to a foreign config: %j',
    (lines) => {
      const c = newBox();
      setState(c, 'handlers', lines);
      const r = run(c, ['off']);
      expect(r.status, out(r)).toBe(0);
      expect(funnelCalls(r)).toEqual([]);
      expect(handlers(c)).toBe(lines);
      expect(out(r)).toMatch(/not made by this script/);
    },
    runs(1),
  );

  it(
    'off without a state file removes a config that is exactly this one handler (the same as the manual step 2)',
    () => {
      const b = newBox();
      setState(b, 'handlers', OUR_LINE);
      const r = run(b, ['off']);
      expect(r.status, out(r)).toBe(0);
      expect(funnelCalls(r)).toEqual([OFF_CALL]);
      expect(handlers(b)).toBe('');
      expect(r.stdout).toMatch(/removed the Funnel handler \/remote-sign-in\//);
    },
    runs(1),
  );
});

describe('remote-sign-in.sh: the auto-off timer (STUB)', () => {
  it(
    'turns the Funnel off and retries every minute while off fails, recording each failure',
    () => {
      const b = newBox();
      expect(run(b, ['on']).status).toBe(0);
      const [, , text] = timerCommand(b);
      expect(text).toContain('off --timer');
      // tailscaled is restarting: the next two config reads fail, then it answers again.
      setState(b, 'down.count', '2\n');
      const t = runTimer(b);
      expect(t.status, out(t)).toBe(0);
      expect(t.calls.filter((c) => c === 'sleep 60')).toHaveLength(2);
      expect(funnelCalls(t)).toEqual([OFF_CALL]);
      expect(handlers(b)).toBe('');
      expect(existsSync(stateFile(b))).toBe(false);
      // Run from the timer, off stops only the timer: the service it runs in ends by itself.
      expect(t.calls).toContain(`systemctl --user stop ${UNIT}.timer`);
      expect(t.calls).not.toContain(`systemctl --user stop ${UNIT}.timer ${UNIT}.service`);
      expect(history(b).match(/remote-sign-in off-by-timer-failed /g)).toHaveLength(2);
      expect(history(b)).toMatch(/remote-sign-in off-by-timer host=/);
    },
    runs(1) + 3 * SPAWN_LIMIT,
  );

  it(
    'runs the one off command itself when the script file is gone',
    () => {
      const b = newBox();
      expect(run(b, ['on']).status).toBe(0);
      const t = runTimer(b, {}, posix(path.join(b.dir, 'removed', 'remote-sign-in.sh')));
      expect(t.status, out(t)).toBe(0);
      expect(t.calls).toEqual([OFF_CALL]);
      expect(handlers(b)).toBe('');
    },
    runs(1) + 3 * SPAWN_LIMIT,
  );
});

describe('remote-sign-in.sh on: a failure after the change always ends with the Funnel off (STUB)', () => {
  const expectOffAgain = (b: Box, r: Run) => {
    expect(r.status, out(r)).toBe(1);
    expect(handlers(b)).toBe('');
    expect(existsSync(stateFile(b))).toBe(false);
    expect(timerArmed(b)).toBe(false);
    expect(r.stderr).toMatch(/Funnel is off again/);
    expect(history(b)).toMatch(/remote-sign-in on-failed .*off=confirmed/);
  };

  it.each(FORBIDDEN)(
    'a staff path answering through the public origin fails the self-test (each path is checked: mutation): %s',
    (p) => {
      const b = newBox();
      const r = run(b, ['on'], { STUB_PUBLIC_OPEN: p });
      expectOffAgain(b, r);
      expect(r.stderr).toContain(`${p} answered HTTP 200`);
      expect(r.calls).toContain(OFF_CALL);
    },
    runs(1),
  );

  it(
    'a staff path that gives no HTTP answer (a curl timeout) fails the self-test: it is not taken as not served',
    () => {
      const b = newBox();
      const r = run(b, ['on'], { STUB_PUBLIC_HANG: '/v1/admin/accounts' });
      expectOffAgain(b, r);
      expect(r.stderr).toContain('/v1/admin/accounts gave no HTTP answer (curl exit 28');
    },
    runs(1),
  );

  it(
    'staff paths that are not served at all (connection refused) pass the self-test',
    () => {
      const b = newBox();
      const r = run(b, ['on'], { STUB_PUBLIC_REFUSED: FORBIDDEN.join(' ') });
      expect(r.status, out(r)).toBe(0);
      expect(r.stdout).toMatch(/self-test passed/);
    },
    runs(1),
  );

  it(
    'the link page not answering through the public origin fails the self-test',
    () => {
      const b = newBox();
      const r = run(b, ['on'], { STUB_PUBLIC_PAGE_CODE: '502' });
      expectOffAgain(b, r);
      expect(r.stderr).toMatch(/\/remote-sign-in\/ answered HTTP 502/);
    },
    runs(1),
  );

  it(
    'a failed funnel command ends with nothing on',
    () => {
      const b = newBox();
      expectOffAgain(b, run(b, ['on'], { STUB_FUNNEL_FAIL: '1' }));
    },
    runs(1),
  );

  it(
    'a timer that cannot be armed stops before the Funnel is turned on',
    () => {
      const b = newBox();
      const r = run(b, ['on'], { STUB_SYSTEMD_RUN_FAIL: '1' });
      expect(r.status, out(r)).toBe(1);
      expect(r.calls).not.toContain(ON_CALL);
      expect(r.calls.filter((x) => x.startsWith('curl ') && x.includes(ORIGIN))).toEqual([]);
      expect(handlers(b)).toBe('');
      expect(existsSync(stateFile(b))).toBe(false);
      expect(timerArmed(b)).toBe(false);
      expect(r.stderr).toMatch(/before the Funnel was turned on/);
    },
    runs(1),
  );

  it(
    'when the Funnel cannot be confirmed off after a failure, the state file and the auto-off timer stay; a later off ends it',
    () => {
      const b = newBox();
      const r = run(b, ['on'], { STUB_PUBLIC_OPEN: '/healthz', STUB_OFF_FAIL: '1' });
      expect(r.status, out(r)).toBe(1);
      expect(r.stderr).toMatch(/could NOT be confirmed off/);
      expect(r.stderr).toMatch(/auto-off timer stays armed/);
      expect(handlers(b)).toBe(OUR_LINE);
      expect(existsSync(stateFile(b))).toBe(true);
      expect(timerArmed(b)).toBe(true);
      expect(history(b)).toMatch(/remote-sign-in on-failed .*off=NOT-CONFIRMED/);

      const off = run(b, ['off']);
      expect(off.status, out(off)).toBe(0);
      expect(handlers(b)).toBe('');
      expect(existsSync(stateFile(b))).toBe(false);
      expect(timerArmed(b)).toBe(false);
    },
    runs(2),
  );

  it.each([
    ['MOUNT=/remote-sign-in/', 'MOUNT=/'],
    ['TARGET=https+insecure://127.0.0.1:8443/remote-sign-in/', 'TARGET=https+insecure://127.0.0.1:8443/'],
  ])(
    'a script that would expose another path or target is caught and turned off (mutation %s)',
    (from, to) => {
      const b = newBox();
      const r = run(b, ['on'], {}, mutatedScript(from, to));
      expect(r.status, `${to}: ${out(r)}`).toBe(1);
      expect(handlers(b)).toBe('');
      expect(existsSync(stateFile(b))).toBe(false);
      expect(r.stderr).toMatch(/not exactly/);
    },
    runs(1),
  );
});

describe('remote-sign-in.sh: what it may call and print (STUB)', () => {
  it('the script source calls tailscale only through the allowed forms and never resets', () => {
    const text = readFileSync(path.join(root, 'ops', 'pilot-linux', 'remote-sign-in.sh'), 'utf8');
    expect(text.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(text).toContain('\nset -euo pipefail\n');
    expect(text).toContain('source "$DIR/cloud-lib.sh"');
    const code = text.split('\n').filter((l) => !l.trimStart().startsWith('#'));
    expect(code.join('\n')).not.toMatch(/funnel reset|serve reset|--yes|serve --|set-config|\bclear\b/);
    expect(code.join('\n')).not.toMatch(/secrets\.env/);
  });

  it(
    'across every run here: only allowed tailscale calls, only local or node-origin URLs, nothing secret printed',
    () => {
      const b = newBox();
      expect(run(b, ['on']).status).toBe(0);
      expect(run(b, ['status']).status).toBe(0);
      expect(run(b, ['off']).status).toBe(0);
      for (const c of allCalls.filter((x) => x.startsWith('tailscale'))) expect(ALLOWED_TAILSCALE.has(c), c).toBe(true);
      for (const c of allCalls.filter((x) => x.startsWith('curl '))) {
        const url = c.split(' ').find((a) => /^https?:\/\//.test(a))!;
        expect(url.startsWith('https://127.0.0.1:8443/') || url.startsWith(`${ORIGIN}/`), c).toBe(true);
      }
      const text = allOutput.join('\n');
      for (const v of Object.values(SECRETS)) expect(text).not.toContain(v);
      expect(allCalls.join('\n')).not.toContain(SECRETS.PILOT_ADMIN_PASSWORD);
    },
    runs(3),
  );
});
