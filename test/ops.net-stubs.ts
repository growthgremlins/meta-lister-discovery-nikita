import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Shared stubs for the ops/net STUB tests (task net-1): test/ops.net-enroll.test.ts, ops.net-serve.test.ts,
 * ops.net-exposure.test.ts and ops.net-cloud-url.test.ts. Not a test file itself.
 *
 * The scripts run in Git Bash with PATH limited to the stub folder plus /usr/bin and /bin, so the real tailscale of
 * this PC (C:\Program Files\Tailscale) is never found. Nothing touches Tailscale, cloudhost, the G10 or its VM.
 * - tailscale keeps the device (backend state, name, tags, exit-node and route settings) in small state files and the
 *   serve config as handler lines (name:port, path, target, funnel); it prints `status --json --peers=false`,
 *   `debug prefs` and `serve|funnel status --json` from them. A file `serve.json` in the state folder replaces the
 *   rendered serve config (for configs the CLI stub cannot make: TCP forwarding, services, foreground sessions).
 *   `up` reads the auth key from the file named by --auth-key=file:..., keeps it in a shell variable only and records
 *   just whether it looked right. It never writes the key anywhere.
 * - systemctl, curl, id and runuser keep or print a small state.
 * Every call goes to a log, one line per call. Every result is STUB, not a host run.
 */

export const root = process.cwd();
export const posix = (p: string) => p.split(path.sep).join('/');
export const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Git Bash on Windows (never the WSL bash.exe stub), plain bash elsewhere. META_LISTER_BASH overrides both. */
export function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

/** One spawn may take this long before it is stopped (a loaded Windows PC is slow to start Git Bash). */
export const SPAWN_LIMIT = 240_000;
/** The time limit of a test that makes n spawns. */
export const runs = (n: number) => n * SPAWN_LIMIT + 60_000;

export const DNS_SUFFIX = 'tail-stub.invalid';
export const CLOUDHOST = `cloudhost.${DNS_SUFFIX}`;
export const CLOUD_TARGET = 'https+insecure://127.0.0.1:8443';
export const RSI_TARGET = 'https+insecure://127.0.0.1:8443/remote-sign-in/';
/** The remote sign-in Funnel on port 10000 (443 carries another app on the real cloudhost, so it never carries this). */
export const RSI_LINE = `${CLOUDHOST}:10000\t/remote-sign-in/\t${RSI_TARGET}\ttrue\n`;
/** The cloud's tailnet-only handler as cloudhost-serve.sh makes it. */
export const CLOUD_LINE = `${CLOUDHOST}:9444\t/\t${CLOUD_TARGET}\tfalse\n`;
/** Flags no ops/net script may ever pass to tailscale (owner decision D39). */
export const FORBIDDEN_FLAGS = /--(exit-node|advertise-exit-node|advertise-routes|accept-routes|auto-exit-node|exit-node-allow-lan-access|snat-subnet-routes)\b/;

const LOG_CALL = String.raw`{ printf '%s' "${'$'}{0##*/}"; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >>"$STUB_LOG"`;
const D = '$';

