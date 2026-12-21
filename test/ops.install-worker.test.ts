import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import { MARKET_LISTER_BRIDGE_DIR, MARKET_LISTER_BRIDGE_TREE_SHA256 } from './fixtures/extensions/market-lister-bridge-1.4.3-constants.js';
import { canSymlink, NO_SYMLINKS } from './helpers/symlinks.js';

/**
 * ops/vm/install-worker.sh run end to end against stub commands (STUB results, never a real VM or the G10). Every file
 * path of the script sits under a temp folder (META_LISTER_TEST_FS_ROOT); curl, systemctl, stat, install, chown, id,
 * runuser and sleep are stubs first on PATH, and node, npm and playwright are stubs inside that folder. The headed
 * checks (rel-6, docs/ops/HEADED_WORKER.md) use stub dpkg, Xvfb, fc-list and systemd-run: no Xvfb or browser starts.
 */

const root = process.cwd();
/** A path as bash sees it: forward slashes, and /c/... rather than C:/... on Windows (tar reads "C:" as a remote host). */
const posix = (p: string) => p.split(path.sep).join('/').replace(/^([A-Za-z]):\//, (_, d: string) => `/${d.toLowerCase()}/`);
/** On a Linux runner that runs as root, a slip in the stubs could change the machine: skip there. */
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
/**
 * A case that installs a release: step 8 switches to it with `ln -s`, which needs symbolic links. A Windows account
 * without them skips these cases; the refusals before the switch still run (#348).
 */
const itLinks = it.skipIf(!canSymlink);

function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const STUB_PATH_COMMANDS: Record<string, string> = {
  // Root, and every system user exists already, except the inventory agent's: that one exists once useradd made it
  // (its uid is STUB_INVENTORY_UID, default 991).
  id: `#!/usr/bin/env bash
if [ "\${1:-}" = "-u" ] && [ "\${2:-}" = "meta-lister-inventory" ]; then
  [ -f "$STUB_STATE/inventory-user" ] || { echo "id: 'meta-lister-inventory': no such user" >&2; exit 1; }
  echo "\${STUB_INVENTORY_UID:-991}"; exit 0
fi
[ "\${1:-}" = "-u" ] && { echo 0; exit 0; }
exit 0
`,
  useradd: `#!/usr/bin/env bash
echo "useradd $*" >>"$STUB_CALLS"
case " $* " in *" meta-lister-inventory "*) touch "$STUB_STATE/inventory-user" ;; esac
exit 0
`,
  chown: `#!/usr/bin/env bash
exit 0
`,
  sleep: `#!/usr/bin/env bash
exit 0
`,
  // Owner and mode are root's business on a real box: here only the folders and copies are made.
  install: `#!/usr/bin/env bash
dirs=no args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o | -g | -m) shift 2 ;;
    -d) dirs=yes; shift ;;
    *) args+=("$1"); shift ;;
  esac
done
if [ "$dirs" = yes ]; then exec mkdir -p "\${args[@]}"; fi
exec cp "\${args[0]}" "\${args[1]}"
`,
  // The lock root reads as root:root 0755 and the socket, once systemd made it, as a socket with the right owner.
  stat: `#!/usr/bin/env bash
format="" target=""
while [ $# -gt 0 ]; do
  case "$1" in
    -c) format="$2"; shift 2 ;;
    *) target="$1"; shift ;;
  esac
done
case "$target" in
  *meta-lister-profile-locks)
    case "$format" in
      '%u:%g %a') echo "0:0 755" ;;
      *) echo "root:root 755" ;;
    esac
    exit 0
    ;;
  *meta-lister-profile-anchor.sock)
    [ -f "$STUB_STATE/socket" ] || { echo "stat: cannot statx '$target': No such file or directory" >&2; exit 1; }
    echo "\${STUB_SOCKET_FACTS:-socket|root:meta-lister-worker 660}"
    exit 0
    ;;
esac
exec /usr/bin/stat -c "$format" "$target"
`,
  systemctl: `#!/usr/bin/env bash
echo "systemctl $*" >>"$STUB_CALLS"
args=()
for a in "$@"; do case "$a" in --*) ;; *) args+=("$a") ;; esac; done
verb="\${args[0]:-}" unit="\${args[1]:-}"
case "$verb $unit" in
  "is-active meta-lister-worker.service") [ -f "$STUB_STATE/worker" ] ;;
  "stop meta-lister-worker.service") rm -f "$STUB_STATE/worker" ;;
  "start meta-lister-worker.service" | "restart meta-lister-worker.service") touch "$STUB_STATE/worker" ;;
  "restart meta-lister-profile-anchor.socket") rm -f "$STUB_STATE/socket"; [ -n "\${STUB_NO_SOCKET:-}" ] || touch "$STUB_STATE/socket" ;;
  "is-active meta-lister-inventory.service") [ -f "$STUB_STATE/inventory" ] ;;
  "restart meta-lister-inventory.service") rm -f "$STUB_STATE/inventory"; [ -n "\${STUB_INVENTORY_DOWN:-}" ] || touch "$STUB_STATE/inventory" ;;
  "stop meta-lister-inventory.service" | "disable meta-lister-inventory.service") rm -f "$STUB_STATE/inventory" ;;
  *) exit 0 ;;
esac
`,
  runuser: `#!/usr/bin/env bash
while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`,
  // Headed mode (rel-6): xvfb is installed unless STUB_NO_XVFB, fontconfig lists STUB_FONTS fonts (default 2), and the
  // self-check under systemd-run prints the box's self-check.out (a passing run unless a test replaced it).
  dpkg: `#!/usr/bin/env bash
echo "dpkg $*" >>"$STUB_CALLS"
[ "$*" = "-s xvfb" ] && [ -z "\${STUB_NO_XVFB:-}" ] && { echo "Status: install ok installed"; exit 0; }
exit 1
`,
  Xvfb: `#!/usr/bin/env bash
echo "Xvfb $*" >>"$STUB_CALLS"
exit 1
`,
  'fc-list': `#!/usr/bin/env bash
echo "fc-list $*" >>"$STUB_CALLS"
for ((i = 0; i < \${STUB_FONTS:-2}; i++)); do echo "/usr/share/fonts/truetype/stub/Stub$i.ttf: Stub:style=Book"; done
`,
  'systemd-run': `#!/usr/bin/env bash
echo "systemd-run $*" >>"$STUB_CALLS"
cat "$STUB_DIR/self-check.out"
exit "\${STUB_SELF_CHECK_EXIT:-0}"
`,
  // The script never installs a package. These record a call (and fail) so a test can see one, instead of the call
  // reaching the system's own apt (on a Linux CI runner) or nothing at all (Git Bash on Windows).
  apt: `#!/usr/bin/env bash
echo "apt $*" >>"$STUB_CALLS"
exit 1
`,
  'apt-get': `#!/usr/bin/env bash
echo "apt-get $*" >>"$STUB_CALLS"
exit 1
`,
  // Any host listed in STUB_UNREACHABLE fails the way curl fails on a missing DNS answer.
  curl: `#!/usr/bin/env bash
url="\${@: -1}"
echo "curl $url" >>"$STUB_CALLS"
host="\${url#*://}"; host="\${host%%/*}"; host="\${host%%:*}"
for down in \${STUB_UNREACHABLE:-}; do
  [ "$host" = "$down" ] && { echo "curl: (6) Could not resolve host: $host" >&2; exit 6; }
done
exit 0
`,
};

// The release's own runtime, stubbed: node answers as v22.23.4, as the profile-anchor tool and as the worker CLI.
const NODE_STUB = `#!/usr/bin/env bash
[ "\${1:-}" = "--version" ] && { echo v22.23.4; exit 0; }
case "$*" in
  *"--input-type=module"*) echo "browser ok 140.0.0.0"; exit 0 ;;
esac
# setup-inventory-agent.sh: node -e <script> <identity.json> prints the cloud address and the device id, one per line.
if [ "\${1:-}" = "-e" ]; then
  echo "identity-read \${3##*/}" >>"$STUB_CALLS"
  cloud="$(sed -n 's/.*"cloud_url": *"\\([^"]*\\)".*/\\1/p' "$3")"
  device="$(sed -n 's/.*"device_id": *"\\([^"]*\\)".*/\\1/p' "$3")"
  [ -n "$cloud" ] && [ -n "$device" ] || exit 3
  printf '%s\\n%s\\n' "$cloud" "$device"
  exit 0
fi
script="" rest=()
for a in "$@"; do
  if [ -z "$script" ]; then case "$a" in *.js) script="$a" ;; esac; else rest+=("$a"); fi
done
case "$script" in
  *profile-anchor.js)
    echo "anchor \${rest[*]}" >>"$STUB_CALLS"
    case "\${rest[0]:-}" in
      provision-existing)
        n=$(( $(cat "$STUB_STATE/provisions" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$STUB_STATE/provisions"
        locks="$META_LISTER_TEST_FS_ROOT/var/lib/meta-lister-profile-locks"
        count=0
        for p in "$META_LISTER_TEST_FS_ROOT"/var/lib/meta-lister-worker/profiles/*; do
          [ -d "$p" ] || continue
          name="$(basename "$p")"; count=$((count + 1))
          if [ -f "$locks/$name.anchor" ]; then echo "[profile-anchor] EXISTS $name.anchor for $name"
          else : >"$locks/$name.anchor"; echo "[profile-anchor] CREATED $name.anchor for $name"; fi
        done
        if [ "\${STUB_ANCHOR_FAIL_ON_CALL:-}" = "$n" ]; then
          echo "[profile-anchor] ERROR: FAILED acc_lookalike1: $locks/acc_lookalike1.anchor is not a plain directory" >&2
          echo "[profile-anchor] $count profile(s) anchored, 0 skipped, 1 failed"
          exit 1
        fi
        echo "[profile-anchor] $count profile(s) anchored, 0 skipped, 0 failed"
        ;;
      pin-trust) echo "[profile-anchor] device trust already pinned" ;;
      check) echo "[profile-anchor] check: ok" ;;
    esac
    exit 0
    ;;
  *worker/main.js)
    if [ "\${rest[0]:-}" = "preflight" ]; then echo "preflight: ready"; exit 0; fi
    if [ -n "\${STUB_CLI_BROKEN:-}" ]; then echo "Error: Cannot find module 'zod'"; exit 1; fi
    echo "Usage: worker pair --cloud <url> | worker run"
    exit 1
    ;;
esac
echo "node stub: unexpected $*" >&2
exit 1
`;

// npm ci gives every install a number, so a test can tell which copy of a release is in place.
const NPM_STUB = `#!/usr/bin/env bash
if [ "\${1:-}" = "config" ]; then echo "\${STUB_NPM_REGISTRY:-https://registry.npmjs.org/}"; exit 0; fi
if [ "\${1:-}" = "ci" ]; then
  echo "npm ci in $PWD" >>"$STUB_CALLS"
  [ -z "\${STUB_NPM_FAIL:-}" ] || { echo "npm error code ECONNRESET" >&2; exit 1; }
  n=$(( $(cat "$STUB_STATE/installs" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$STUB_STATE/installs"
  mkdir -p node_modules/.bin
  echo "$n" >node_modules/.stub-install
  cp "$STUB_DIR/playwright" node_modules/.bin/playwright
  chmod +x node_modules/.bin/playwright
  exit 0
fi
echo "npm stub: unexpected $*" >&2
exit 1
`;

// Records, while Chromium installs, which copy the running release (current) is.
const PLAYWRIGHT_STUB = `#!/usr/bin/env bash
running="$META_LISTER_TEST_FS_ROOT/opt/meta-lister-platform/current"
echo "playwright $* in $PWD; running copy: $(cat "$running/node_modules/.stub-install" 2>/dev/null || echo none)" >>"$STUB_CALLS"
[ -z "\${STUB_PLAYWRIGHT_FAIL:-}" ] || { echo "Failed to install browsers" >&2; exit 1; }
mkdir -p "$PLAYWRIGHT_BROWSERS_PATH/chromium-1"
`;

const IDENTITY = {
  test: 'identity',
  account_id: 'acc_measure01',
  mode: 'headed',
  headless: false,
  display: ':99',
  executable: '/opt/meta-lister-platform/ms-playwright/chromium-1187/chrome-linux64/chrome',
  argv_headless: false,
  argv_remote_debugging_port: false,
};
/** What scripts/measure-headed-browser.mjs prints on a headed run, with this identity record and summary. */
function selfCheckOut(identity: Record<string, unknown> | null = IDENTITY, overall = 'PASS'): string {
  return [
    JSON.stringify({ test: 'meta', host: 'linux', cpus: 4, mem_available_mib: 6000, fonts: 2, warmup_seconds: 10, settle_seconds: 5, fixture: 'local' }),
    ...(identity ? [JSON.stringify(identity)] : []),
    JSON.stringify({ test: 'T1 Xvfb ready', result: 'PASS' }),
    JSON.stringify({ test: 'summary', overall, perf_md: '/tmp/meta-lister-headed-self-check/perf.md' }),
    '',
  ].join('\n');
}

interface Box {
  dir: string;
  fs: string;
  calls: string;
  state: string;
  stubs: string;
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  out: string;
  calls: string[];
}

const boxes: string[] = [];
afterEach(() => {
  for (const dir of boxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeExec(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content.replace(/\r\n/g, '\n'));
  chmodSync(file, 0o755);
}

/**
 * A fresh Ubuntu 24.04 box: no release yet, Node.js already installed unless node is false. `tag` goes into the box's
 * folder name, which every call that names a release path contains.
 */
function newBox(opts: { node?: boolean; tag?: string } = {}): Box {
  const dir = mkdtempSync(path.join(tmpdir(), `meta-lister-install-${opts.tag ?? ''}`));
  boxes.push(dir);
  const box: Box = { dir, fs: path.join(dir, 'root'), calls: path.join(dir, 'calls.log'), state: path.join(dir, 'state'), stubs: path.join(dir, 'stubs') };
  mkdirSync(path.join(box.fs, 'etc', 'apt', 'sources.list.d'), { recursive: true });
  mkdirSync(path.join(box.fs, 'run'), { recursive: true });
  mkdirSync(path.join(box.fs, 'etc', 'systemd', 'system'), { recursive: true });
  mkdirSync(box.state, { recursive: true });
  writeFileSync(path.join(box.fs, 'etc', 'os-release'), 'ID=ubuntu\nVERSION_ID="24.04"\n');
  writeFileSync(
    path.join(box.fs, 'etc', 'apt', 'sources.list.d', 'ubuntu.sources'),
    'Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\nSuites: noble noble-updates\nComponents: main\n\n' +
      'Types: deb\nURIs: http://security.ubuntu.com/ubuntu/\nSuites: noble-security\nComponents: main\n',
  );
  writeFileSync(box.calls, '');
  for (const [name, content] of Object.entries(STUB_PATH_COMMANDS)) writeExec(path.join(box.stubs, name), content);
  writeExec(path.join(box.stubs, 'playwright'), PLAYWRIGHT_STUB);
  writeFileSync(path.join(box.stubs, 'self-check.out'), selfCheckOut());
  if (opts.node !== false) {
    writeExec(path.join(box.fs, 'usr', 'local', 'bin', 'node'), NODE_STUB);
    writeExec(path.join(box.fs, 'usr', 'local', 'bin', 'npm'), NPM_STUB);
  }
  return box;
}

interface ReleaseOpts {
  /** Ship the vendored bridge 1.4.3 as extension/, RELEASE.json pinning `claim` (default: its real tree sha256). */
  extension?: { claim?: string; edit?: (dir: string) => void };
  /** Carry the inventory agent (a stub dist/inventory-agent/main.js; its unit ships in ops/vm either way). */
  inventory?: boolean;
}

/** A release tarball (and its .sha256) with this checkout's ops scripts and stub dist files. */
function release(box: Box, name: string, opts: ReleaseOpts = {}): string {
  const src = path.join(box.dir, 'src-' + name);
  for (const sub of ['ops/vm', 'ops/lib']) cpSync(path.join(root, sub), path.join(src, sub), { recursive: true });
  mkdirSync(path.join(src, 'dist', 'worker'), { recursive: true });
  mkdirSync(path.join(src, 'dist', 'ops'), { recursive: true });
  writeFileSync(path.join(src, 'dist', 'worker', 'main.js'), '// stub\n');
  writeFileSync(path.join(src, 'dist', 'ops', 'profile-anchor.js'), '// stub\n');
  if (opts.inventory) {
    mkdirSync(path.join(src, 'dist', 'inventory-agent'), { recursive: true });
    writeFileSync(path.join(src, 'dist', 'inventory-agent', 'main.js'), '// stub\n');
  }
  mkdirSync(path.join(src, 'scripts'), { recursive: true });
  writeFileSync(path.join(src, 'scripts', 'measure-headed-browser.mjs'), '// stub\n');
  writeFileSync(path.join(src, 'package.json'), '{"name":"meta-lister-platform"}\n');
  if (opts.extension) {
    cpSync(MARKET_LISTER_BRIDGE_DIR, path.join(src, 'extension'), { recursive: true });
    opts.extension.edit?.(path.join(src, 'extension'));
    const claim = opts.extension.claim ?? MARKET_LISTER_BRIDGE_TREE_SHA256;
    // The layout JSON.stringify(release, null, 2) gives (ops/release/make-release.ts).
    writeFileSync(path.join(src, 'RELEASE.json'), `{\n  "name": "${name}",\n  "extension": {\n    "format": 1,\n    "tree_sha256": "${claim}",\n    "files": 14\n  }\n}\n`);
  } else {
    writeFileSync(path.join(src, 'RELEASE.json'), `{"name": "${name}"}\n`);
  }
  const tarball = path.join(box.dir, `${name}.tar.gz`);
  const r = spawnSync(bashPath(), ['-c', `tar -czf ${quote(posix(tarball))} -C ${quote(posix(src))} .`], { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  writeFileSync(`${tarball}.sha256`, `${sha256Hex(readFileSync(tarball))}  ${name}.tar.gz\n`);
  return tarball;
}

function install(box: Box, tarball: string, env: Record<string, string> = {}, opts: { umask?: string } = {}): Run {
  const before = readFileSync(box.calls, 'utf8').length;
  const exports = Object.entries({
    META_LISTER_TEST_FS_ROOT: posix(box.fs),
    STUB_CALLS: posix(box.calls),
    STUB_STATE: posix(box.state),
    STUB_DIR: posix(box.stubs),
    ...env,
  })
    .map(([k, v]) => `export ${k}=${quote(v)}`)
    .join('; ');
  const umask = opts.umask ? `umask ${opts.umask}; ` : '';
  const script = `${exports}; export PATH=${quote(posix(box.stubs))}:"$PATH"; ${umask}bash ops/vm/install-worker.sh ${quote(posix(tarball))}`;
  const r = spawnSync(bashPath(), ['-c', script], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, MSYS: 'winsymlinks:nativestrict', PLAYWRIGHT_DOWNLOAD_HOST: '', STUB_UNREACHABLE: '' },
  });
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  const calls = readFileSync(box.calls, 'utf8').slice(before).split('\n').filter(Boolean);
  return { status: r.status ?? -1, stdout, stderr, out: stdout + stderr, calls };
}

const appRoot = (box: Box) => path.join(box.fs, 'opt', 'meta-lister-platform');
const linkName = (box: Box, link: string) => {
  const p = path.join(appRoot(box), link);
  return existsSync(p) ? path.basename(readlinkSync(p)) : null;
};
const copyNumber = (box: Box, name: string) => readFileSync(path.join(appRoot(box), 'releases', name, 'node_modules', '.stub-install'), 'utf8').trim();
const workerRuns = (box: Box) => existsSync(path.join(box.state, 'worker'));

/** Every file, folder and link under the box with its content or target: equal before and after means nothing changed. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d)) {
      const full = path.join(d, entry);
      const st = lstatSync(full);
      const rel = posix(path.relative(dir, full));
      if (st.isSymbolicLink()) out.push(`${rel} -> ${readlinkSync(full)}`);
      else if (st.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else out.push(`${rel} ${sha256Hex(readFileSync(full))}`);
    }
  };
  walk(dir);
  return out.sort();
}

/** A paired box that runs release A, with two existing profiles already anchored. */
function pairedBoxOn(name: string): { box: Box; tarball: string } {
  const box = newBox();
  const tarball = release(box, name);
  const first = install(box, tarball);
  expect(first.status, first.out).toBe(0);
  const data = path.join(box.fs, 'var', 'lib', 'meta-lister-worker');
  writeFileSync(path.join(data, 'identity.json'), '{"stub":true}\n');
  for (const profile of ['acc_one', 'acc_two']) mkdirSync(path.join(data, 'profiles', profile), { recursive: true });
  writeFileSync(path.join(box.state, 'worker'), '');
  rmSync(path.join(box.state, 'provisions'), { force: true }); // the next install counts its provision-existing runs from 1
  return { box, tarball };
}

const A = 'meta-lister-platform-0.1.0-aaaaaaa';
const B = 'meta-lister-platform-0.1.1-bbbbbbb';

// Each case runs the installer once or twice; Git Bash on Windows forks slowly.
describe.skipIf(isRoot)('install-worker.sh with stub commands (STUB)', { timeout: 180_000 }, () => {
  if (!canSymlink) it.skip(`the cases that install a release: ${NO_SYMLINKS}`, () => {});

  itLinks('a fresh install checks the hosts, installs release A and leaves the worker for pairing', () => {
    const box = newBox();
    const run = install(box, release(box, A));
    expect(run.status, run.out).toBe(0);
    expect(linkName(box, 'current')).toBe(A);
    expect(copyNumber(box, A)).toBe('1');
    for (const unit of ['meta-lister-worker.service', 'meta-lister-profile-anchor.socket', 'meta-lister-profile-anchor@.service']) {
      expect(existsSync(path.join(box.fs, 'etc', 'systemd', 'system', unit)), unit).toBe(true);
    }
    expect(existsSync(path.join(box.fs, 'var', 'lib', 'meta-lister-profile-locks'))).toBe(true);
    for (const host of ['registry.npmjs.org (npm registry)', 'cdn.playwright.dev (Chromium download for Playwright)', 'archive.ubuntu.com', 'security.ubuntu.com']) {
      expect(run.stdout).toContain(`reachable: ${host}`);
    }
    // Node.js is already installed, so its download host is not needed.
    expect(run.calls.filter((c) => c.includes('nodejs.org'))).toEqual([]);
    expect(run.stdout).toContain('Not paired yet');
    expect(run.calls).not.toContain('systemctl restart meta-lister-worker.service');
  });

  itLinks('an upgrade switches to B, keeps A for a rollback and prints every profile anchor in steps 7 and 8', () => {
    const { box } = pairedBoxOn(A);
    const run = install(box, release(box, B));
    expect(run.status, run.out).toBe(0);
    expect(linkName(box, 'current')).toBe(B);
    expect(linkName(box, 'previous')).toBe(A);
    expect(copyNumber(box, A)).toBe('1');
    expect(workerRuns(box)).toBe(true);
    expect(run.stdout).toContain(`worker restarted on ${B}`);
    const step7 = run.stdout.slice(run.stdout.indexOf('7/9'), run.stdout.indexOf('8/9'));
    const step8 = run.stdout.slice(run.stdout.indexOf('8/9'), run.stdout.indexOf('9/9'));
    for (const profile of ['acc_one', 'acc_two']) {
      expect(step7).toContain(`CREATED ${profile}.anchor for ${profile}`);
      expect(step8).toContain(`EXISTS ${profile}.anchor for ${profile}`);
    }
    expect(step8).toContain('2 profile(s) anchored, 0 skipped, 0 failed');
  });

  describe('an unreachable download host is refused before anything changes', () => {
    const cases: { title: string; node?: boolean; env: Record<string, string>; names: string }[] = [
      { title: 'the Node.js download host, when Node.js is missing', node: false, env: { STUB_UNREACHABLE: 'nodejs.org' }, names: 'nodejs.org (Node.js download)' },
      { title: 'the npm registry', env: { STUB_UNREACHABLE: 'registry.npmjs.org' }, names: 'registry.npmjs.org (npm registry)' },
      { title: 'a custom npm registry from root npm config', env: { STUB_NPM_REGISTRY: 'https://npm.example.internal/repo/', STUB_UNREACHABLE: 'npm.example.internal' }, names: 'npm.example.internal (npm registry)' },
      {
        title: 'every Playwright download mirror',
        env: { STUB_UNREACHABLE: 'cdn.playwright.dev playwright.download.prss.microsoft.com' },
        names: 'cdn.playwright.dev or playwright.download.prss.microsoft.com (Chromium download for Playwright)',
      },
      { title: 'the PLAYWRIGHT_DOWNLOAD_HOST override', env: { PLAYWRIGHT_DOWNLOAD_HOST: 'https://mirror.example.internal/pw', STUB_UNREACHABLE: 'mirror.example.internal' }, names: 'mirror.example.internal (Chromium download for Playwright)' },
      { title: 'the Ubuntu package mirror (--with-deps)', env: { STUB_UNREACHABLE: 'archive.ubuntu.com' }, names: "archive.ubuntu.com (Ubuntu package mirror for Chromium's libraries)" },
    ];
    for (const c of cases) {
      it(c.title, () => {
        const box = newBox(c.node === false ? { node: false } : {});
        const tarball = release(box, A);
        const before = snapshot(box.fs);
        const run = install(box, tarball, c.env);
        expect(run.status, run.out).toBe(1);
        expect(run.stderr).toContain(`cannot reach ${c.names}. Nothing was changed`);
        expect(snapshot(box.fs)).toEqual(before);
        expect(run.calls.filter((call) => !call.startsWith('curl '))).toEqual([]);
        expect(run.stdout).not.toContain('2/9');
      });
    }

    itLinks('on a running box: the worker keeps running on its release', () => {
      const { box, tarball } = pairedBoxOn(A);
      const before = snapshot(box.fs);
      const run = install(box, tarball, { STUB_UNREACHABLE: 'security.ubuntu.com' });
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain('cannot reach security.ubuntu.com');
      expect(snapshot(box.fs)).toEqual(before);
      expect(run.calls.some((c) => c.startsWith('systemctl stop'))).toBe(false);
      expect(workerRuns(box)).toBe(true);
    });

    itLinks('one Playwright mirror is enough', () => {
      const box = newBox();
      const run = install(box, release(box, A), { STUB_UNREACHABLE: 'cdn.playwright.dev' });
      expect(run.status, run.out).toBe(0);
      expect(run.stdout).toContain('reachable: playwright.download.prss.microsoft.com (Chromium download for Playwright)');
    });
  });

  describe.skipIf(!canSymlink)('reinstalling the release that runs', () => {
    const failures: { title: string; env: Record<string, string>; says: string }[] = [
      { title: 'npm ci fails', env: { STUB_NPM_FAIL: '1' }, says: '5/9' },
      { title: 'the Chromium install fails', env: { STUB_PLAYWRIGHT_FAIL: '1' }, says: '6/9' },
      { title: 'the worker CLI check fails', env: { STUB_CLI_BROKEN: '1' }, says: 'the worker CLI did not start' },
    ];
    for (const f of failures) {
      it(`${f.title}: the running copy stays in place and the worker runs again`, () => {
        const { box, tarball } = pairedBoxOn(A);
        const run = install(box, tarball, f.env);
        expect(run.status, run.out).not.toBe(0);
        expect(run.out).toContain(f.says);
        expect(run.stdout).toContain(`${A} is the release running now: stopping the worker to install it again`);
        expect(linkName(box, 'current')).toBe(A);
        expect(copyNumber(box, A)).toBe('1');
        expect(existsSync(path.join(appRoot(box), 'releases', A, 'dist', 'worker', 'main.js'))).toBe(true);
        expect(run.calls).toContain('systemctl stop meta-lister-worker.service');
        expect(run.calls).toContain('systemctl start meta-lister-worker.service');
        expect(workerRuns(box)).toBe(true);
        expect(run.stdout).toContain('nothing was switched');
      });
    }

    it('succeeds: the new copy is built beside the running one and replaces it only at the switch', () => {
      const { box, tarball } = pairedBoxOn(A);
      const run = install(box, tarball);
      expect(run.status, run.out).toBe(0);
      const chromium = run.calls.find((c) => c.startsWith('playwright install'));
      expect(chromium).toContain(`.${A}.partial; running copy: 1`);
      expect(linkName(box, 'current')).toBe(A);
      expect(copyNumber(box, A)).toBe('2');
      expect(readdirSync(path.join(appRoot(box), 'releases')).sort()).toEqual([A]);
      expect(workerRuns(box)).toBe(true);
      expect(run.stdout).toContain(`worker restarted on ${A}`);
    });

    it('fails after the switch: the copy that ran is put back and runs again', () => {
      const { box, tarball } = pairedBoxOn(A);
      const run = install(box, tarball, { STUB_NO_SOCKET: '1' });
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain('did not appear');
      expect(run.stderr).toContain(`The copy of ${A} that was running is back in place`);
      expect(linkName(box, 'current')).toBe(A);
      expect(copyNumber(box, A)).toBe('1');
      expect(workerRuns(box)).toBe(true);
    });
  });

  itLinks('a profile that fails in step 8 prints its reason, nothing is switched and the old worker runs again', () => {
    const { box } = pairedBoxOn(A);
    const run = install(box, release(box, B), { STUB_ANCHOR_FAIL_ON_CALL: '2' }); // 1 = step 7, 2 = step 8
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toMatch(/FAILED acc_lookalike1: .*not a plain directory/);
    expect(run.stderr).toContain('nothing was switched');
    expect(run.stdout.slice(run.stdout.indexOf('8/9'))).toContain('EXISTS acc_one.anchor for acc_one');
    expect(linkName(box, 'current')).toBe(A);
    expect(workerRuns(box)).toBe(true);
  });

  itLinks('an upgrade that fails after the switch rolls back to the release that ran', () => {
    const { box } = pairedBoxOn(A);
    const run = install(box, release(box, B), { STUB_SOCKET_FACTS: 'socket|root:root 600' });
    expect(run.status, run.out).toBe(1);
    expect(run.stderr).toContain('the provisioning socket has the wrong owner or mode');
    expect(run.stderr).toContain(`Rolled back to ${A}`);
    expect(linkName(box, 'current')).toBe(A);
    expect(copyNumber(box, A)).toBe('1');
    expect(workerRuns(box)).toBe(true);
  });

  describe('headed mode via the 10-headed.conf drop-in (rel-6, STUB, testmarket only)', () => {
    const dropInDir = (box: Box) => path.join(box.fs, 'etc', 'systemd', 'system', 'meta-lister-worker.service.d');
    const releaseDropIn = () => readFileSync(path.join(root, 'ops', 'vm', 'meta-lister-worker.service.d', '10-headed.conf'), 'utf8');
    const headed = (box: Box, text = releaseDropIn()) => {
      mkdirSync(dropInDir(box), { recursive: true });
      writeFileSync(path.join(dropInDir(box), '10-headed.conf'), text);
    };
    const headedCalls = (run: Run) => run.calls.filter((c) => /^(dpkg|fc-list|Xvfb|systemd-run) /.test(c));

    itLinks('without the drop-in the base unit stays headless: no xvfb, font or self-check step runs', () => {
      const box = newBox();
      const run = install(box, release(box, A));
      expect(run.status, run.out).toBe(0);
      expect(headedCalls(run)).toEqual([]);
      // The box and checkout folders can hold the word themselves (a worktree or temp folder named after this task).
      const said = [posix(box.dir), posix(root)].reduce((s, p) => s.split(p).join('<dir>'), run.stdout);
      expect(said).not.toMatch(/headed|xvfb|font/i);
    });

    itLinks('with the drop-in: xvfb, Xvfb and fonts are asserted and the self-check runs under the unit hardening', () => {
      const box = newBox();
      headed(box);
      const run = install(box, release(box, A));
      expect(run.status, run.out).toBe(0);
      expect(run.calls).toContain('dpkg -s xvfb');
      const sr = run.calls.find((c) => c.startsWith('systemd-run '));
      expect(sr, run.out).toBeDefined();
      for (const flag of [
        '--wait',
        '--pipe',
        '--uid=meta-lister-worker',
        '-p PrivateTmp=yes',
        '-p ProtectSystem=strict',
        '-p ProtectHome=yes',
        '-p NoNewPrivileges=yes',
        '-p UMask=0077',
        '--accounts 1 --settle 5 --fixture local',
      ]) {
        expect(sr).toContain(flag);
      }
      // The box folder may hold spaces (the stub log joins argv with spaces), so the paths match by their endings.
      expect(sr).toMatch(/-p ReadWritePaths=.*\/var\/lib\/meta-lister-worker --working-directory=/);
      expect(sr).toMatch(/--setenv=PLAYWRIGHT_BROWSERS_PATH=.*\/opt\/meta-lister-platform\/ms-playwright .*\/usr\/local\/bin\/node /);
      expect(sr).toMatch(new RegExp(`/usr/local/bin/node .*/releases/${A.replace(/\./g, '\\.')}/scripts/measure-headed-browser\\.mjs `));
      expect(sr).not.toContain('--remote-debugging-port');
      expect(run.stdout).toContain('2 font(s)');
      expect(run.stdout).toContain('headed self-check passed: display :99');
      expect(run.stdout).toContain('chrome-linux64/chrome');
      expect(linkName(box, 'current')).toBe(A);
    });

    itLinks('xvfb not installed: the install stops before the switch with the xvfb message', () => {
      const { box } = pairedBoxOn(A);
      headed(box);
      const run = install(box, release(box, B), { STUB_NO_XVFB: '1' });
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain('xvfb is not installed (needed for headed mode)');
      expect(run.calls.some((c) => c.startsWith('systemd-run'))).toBe(false);
      expect(linkName(box, 'current')).toBe(A);
      expect(workerRuns(box)).toBe(true);
    });

    it('no fonts: the install fails naming fonts-dejavu-core as the owner-approved package and installs nothing', () => {
      // The folder name holds "apt" on purpose (#448): the check below must match a command, not text in a path. A
      // random temp name with "apt" in it (mlp-run-2aptXc) once failed this test with no apt call at all.
      const box = newBox({ tag: 'apt-' });
      headed(box);
      const run = install(box, release(box, A), { STUB_FONTS: '0' });
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain('fc-list lists 0 fonts');
      expect(run.stderr).toContain('fonts-dejavu-core is the owner-approved package');
      expect(run.calls.filter((c) => /^(apt|apt-get) |fonts-dejavu/.test(c))).toEqual([]);
      expect(run.calls.some((c) => c.startsWith('systemd-run'))).toBe(false);
      expect(linkName(box, 'current')).toBeNull();
    });

    it('a drop-in that is not the release text (an empty META_LISTER_HEADLESS=) is refused before anything runs headed', () => {
      const box = newBox();
      headed(box, '[Service]\nEnvironment=META_LISTER_BROWSER_MODE=headed\nEnvironment=META_LISTER_HEADLESS=\n');
      const run = install(box, release(box, A));
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain("differs from this release's ops/vm/meta-lister-worker.service.d/10-headed.conf");
      expect(run.stderr).toContain('BROWSER_MODE_CONFLICT');
      expect(headedCalls(run)).toEqual([]);
    });

    itLinks('a passing self-check without a meta line still installs (the font count is a report, not a gate: "?")', () => {
      const box = newBox();
      headed(box);
      writeFileSync(path.join(box.stubs, 'self-check.out'), selfCheckOut().split('\n').filter((l) => !l.includes('"test":"meta"')).join('\n'));
      const run = install(box, release(box, A));
      expect(run.status, run.out).toBe(0);
      expect(run.stdout).toContain('no CDP port, ? font(s) seen');
      expect(linkName(box, 'current')).toBe(A);
    });

    const bad: { title: string; out: string; exit?: string; says: string }[] = [
      { title: 'the self-check exits 1', out: selfCheckOut(IDENTITY, 'FAIL'), exit: '1', says: 'exited 1' },
      { title: 'no headed browser started', out: selfCheckOut(null), says: 'no headed browser started' },
      { title: 'the browser ran headless', out: selfCheckOut({ ...IDENTITY, headless: true }), says: 'a browser ran headless' },
      { title: 'no X display', out: selfCheckOut({ ...IDENTITY, display: null }), says: 'no X display' },
      { title: 'not the pinned Chromium', out: selfCheckOut({ ...IDENTITY, executable: '/usr/bin/chromium' }), says: 'chrome-linux64/chrome' },
      { title: '--headless in argv', out: selfCheckOut({ ...IDENTITY, argv_headless: true }), says: "--headless in the browser's argv" },
      { title: '--remote-debugging-port in argv', out: selfCheckOut({ ...IDENTITY, argv_remote_debugging_port: true }), says: "a DevTools debugging-port flag in the browser's argv" },
      { title: 'a summary that is not PASS', out: selfCheckOut(IDENTITY, 'FAIL'), says: 'summary is not PASS' },
    ];
    for (const b of bad) {
      it(`the self-check fails (${b.title}): nothing is switched`, () => {
        const box = newBox();
        headed(box);
        writeFileSync(path.join(box.stubs, 'self-check.out'), b.out);
        const run = install(box, release(box, A), b.exit ? { STUB_SELF_CHECK_EXIT: b.exit } : {});
        expect(run.status, run.out).toBe(1);
        expect(run.stderr).toContain('headed self-check failed');
        expect(run.stderr).toContain(b.says);
        expect(linkName(box, 'current')).toBeNull();
      });
    }
  });

  describe('the extension tree (rel-6, STUB)', () => {
    const pilotConf = (box: Box, text: string) => {
      const dir = path.join(box.fs, 'etc', 'systemd', 'system', 'meta-lister-worker.service.d');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, '20-pilot-facebook.conf'), text);
    };

    itLinks('installed under umask 0002 with folders 0755, files 0644 and its tree sha256 checked against RELEASE.json', () => {
      const box = newBox();
      const tarball = release(box, A, {
        extension: {
          edit: (dir) => {
            if (process.platform === 'win32') return;
            // Group-writable and executable entries in the tarball: the install sets explicit modes anyway.
            chmodSync(path.join(dir, 'manifest.json'), 0o775);
            chmodSync(dir, 0o775);
          },
        },
      });
      const run = install(box, tarball, {}, { umask: '0002' });
      expect(run.status, run.out).toBe(0);
      expect(run.stdout).toContain(`extension tree ${MARKET_LISTER_BRIDGE_TREE_SHA256} matches RELEASE.json`);
      const ext = path.join(appRoot(box), 'releases', A, 'extension');
      expect(existsSync(path.join(ext, 'manifest.json'))).toBe(true);
      if (process.platform !== 'win32') {
        const walk = (d: string): void => {
          expect(lstatSync(d).mode & 0o7777, d).toBe(0o755);
          for (const e of readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) walk(full);
            else expect(lstatSync(full).mode & 0o7777, full).toBe(0o644);
          }
        };
        walk(ext);
      }
    });

    itLinks('a tree that is not the one RELEASE.json pins is refused before anything stops', () => {
      const { box } = pairedBoxOn(A);
      const run = install(box, release(box, B, { extension: { edit: (dir) => writeFileSync(path.join(dir, 'manifest.json'), '{"manifest_version":3}\n') } }));
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain(`is not RELEASE.json's ${MARKET_LISTER_BRIDGE_TREE_SHA256}`);
      expect(run.calls.some((c) => c.startsWith('systemctl stop'))).toBe(false);
      expect(linkName(box, 'current')).toBe(A);
      expect(workerRuns(box)).toBe(true);
    });

    it.skipIf(process.platform === 'win32')('a symlink in the tree is refused', () => {
      const box = newBox();
      const run = install(box, release(box, A, { extension: { edit: (dir) => symlinkSync('/etc/hostname', path.join(dir, 'link.js')) } }));
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain('not a plain file or folder: extension/link.js');
    });

    itLinks('the pilot drop-in on the box and a release without the extension: refused before anything stops', () => {
      const { box } = pairedBoxOn(A);
      pilotConf(box, `[Service]\nEnvironment=META_LISTER_FACEBOOK_VIA=extension\nEnvironment=META_LISTER_EXTENSION_TREE_SHA256=${MARKET_LISTER_BRIDGE_TREE_SHA256}\n`);
      const run = install(box, release(box, B));
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain('20-pilot-facebook.conf is installed but');
      expect(run.stderr).toContain('carries no extension');
      expect(run.calls.some((c) => c.startsWith('systemctl stop'))).toBe(false);
      expect(linkName(box, 'current')).toBe(A);
      expect(workerRuns(box)).toBe(true);
    });

    it('the pilot drop-in pinning another tree than the release carries: refused', () => {
      const box = newBox();
      pilotConf(box, `[Service]\nEnvironment=META_LISTER_EXTENSION_TREE_SHA256=${'0'.repeat(64)}\n`);
      const run = install(box, release(box, A, { extension: {} }));
      expect(run.status, run.out).toBe(1);
      expect(run.stderr).toContain(`pins extension tree ${'0'.repeat(64)}`);
    });
  });

  describe.skipIf(!canSymlink)('the inventory agent beside the worker (meta-lister-inventory.service, STUB)', () => {
    const systemd = (box: Box, ...rel: string[]) => path.join(box.fs, 'etc', 'systemd', 'system', ...rel);
    const unitFile = (box: Box) => systemd(box, 'meta-lister-inventory.service');
    const dropIn = (box: Box) => systemd(box, 'meta-lister-worker.service.d', '40-inventory.conf');
    const envFile = (box: Box) => path.join(box.fs, 'etc', 'meta-lister-inventory', 'agent.env');
    const agentRuns = (box: Box) => existsSync(path.join(box.state, 'inventory'));
    const settings = (box: Box) => readFileSync(envFile(box), 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    const IDENTITY_JSON = `${JSON.stringify({ device_id: 'dev_0stub1', tenant_id: 'ten_1', dealership_id: 'dlr_1', cloud_url: 'https://cloud.example.ts.net:9444', private_key_pem: 'NEVER-COPIED', public_key_pem: 'x' }, null, 2)}\n`;
    /** A box paired with a real-looking identity, running release `name`. */
    const pairedOn = (name: string, opts: ReleaseOpts = {}) => {
      const box = newBox();
      const first = install(box, release(box, name, opts));
      expect(first.status, first.out).toBe(0);
      writeFileSync(path.join(box.fs, 'var', 'lib', 'meta-lister-worker', 'identity.json'), IDENTITY_JSON);
      writeFileSync(path.join(box.state, 'worker'), '');
      return box;
    };
    const rollback = (box: Box, args = ''): Run => {
      const before = readFileSync(box.calls, 'utf8').length;
      const exports = Object.entries({ META_LISTER_TEST_FS_ROOT: posix(box.fs), STUB_CALLS: posix(box.calls), STUB_STATE: posix(box.state), STUB_DIR: posix(box.stubs) })
        .map(([k, v]) => `export ${k}=${quote(v)}`)
        .join('; ');
      const current = posix(path.join(appRoot(box), 'releases', linkName(box, 'current')!));
      const r = spawnSync(bashPath(), ['-c', `${exports}; export PATH=${quote(posix(box.stubs))}:"$PATH"; bash ${quote(`${current}/ops/vm/rollback-worker.sh`)} ${args}`], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, MSYS: 'winsymlinks:nativestrict' },
      });
      const calls = readFileSync(box.calls, 'utf8').slice(before).split('\n').filter(Boolean);
      return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', out: (r.stdout ?? '') + (r.stderr ?? ''), calls };
    };

    it('a release without the agent sets nothing up (the unit file alone, without the program, is not an agent)', () => {
      const box = newBox();
      const run = install(box, release(box, A));
      expect(run.status, run.out).toBe(0);
      expect(existsSync(unitFile(box))).toBe(false);
      expect(existsSync(dropIn(box))).toBe(false);
      expect(run.calls.filter((c) => c.includes('inventory'))).toEqual([]);
      expect(run.out).not.toContain('inventory agent');
    });

    it('a box that is not paired: user, state folder, unit and worker drop-in are made, the unit stays disabled and says why', () => {
      const box = newBox();
      const run = install(box, release(box, A, { inventory: true }));
      expect(run.status, run.out).toBe(0);
      expect(run.calls).toContain('useradd --system --user-group --home-dir /var/lib/meta-lister-inventory --no-create-home --shell /usr/sbin/nologin meta-lister-inventory');
      expect(existsSync(path.join(box.fs, 'var', 'lib', 'meta-lister-inventory'))).toBe(true);
      expect(readFileSync(unitFile(box), 'utf8')).toBe(readFileSync(path.join(root, 'ops', 'vm', 'meta-lister-inventory.service'), 'utf8'));
      expect(readFileSync(dropIn(box), 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('#'))).toEqual([
        '[Service]',
        'Environment=META_LISTER_INVENTORY_UID=991',
        'Environment=META_LISTER_INVENTORY_UNIT=meta-lister-inventory.service',
      ]);
      expect(existsSync(envFile(box))).toBe(false);
      expect(run.stdout).toContain('unit installed but left DISABLED: this box is not paired');
      expect(run.calls).toContain('systemctl disable --now meta-lister-inventory.service');
      expect(run.calls).not.toContain('systemctl enable --quiet meta-lister-inventory.service');
      expect(run.calls).not.toContain('systemctl restart meta-lister-inventory.service');
      expect(agentRuns(box)).toBe(false);
    });

    it('a paired box: settings from the pairing only, the drop-in before the worker restarts, the worker first and then the agent', () => {
      const box = pairedOn(A);
      mkdirSync(path.join(box.fs, 'etc', 'meta-lister'), { recursive: true });
      writeFileSync(path.join(box.fs, 'etc', 'meta-lister', 'pilot-ca.crt'), '-----BEGIN CERTIFICATE-----\n');
      const run = install(box, release(box, B, { inventory: true }));
      expect(run.status, run.out).toBe(0);
      expect(settings(box)).toEqual([
        'META_LISTER_INVENTORY_CLOUD_URL=https://cloud.example.ts.net:9444',
        'META_LISTER_INVENTORY_DEVICE_ID=dev_0stub1',
        'META_LISTER_INVENTORY_STATE_DIR=/var/lib/meta-lister-inventory',
        'META_LISTER_INVENTORY_CA_FILE=/etc/meta-lister/pilot-ca.crt',
      ]);
      // The agent gets two public facts and nothing else of the worker's identity.
      expect(readFileSync(envFile(box), 'utf8')).not.toMatch(/NEVER-COPIED|private_key|identity\.json/);
      expect(run.calls).toContain('identity-read identity.json');
      const at = (call: string) => run.calls.indexOf(call);
      expect(at('systemctl enable --quiet meta-lister-inventory.service')).toBeGreaterThan(-1);
      expect(at('systemctl restart meta-lister-worker.service')).toBeGreaterThan(at('systemctl enable --quiet meta-lister-inventory.service'));
      expect(at('systemctl restart meta-lister-inventory.service')).toBeGreaterThan(at('systemctl restart meta-lister-worker.service'));
      expect(run.calls.slice(at('systemctl enable --quiet meta-lister-inventory.service'), at('systemctl restart meta-lister-worker.service')).some((c) => c.includes('inventory.service') && /restart|start /.test(c))).toBe(false);
      expect(readFileSync(dropIn(box), 'utf8')).toContain('Environment=META_LISTER_INVENTORY_UID=991\n');
      expect(workerRuns(box)).toBe(true);
      expect(agentRuns(box)).toBe(true);
      expect(run.stdout).toContain('inventory agent running');
    });

    it('installing again changes nothing: no second user, the same settings, and a setting the operator added is kept', () => {
      const box = pairedOn(A, { inventory: true });
      const first = install(box, release(box, B, { inventory: true }));
      expect(first.status, first.out).toBe(0);
      expect(first.calls.filter((c) => c.startsWith('useradd '))).toEqual([]); // the unpaired install made the user
      writeFileSync(envFile(box), `${readFileSync(envFile(box), 'utf8')}META_LISTER_INVENTORY_MIN_AVAILABLE_MIB=900\n`);
      const before = readFileSync(dropIn(box), 'utf8');
      const again = install(box, release(box, B, { inventory: true }));
      expect(again.status, again.out).toBe(0);
      expect(again.calls.filter((c) => c.startsWith('useradd '))).toEqual([]);
      expect(settings(box)).toEqual([
        'META_LISTER_INVENTORY_CLOUD_URL=https://cloud.example.ts.net:9444',
        'META_LISTER_INVENTORY_DEVICE_ID=dev_0stub1',
        'META_LISTER_INVENTORY_STATE_DIR=/var/lib/meta-lister-inventory',
        'META_LISTER_INVENTORY_MIN_AVAILABLE_MIB=900',
      ]);
      expect(readFileSync(envFile(box), 'utf8').match(/^# Written by/gm)).toHaveLength(1);
      expect(readFileSync(dropIn(box), 'utf8')).toBe(before);
      expect(agentRuns(box)).toBe(true);
    });

    it('a setup that fails (the user would be root) does not fail the worker install: the agent is left stopped and disabled', () => {
      const box = pairedOn(A);
      const run = install(box, release(box, B, { inventory: true }), { STUB_INVENTORY_UID: '0' });
      expect(run.status, run.out).toBe(0);
      expect(run.stderr).toContain('it must be an ordinary system user, never root');
      expect(run.stderr).toContain('the inventory agent was not set up');
      expect(run.calls).toContain('systemctl disable --now meta-lister-inventory.service');
      expect(run.calls).not.toContain('systemctl restart meta-lister-inventory.service');
      expect(existsSync(dropIn(box))).toBe(false);
      expect(linkName(box, 'current')).toBe(B);
      expect(workerRuns(box)).toBe(true);
    });

    it('an agent that does not stay running is a warning; the worker runs on the new release', () => {
      const box = pairedOn(A);
      const run = install(box, release(box, B, { inventory: true }), { STUB_INVENTORY_DOWN: '1' });
      expect(run.status, run.out).toBe(0);
      expect(run.stderr).toContain('the inventory agent did not stay running');
      expect(run.stderr).toContain('the inventory agent did not start');
      expect(linkName(box, 'current')).toBe(B);
      expect(workerRuns(box)).toBe(true);
    });

    it('an upgrade to a release without the agent removes the unit and the drop-in and keeps the settings', () => {
      const box = pairedOn(A);
      expect(install(box, release(box, B, { inventory: true })).status).toBe(0);
      const run = install(box, release(box, 'meta-lister-platform-0.1.2-ccccccc'));
      expect(run.status, run.out).toBe(0);
      expect(existsSync(unitFile(box))).toBe(false);
      expect(existsSync(dropIn(box))).toBe(false);
      expect(existsSync(envFile(box))).toBe(true);
      const at = (call: string) => run.calls.indexOf(call);
      expect(at('systemctl disable --now meta-lister-inventory.service')).toBeGreaterThan(-1);
      expect(at('systemctl disable --now meta-lister-inventory.service')).toBeLessThan(at('systemctl restart meta-lister-worker.service'));
      expect(agentRuns(box)).toBe(false);
      expect(workerRuns(box)).toBe(true);
    });

    it('rollback to a release without the agent: unit and drop-in go before the old worker starts', () => {
      const box = pairedOn(A);
      expect(install(box, release(box, B, { inventory: true })).status).toBe(0);
      expect(agentRuns(box)).toBe(true);
      const run = rollback(box);
      expect(run.status, run.out).toBe(0);
      expect(linkName(box, 'current')).toBe(A);
      expect(existsSync(unitFile(box))).toBe(false);
      expect(existsSync(dropIn(box))).toBe(false);
      expect(existsSync(envFile(box))).toBe(true);
      const at = (call: string) => run.calls.indexOf(call);
      expect(at('systemctl disable --now meta-lister-inventory.service')).toBeGreaterThan(-1);
      expect(at('systemctl disable --now meta-lister-inventory.service')).toBeLessThan(at('systemctl restart meta-lister-worker.service'));
      expect(run.stdout).toContain('that release has no inventory agent');
      expect(agentRuns(box)).toBe(false);
      expect(workerRuns(box)).toBe(true);
    });

    it('rollback to a release that carries the agent: its own unit is installed again, the worker starts first, then the agent', () => {
      const box = pairedOn(A, { inventory: true });
      expect(install(box, release(box, B, { inventory: true })).status).toBe(0);
      rmSync(unitFile(box));
      const run = rollback(box);
      expect(run.status, run.out).toBe(0);
      expect(linkName(box, 'current')).toBe(A);
      expect(existsSync(unitFile(box))).toBe(true);
      expect(readFileSync(dropIn(box), 'utf8')).toContain('Environment=META_LISTER_INVENTORY_UID=991\n');
      const at = (call: string) => run.calls.indexOf(call);
      expect(at('systemctl restart meta-lister-worker.service')).toBeGreaterThan(-1);
      expect(at('systemctl restart meta-lister-inventory.service')).toBeGreaterThan(at('systemctl restart meta-lister-worker.service'));
      expect(agentRuns(box)).toBe(true);
    });
  });
});