const TAILSCALE_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
H="$S/handlers"
LOG_CALL
: >>"$H"
get() { local v=""; if [ -f "$S/$1" ]; then IFS= read -r v <"$S/$1" || true; fi; printf '%s' "${D}{v:-$2}"; }
put() { printf '%s\n' "$2" >"$S/$1"; }
emit() { local l; while IFS= read -r l || [ -n "$l" ]; do printf '%s\n' "$l"; done <"$1"; }
down() { [ -n "$STUB_TS_DOWN" ]; }
status_json() {
  local name tags exit_status="" prim
  name="$(get name '')"
  tags="$(get tags '')"
  prim="$(get primary_routes null)"
  if [ -n "$(get exit_in_use '')" ]; then exit_status='
  "ExitNodeStatus": {
    "ID": "nExit",
    "Online": true,
    "TailscaleIPs": ["100.64.0.9/32"]
  },'; fi
  printf '{\n  "Version": "1.80.1-stub",\n  "BackendState": "%s",%s\n' "$(get backend NeedsLogin)" "$exit_status"
  printf '  "Self": {\n    "ID": "nSelf",\n    "HostName": "%s",\n    "DNSName": "%s",\n' "${D}{name%%.*}" "${D}{name:+$name.}"
  printf '    "OS": "linux",\n    "TailscaleIPs": ["100.64.0.5"],\n'
  if [ -n "$tags" ]; then printf '    "Tags": ["%s"],\n' "$tags"; fi
  printf '    "ExitNode": false,\n    "ExitNodeOption": %s,\n    "PrimaryRoutes": %s,\n' "$(get exit_option false)" "$prim"
  printf '    "CapMap": {\n      "https": null\n    }\n  },\n'
  printf '  "CurrentTailnet": {\n    "Name": "stub",\n    "MagicDNSSuffix": "SUFFIX",\n    "MagicDNSEnabled": %s\n  },\n' "$(get magic true)"
  printf '  "CertDomains": %s\n}\n' "$(get certs "[\"$name\"]")"
}
prefs_json() {
  printf '{\n  "ControlURL": "https://controlplane.tailscale.com",\n  "RouteAll": %s,\n' "$(get route_all false)"
  printf '  "ExitNodeID": "%s",\n  "ExitNodeIP": "%s",\n' "$(get exit_node_id '')" "$(get exit_node_ip '')"
  printf '  "InternalExitNodePrior": "",\n  "ExitNodeAllowLANAccess": false,\n  "CorpDNS": true,\n  "RunSSH": false,\n'
  printf '  "WantRunning": true,\n  "Hostname": "%s",\n  "AdvertiseTags": ["%s"],\n' "$(get name '')" "$(get tags '')"
  [ -z "$(get operator_user '')" ] || printf '  "OperatorUser": "%s",\n' "$(get operator_user '')"
  printf '  "AdvertiseRoutes": %s\n}\n' "$(get advertise_routes null)"
}
render() {
  if [ -f "$S/serve.json" ]; then emit "$S/serve.json"; return 0; fi
  if [ ! -s "$H" ]; then echo '{}'; return 0; fi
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
case "$1 $2" in
  'status --json')
    [ "$*" = 'status --json --peers=false' ] || { echo "stub tailscale: unexpected call: $*" >&2; exit 64; }
    if down; then echo 'failed to connect to local tailscaled' >&2; exit 1; fi
    status_json; exit 0 ;;
  'debug prefs') prefs_json; exit 0 ;;
  'serve status' | 'funnel status')
    [ "$3" = --json ] && [ $# -eq 3 ] || { echo "stub tailscale: unexpected call: $*" >&2; exit 64; }
    if down; then echo 'failed to connect to local tailscaled' >&2; exit 1; fi
    render; exit 0 ;;
  'serve --help') printf 'USAGE\n  tailscale serve <target>\nFLAGS\n  --bg, --bg=false\n  --https value\n  --set-path value\n' >&2; exit 0 ;;
  'funnel --help') printf 'USAGE\n  tailscale funnel <target>\nFLAGS\n  --bg, --bg=false\n  --https value\n  --set-path value\n' >&2; exit 0 ;;
esac
# set_path <serve|funnel> <port> <mount> <target>: one handler at that mount (replacing one there), like
# 'tailscale <serve|funnel> --bg --https=PORT --set-path=MOUNT TARGET'. funnel makes the whole name:port public, serve
# makes it tailnet only (Funnel is per name:port).
set_path() {
  local mode="$1" port="$2" mount="$3" target="$4" dns="${D}{STUB_DNS:-cloudhost.SUFFIX}" kept="" fl=false
  [ "$mode" = funnel ] && fl=true
  if [ "$mode" = funnel ] && [ "$mount" = "$STUB_FUNNEL_FAIL" ]; then echo 'stub tailscale: funnel failed' >&2; exit 1; fi
  if [ "$mode" = funnel ] && [ "$mount" = "$STUB_FUNNEL_WRONG_TARGET_FOR" ]; then target="$target-wrong"; fi
  while IFS=$'\t' read -r hp m t f; do
    [ "$hp" = "$dns:$port" ] && [ "$m" = "$mount" ] && continue
    [ "$hp" = "$dns:$port" ] && f="$fl"
    kept="$kept$hp"$'\t'"$m"$'\t'"$t"$'\t'"$f"$'\n'
  done <"$H"
  printf '%s' "$kept" >"$H"
  printf '%s\t%s\t%s\t%s\n' "$dns:$port" "$mount" "$target" "$fl" >>"$H"
  echo "Available: https://$dns:$port$mount"
}
case "$1" in
  status)
    [ $# -eq 1 ] || { echo "stub tailscale: unexpected call: $*" >&2; exit 64; }
    printf '100.64.0.5      %-24s tagged-devices linux   -\n' "$(get name '')"
    if [ -n "$STUB_STATUS_SAYS_KEY" ]; then printf '# Health check: auth key tskey-auth-kStubStatusEcho-1 was used\n'; fi
    exit 0 ;;
  up)
    shift
    key="" name="" tags=""
    for a in "$@"; do
      case "$a" in
        --auth-key=file:*) f="${D}{a#--auth-key=file:}"; IFS= read -r key <"$f" || true ;;
        --hostname=*) name="${D}{a#--hostname=}" ;;
        --advertise-tags=*) tags="${D}{a#--advertise-tags=}" ;;
        --reset) ;;
        *) echo "stub tailscale: unexpected up flag: $a" >&2; exit 64 ;;
      esac
    done
    case "$key" in tskey-auth-kStub*) echo 'authkey=ok' >>"$S/up.log" ;; *) echo 'authkey=bad' >>"$S/up.log"; echo 'invalid key' >&2; exit 1 ;; esac
    if [ -n "$STUB_UP_ECHOES_KEY" ]; then echo "backend error: key $key rejected, retrying"; fi
    if [ -n "$STUB_UP_FAIL" ]; then echo 'backend error: timed out' >&2; exit 1; fi
    put backend Running; put name "$name.SUFFIX"; put tags "$tags"
    if [ -n "$STUB_UP_SETS_EXIT" ]; then put exit_node_id nExitStub; fi
    exit 0 ;;
  down) put backend Stopped; exit 0 ;;
  funnel)
    if [ "$2" = --bg ] && [ $# -eq 5 ] && [[ $3 == --https=* && $4 == --set-path=* ]]; then set_path funnel "${D}{3#--https=}" "${D}{4#--set-path=}" "$5"; exit 0; fi ;;
  serve)
    shift
    if [ "$1" = --bg ] && [ $# -eq 4 ] && [[ $2 == --https=* && $3 == --set-path=* ]]; then set_path serve "${D}{2#--https=}" "${D}{3#--set-path=}" "$4"; exit 0; fi
    if [ "$1" = --bg ] && [ $# -eq 3 ]; then
      port="${D}{2#--https=}"; dns="${D}{STUB_DNS:-cloudhost.SUFFIX}"
      [ -n "$STUB_SERVE_FAIL" ] && { echo 'stub tailscale: serve failed' >&2; exit 1; }
      kept=""
      while IFS=$'\t' read -r hp m t fl; do
        if [ "$hp" = "$dns:$port" ]; then fl=false; fi
        kept="$kept$hp"$'\t'"$m"$'\t'"$t"$'\t'"$fl"$'\n'
      done <"$H"
      printf '%s' "$kept" >"$H"
      printf '%s\t/\t%s\t%s\n' "$dns:$port" "$3" "${D}{STUB_SERVE_TURNS_FUNNEL_ON:-false}" >>"$H"
      echo "Available within your tailnet: https://$dns:$port/"
      exit 0
    fi
    if [ $# -eq 2 ] && [ "$2" = off ]; then
      port="${D}{1#--https=}"; dns="${D}{STUB_DNS:-cloudhost.SUFFIX}"
      kept=""
      while IFS=$'\t' read -r hp m t fl; do
        if [ "$hp" != "$dns:$port" ] || [ -n "$STUB_OFF_DROPS_ALL" ]; then
          [ -n "$STUB_OFF_DROPS_ALL" ] || kept="$kept$hp"$'\t'"$m"$'\t'"$t"$'\t'"$fl"$'\n'
        fi
      done <"$H"
      printf '%s' "$kept" >"$H"
      exit 0
    fi ;;
esac
echo "stub tailscale: unexpected call: $*" >&2
exit 64
`
  .replace('LOG_CALL', LOG_CALL)
  .replace(/SUFFIX/g, DNS_SUFFIX);

const SYSTEMCTL_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
LOG_CALL
case "$*" in
  'enable --now tailscaled.service') : >"$S/tailscaled.enabled" ;;
  'is-enabled tailscaled.service') if [ -f "$S/tailscaled.enabled" ]; then echo enabled; else echo disabled; exit 1; fi ;;
  'is-active tailscaled.service') if [ -n "$STUB_TAILSCALED_DOWN" ]; then echo inactive; exit 3; fi; echo active ;;
  'is-active meta-lister-worker.service') if [ -n "$STUB_WORKER_DOWN" ]; then echo failed; exit 3; fi; echo active ;;
  'daemon-reload' | 'restart meta-lister-worker.service') ;;
  *) echo "stub systemctl: unexpected call: $*" >&2; exit 64 ;;
esac
`.replace('LOG_CALL', LOG_CALL);

/**
 * Answers an https URL whose start is listed in STUB_CURL_OK (space separated); anything else fails like a bad certificate.
 * STUB_CURL_CODES (space separated url-start=code, first match wins) answers a URL (http or https) with that HTTP status:
 * it prints the code (for -w '%{http_code}') and exits 0, as curl without -f does.
 */
const CURL_STUB = String.raw`#!/usr/bin/env bash
LOG_CALL
url=""
for a in "$@"; do case "$a" in https://* | http://*) url="$a" ;; esac; done
for entry in $STUB_CURL_CODES; do case "$url" in "${D}{entry%=*}"*) printf '%s' "${D}{entry##*=}"; exit 0 ;; esac; done
for ok in $STUB_CURL_OK; do case "$url" in "$ok"*) exit 0 ;; esac; done
echo "curl: (60) SSL certificate problem: unable to get local issuer certificate" >&2
exit 60
`.replace('LOG_CALL', LOG_CALL);

const ID_STUB = String.raw`#!/usr/bin/env bash
LOG_CALL
U="${D}{STUB_UID:-0}"; N="${D}{STUB_USER:-root}"
case "$1" in -u) echo "$U" ;; -un) echo "$N" ;; *) echo "uid=$U($N) gid=$U($N)" ;; esac
`.replace('LOG_CALL', LOG_CALL);

/** runuser -u USER -- command...: runs the command (as this user: the stub cannot switch users). */
const RUNUSER_STUB = String.raw`#!/usr/bin/env bash
LOG_CALL
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
exec "$@"
`.replace('LOG_CALL', LOG_CALL);

const scratch: string[] = [];
export function cleanUp(): void {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

export interface Box {
  dir: string;
  state: string;
  bin: string;
  log: string;
  tmp: string;
}

export function newBox(prefix: string): Box {
  const dir = mkdtempSync(path.join(tmpdir(), `meta-lister-${prefix}-`));
  scratch.push(dir);
  const state = path.join(dir, 'stub-state');
  const bin = path.join(dir, 'stub-bin');
  const tmp = path.join(dir, 'tmp');
  for (const d of [state, bin, tmp]) mkdirSync(d, { recursive: true });
  const stubs: Record<string, string> = { tailscale: TAILSCALE_STUB, systemctl: SYSTEMCTL_STUB, curl: CURL_STUB, id: ID_STUB, runuser: RUNUSER_STUB };
  for (const [name, text] of Object.entries(stubs)) writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  const log = path.join(state, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(path.join(state, 'handlers'), '');
  return { dir, state, bin, log, tmp };
}

export const setState = (b: Box, name: string, text: string) => writeFileSync(path.join(b.state, name), text);
export const readState = (b: Box, name: string) => (existsSync(path.join(b.state, name)) ? readFileSync(path.join(b.state, name), 'utf8') : '');

export interface Run {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[];
}

/** Windows STATUS_DLL_INIT_FAILED: bash.exe itself could not start, so nothing of the run happened. */
const DLL_INIT_FAILED = 0xc0000142;

/**
 * Runs a bash command line with the stub state, a temp folder inside the box and PATH limited to the stubs plus
 * /usr/bin and /bin. A run is started again (at most twice) only when Windows could not start bash.exe at all.
 */
export function spawnIn(b: Box, tail: string, env: Record<string, string> = {}, input?: string): Run {
  const vars = { STUB_STATE: posix(b.state), STUB_LOG: posix(b.log), TMPDIR: posix(b.tmp), TMP: posix(b.tmp), TEMP: posix(b.tmp), ...env };
  const cmd = [
    ...Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}`),
    `export PATH="$(cd ${quote(posix(b.bin))} && pwd -P):/usr/bin:/bin"`,
    tail,
  ].join('; ');
  for (let attempt = 1; ; attempt++) {
    const before = readFileSync(b.log, 'utf8').length;
    const r = spawnSync(bashPath(), ['-c', cmd], { cwd: root, encoding: 'utf8', timeout: SPAWN_LIMIT, input: input ?? '' });
    const calls = readFileSync(b.log, 'utf8').slice(before).split('\n').filter((l) => l !== '');
    if (r.status === DLL_INIT_FAILED && calls.length === 0 && attempt < 3) continue;
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', calls };
  }
}

/** `bash ops/net/<script> <args>` in the box. */
export function run(b: Box, script: string, args: string[], env: Record<string, string> = {}, input?: string): Run {
  return spawnIn(b, `bash ${quote(posix(path.join(root, 'ops', 'net', script)))} ${args.map(quote).join(' ')}`, env, input);
}

/**
 * Several runs of one script in a single bash (each Git Bash start is slow here). Each case may first write state
 * files (name -> content) and then runs the script with its arguments. The output of case i sits between
 * `@@case i rc=<status>` markers; the calls of case i follow a `stub-case i` line in the log.
 */
export interface Case {
  args: string[];
  state?: Record<string, string | null>;
  env?: Record<string, string>;
}
export interface CaseResult {
  status: number;
  out: string;
  calls: string[];
}
let caseFiles = 0;
export function runCases(b: Box, script: string, cases: Case[], env: Record<string, string> = {}): CaseResult[] {
  const file = posix(path.join(root, 'ops', 'net', script));
  const lines: string[] = [];
  cases.forEach((c, i) => {
    lines.push(`printf 'stub-case ${i}\\n' >>"$STUB_LOG"`);
    for (const [name, content] of Object.entries(c.state ?? {})) {
      const target = `"$STUB_STATE"/${quote(name)}`;
      lines.push(content === null ? `rm -f ${target}` : `printf '%s' ${quote(content)} >${target}`);
    }
    const envs = Object.entries(c.env ?? {}).map(([k, v]) => `${k}=${quote(v)}`).join(' ');
    lines.push(`rc=0; ${envs} bash ${quote(file)} ${c.args.map(quote).join(' ')} 2>&1 || rc=$?; printf '\\n@@case ${i} rc=%s\\n' "$rc"`);
  });
  // In a file: the whole list can be longer than one Windows command line.
  const caseFile = path.join(b.dir, `cases-${++caseFiles}.sh`);
  writeFileSync(caseFile, `${lines.join('\n')}\n`);
  const r = spawnIn(b, `. ${quote(posix(caseFile))}`, env);
  const results: CaseResult[] = [];
  let rest = r.stdout;
  const logLines = r.calls;
  for (let i = 0; i < cases.length; i++) {
    const marker = new RegExp(`\\n@@case ${i} rc=(\\d+)\\n`);
    const m = marker.exec(rest);
    if (!m) throw new Error(`case ${i} did not finish (status ${r.status}): ${r.stdout.slice(-2000)}\n${r.stderr.slice(-2000)}`);
    const start = logLines.indexOf(`stub-case ${i}`);
    const end = logLines.indexOf(`stub-case ${i + 1}`);
    results.push({ status: Number(m[1]), out: rest.slice(0, m.index), calls: logLines.slice(start + 1, end === -1 ? undefined : end) });
    rest = rest.slice(m.index + m[0].length);
  }
  return results;
}

/** Every file under dir (recursively), except the ones listed. */
export function filesUnder(dir: string, except: string[] = []): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full, except));
    else if (!except.includes(full)) out.push(full);
  }
  return out;
}

/** The tailscale calls in a run's log, without the program name. */
export const tailscaleCalls = (calls: string[]) => calls.filter((c) => c.startsWith('tailscale ')).map((c) => c.slice('tailscale '.length));
