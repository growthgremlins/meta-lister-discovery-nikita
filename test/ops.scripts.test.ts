import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/shared/crypto.js';
import { BrowserModeConfigError, resolveBrowserMode } from '../src/worker/browser_mode.js';
import { loadExtensionSpecFromEnv } from '../src/worker/extension/production_spec.js';
import { parseFacebookConfig } from '../src/worker/facebook_config.js';

/**
 * Checks for the bash scripts under ops/ that run on the G10 host and inside the VM. They cannot run on this Windows
 * PC, so this file runs what Git Bash can run (helpers, argument handling, --render-only) and checks the rest
 * statically. Later tasks append describe blocks at the end of this file and reuse the helpers below.
 */

const root = process.cwd();
const posix = (p: string) => p.split(path.sep).join('/');
const rel = (p: string) => posix(path.relative(root, p));
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
/** On a Linux CI runner that runs as root, scripts would get past require_root and change the machine: skip those. */
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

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

interface BashResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Runs a bash snippet from the repo root. Pass paths through posix() so Git Bash tools understand them. */
function bash(script: string): BashResult {
  const r = spawnSync(bashPath(), ['-c', script], { cwd: root, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function tmp(): string {
  return mkdtempSync(path.join(tmpdir(), 'meta-lister-ops-'));
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(full) : [full];
  });
}

const allOpsFiles = () => filesUnder(path.join(root, 'ops'));
const shellScripts = () => allOpsFiles().filter((file) => file.endsWith('.sh'));

describe('ops/lib/common.sh', () => {
  const lib = 'source ops/lib/common.sh';

  function checksumCase(sumsText: (hash: string) => string, fileName: string, contents: string, changeTo?: string): BashResult {
    const dir = tmp();
    writeFileSync(path.join(dir, fileName), changeTo ?? contents);
    writeFileSync(path.join(dir, 'SUMS'), sumsText(sha256Hex(contents)));
    return bash(`${lib}; verify_sha256 '${posix(dir)}/SUMS' '${posix(dir)}/${fileName}'`);
  }

  it('verify_sha256 accepts a file that matches its line in an Ubuntu-style SHA256SUMS', () => {
    const r = checksumCase((h) => `${'0'.repeat(64)} *other.img\n${h} *image.img\n`, 'image.img', 'pretend disk image\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('checksum OK: image.img');
  });

  it('verify_sha256 accepts the two-space format of nodejs.org SHASUMS256.txt', () => {
    const r = checksumCase((h) => `${h}  node.tar.xz\n`, 'node.tar.xz', 'pretend node\n');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('checksum OK: node.tar.xz');
  });

  it('verify_sha256 refuses a file whose bytes changed', () => {
    const r = checksumCase((h) => `${h} *image.img\n`, 'image.img', 'original\n', 'tampered\n');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('checksum mismatch for image.img');
  });

  it('verify_sha256 refuses a file that is not in the list', () => {
    const r = checksumCase((h) => `${h} *something-else.img\n`, 'image.img', 'pretend disk image\n');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('expected exactly one checksum line for image.img');
  });

  it('validate_ssh_keys counts public keys and skips comments, blank lines and CRLF endings', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'keys'), '# admin keys\nssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly founder-a@devpc\n\nssh-rsa AAAAB3NzaC1yc2EAAAADAQABFake second\r\n');
    const r = bash(`${lib}; validate_ssh_keys '${posix(dir)}/keys'`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('2');
  });

  it('validate_ssh_keys refuses private keys, other text and files without a key, without echoing them', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'private'), '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\n');
    writeFileSync(path.join(dir, 'junk'), 'ssh-ed25519 AAAAgood one\nhunter2-not-a-key\n');
    writeFileSync(path.join(dir, 'empty'), '\n# nothing here\n');
    const priv = bash(`${lib}; validate_ssh_keys '${posix(dir)}/private'`);
    expect(priv.status).toBe(1);
    expect(priv.stderr).toContain('PRIVATE key');
    const junk = bash(`${lib}; validate_ssh_keys '${posix(dir)}/junk'`);
    expect(junk.status).toBe(1);
    expect(junk.stderr).toContain('line 2 is not an SSH public key');
    expect(junk.stderr).not.toContain('hunter2');
    const empty = bash(`${lib}; validate_ssh_keys '${posix(dir)}/empty'`);
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('no SSH public key found');
  });

  it('need_value passes a value through and stops when it is missing', () => {
    expect(bash(`${lib}; need_value --cloud http://x:8080`).stdout).toBe('http://x:8080');
    const missing = bash(`${lib}; need_value --cloud ''`);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('--cloud needs a value');
  });

  it.skipIf(isRoot)('require_root explains how to run as root', () => {
    const r = bash(`${lib}; require_root`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('run this with sudo');
  });
});

describe('every ops shell script', () => {
  it('is LF-only bash, in strict mode outside the library, mawk-safe, and passes bash -n', () => {
    const scripts = shellScripts();
    expect(scripts.map(rel)).toContain('ops/lib/common.sh');
    for (const file of scripts) {
      const name = rel(file);
      const text = readFileSync(file, 'utf8');
      expect(text.includes('\r'), `${name} has Windows line endings`).toBe(false);
      expect(text.startsWith('#!/usr/bin/env bash\n'), `${name} must start with #!/usr/bin/env bash`).toBe(true);
      if (!name.startsWith('ops/lib/')) expect(text, `${name} must use strict mode`).toContain('\nset -euo pipefail\n');
      expect(text, `${name}: Ubuntu's awk is mawk, which has no \\s`).not.toMatch(/awk[^\n]*\\s/);
      const syntax = spawnSync(bashPath(), ['-n', name], { cwd: root, encoding: 'utf8' });
      expect(syntax.status, `${name}: ${syntax.stderr}`).toBe(0);
    }
  });

  it('never pipes into grep -q: under pipefail, grep stopping at its first match makes the writer fail (exit 141)', () => {
    // Seen on the G10 on 2026-11-07: `virsh net-info default | grep -qE '^Active:...yes'` returned 141 in 4 of 5 runs,
    // so setup-host.sh took the running network for a stopped one and died at step 7. Let grep read everything instead:
    // `... | grep -E 'pattern' >/dev/null`.
    for (const file of shellScripts()) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (line.trimStart().startsWith('#')) return;
          expect(line, `${rel(file)}:${i + 1}`).not.toMatch(/\|\s*grep\b[^|]*?\s(-[A-Za-z]*q[A-Za-z]*|--quiet)(\s|$)/);
        });
    }
  });

  it('nothing under ops/ exposes the browser debugging protocol or forwards a port into the box', () => {
    // A host firewall rule that narrows SSH to named addresses stays possible (owner decision 2), so plain
    // "ufw allow" is not banned; forwarding traffic in from outside is.
    for (const file of allOpsFiles()) {
      expect(readFileSync(file, 'utf8'), rel(file)).not.toMatch(/remote-debugging|DNAT|PREROUTING|port[ -]?forward/i);
    }
  });
});

describe('host scripts (setup-host.sh, record-host.sh)', () => {
  it('print their usage and refuse unknown options without needing root', () => {
    for (const script of ['ops/host/setup-host.sh', 'ops/host/record-host.sh']) {
      const help = bash(`bash ${script} --help`);
      expect(help.status, `${script}: ${help.stderr}`).toBe(0);
      expect(help.stdout, script).toContain('Usage: sudo bash');
      const bad = bash(`bash ${script} --no-such-option`);
      expect(bad.status, script).toBe(1);
      expect(bad.stderr, script).toContain('unknown option: --no-such-option');
    }
  });

  it.skipIf(isRoot)('setup-host.sh stops when it is not run as root', () => {
    const r = bash('bash ops/host/setup-host.sh');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('run this with sudo');
  });

  it('setup-host.sh checks virtualization, validates KVM and keeps VM shutdowns clean', () => {
    const s = read('ops/host/setup-host.sh');
    // The range check leaves out libvirt's own bridge: after the first run virbr0 holds 192.168.122.1, and a second
    // run must not stop on it.
    expect(s).toContain("ip -4 -o addr show scope global | awk '$2 != \"virbr0\" {print $4}' | grep '^192\\.168\\.122\\.' >/dev/null");
    for (const needle of [
      "grep -c -E 'svm|vmx' /proc/cpuinfo",
      'lvextend -r -l +100%FREE',
      'qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst osinfo-db dnsmasq-base xorriso',
      'virt-host-validate qemu',
      "grep ': FAIL' >/dev/null",
      'virsh net-autostart default',
      'ON_BOOT=ignore',
      'ON_SHUTDOWN=shutdown',
      'systemctl enable libvirt-guests.service',
      'PasswordAuthentication no',
      'sshd -t',
    ]) {
      expect(s, needle).toContain(needle);
    }
  });
});

describe('record-host.sh reading lscpu', () => {
  it('takes the thread count from the "CPU(s):" line, not from "CPU(s) scaling MHz"', () => {
    // Seen on the G10 on 2026-11-07: the report said "4 / 111%" because the scaling line came last and won.
    const line = read('ops/host/record-host.sh').split('\n').find((l) => l.startsWith('row "Cores per socket / threads"'))!;
    const program = /awk -F': \+' '([^']+)'/.exec(line)![1]!;
    const lscpu = 'CPU(s):                                  8\nThread(s) per core:                      2\nCore(s) per socket:                      4\nCPU(s) scaling MHz:                      66%\n';
    const r = spawnSync(bashPath(), ['-c', `awk -F': +' '${program}'`], { input: lscpu, encoding: 'utf8' });
    expect(r.stdout.trim()).toBe('4 / 8');
  });
});

describe('VM creation (create-vm.sh --render-only)', () => {
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTestsOnly founder-a@devpc';
  const QUOTED = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABFake it's: mine";

  function render(keysText: string): { r: BashResult; out: string } {
    const dir = tmp();
    writeFileSync(path.join(dir, 'keys.pub'), keysText);
    const out = path.join(dir, 'out');
    return { r: bash(`bash ops/host/create-vm.sh --ssh-key-file '${posix(dir)}/keys.pub' --render-only '${posix(out)}'`), out };
  }

  it('writes first-boot files with the public keys, safely quoted, and no password of any kind', () => {
    const { r, out } = render(`${KEY}\n# a comment\n${QUOTED}\n`);
    expect(r.status, r.stderr).toBe(0);
    const userData = readFileSync(path.join(out, 'user-data'), 'utf8');
    expect(userData.split('\n')[0]).toBe('#cloud-config');
    expect(userData).toContain(`      - '${KEY}'\n`);
    expect(userData).toContain("      - 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABFake it''s: mine'\n");
    expect(userData).not.toContain('__');
    expect(userData).toContain('hostname: meta-lister-vm\n');
    expect(userData).toContain('ssh_pwauth: false\n');
    expect(userData).toContain('    lock_passwd: true\n');
    // adm and systemd-journal let the admin user read the worker's logs with plain journalctl.
    expect(userData).toContain('    groups: [adm, systemd-journal, sudo]\n');
    expect(userData).toContain('  - [touch, /etc/cloud/cloud-init.disabled]\n');
    expect(userData).not.toMatch(/^\s*(passwd|password|plain_text_passwd|hashed_passwd|chpasswd)\s*:/m);
    expect(readFileSync(path.join(out, 'meta-data'), 'utf8')).toBe('instance-id: meta-lister-vm-01\nlocal-hostname: meta-lister-vm\n');
  });

  it('prints the exact virt-install command: NAT network, fixed MAC, thin virtio disk, autostart, no screen', () => {
    const { r } = render(`${KEY}\n`);
    expect(r.status, r.stderr).toBe(0);
    for (const part of [
      'virt-install --name meta-lister-vm --memory 12288 --vcpus 6 --cpu host-passthrough --osinfo ubuntu24.04 --import',
      '--disk path=/var/lib/libvirt/images/meta-lister-vm.qcow2,format=qcow2,bus=virtio,cache=none,discard=unmap',
      '--network network=default,model=virtio,mac=52:54:00:d2:e1:01',
      '--channel unix,target.type=virtio,target.name=org.qemu.guest_agent.0',
      '--graphics none --autostart --noautoconsole',
    ]) {
      expect(r.stdout, part).toContain(part);
    }
    // The OS list is read in full before searching it: with pipefail, `virt-install ... | grep -q` can fail at random
    // when grep stops reading early, and that would switch to the ubuntu22.04 fallback by mistake.
    const script = read('ops/host/create-vm.sh');
    expect(script).toContain('OS_LIST="$(virt-install --osinfo list 2>/dev/null || true)"');
    expect(script).not.toMatch(/--osinfo list[^\n|]*\|\s*grep/);
  });

  it('ends the first boot with a power-off and starts the VM again with its final settings', () => {
    // Seen on the G10 on 2026-11-07: virt-install runs the first boot in its install mode, where a reboot ends the VM,
    // and the script did not wait for that, so the first reboot of a new VM (runbook step 13) left it shut off.
    const { r, out } = render(`${KEY}\n`);
    expect(r.status, r.stderr).toBe(0);
    const userData = readFileSync(path.join(out, 'user-data'), 'utf8');
    expect(userData).toMatch(/\npower_state:\n {2}mode: poweroff\n/);
    expect(userData).toContain('  condition: true\n');
    const script = read('ops/host/create-vm.sh');
    const install = script.indexOf('"${VIRT_INSTALL[@]}"');
    const wait = script.indexOf('= "shut off" ]; then FIRST_BOOT_DONE=1');
    const start = script.indexOf('virsh start "$NAME"');
    const address = script.indexOf('log "waiting for the VM to come up"');
    expect(wait, 'waits for the first boot to switch the VM off').toBeGreaterThan(install);
    expect(start, 'then starts it again').toBeGreaterThan(wait);
    expect(address, 'and only then waits for its address').toBeGreaterThan(start);
    expect(script).toContain('virsh detach-disk "$NAME" "$SEED" --config');
  });

  it('refuses a private key, a file without keys, a missing --ssh-key-file and a bad number', () => {
    const priv = render('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n');
    expect(priv.r.status).toBe(1);
    expect(priv.r.stderr).toContain('PRIVATE key');
    const none = render('# no keys here\n');
    expect(none.r.status).toBe(1);
    expect(none.r.stderr).toContain('no SSH public key found');
    const missing = bash('bash ops/host/create-vm.sh --render-only x');
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('--ssh-key-file');
    const badNumber = bash('bash ops/host/create-vm.sh --ssh-key-file x --memory-mib 12G --render-only x');
    expect(badNumber.status).toBe(1);
    expect(badNumber.stderr).toContain('not a whole number: 12G');
  });
});

describe('worker in the VM (install-worker.sh, meta-lister-worker.service, pair-worker.sh, record-vm.sh)', () => {
  const unit = () => read('ops/vm/meta-lister-worker.service');
  const installer = () => read('ops/vm/install-worker.sh');

  it('the service runs the compiled worker as its own user, hardened, and restarts it by itself', () => {
    const lines = unit().split('\n');
    for (const line of [
      'User=meta-lister-worker',
      'Group=meta-lister-worker',
      'WorkingDirectory=/var/lib/meta-lister-worker',
      'Restart=always',
      'RestartSec=10',
      'RestartPreventExitStatus=2',
      'KillMode=mixed',
      'TimeoutStopSec=60',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateTmp=yes',
      'ReadWritePaths=/var/lib/meta-lister-worker',
      'UMask=0077',
      'WantedBy=multi-user.target',
    ]) {
      expect(lines, line).toContain(line);
    }
    expect(lines).toContain('ExecStart=/usr/local/bin/node --disable-warning=ExperimentalWarning --enable-source-maps /opt/meta-lister-platform/current/dist/worker/main.js run');
  });

  it('the service sets exactly the META_LISTER_* variables src/worker/main.ts reads', () => {
    // main.ts reads its settings from env; D70's INBOX_VIA is read where the inbox adapter loads.
    const readByWorker = [
      ...read('src/worker/main.ts').matchAll(/env\['(META_LISTER_[A-Z_]+)'\]/g),
      ...read('src/worker/adapters/facebook_inbox_read.ts').matchAll(/process\.env\['(META_LISTER_[A-Z_]+)'\]/g),
    ].map((m) => m[1]!);
    const setByUnit = [...unit().matchAll(/^Environment=(META_LISTER_[A-Z_]+)=/gm)].map((m) => m[1]!);
    expect(readByWorker.length).toBeGreaterThan(0);
    expect([...new Set(setByUnit)].sort()).toEqual([...new Set(readByWorker)].sort());
  });

  it('the unit and the installer agree on the data folder, the browsers folder and a supported Node version', () => {
    const u = unit();
    const s = installer();
    expect(u).toContain('Environment=META_LISTER_DATA_DIR=/var/lib/meta-lister-worker\n');
    expect(s).toContain('DATA_DIR="/var/lib/meta-lister-worker"');
    expect(u).toContain('Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright\n');
    expect(s).toContain('BROWSERS_DIR="/opt/meta-lister-platform/ms-playwright"');
    const node = /^NODE_VERSION="(\d+)\.(\d+)\.(\d+)"$/m.exec(s);
    expect(node, 'NODE_VERSION line').not.toBeNull();
    expect(Number(node![1])).toBe(22); // package.json engines: ">=22.13 <23"
    expect(Number(node![2])).toBeGreaterThanOrEqual(13);
  });

  it('the installer verifies every download, installs runtime packages only and fixes file modes', () => {
    const s = installer();
    for (const needle of [
      'verify_sha256 "$TARBALL.sha256" "$TARBALL"',
      'verify_sha256 "$work/SHASUMS256.txt" "$work/$NODE_TAR"',
      'npm ci --omit=dev --ignore-scripts',
      'playwright install --with-deps chromium',
      '--no-same-owner --no-same-permissions',
      'chmod -R u=rwX,go=rX "$STAGE"',
      'useradd --system',
      'install -d -m 0700 -o "$SERVICE_USER"',
      '"test_fixtures": true',
    ]) {
      expect(s, needle).toContain(needle);
    }
    // Playwright records the folder it installs from and later deletes browsers no existing folder refers to, so a new
    // release must be in its final folder before Chromium is installed. (A reinstall of the running release installs
    // beside it, in a folder Playwright already knows by its final name: test/ops.install-worker.test.ts.)
    const moved = s.indexOf('mv "$STAGE" "$FINAL"\n  INSTALL_DIR="$FINAL"');
    const chromium = s.indexOf('(cd "$INSTALL_DIR" && HOME=/root PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR" ./node_modules/.bin/playwright install --with-deps chromium)');
    expect(moved, 'mv "$STAGE" "$FINAL", then INSTALL_DIR="$FINAL"').toBeGreaterThan(-1);
    expect(chromium, 'playwright install from "$INSTALL_DIR"').toBeGreaterThan(-1);
    expect(moved).toBeLessThan(chromium);
    expect(s).not.toContain('(cd "$STAGE" &&');
  });

  it('pairing and the cloud check trust the pilot-cloud CA when it is installed, and only then', () => {
    const pair = read('ops/vm/pair-worker.sh');
    expect(pair).toContain('PILOT_CA="/etc/meta-lister/pilot-ca.crt"');
    expect(pair).toContain('curl -fsS --max-time 10 "${CURL_CA[@]}" "$CLOUD/healthz"');
    expect(pair).toContain('runuser -u meta-lister-worker -- env "${NODE_CA[@]}" /usr/local/bin/node');
    expect(read('ops/vm/record-vm.sh')).toContain('if [ -f /etc/meta-lister/pilot-ca.crt ]; then CURL_CA=(--cacert /etc/meta-lister/pilot-ca.crt); fi');
  });

  it.skipIf(isRoot)('the VM scripts check their arguments before asking for root', () => {
    const noFile = bash('bash ops/vm/install-worker.sh');
    expect(noFile.status).toBe(1);
    expect(noFile.stderr).toContain('give the release file');
    expect(bash('bash ops/vm/install-worker.sh /tmp/something-else.tar.gz').stderr).toContain('not a Meta Lister Platform release file');
    const noCloud = bash('bash ops/vm/pair-worker.sh');
    expect(noCloud.status).toBe(1);
    expect(noCloud.stderr).toContain('give the cloud address');
    expect(bash('bash ops/vm/pair-worker.sh --cloud').stderr).toContain('--cloud needs a value');
    expect(bash('bash ops/vm/pair-worker.sh --cloud http://192.168.1.50:8080').stderr).toContain('run this with sudo');
    for (const script of ['ops/vm/install-worker.sh', 'ops/vm/pair-worker.sh', 'ops/vm/record-vm.sh']) {
      const help = bash(`bash ${script} --help`);
      expect(help.status, script).toBe(0);
      expect(help.stdout, script).toContain('Usage: sudo bash');
    }
  });
});

describe('test-account sign-in wrapper (enroll-test-account.sh, TEST FIXTURE)', () => {
  it.skipIf(isRoot)('checks its arguments and the account id before asking for root or a password', () => {
    expect(bash('bash ops/testing/enroll-test-account.sh').stderr).toContain('give --account, --base-url and --username');
    const badId = bash('bash ops/testing/enroll-test-account.sh --account ../../etc --base-url http://x:4100 --username sam');
    expect(badId.status).toBe(1);
    expect(badId.stderr).toContain('not an account id: ../../etc');
    expect(bash('bash ops/testing/enroll-test-account.sh --account acc_0abc --base-url http://x:4100 --username sam').stderr).toContain('run this with sudo');
  });

  it('passes the TEST password on stdin, never in arguments or the environment', () => {
    const s = read('ops/testing/enroll-test-account.sh');
    expect(s).toContain('read -r -s -p');
    expect(s).toContain(`printf '%s' "$TM_PASSWORD" | runuser -u meta-lister-worker`);
    expect(s).not.toMatch(/TESTMARKET_FIXTURE_PASSWORD|--password/);
  });
});

describe('Option 1b pilot wrappers (ops/pilot-linux)', () => {
  // These run on cloudhost, in Docker; this PC has no Docker. A stub `docker` on PATH records every call (one argument
  // per line) and, for `docker run`, the value each `-e NAME` would hand the container and the files in a `-v ...:/data`
  // mount. Stub `cp`, `mv` and `curl` add their calls to the same log (tagged `[cp]`, `[mv]`, `[curl]`), so the order of
  // steps shows; `cp` and `mv` then do the real work, `curl` contacts nothing. HOME is a temp folder laid out like
  // cloudhost's ~/meta-lister-pilot. Nothing here starts a container or contacts cloudhost.
  const IMAGE = 'meta-lister-pilot:stub0001';
  const LAN_IP = '192.168.50.23';
  const SECRETS: Record<string, string> = {
    PILOT_ADMIN_EMAIL: 'ops@example.test',
    PILOT_ADMIN_PASSWORD: 'adminPw7Qz1Lm9XcV2bN4kR8tY6',
    PILOT_TENANT_ADMIN_EMAIL: 'ops+dealer@example.test',
    PILOT_TENANT_ADMIN_PASSWORD: 'tenantPw3Hj5Kd8Wq1Zx7Cv2Bn9M',
    TESTMARKET_CONTROL_TOKEN: 'tmToken9Pl2Ok4Ij6Uh8Yg1Tf3Rd5Es7Wa0Qz',
    PILOT_TESTMARKET_PASSWORD: 'testPw5Rt7Yu9Io2Pa4Sd6Fg8Hj1',
  };
  const SECRET_VALUES = ['PILOT_ADMIN_PASSWORD', 'PILOT_TENANT_ADMIN_PASSWORD', 'TESTMARKET_CONTROL_TOKEN', 'PILOT_TESTMARKET_PASSWORD'].map((k) => SECRETS[k]!);
  const END = '--- end of call ---';
  const STUB = `#!/usr/bin/env bash
set -euo pipefail
{ printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_DOCKER_LOG"
case "\${1:-}" in
  inspect)
    case "$*" in
      *'{{.State.Running}}'*) echo "\${STUB_CLOUD_RUNNING:-true}" ;;
      *'{{.Config.Image}}'*) echo '${IMAGE}' ;;
      *) echo "stub docker: unexpected inspect: $*" >&2; exit 1 ;;
    esac ;;
  run)
    prev=''
    detached=''
    for a in "$@"; do
      if [ "$prev" = -e ] && [[ "$a" != *=* ]]; then printf '%s=%s\\n' "$a" "\${!a-<unset>}" >>"$STUB_DOCKER_ENV"; fi
      if [ "$prev" = -v ] && [[ "$a" == *:/data ]]; then (cd "\${a%:/data}" && find . -type f | sort) >>"$STUB_DOCKER_SEEN"; fi
      if [ "$a" = -d ]; then detached=1; fi
      prev="$a"
    done
    if [ -n "$detached" ]; then echo 0123456789abcdef; exit 0; fi
    exit "\${STUB_RUN_EXIT:-0}" ;;
  logs) [ -n "\${STUB_LOGS_SILENT:-}" ] || echo '{"level":"info","msg":"cloud listening","url":"http://127.0.0.1:18443"}' ;;
  stop | start | rm) printf '%s\\n' "\${@: -1}" ;;
  *) echo "stub docker: unexpected command: $*" >&2; exit 1 ;;
esac
`;
  /** cp and mv: log, then the real command (the stub folder is first on PATH). STUB_CP_FAIL: copy, then fail. */
  const toolStub = (tool: 'cp' | 'mv') => `#!/usr/bin/env bash
set -euo pipefail
{ echo '[${tool}]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_DOCKER_LOG"
PATH="\${PATH#*:}" ${tool} "$@"
if [ '${tool}' = cp ] && [ -n "\${STUB_CP_FAIL:-}" ]; then echo 'cp: simulated failure (disk full)' >&2; exit 1; fi
`;
  const CURL_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ echo '[curl]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_DOCKER_LOG"
[ "\${STUB_CURL_EXIT:-0}" = 0 ] || exit "$STUB_CURL_EXIT"
echo '{"ok":true}'
`;

  interface Pilot {
    home: string;
    folder: string;
    bin: string;
    log: string;
    envLog: string;
    seenLog: string;
  }

  interface WrapperRun extends BashResult {
    /** Every logged step in order: docker calls, and `[cp]`, `[mv]`, `[curl]` calls. */
    steps: string[][];
    /** The docker calls only. */
    calls: string[][];
    runs: string[][];
    passedEnv: string[];
    /** Files (./relative) in the `-v ...:/data` mount at the moment of `docker run`. */
    seen: string[];
    logText: string;
  }

  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  /** The path as the scripts see it in bash (Git Bash shows the Windows temp folder as /tmp). */
  const canon = (dir: string) => bash(`cd ${quote(posix(dir))} && pwd -P`).stdout.trim();
  const uidGid = () => bash('echo "$(id -u):$(id -g)"').stdout.trim();
  const pairAt = (argv: string[], flag: string, value: string) => argv.some((a, i) => a === flag && argv[i + 1] === value);

  function pilot(): Pilot {
    const home = tmp();
    const folder = path.join(home, 'meta-lister-pilot');
    mkdirSync(path.join(folder, 'data', 'tls'), { recursive: true });
    writeFileSync(path.join(folder, 'lan-ip'), `${LAN_IP}\n`);
    writeFileSync(path.join(folder, 'secrets.env'), Object.entries(SECRETS).map(([k, v]) => `${k}=${v}\n`).join(''));
    // A data folder and its backups hold what the cloud keeps: database, lease-signing key, certificates (ca.key
    // included), seed state. A marker file tells the copies apart.
    const dataFolder = (dir: string, marker: string) => {
      mkdirSync(path.join(dir, 'pglite'), { recursive: true });
      mkdirSync(path.join(dir, 'tls'), { recursive: true });
      writeFileSync(path.join(dir, 'pglite', 'PG_VERSION'), '17\n');
      writeFileSync(path.join(dir, 'lease-signing-key.json'), '{"privateKeyPem":"stub lease key"}\n');
      writeFileSync(path.join(dir, 'pilot-seed.json'), '{"dealershipId":"dlr_stub"}\n');
      for (const f of ['ca.crt', 'ca.key', 'server.crt', 'server.key']) writeFileSync(path.join(dir, 'tls', f), `stub ${f}\n`);
      writeFileSync(path.join(dir, `marker-${marker}`), `${marker}\n`);
    };
    dataFolder(path.join(folder, 'data'), 'live');
    writeFileSync(path.join(folder, 'data', 'tls', 'ca.crt'), 'stub pilot CA\n');
    for (const ts of ['20261107-120000', '20261107-180000', '20261108-000000']) dataFolder(path.join(folder, 'backups', ts), ts);
    // backup.sh writes its "ok" line after the copy: 20261108-000000 has none yet, so it is still being copied.
    writeFileSync(
      path.join(folder, 'backup.log'),
      [
        '2026-11-07T12:00:41+00:00 backup backups/20261107-120000 ok',
        'Error response from daemon: No such container: meta-lister-cloud',
        '2026-11-07T18:00:39+00:00 backup backups/20261107-180000 ok',
        '',
      ].join('\n'),
    );
    const work = tmp();
    const bin = path.join(work, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'docker'), STUB, { mode: 0o755 });
    writeFileSync(path.join(bin, 'cp'), toolStub('cp'), { mode: 0o755 });
    writeFileSync(path.join(bin, 'mv'), toolStub('mv'), { mode: 0o755 });
    writeFileSync(path.join(bin, 'curl'), CURL_STUB, { mode: 0o755 });
    return {
      home,
      folder,
      bin,
      log: path.join(work, 'docker-calls.log'),
      envLog: path.join(work, 'docker-env.log'),
      seenLog: path.join(work, 'docker-seen.log'),
    };
  }

  function wrapper(p: Pilot, script: string, args: string[], opts: { env?: Record<string, string>; cwd?: string; stdin?: string } = {}): WrapperRun {
    writeFileSync(p.log, '');
    writeFileSync(p.envLog, '');
    writeFileSync(p.seenLog, '');
    const env = { STUB_DOCKER_LOG: posix(p.log), STUB_DOCKER_ENV: posix(p.envLog), STUB_DOCKER_SEEN: posix(p.seenLog), ...opts.env };
    const stdin = opts.stdin === undefined ? '' : `printf '%s\\n' ${quote(opts.stdin)} | `;
    const r = bash(
      [
        `export HOME="$(cd ${quote(posix(p.home))} && pwd -P)"`,
        `export PATH="$(cd ${quote(posix(p.bin))} && pwd -P):$PATH"`,
        ...Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`),
        `cd ${quote(posix(opts.cwd ?? root))}`,
        `${stdin}bash ${quote(`${posix(root)}/ops/pilot-linux/${script}`)} ${args.map(quote).join(' ')}`,
      ].join('\n'),
    );
    const logText = readFileSync(p.log, 'utf8');
    const steps = logText
      .split(`${END}\n`)
      .filter((c) => c !== '')
      .map((c) => c.split('\n').slice(0, -1));
    const calls = steps.filter((c) => !/^\[\w+\]$/.test(c[0] ?? ''));
    const passedEnv = readFileSync(p.envLog, 'utf8').split('\n').filter((line) => line !== '');
    const seen = readFileSync(p.seenLog, 'utf8').split('\n').filter((line) => line !== '');
    return { ...r, steps, calls, runs: calls.filter((c) => c[0] === 'run'), passedEnv, seen, logText };
  }

  /** The arguments from the image on: what the container runs. Every docker option must come before the image. */
  function command(argv: string[]): string[] {
    const at = argv.indexOf(IMAGE);
    expect(at, `image ${IMAGE} in ${argv.join(' ')}`).toBeGreaterThan(0);
    argv.forEach((a, i) => {
      if (a === '-e' || a === '-v') expect(i, `${a} ${argv[i + 1]} before the image`).toBeLessThan(at);
    });
    return argv.slice(at);
  }

  it('demo.sh runs scripts/pilot-demo.ts in one container of the running cloud image, secrets passed by name only', () => {
    const p = pilot();
    const home = canon(p.home);
    const r = wrapper(p, 'demo.sh', ['status']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toContainEqual(['inspect', '-f', '{{.Config.Image}}', 'meta-lister-cloud']);
    expect(r.runs).toHaveLength(1);
    const argv = r.runs[0]!;
    expect(argv).toContain('--rm');
    expect(pairAt(argv, '--network', 'host'), argv.join(' ')).toBe(true);
    expect(pairAt(argv, '--user', uidGid()), argv.join(' ')).toBe(true);
    for (const mount of [
      `${home}/meta-lister-pilot/data/tls/ca.crt:/ca.crt:ro`,
      `${home}/meta-lister-pilot/data/pilot-seed.json:/pilot-seed.json:ro`,
      `${home}/meta-lister-pilot/demo:/demo`,
    ]) {
      expect(pairAt(argv, '-v', mount), `-v ${mount} in ${argv.join(' ')}`).toBe(true);
    }
    expect(argv.filter((_, i) => argv[i - 1] === '-v')).toHaveLength(3);
    for (const setting of [
      'NODE_EXTRA_CA_CERTS=/ca.crt',
      `PILOT_CLOUD_URL=https://${LAN_IP}:8443`,
      `TESTMARKET_URL=http://${LAN_IP}:4100`,
      'PILOT_STATE_FILE=/pilot-seed.json',
    ]) {
      expect(pairAt(argv, '-e', setting), `-e ${setting}`).toBe(true);
    }
    for (const name of ['TESTMARKET_CONTROL_TOKEN', 'PILOT_TENANT_ADMIN_EMAIL', 'PILOT_TENANT_ADMIN_PASSWORD']) {
      expect(pairAt(argv, '-e', name), `-e ${name} by name`).toBe(true);
      expect(argv.some((a) => a.startsWith(`${name}=`)), `${name} has no value in the arguments`).toBe(false);
      expect(r.passedEnv, `docker hands ${name} to the container`).toContain(`${name}=${SECRETS[name]}`);
    }
    expect(command(argv)).toEqual([IMAGE, 'node', '--import', 'tsx', 'scripts/pilot-demo.ts', 'status']);
    // The /demo folder is made before docker runs, so it belongs to the user and not to root.
    expect(existsSync(path.join(p.folder, 'demo'))).toBe(true);
  });

  it('demo.sh passes extra arguments through verbatim', () => {
    const p = pilot();
    const publish = ['publish', '--vehicle', 'veh_x', '--account', 'sam.seller', '--wait'];
    expect(command(wrapper(p, 'demo.sh', publish).runs[0]!)).toEqual([IMAGE, 'node', '--import', 'tsx', 'scripts/pilot-demo.ts', ...publish]);
    const buyer = ['buyer', '--listing', 'lst_1', '--name', 'Pat Buyer', '--message', "Is it still available? It's $5 * 2"];
    const r = wrapper(p, 'demo.sh', buyer);
    expect(r.runs).toHaveLength(1);
    expect(command(r.runs[0]!)).toEqual([IMAGE, 'node', '--import', 'tsx', 'scripts/pilot-demo.ts', ...buyer]);
  });

  it('no value from secrets.env reaches docker arguments or the output; no data-folder mount, no published port', () => {
    const p = pilot();
    const home = canon(p.home);
    const evidence = path.join(tmp(), 'evidence');
    mkdirSync(evidence);
    const results = [
      wrapper(p, 'demo.sh', ['status']),
      wrapper(p, 'demo.sh', ['publish', '--vehicle', 'veh_x', '--account', 'sam.seller', '--wait']),
      wrapper(p, 'scan.sh', [posix(evidence)]),
      wrapper(p, 'admin.sh', ['devices']),
    ];
    for (const r of results) {
      expect(r.status, r.stderr).toBe(0);
      expect(r.runs).toHaveLength(1);
      for (const secret of SECRET_VALUES) {
        expect(r.logText.includes(secret), 'a secret value in docker arguments').toBe(false);
        expect(`${r.stdout}${r.stderr}`.includes(secret), 'a secret value in the output').toBe(false);
      }
      for (const arg of r.runs[0]!) {
        expect(arg.startsWith(`${home}/meta-lister-pilot/data:`), `live data folder mounted: ${arg}`).toBe(false);
        expect(arg === '-p' || arg === '--publish' || arg.startsWith('--publish='), `published port: ${arg}`).toBe(false);
      }
    }
  });

  it('demo.sh stops with a clear message and no container while meta-lister-cloud is not running', () => {
    const r = wrapper(pilot(), 'demo.sh', ['status'], { env: { STUB_CLOUD_RUNNING: 'false' } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('meta-lister-cloud is not running');
    expect(r.runs).toHaveLength(0);
  });

  it('demo.sh stops before the seed has written pilot-seed.json (docker would make a root-owned folder there)', () => {
    const p = pilot();
    const seed = path.join(p.folder, 'data', 'pilot-seed.json');
    rmSync(seed);
    const r = wrapper(p, 'demo.sh', ['status']);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('seed.sh');
    expect(r.runs).toHaveLength(0);
    expect(existsSync(seed)).toBe(false);
  });

  it("demo.sh's usage says --photos, --out and --screenshots take container paths under /demo", () => {
    const header = read('ops/pilot-linux/demo.sh')
      .split('\n')
      .filter((line) => line.startsWith('#'))
      .join('\n');
    for (const needle of ['Usage: bash demo.sh', '--photos', '--out', '--screenshots', '/demo', '~/meta-lister-pilot/demo']) {
      expect(header, needle).toContain(needle);
    }
  });

  it('scan.sh scans read-only with no network, using the newest finished backup; --backup overrides the choice', () => {
    const p = pilot();
    const home = canon(p.home);
    const parent = tmp();
    const evidence = path.join(parent, 'evidence');
    const notes = path.join(parent, 'day 2 notes');
    mkdirSync(evidence);
    mkdirSync(notes);
    const r = wrapper(p, 'scan.sh', [posix(evidence), posix(notes)]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.runs).toHaveLength(1);
    const argv = r.runs[0]!;
    expect(argv).toContain('--rm');
    expect(pairAt(argv, '--network', 'none'), argv.join(' ')).toBe(true);
    expect(pairAt(argv, '--network', 'host')).toBe(false);
    expect(pairAt(argv, '--user', uidGid())).toBe(true);
    // 20261108-000000 is newer but has no "ok" line in backup.log.
    expect(pairAt(argv, '-v', `${home}/meta-lister-pilot/backups/20261107-180000:/backup:ro`), argv.join(' ')).toBe(true);
    expect(pairAt(argv, '-v', `${canon(evidence)}:/scan/1-evidence:ro`), argv.join(' ')).toBe(true);
    expect(pairAt(argv, '-v', `${canon(notes)}:/scan/2-day_2_notes:ro`), argv.join(' ')).toBe(true);
    const mounts = argv.filter((_, i) => argv[i - 1] === '-v');
    expect(mounts).toHaveLength(3);
    expect(mounts.every((m) => m.endsWith(':ro')), mounts.join(' ')).toBe(true);
    expect(pairAt(argv, '-e', 'TESTMARKET_CONTROL_TOKEN')).toBe(true);
    expect(r.passedEnv).toContain(`TESTMARKET_CONTROL_TOKEN=${SECRETS['TESTMARKET_CONTROL_TOKEN']}`);
    expect(command(argv)).toEqual([IMAGE, 'node', '--import', 'tsx', 'scripts/pilot-secret-scan.ts', '--backup', '/backup', '/scan/1-evidence', '/scan/2-day_2_notes']);
    expect(r.stdout).toContain(`/scan/1-evidence is ${canon(evidence)}`);

    // --backup takes any backup, even one without its "ok" line; folders are relative to where scan.sh started.
    const chosen = wrapper(p, 'scan.sh', ['--backup', posix(path.join(p.folder, 'backups', '20261108-000000')), 'evidence'], { cwd: parent });
    expect(chosen.status, chosen.stderr).toBe(0);
    const chosenArgv = chosen.runs[0]!;
    expect(pairAt(chosenArgv, '-v', `${home}/meta-lister-pilot/backups/20261108-000000:/backup:ro`), chosenArgv.join(' ')).toBe(true);
    expect(pairAt(chosenArgv, '-v', `${canon(evidence)}:/scan/1-evidence:ro`), chosenArgv.join(' ')).toBe(true);
  });

  it("scan.sh exits with the scanner's exit code", () => {
    const p = pilot();
    const evidence = tmp();
    expect(wrapper(p, 'scan.sh', [posix(evidence)], { env: { STUB_RUN_EXIT: '1' } }).status).toBe(1);
    expect(wrapper(p, 'scan.sh', [posix(evidence)], { env: { STUB_RUN_EXIT: '0' } }).status).toBe(0);
  });

  it('scan.sh exits 2 without docker for a backup without pglite/, a missing folder, no folder or no finished backup', () => {
    const p = pilot();
    const evidence = tmp();
    const noPglite = tmp();
    const cases: Array<{ args: string[]; says: string; before?: () => void }> = [
      { args: ['--backup', posix(noPglite), posix(evidence)], says: 'no pglite folder' },
      { args: [posix(path.join(evidence, 'not-there'))], says: 'no such folder' },
      { args: ['--backup', posix(path.join(noPglite, 'not-there')), posix(evidence)], says: 'no such backup folder' },
      { args: [], says: 'give at least one folder' },
      { args: ['--backup'], says: '--backup needs a folder' },
      { args: ['--frobnicate', posix(evidence)], says: 'unknown option: --frobnicate' },
      {
        args: [posix(evidence)],
        says: 'no finished backup',
        before: () => writeFileSync(path.join(p.folder, 'backup.log'), 'Error response from daemon: is the docker daemon running?\n'),
      },
    ];
    for (const c of cases) {
      c.before?.();
      const r = wrapper(p, 'scan.sh', c.args);
      expect(r.status, `${c.args.join(' ')}: ${r.stderr}`).toBe(2);
      expect(r.stderr, c.args.join(' ')).toContain(c.says);
      expect(r.calls, `${c.args.join(' ')}: no docker call`).toHaveLength(0);
    }
    const help = wrapper(p, 'scan.sh', ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: bash scan.sh');
    expect(help.calls).toHaveLength(0);
  });

  it('admin.sh hands the platform admin password to the container by name, not in docker arguments', () => {
    const r = wrapper(pilot(), 'admin.sh', ['devices']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.runs).toHaveLength(1);
    const argv = r.runs[0]!;
    expect(pairAt(argv, '-e', 'META_LISTER_ADMIN_PASSWORD'), argv.join(' ')).toBe(true);
    expect(argv.some((a) => a.startsWith('META_LISTER_ADMIN_PASSWORD='))).toBe(false);
    expect(r.passedEnv).toContain(`META_LISTER_ADMIN_PASSWORD=${SECRETS['PILOT_ADMIN_PASSWORD']}`);
    expect(r.passedEnv).toContain(`PILOT_ADMIN_EMAIL=${SECRETS['PILOT_ADMIN_EMAIL']}`);
    expect(argv.slice(-2)).toEqual(['admin', 'devices']);
  });

  // restore.sh: the restore drill (default) and the real restore (--real).
  const DRILL = 'meta-lister-restore-drill';
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const drillFolders = (p: Pilot) => readdirSync(p.folder).filter((name) => name.startsWith('restore-drill-'));
  const replacedFolders = (p: Pilot) => readdirSync(p.folder).filter((name) => name.startsWith('data-replaced-'));
  const isCall = (step: string[], ...head: string[]) => head.every((h, i) => step[i] === h);
  /** Index of the first step at or after `from` that starts with `head`; -1 if none. */
  const stepAt = (steps: string[][], from: number, ...head: string[]) => {
    const i = steps.slice(from).findIndex((s) => isCall(s, ...head));
    return i < 0 ? -1 : from + i;
  };
  /** The steps never stop, start, remove or replace the running cloud. */
  const leavesCloudAlone = (r: WrapperRun) =>
    r.calls.every((c) => c[0] === 'inspect' || !c.includes('meta-lister-cloud')) && r.steps.every((s) => !(s[0] === '[mv]' && s.includes('data')));

  it('restore.sh drill: copies the newest finished backup, starts a loopback-only cloud on it and runs status', () => {
    const p = pilot();
    const home = canon(p.home);
    const r = wrapper(p, 'restore.sh', []);
    expect(r.status, r.stderr).toBe(0);
    expect(r.runs).toHaveLength(2);
    const [cloud, status] = [r.runs[0]!, r.runs[1]!];

    // The drill cloud: detached, its own name, loopback port 18443, plain HTTP, the drill copy as /data.
    expect(cloud).toContain('-d');
    expect(pairAt(cloud, '--name', DRILL), cloud.join(' ')).toBe(true);
    expect(cloud).toContain('--init');
    expect(pairAt(cloud, '--network', 'host')).toBe(true);
    expect(pairAt(cloud, '--user', uidGid())).toBe(true);
    for (const setting of ['CLOUD_DATA_DIR=/data', 'CLOUD_HOST=127.0.0.1', 'CLOUD_PORT=18443']) {
      expect(pairAt(cloud, '-e', setting), `-e ${setting} in ${cloud.join(' ')}`).toBe(true);
    }
    const mounts = cloud.filter((_, i) => cloud[i - 1] === '-v');
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatch(new RegExp(`^${escapeRe(home)}/meta-lister-pilot/restore-drill-\\d{8}-\\d{6}:/data$`));
    const drill = mounts[0]!.slice(0, -':/data'.length);
    for (const arg of cloud) {
      expect(arg === '-p' || arg === '--publish' || arg.startsWith('--publish=') || arg.startsWith('-p='), `published port: ${arg}`).toBe(false);
      expect(arg.startsWith('--restart'), `restart policy: ${arg}`).toBe(false);
      expect(arg.startsWith('CLOUD_TLS_'), `TLS setting: ${arg}`).toBe(false);
      expect(arg.startsWith(`${home}/meta-lister-pilot/data`), `live data folder: ${arg}`).toBe(false);
    }
    expect(command(cloud)).toEqual([IMAGE, 'node', '--disable-warning=ExperimentalWarning', '--enable-source-maps', 'dist/cloud/main.js']);
    // The copy is the newest backup with an "ok" line (20261108-000000 has none yet), complete, ca.key included.
    for (const file of ['./marker-20261107-180000', './pglite/PG_VERSION', './lease-signing-key.json', './pilot-seed.json', './tls/ca.key']) {
      expect(r.seen, file).toContain(file);
    }
    expect(r.seen).not.toContain('./marker-20261108-000000');
    expect(r.seen).not.toContain('./marker-live');

    // The status run: a one-off container against the drill cloud, the drill copy's pilot-seed.json read-only.
    expect(status).toContain('--rm');
    expect(pairAt(status, '--network', 'host')).toBe(true);
    expect(pairAt(status, '--user', uidGid())).toBe(true);
    expect(status.filter((_, i) => status[i - 1] === '-v')).toEqual([`${drill}/pilot-seed.json:/pilot-seed.json:ro`]);
    for (const setting of ['PILOT_CLOUD_URL=http://127.0.0.1:18443', 'PILOT_STATE_FILE=/pilot-seed.json', `TESTMARKET_URL=http://${LAN_IP}:4100`]) {
      expect(pairAt(status, '-e', setting), `-e ${setting} in ${status.join(' ')}`).toBe(true);
    }
    for (const name of ['TESTMARKET_CONTROL_TOKEN', 'PILOT_TENANT_ADMIN_EMAIL', 'PILOT_TENANT_ADMIN_PASSWORD']) {
      expect(pairAt(status, '-e', name), `-e ${name} by name`).toBe(true);
      expect(r.passedEnv).toContain(`${name}=${SECRETS[name]}`);
    }
    expect(command(status)).toEqual([IMAGE, 'node', '--import', 'tsx', 'scripts/pilot-demo.ts', 'status']);

    // Order: start, wait for "cloud listening", status, then stop and remove the drill container.
    const started = stepAt(r.steps, 0, 'run');
    const listened = stepAt(r.steps, started, 'logs');
    const statusAt = r.steps.indexOf(status);
    const stopped = stepAt(r.steps, statusAt, 'stop', '-t', '30', DRILL);
    const removed = stepAt(r.steps, stopped, 'rm', DRILL);
    expect([started, listened, statusAt, stopped, removed].every((i, k, all) => i >= 0 && (k === 0 || i > all[k - 1]!)), r.logText).toBe(true);
    expect(drillFolders(p), 'drill folder removed').toEqual([]);
    expect(leavesCloudAlone(r), r.logText).toBe(true);
    expect(existsSync(path.join(p.folder, 'data', 'marker-live'))).toBe(true);
    for (const secret of SECRET_VALUES) {
      expect(r.logText.includes(secret), 'a secret value in docker arguments').toBe(false);
      expect(`${r.stdout}${r.stderr}`.includes(secret), 'a secret value in the output').toBe(false);
    }

    // --from picks any backup, relative to where restore.sh started.
    const chosen = wrapper(p, 'restore.sh', ['--from', 'backups/20261107-120000'], { cwd: p.folder });
    expect(chosen.status, chosen.stderr).toBe(0);
    expect(chosen.seen).toContain('./marker-20261107-120000');
    expect(chosen.seen).not.toContain('./marker-20261107-180000');
    expect(drillFolders(p)).toEqual([]);
  });

  it('restore.sh drill: removes the drill container and folder after a failed status, a cloud that never listens, or a failed copy', () => {
    const cases: Array<{ env: Record<string, string>; says: string; runs: number }> = [
      { env: { STUB_RUN_EXIT: '1' }, says: 'restore drill FAILED', runs: 2 },
      { env: { STUB_LOGS_SILENT: '1', STUB_CLOUD_RUNNING: 'false' }, says: 'drill cloud did not start', runs: 1 },
      { env: { STUB_CP_FAIL: '1' }, says: 'simulated failure', runs: 0 },
    ];
    for (const c of cases) {
      const p = pilot();
      const r = wrapper(p, 'restore.sh', [], { env: c.env });
      const label = JSON.stringify(c.env);
      expect(r.status, `${label}: ${r.stderr}`).toBe(1);
      expect(r.stderr, label).toContain(c.says);
      expect(r.runs, label).toHaveLength(c.runs);
      if (c.runs > 0) {
        const last = r.steps.lastIndexOf(r.runs[c.runs - 1]!);
        const stopped = stepAt(r.steps, last, 'stop', '-t', '30', DRILL);
        expect(stopped, `${label}: drill container stopped\n${r.logText}`).toBeGreaterThan(last);
        expect(stepAt(r.steps, stopped, 'rm', DRILL), `${label}: drill container removed\n${r.logText}`).toBeGreaterThan(stopped);
      }
      expect(drillFolders(p), `${label}: drill folder removed`).toEqual([]);
      expect(leavesCloudAlone(r), `${label}\n${r.logText}`).toBe(true);
    }
  });

  it('restore.sh exits 2 with no docker call for bad input, no finished backup, an incomplete backup or an unconfirmed --real', () => {
    const stripped = (p: Pilot, ts: string, file: string) => {
      rmSync(path.join(p.folder, 'backups', ts, file));
      return posix(path.join(p.folder, 'backups', ts));
    };
    const good = (p: Pilot) => posix(path.join(p.folder, 'backups', '20261107-120000'));
    const cases: Array<{ args: (p: Pilot) => string[]; says: string; stdin?: string }> = [
      { args: (p) => (writeFileSync(path.join(p.folder, 'backup.log'), 'Error response from daemon: No such container\n'), []), says: 'no finished backup' },
      { args: (p) => (rmSync(path.join(p.folder, 'backup.log')), []), says: 'no finished backup' },
      { args: (p) => (stripped(p, '20261107-180000', 'pglite/PG_VERSION'), []), says: 'pglite/PG_VERSION' },
      { args: (p) => ['--from', stripped(p, '20261107-120000', 'lease-signing-key.json')], says: 'lease-signing-key.json' },
      { args: (p) => ['--from', stripped(p, '20261107-120000', 'pilot-seed.json')], says: 'pilot-seed.json' },
      { args: (p) => ['--from', posix(path.join(p.folder, 'backups', 'not-there'))], says: 'no such backup folder' },
      { args: () => ['--from'], says: '--from needs a folder' },
      { args: () => ['--frobnicate'], says: 'unknown argument: --frobnicate' },
      { args: () => ['--yes-replace-data'], says: '--yes-replace-data only goes with --real' },
      { args: () => ['--real'], says: '--real needs --from' },
      { args: (p) => ['--real', '--from', good(p)], says: 'not confirmed' },
      { args: (p) => ['--real', '--from', good(p)], says: 'not confirmed', stdin: 'yes' },
      { args: (p) => ['--real', '--from', posix(path.join(p.folder, 'data')), '--yes-replace-data'], says: 'the data folder itself' },
      { args: (p) => ['--real', '--from', stripped(p, '20261107-120000', 'tls/server.key'), '--yes-replace-data'], says: 'tls/server.key' },
      { args: (p) => ['--real', '--from', stripped(p, '20261107-120000', 'pglite/PG_VERSION'), '--yes-replace-data'], says: 'pglite/PG_VERSION' },
    ];
    for (const c of cases) {
      const p = pilot();
      const args = c.args(p);
      const label = `${args.join(' ')}${c.stdin === undefined ? '' : ` <<< ${c.stdin}`}`;
      const r = wrapper(p, 'restore.sh', args, c.stdin === undefined ? {} : { stdin: c.stdin });
      expect(r.status, `${label}: ${r.stderr}`).toBe(2);
      expect(r.stderr, label).toContain(c.says);
      expect(r.steps, `${label}: no docker, cp or mv call`).toEqual([]);
      expect(drillFolders(p), label).toEqual([]);
      expect(existsSync(path.join(p.folder, 'data', 'marker-live')), `${label}: data untouched`).toBe(true);
    }
    const help = wrapper(pilot(), 'restore.sh', ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: bash restore.sh');
    expect(help.stdout).toContain('--real --from');
    expect(help.steps).toEqual([]);
  });

  it('restore.sh --real, once confirmed: stops the cloud, moves data/ aside, copies the backup, starts it and checks /healthz', () => {
    for (const confirm of [{ args: ['--yes-replace-data'] }, { args: [], stdin: 'RESTORE' }]) {
      const p = pilot();
      const home = canon(p.home);
      const from = posix(path.join(p.folder, 'backups', '20261107-120000'));
      const r = wrapper(p, 'restore.sh', ['--real', '--from', from, ...confirm.args], confirm.stdin === undefined ? {} : { stdin: confirm.stdin });
      const label = JSON.stringify(confirm);
      expect(r.status, `${label}: ${r.stderr}`).toBe(0);
      const replaced = replacedFolders(p);
      expect(replaced, label).toHaveLength(1);
      expect(replaced[0]).toMatch(/^data-replaced-\d{8}-\d{6}$/);
      const stop = stepAt(r.steps, 0, 'stop', '-t', '30', 'meta-lister-cloud');
      const move = stepAt(r.steps, stop, '[mv]', 'data', replaced[0]!);
      const copy = stepAt(r.steps, move, '[cp]', '-a', `${home}/meta-lister-pilot/backups/20261107-120000/.`, 'data/');
      const start = stepAt(r.steps, copy, 'start', 'meta-lister-cloud');
      const listened = stepAt(r.steps, start, 'logs');
      const health = stepAt(r.steps, listened, '[curl]', '-fsS', '--cacert', 'data/tls/ca.crt', `https://${LAN_IP}:8443/healthz`);
      expect([stop, move, copy, start, listened, health].every((i, k, all) => i >= 0 && (k === 0 || i > all[k - 1]!)), `${label}\n${r.logText}`).toBe(true);
      // One stop and one start: the cloud never runs on a half-copied data folder.
      expect(r.calls.filter((c) => c[0] === 'stop' || c[0] === 'start').map((c) => c[0]), `${label}\n${r.logText}`).toEqual(['stop', 'start']);
      expect(r.runs, label).toHaveLength(0);
      expect(r.calls.filter((c) => c[0] === 'rm'), label).toEqual([]);
      expect(existsSync(path.join(p.folder, 'data', 'marker-20261107-120000')), `${label}: backup in data/`).toBe(true);
      expect(existsSync(path.join(p.folder, 'data', 'marker-live')), label).toBe(false);
      expect(existsSync(path.join(p.folder, replaced[0]!, 'marker-live')), `${label}: old data kept`).toBe(true);
      expect(r.stdout, label).toContain(replaced[0]!);
      for (const secret of SECRET_VALUES) expect(`${r.stdout}${r.stderr}${r.logText}`.includes(secret), label).toBe(false);
    }
  });

  it('restore.sh --real puts the old data back and starts the cloud again when the copy fails', () => {
    const p = pilot();
    const from = posix(path.join(p.folder, 'backups', '20261107-120000'));
    const r = wrapper(p, 'restore.sh', ['--real', '--from', from, '--yes-replace-data'], { env: { STUB_CP_FAIL: '1' } });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('putting the old data back');
    const stop = stepAt(r.steps, 0, 'stop', '-t', '30', 'meta-lister-cloud');
    const aside = r.steps.findIndex((s) => s[0] === '[mv]' && s[1] === 'data' && /^data-replaced-\d{8}-\d{6}$/.test(s[2] ?? ''));
    const copy = stepAt(r.steps, aside, '[cp]', '-a');
    const back = r.steps.findIndex((s, i) => i > copy && s[0] === '[mv]' && /^data-replaced-\d{8}-\d{6}$/.test(s[1] ?? '') && s[2] === 'data');
    const start = stepAt(r.steps, back, 'start', 'meta-lister-cloud');
    expect([stop, aside, copy, back, start].every((i, k, all) => i >= 0 && (k === 0 || i > all[k - 1]!)), r.logText).toBe(true);
    expect(r.calls.filter((c) => c[0] === 'stop' || c[0] === 'start').map((c) => c[0]), r.logText).toEqual(['stop', 'start']);
    expect(existsSync(path.join(p.folder, 'data', 'marker-live')), 'old data back in data/').toBe(true);
    expect(existsSync(path.join(p.folder, 'data', 'marker-20261107-120000')), 'no half copy left in data/').toBe(false);
    expect(replacedFolders(p)).toEqual([]);
    expect(r.steps.some((s) => s[0] === '[curl]')).toBe(false);
  });

  it('restore.sh --real restores into a lost data folder, and keeps the old data when the cloud does not come back', () => {
    const lost = pilot();
    rmSync(path.join(lost.folder, 'data'), { recursive: true });
    const from = (p: Pilot) => posix(path.join(p.folder, 'backups', '20261107-120000'));
    const r = wrapper(lost, 'restore.sh', ['--real', '--from', from(lost), '--yes-replace-data']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.steps.some((s) => s[0] === '[mv]'), r.logText).toBe(false);
    expect(stepAt(r.steps, stepAt(r.steps, 0, '[cp]', '-a'), 'start', 'meta-lister-cloud')).toBeGreaterThan(0);
    expect(existsSync(path.join(lost.folder, 'data', 'marker-20261107-120000'))).toBe(true);

    const down = pilot();
    const failed = wrapper(down, 'restore.sh', ['--real', '--from', from(down), '--yes-replace-data'], { env: { STUB_CURL_EXIT: '7' } });
    expect(failed.status, failed.stderr).toBe(1);
    const replaced = replacedFolders(down);
    expect(replaced).toHaveLength(1);
    expect(failed.stderr).toContain(replaced[0]!);
    expect(existsSync(path.join(down.folder, replaced[0]!, 'marker-live'))).toBe(true);
  });

  // apply-cloud-settings.sh (doc-23): a stateful stub docker with a container list in a state folder.
  const SETTINGS_STUB = `#!/usr/bin/env bash
set -euo pipefail
{ printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_DOCKER_LOG"
S="$STUB_STATE"
case "\${1:-}" in
  inspect)
    case "$*" in
      *'{{.State.Running}}'*) echo true ;;
      *'{{.Config.Image}}'*) cat "$S/image" ;;
      *'{{.Id}} {{.State.StartedAt}}'*) echo "tmid \$(cat "$S/tm-started")" ;;
      *) echo "stub docker: unexpected inspect: $*" >&2; exit 1 ;;
    esac ;;
  stop | rm) echo "\${@: -1}" ;;
  run)
    n=\$(cat "$S/runs" 2>/dev/null || echo 0); n=\$((n + 1)); echo "$n" >"$S/runs"
    prev=''; envfile=''
    for a in "$@"; do if [ "$prev" = --env-file ]; then envfile="$a"; fi; prev="$a"; done
    cp "$envfile" "$S/env-at-run-$n" 2>/dev/null || true
    if [ -n "\${STUB_RUN_FAIL_WHEN_ENV_HAS:-}" ] && grep -q "$STUB_RUN_FAIL_WHEN_ENV_HAS" "$envfile"; then echo 'cloud refused the setting' >&2; exit 1; fi
    echo 0123456789abcdef ;;
  logs)
    echo '{"level":"info","msg":"cloud features","listing_planner":"on","pilot_unattended":"on","pilot_auto_assign":"on","remote_sign_in":"on"}'
    echo '{"level":"info","msg":"cloud listening","url":"https://0.0.0.0:8443"}' ;;
  *) echo "stub docker: unexpected command: $*" >&2; exit 1 ;;
esac
`;
  const IDLE_CURL = `#!/usr/bin/env bash
set -euo pipefail
{ echo '[curl]'; printf '%s\\n' "$@"; echo '${END}'; } >>"$STUB_DOCKER_LOG"
case "$*" in
  *v1/admin/login*) cat >/dev/null; echo '{"token":"tok-stub"}' ;;
  *state=CLAIMED*) cat >/dev/null; echo "\${STUB_CLAIMED:-[]}" ;;
  *state=SENDING*) cat >/dev/null; echo '[]' ;;
  *v1/admin/accounts*) cat >/dev/null; echo '[]' ;;
  *) echo '{"ok":true}' ;;
esac
`;
  const BEFORE_ENV = 'META_LISTER_FACEBOOK_SIGN_IN=enabled\n';
  const AFTER_ENV = `${BEFORE_ENV}META_LISTER_PILOT_UNATTENDED=enabled\nMETA_LISTER_LISTING_PLANNER=1\n`;
  const runArgs = (image: string, p: Pilot) =>
    ['# stub', 'arg --restart', 'arg unless-stopped', 'arg -p', 'arg 0.0.0.0:8443:8443/tcp', 'arg -v', `arg ${posix(canon(p.home))}/meta-lister-pilot/data:/data`, 'arg --env-file', `arg ${posix(canon(p.home))}/meta-lister-pilot/cloud.env`, `image ${image}`, 'cmd node', 'cmd dist/cloud/main.js', ''].join('\n');

  function settingsPilot(opts: { argsImage?: string; applied?: string | null } = {}) {
    const p = pilot();
    const state = path.join(p.home, 'stub-state');
    mkdirSync(state);
    writeFileSync(path.join(state, 'image'), `${IMAGE}\n`);
    writeFileSync(path.join(state, 'tm-started'), '2026-11-22T00:00:00Z\n');
    writeFileSync(path.join(p.bin, 'docker'), SETTINGS_STUB, { mode: 0o755 });
    writeFileSync(path.join(p.bin, 'curl'), IDLE_CURL, { mode: 0o755 });
    writeFileSync(path.join(p.folder, 'cloud-run.args'), runArgs(opts.argsImage ?? IMAGE, p));
    writeFileSync(path.join(p.folder, 'cloud.env'), AFTER_ENV);
    if (opts.applied !== null) writeFileSync(path.join(p.folder, 'cloud.env.applied'), opts.applied ?? BEFORE_ENV);
    return { p, state };
  }
  const settingsRun = (p: Pilot, state: string, args: string[] = [], env: Record<string, string> = {}) =>
    wrapper(p, 'apply-cloud-settings.sh', args, { env: { STUB_STATE: posix(state), ...env } });
  const historyOf = (p: Pilot) => (existsSync(path.join(p.folder, 'upgrade-history.log')) ? readFileSync(path.join(p.folder, 'upgrade-history.log'), 'utf8') : '');
  const savedEnvs = (p: Pilot) => readdirSync(p.folder).filter((f) => f.startsWith('cloud.env.before-settings-'));
  const changes = (r: WrapperRun) => r.calls.filter((c) => ['stop', 'rm', 'run'].includes(c[0]!));
  const touchesTestmarket = (r: WrapperRun) => r.calls.some((c) => c.includes('meta-lister-testmarket') && ['stop', 'start', 'rm', 'restart', 'kill'].includes(c[0]!));

  it('apply-cloud-settings.sh recreates the cloud on its image with the edited cloud.env, keeps the old file, prints the features, never touches data/ or testmarket', () => {
    const { p, state } = settingsPilot();
    const r = settingsRun(p, state);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const order = ['stop', 'rm', 'run'].map((c) => r.calls.findIndex((x) => x[0] === c));
    expect(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1]!)), r.logText).toBe(true);
    expect(r.runs).toHaveLength(1);
    expect(command(r.runs[0]!)).toEqual([IMAGE, 'node', 'dist/cloud/main.js']);
    expect(readFileSync(path.join(state, 'env-at-run-1'), 'utf8')).toBe(AFTER_ENV);
    const saved = savedEnvs(p);
    expect(saved).toHaveLength(1);
    expect(readFileSync(path.join(p.folder, saved[0]!), 'utf8')).toBe(BEFORE_ENV);
    expect(readFileSync(path.join(p.folder, 'cloud.env'), 'utf8')).toBe(AFTER_ENV);
    expect(readFileSync(path.join(p.folder, 'cloud.env.applied'), 'utf8')).toBe(AFTER_ENV);
    expect(r.stdout + r.stderr).toContain('"pilot_unattended":"on"');
    expect(touchesTestmarket(r)).toBe(false);
    expect(r.steps.some((s) => s[0] === '[cp]' && s.some((a) => a.includes('/data')))).toBe(false);
    expect(historyOf(p)).toMatch(/apply-settings .*result=ok/);
    expect(existsSync(path.join(p.folder, 'data', 'marker-live'))).toBe(true);
  });

  it('apply-cloud-settings.sh refuses (exit 2, nothing stopped or run) when cloud-run.args names another image than the running one, or the cloud is busy', () => {
    const differ = settingsPilot({ argsImage: 'meta-lister-pilot:other001' });
    const r = settingsRun(differ.p, differ.state);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain('differs from the running image');
    expect(changes(r)).toEqual([]);

    const busy = settingsPilot();
    const b = settingsRun(busy.p, busy.state, [], { STUB_CLAIMED: '[{"job_id":"job_1"}]' });
    expect(b.status, b.stderr).toBe(2);
    expect(b.stderr).toContain('not idle');
    expect(changes(b)).toEqual([]);
    expect(readFileSync(path.join(busy.p.folder, 'cloud.env'), 'utf8')).toBe(AFTER_ENV);
  });

  it('apply-cloud-settings.sh refuses without an earlier cloud.env copy it could restore', () => {
    const { p, state } = settingsPilot({ applied: null });
    const r = settingsRun(p, state);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain('cloud.env.applied');
    expect(changes(r)).toEqual([]);
  });

  it('apply-cloud-settings.sh puts the saved cloud.env back and recreates the cloud when the cloud refuses the new settings; testmarket stays untouched', () => {
    const { p, state } = settingsPilot();
    const r = settingsRun(p, state, [], { STUB_RUN_FAIL_WHEN_ENV_HAS: 'LISTING_PLANNER' });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('put back');
    expect(r.runs).toHaveLength(2);
    expect(readFileSync(path.join(p.folder, 'cloud.env'), 'utf8')).toBe(BEFORE_ENV);
    expect(readFileSync(path.join(state, 'env-at-run-2'), 'utf8')).toBe(BEFORE_ENV);
    expect(touchesTestmarket(r)).toBe(false);
    expect(historyOf(p)).toMatch(/apply-settings .*result=failed/);
    expect(existsSync(path.join(p.folder, 'data', 'marker-live'))).toBe(true);
  });

  it('apply-cloud-settings.sh --help says no backup copy of data/ is made', () => {
    const r = wrapper(pilot(), 'apply-cloud-settings.sh', ['--help']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Usage: bash apply-cloud-settings.sh [--i-checked-idle]');
    expect(r.stdout).toContain('no backup copy of data/');
  });

  /** A SHA256SUMS manifest like backup.sh and upgrade-cloud.sh write (paths ./..., the manifest itself not listed). */
  const manifest = (dir: string) => {
    const r = bash(`cd ${quote(posix(dir))} && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum >SHA256SUMS`);
    expect(r.status, r.stderr).toBe(0);
  };

  it('restore.sh checks a backup SHA256SUMS manifest when there is one, and does not copy it into data/', () => {
    const p = pilot();
    const dir = path.join(p.folder, 'backups', '20261107-120000');
    manifest(dir);
    const r = wrapper(p, 'restore.sh', ['--real', '--from', posix(dir), '--yes-replace-data']);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(path.join(p.folder, 'data', 'marker-20261107-120000'))).toBe(true);
    expect(existsSync(path.join(p.folder, 'data', 'SHA256SUMS')), 'the manifest is not left in data/').toBe(false);
    const drill = wrapper(p, 'restore.sh', ['--from', posix(dir)]);
    expect(drill.status, drill.stderr).toBe(0);
  });

  it('restore.sh refuses (exit 2, no docker, cp or mv call) a backup that does not match its SHA256SUMS manifest', () => {
    const spoil: Array<(dir: string) => void> = [
      (dir) => writeFileSync(path.join(dir, 'pglite', 'PG_VERSION'), '16\n'),
      (dir) => writeFileSync(path.join(dir, 'tls', 'ca.key'), 'another key\n'),
      (dir) => rmSync(path.join(dir, 'marker-20261107-120000')),
      (dir) => writeFileSync(path.join(dir, 'added-later'), 'x\n'),
    ];
    for (const [i, change] of spoil.entries()) {
      for (const real of [false, true]) {
        const p = pilot();
        const dir = path.join(p.folder, 'backups', '20261107-120000');
        manifest(dir);
        change(dir);
        const args = real ? ['--real', '--from', posix(dir), '--yes-replace-data'] : ['--from', posix(dir)];
        const r = wrapper(p, 'restore.sh', args);
        const label = `case ${i} ${args.join(' ')}`;
        expect(r.status, `${label}: ${r.stderr}`).toBe(2);
        expect(r.stderr, label).toContain('does not match its SHA256SUMS manifest');
        expect(r.steps, label).toEqual([]);
        expect(existsSync(path.join(p.folder, 'data', 'marker-live')), label).toBe(true);
      }
    }
  });
});

describe('lock-anchor provisioning units (meta-lister-profile-anchor.socket, @.service)', () => {
  const socket = () => read('ops/vm/meta-lister-profile-anchor.socket').split('\n');
  const service = () => read('ops/vm/meta-lister-profile-anchor@.service').split('\n');

  it('only root and the worker group can reach the socket, one sandboxed copy per connection', () => {
    for (const line of ['ListenStream=/run/meta-lister-profile-anchor.sock', 'SocketUser=root', 'SocketGroup=meta-lister-worker', 'SocketMode=0660', 'Accept=yes', 'MaxConnections=4']) {
      expect(socket(), line).toContain(line);
    }
  });

  it('the service has the sandbox docs/ops/PROFILE_LOCKS.md promises: no network, writes only the lock root, at most 30 s', () => {
    for (const line of [
      'ExecStart=/usr/local/bin/node /opt/meta-lister-platform/current/dist/ops/profile-anchor.js serve %i',
      'StandardInput=socket',
      'StandardOutput=socket',
      'User=root',
      'RuntimeMaxSec=30',
      'CapabilityBoundingSet=CAP_DAC_READ_SEARCH',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ReadWritePaths=/var/lib/meta-lister-profile-locks',
      'PrivateNetwork=yes',
      'RestrictAddressFamilies=AF_UNIX',
      'ProtectHome=yes',
      'PrivateTmp=yes',
    ]) {
      expect(service(), line).toContain(line);
    }
    expect(service().filter((l) => l.startsWith('ReadWritePaths='))).toEqual(['ReadWritePaths=/var/lib/meta-lister-profile-locks']);
  });

  it('the worker unit, the installer and root tool agree on the lock root and the socket', () => {
    const unit = read('ops/vm/meta-lister-worker.service');
    expect(unit).toContain('Environment=DREIDAS_LOCK_ROOT=/var/lib/meta-lister-profile-locks\n');
    expect(unit).toContain('Environment=META_LISTER_PROFILE_ANCHOR_SOCKET=/run/meta-lister-profile-anchor.sock\n');
    expect(unit).not.toMatch(/ReadWritePaths=.*meta-lister-profile-locks/); // the worker can never write the lock root
    const installer = read('ops/vm/install-worker.sh');
    expect(installer).toContain('LOCK_ROOT="/var/lib/meta-lister-profile-locks"');
    expect(installer).toContain('ANCHOR_SOCKET="/run/meta-lister-profile-anchor.sock"');
    expect(read('src/ops/profile-anchor.ts')).toContain("lockRoot: '/var/lib/meta-lister-profile-locks'");
    expect(read('src/worker/profile_anchor.ts')).toContain("DEFAULT_ANCHOR_SOCKET = '/run/meta-lister-profile-anchor.sock'");
  });

  it.skipIf(isRoot)('rollback-worker.sh checks its arguments before asking for root', () => {
    expect(bash('bash ops/vm/rollback-worker.sh --to ../../etc').stderr).toContain('not a release name');
    expect(bash('bash ops/vm/rollback-worker.sh --to meta-lister-platform-x/../y').stderr).toContain('not a path');
    expect(bash('bash ops/vm/rollback-worker.sh --bogus').stderr).toContain('unknown option');
    expect(bash('bash ops/vm/rollback-worker.sh').stderr).toContain('run this with sudo');
    expect(bash('bash ops/vm/rollback-worker.sh --help').stdout).toContain('Usage: sudo bash');
  });
});

describe('headed worker drop-in and install checks (rel-6, docs/ops/HEADED_WORKER.md)', () => {
  const unit = () => read('ops/vm/meta-lister-worker.service');
  const dropIn = () => read('ops/vm/meta-lister-worker.service.d/10-headed.conf');
  /** The worker's environment as systemd builds it: the unit's Environment= lines, then each drop-in's, later wins. */
  const envOf = (...files: string[]) => {
    const env: Record<string, string> = {};
    for (const text of files) for (const m of text.matchAll(/^Environment=([A-Z_]+)=(.*)$/gm)) env[m[1]!] = m[2]!;
    return env;
  };
  const modeOf = (env: Record<string, string>) => resolveBrowserMode({ headlessFlag: undefined, headlessEnv: env['META_LISTER_HEADLESS'] }, env, 'linux');

  it('the base unit stays headless and keeps its restart, tmp and stop settings', () => {
    const lines = unit().split('\n');
    for (const line of ['Environment=META_LISTER_HEADLESS=true', 'Environment=META_LISTER_MAX_CONCURRENT=2', 'RestartPreventExitStatus=2', 'PrivateTmp=yes', 'TimeoutStopSec=60', 'UMask=0077']) {
      expect(lines, line).toContain(line);
    }
    expect(unit()).not.toContain('META_LISTER_BROWSER_MODE');
    expect(modeOf(envOf(unit())).mode).toBe('headless');
  });

  it('10-headed.conf is LF-only, holds [Service] and exactly the two headed lines, and makes the worker headed', () => {
    const text = dropIn();
    expect(text.includes('\r')).toBe(false);
    const body = text.split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    expect(body).toEqual(['[Service]', 'Environment=META_LISTER_BROWSER_MODE=headed', 'Environment=META_LISTER_HEADLESS=false']);
    expect(modeOf(envOf(unit(), text))).toEqual({ mode: 'headed', source: 'META_LISTER_BROWSER_MODE' });
  });

  it('the BROWSER_MODE_CONFLICT pitfall: an empty META_LISTER_HEADLESS= (or none, over the base unit) fails, and main.ts exits 2 on it', () => {
    const empty = '[Service]\nEnvironment=META_LISTER_BROWSER_MODE=headed\nEnvironment=META_LISTER_HEADLESS=\n';
    expect(() => modeOf(envOf(unit(), empty))).toThrow(BrowserModeConfigError);
    const modeOnly = '[Service]\nEnvironment=META_LISTER_BROWSER_MODE=headed\n';
    expect(() => modeOf(envOf(unit(), modeOnly))).toThrow(/META_LISTER_HEADLESS not false/);
    expect(read('src/worker/main.ts')).toMatch(/err instanceof BrowserModeConfigError\) \{\n[^\n]*\n\s*process\.exit\(2\);/);
  });

  it('install-worker.sh asserts xvfb, Xvfb and fonts only with the drop-in, never installs a font, and self-checks under the unit hardening', () => {
    const s = read('ops/vm/install-worker.sh');
    expect(s).toContain('dpkg -s xvfb >/dev/null 2>&1 || fail_before_switch "xvfb is not installed (needed for headed mode)"');
    expect(s).toContain('command -v Xvfb >/dev/null || fail_before_switch "Xvfb binary not found"');
    expect(s).toContain('fonts-dejavu-core is the owner-approved package');
    expect(s).not.toMatch(/apt(-get)? install[^\n]*fonts-dejavu-core"?\s*$/m);
    expect(s).not.toMatch(/^\s*apt(-get)?\s/m);
    // The asserts sit after the Chromium install, the self-check after the plain headless Chromium check.
    expect(s.indexOf('playwright install --with-deps chromium)')).toBeLessThan(s.indexOf('dpkg -s xvfb'));
    expect(s.indexOf('Chromium did not start as $SERVICE_USER')).toBeLessThan(s.indexOf('systemd-run --wait --pipe'));
    for (const flag of ['--uid="$SERVICE_USER"', '-p PrivateTmp=yes', '-p ProtectSystem=strict', '-p ProtectHome=yes', '-p NoNewPrivileges=yes', '-p UMask=0077', '-p ReadWritePaths="$DATA_DIR"', '--setenv=PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR"']) {
      expect(s, flag).toContain(flag);
    }
    expect(s).toContain('scripts/measure-headed-browser.mjs" --accounts 1 --settle 5 --fixture local');
    // Drop-ins are the operator's, installed with the owner's approval: the installer only reads them.
    expect(s).not.toMatch(/(install|cp|mv|rm|tee)[^\n]*\$(HEADED|PILOT)_CONF/);
  });

  it('the measure script reports each headed launch: mode, display, executable and the two argv facts the self-check reads', () => {
    const m = read('scripts/measure-headed-browser.mjs');
    expect(m).toContain("test: 'identity'");
    expect(m).toContain("argv_headless: r.argv_redacted.some((a) => a.startsWith('--headless'))");
    expect(m).toContain("argv_remote_debugging_port: r.argv_redacted.some((a) => a.startsWith('--remote-debugging-port'))");
    expect(m).toContain('fonts: fontCount()');
    // .mjs is outside tsc: the box runs this file as shipped, so it must at least parse.
    const parsed = spawnSync(process.execPath, ['--check', path.join(root, 'scripts', 'measure-headed-browser.mjs')], { encoding: 'utf8' });
    expect(parsed.stderr).toBe('');
    expect(parsed.status).toBe(0);
  });
});

describe('the from-cloud Facebook drop-in template (wkr-fb-accounts-from-cloud, D47)', () => {
  const unit = () => read('ops/vm/meta-lister-worker.service');
  const template = () => read('ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf.from-cloud');
  const envOf = (...files: string[]) => {
    const env: Record<string, string> = {};
    for (const text of files) for (const m of text.matchAll(/^Environment=([A-Z0-9_]+)=(.*)$/gm)) env[m[1]!] = m[2]!;
    return env;
  };
  const facebookOf = (env: Record<string, string>) =>
    parseFacebookConfig(
      { via: env['META_LISTER_FACEBOOK_VIA'], pilotAccount: env['META_LISTER_PILOT_FACEBOOK_ACCOUNT'], pilotAccounts: env['META_LISTER_PILOT_FACEBOOK_ACCOUNTS'], accounts: env['META_LISTER_FACEBOOK_ACCOUNTS'], bgScene: env['META_LISTER_STORE_BG_SCENE'] },
      true,
    );
  const realPins = '[Service]\nEnvironment=META_LISTER_EXTENSION_ID=' + 'a'.repeat(32) + '\nEnvironment=META_LISTER_EXTENSION_VERSION=1.2.3\nEnvironment=META_LISTER_EXTENSION_TREE_SHA256=' + '0'.repeat(64) + '\n';

  it('is LF-only, names no account, and holds exactly the store-ui, from-cloud, empty-list and extension-pin lines', () => {
    const text = template();
    expect(text.includes('\r')).toBe(false);
    expect(text).not.toMatch(/acc[_-]/);
    const body = text.split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    expect(body).toEqual([
      '[Service]',
      'Environment=META_LISTER_FACEBOOK_VIA=store-ui',
      'Environment=META_LISTER_FACEBOOK_ACCOUNTS=from-cloud',
      'Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=',
      'Environment=META_LISTER_PILOT_FACEBOOK_ACCOUNTS=',
      'Environment=META_LISTER_EXTENSION_DIR=/opt/meta-lister-platform/current/extension',
      'Environment=META_LISTER_EXTENSION_ID=REPLACE_FROM_RELEASE_JSON',
      'Environment=META_LISTER_EXTENSION_VERSION=REPLACE_FROM_RELEASE_JSON',
      'Environment=META_LISTER_EXTENSION_TREE_SHA256=REPLACE_FROM_RELEASE_JSON',
    ]);
  });

  it('documents the install name, dashboard-only salespeople, the set-aside bg-scene drop-in and rollback', () => {
    const text = template();
    expect(text).toContain('/etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf');
    expect(text).toContain('dashboard only');
    expect(text).toContain('/root/s11-dropins-set-aside/30-store-bg-scene.conf');
    expect(text).toMatch(/^#\s+Environment=META_LISTER_STORE_BG_SCENE=/m);
    expect(text).toContain('# Rollback:');
  });

  it('over the base unit it gives store-ui with accounts from the cloud, also with the 30-store-bg-scene curb line', () => {
    expect(facebookOf(envOf(unit()))).toEqual({ via: 'off', pilotAccountId: undefined, storeBgScene: 'off' });
    const fb = facebookOf(envOf(unit(), template(), realPins));
    expect(fb).toMatchObject({ via: 'store-ui', accountsFromCloud: true, pilotAccountId: undefined, storeBgScene: 'off' });
    const curb = '[Service]\nEnvironment=META_LISTER_STORE_BG_SCENE=curb\n';
    expect(facebookOf(envOf(unit(), template(), realPins, curb))).toMatchObject({ via: 'store-ui', accountsFromCloud: true, storeBgScene: 'curb' });
  });

  it('with an old pilot line added on top the worker refuses to start ("set one, not both")', () => {
    const old = '[Service]\nEnvironment=META_LISTER_PILOT_FACEBOOK_ACCOUNT=acc_old\n';
    expect(() => facebookOf(envOf(unit(), template(), old))).toThrow(/set one, not both/);
  });

  it('fails closed until the extension pins are filled in: the placeholders are refused, real-shaped pins load', () => {
    expect(() => loadExtensionSpecFromEnv(envOf(unit(), template()))).toThrow(/META_LISTER_EXTENSION_ID must be 32 characters a-p/);
    expect(loadExtensionSpecFromEnv(envOf(unit(), template(), realPins))).toMatchObject({ dir: '/opt/meta-lister-platform/current/extension', expectedId: 'a'.repeat(32) });
    // install-worker.sh compares this very line with the release's extension tree and stops on a mismatch.
    expect(read('ops/vm/install-worker.sh')).toContain("sed -n 's/^Environment=META_LISTER_EXTENSION_TREE_SHA256=//p' \"$PILOT_CONF\"");
  });

  it('the base unit declares META_LISTER_FACEBOOK_ACCOUNTS empty (old behaviour unless a drop-in sets it)', () => {
    expect(unit().split('\n')).toContain('Environment=META_LISTER_FACEBOOK_ACCOUNTS=');
  });
});

describe('HWE kernel for the built-in Ethernet port (setup-host.sh step 6, lib/common.sh)', () => {
  // Measured on the G10 on 2026-11-29: kernel 6.8.0-149 logged "r8169 0000:02:00.0: error -ENODEV: unknown chip XID 689"
  // and made no interface; after linux-generic-hwe-24.04 (7.0.0-44) and a reboot, eno1 linked at 1 Gbps.
  const newest = (files: string[]) => {
    const dir = tmp();
    for (const f of files) writeFileSync(path.join(dir, f), '');
    const r = bash(`source ops/lib/common.sh; newest_installed_kernel '${posix(dir)}'`);
    rmSync(dir, { recursive: true, force: true });
    return r;
  };

  it('newest_installed_kernel picks the newest generic kernel by version, not by text', () => {
    const r = newest(['vmlinuz', 'vmlinuz.old', 'vmlinuz-6.8.0-139-generic', 'vmlinuz-6.8.0-149-generic', 'vmlinuz-7.0.0-44-generic', 'vmlinuz-7.0.0-9-generic', 'config-7.0.0-44-generic']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('7.0.0-44-generic\n');
    // 6.10 is newer than 6.8, and 149 newer than 139: a plain text sort gets both wrong.
    expect(newest(['vmlinuz-6.8.0-149-generic', 'vmlinuz-6.10.0-1-generic']).stdout).toBe('6.10.0-1-generic\n');
    expect(newest(['vmlinuz-6.8.0-139-generic', 'vmlinuz-6.8.0-149-generic']).stdout).toBe('6.8.0-149-generic\n');
  });

  it('newest_installed_kernel prints nothing, and succeeds, when no generic kernel is installed', () => {
    const r = newest(['vmlinuz', 'vmlinuz-6.8.0-149-lowlatency']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('the reboot exit code is its own: not 1 (failed) or 2 (refused)', () => {
    const r = bash('source ops/lib/common.sh; echo "$HWE_KERNEL_PACKAGE $REBOOT_NEEDED_EXIT"');
    expect(r.stdout).toBe('linux-generic-hwe-24.04 3\n');
  });

  it('setup-host.sh installs the HWE kernel once, and asks for a reboot only after every other step', () => {
    const s = read('ops/host/setup-host.sh');
    for (const needle of [
      `dpkg-query -W -f='\${Status}' "$HWE_KERNEL_PACKAGE" 2>/dev/null | grep 'install ok installed' >/dev/null`,
      'apt-get install -y -q "$HWE_KERNEL_PACKAGE"',
      'NEWEST_KERNEL="$(newest_installed_kernel)"',
      '[ "$NEWEST_KERNEL" != "$RUNNING_KERNEL" ]',
      'exit "$REBOOT_NEEDED_EXIT"',
    ]) {
      expect(s, needle).toContain(needle);
    }
    const steps = [...s.matchAll(/^log "(\d)\/9 /gm)].map((m) => Number(m[1]));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // After the package list (the kernel install needs apt-get update) and before KVM.
    expect(s.indexOf('log "5/9 packages"')).toBeLessThan(s.indexOf('log "6/9 kernel for the built-in Ethernet port"'));
    expect(s.indexOf('log "6/9 kernel')).toBeLessThan(s.indexOf('log "7/9 KVM and libvirt"'));
    // The reboot exit comes after the last step, so one reboot finishes the host.
    expect(s.indexOf('exit "$REBOOT_NEEDED_EXIT"')).toBeGreaterThan(s.indexOf('log "9/9 SSH: keys only"'));
    // This step does not write netplan: the wired file is ship-network.sh's.
    expect(s).not.toMatch(/\/etc\/netplan|netplan (apply|generate|try|set)/);
  });

  it('prepare-box.sh passes the reboot request on instead of calling it a failure', () => {
    const s = read('ops/host/prepare-box.sh');
    expect(s).toContain('PREP_VERSION=2');
    expect(s).toContain('bash "$OPS/host/setup-host.sh" "${GROW[@]}" </dev/null || rc=$?');
    expect(s).toContain('if [ "$rc" -eq "$REBOOT_NEEDED_EXIT" ]; then');
  });
});

describe('the inventory agent unit (meta-lister-inventory.service, setup-inventory-agent.sh)', () => {
  const unit = () => read('ops/vm/meta-lister-inventory.service');
  const lines = () => unit().split('\n');
  const settings = () => lines().filter((l) => l !== '' && !l.startsWith('#') && !l.startsWith('['));
  const worker = () => read('ops/vm/meta-lister-worker.service');
  const setup = () => read('ops/vm/setup-inventory-agent.sh');

  it('runs the compiled agent as its own user with its settings file, node and the browsers folder named as the worker unit names them', () => {
    for (const line of [
      'User=meta-lister-inventory',
      'Group=meta-lister-inventory',
      'WorkingDirectory=/var/lib/meta-lister-inventory',
      'EnvironmentFile=/etc/meta-lister-inventory/agent.env',
      'Restart=always',
      'RestartSec=10',
      'RestartPreventExitStatus=2',
      'WantedBy=multi-user.target',
    ]) {
      expect(lines(), line).toContain(line);
    }
    const exec = lines().filter((l) => l.startsWith('ExecStart='));
    expect(exec).toHaveLength(1);
    expect(exec[0]).toMatch(/^ExecStart=\/usr\/local\/bin\/node .*\/opt\/meta-lister-platform\/current\/dist\/inventory-agent\/main\.js$/);
    // The same node binary and flags as the worker's ExecStart, and the same browsers folder.
    const workerExec = worker().split('\n').find((l) => l.startsWith('ExecStart='))!;
    expect(exec[0]).toBe(workerExec.replace('dist/worker/main.js run', 'dist/inventory-agent/main.js'));
    const browsers = 'Environment=PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright';
    expect(lines()).toContain(browsers);
    expect(worker().split('\n')).toContain(browsers);
  });

  it('is limited so it can never starve the Marketplace worker', () => {
    for (const line of ['MemoryHigh=1200M', 'MemoryMax=1500M', 'CPUQuota=100%', 'CPUWeight=20', 'IOWeight=20', 'Nice=10', 'TasksMax=256', 'OOMScoreAdjust=500']) {
      expect(lines(), line).toContain(line);
    }
  });

  it("is hardened like the worker, writes only its own state folder, and keeps Chromium's sandbox usable", () => {
    for (const line of ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'ReadWritePaths=/var/lib/meta-lister-inventory', 'UMask=0022']) {
      expect(lines(), line).toContain(line);
    }
    expect(settings().filter((l) => l.startsWith('ReadWritePaths='))).toEqual(['ReadWritePaths=/var/lib/meta-lister-inventory']);
    // Nothing of the worker's is named: not its folder, its identity, the lock root or the anchor socket.
    expect(settings().join('\n')).not.toMatch(/meta-lister-worker|identity|profile-locks|profile-anchor/);
    // Settings that break Chromium's sandbox, or a headed browser under Xvfb, are not set (the worker unit has none either).
    const breaking = /^(RestrictNamespaces|SystemCallFilter|PrivateUsers|PrivateDevices|PrivateNetwork|RestrictAddressFamilies|MemoryDenyWriteExecute|ProtectKernelTunables|ProtectProc|ProcSubset|RestrictSUIDSGID|LockPersonality|CapabilityBoundingSet|SystemCallArchitectures|PrivateIPC|ProtectClock|ProtectHostname)=/;
    expect(settings().filter((l) => breaking.test(l))).toEqual([]);
    expect(worker().split('\n').filter((l) => breaking.test(l))).toEqual([]);
  });

  it("denies the dealership's own network ranges and nothing else: loopback (the resolver stub) and the tailnet stay open", () => {
    const deny = settings().filter((l) => l.startsWith('IPAddressDeny='));
    expect(deny).toEqual(['IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16']);
    expect(deny[0]).not.toMatch(/127\.|localhost|100\.64|any|::/);
    expect(settings().filter((l) => l.startsWith('IPAddressAllow='))).toEqual([]);
  });

  it('sets no worker variable and reads no worker file; the top comment says what the installer does', () => {
    expect(settings().filter((l) => /^Environment=META_LISTER_(?!INVENTORY_)/.test(l))).toEqual([]);
    const head = unit().slice(0, unit().indexOf('[Unit]'));
    for (const needle of ['setup-inventory-agent.sh', 'agent.env', '40-inventory.conf', 'META_LISTER_INVENTORY_UID', 'worker restarts first', 'Rollback']) expect(head, needle).toContain(needle);
    expect(unit().includes('\r')).toBe(false);
  });

  it('the setup script makes the user, state folder, settings file and worker drop-in the way the unit expects', () => {
    const s = setup();
    for (const needle of [
      'useradd --system --user-group --home-dir /var/lib/meta-lister-inventory --no-create-home --shell /usr/sbin/nologin "$INV_USER"',
      'install -d -m 0755 -o "$INV_USER" -g "$INV_USER" "$STATE_DIR"',
      'chown "root:$INV_USER" "$tmp"',
      'chmod 0640 "$tmp"',
      'runuser -u "$WORKER_USER" -- "$NODE" -e',
      'runuser -u "$INV_USER" -- test -r "$BROWSERS_DIR" -a -x "$BROWSERS_DIR"',
      '"Environment=META_LISTER_INVENTORY_UID=$uid"',
      '"Environment=META_LISTER_INVENTORY_UNIT=$INV_UNIT"',
      'meta-lister-worker.service.d/40-inventory.conf',
      'systemctl enable --quiet "$INV_UNIT"',
      'systemctl disable --now "$INV_UNIT"',
    ]) {
      expect(s, needle).toContain(needle);
    }
    // It never changes the worker's folder (0700) and never gives the agent's user a way into it.
    expect(s).not.toMatch(/(chmod|chown|setfacl|usermod|gpasswd|adduser)[^\n]*(WORKER_DATA|meta-lister-worker)/);
    expect(s).not.toMatch(/cat[^\n]*identity\.json|private_key/);
    expect(s.includes('\r')).toBe(false);
    // The worker's own install still makes its folder 0700 and the browsers folder readable by other users.
    const installer = read('ops/vm/install-worker.sh');
    expect(installer).toContain('chmod 0700 "$DATA_DIR"');
    expect(installer).toContain('chmod -R u=rwX,go=rX "$BROWSERS_DIR"');
  });

  it('install, rollback and pairing set the agent up before the worker starts and start it after', () => {
    const installer = read('ops/vm/install-worker.sh');
    const setUp = installer.indexOf('bash "$INVENTORY_SETUP" install --release "$FINAL"');
    const workerRestart = installer.indexOf('after_switch systemctl restart meta-lister-worker.service');
    const agentStart = installer.indexOf('bash "$INVENTORY_SETUP" start');
    expect(setUp).toBeGreaterThan(installer.indexOf('SWITCHED=yes'));
    expect(workerRestart).toBeGreaterThan(setUp);
    expect(agentStart).toBeGreaterThan(workerRestart);
    const back = read('ops/vm/rollback-worker.sh');
    const remove = back.indexOf('rm -f "$SYSTEMD_DIR/$INVENTORY_UNIT" "$INVENTORY_DROPIN"');
    expect(remove).toBeGreaterThan(back.indexOf('systemctl disable --now "$INVENTORY_UNIT"'));
    expect(back.indexOf('systemctl restart meta-lister-worker.service')).toBeGreaterThan(remove);
    expect(back.indexOf('setup-inventory-agent.sh" start')).toBeGreaterThan(back.indexOf('systemctl restart meta-lister-worker.service'));
    const pair = read('ops/vm/pair-worker.sh');
    expect(pair.indexOf('setup-inventory-agent.sh" install')).toBeGreaterThan(pair.indexOf('main.js" pair'));
    expect(pair.indexOf('systemctl restart meta-lister-worker.service')).toBeGreaterThan(pair.indexOf('setup-inventory-agent.sh" install'));
    expect(pair.indexOf('setup-inventory-agent.sh" start')).toBeGreaterThan(pair.indexOf('systemctl restart meta-lister-worker.service'));
  });

  it.skipIf(isRoot)('the setup script checks its arguments before asking for root', () => {
    expect(bash('bash ops/vm/setup-inventory-agent.sh').stderr).toContain('say what to do: install, start or remove');
    expect(bash('bash ops/vm/setup-inventory-agent.sh purge').stderr).toContain('unknown command: purge');
    expect(bash('bash ops/vm/setup-inventory-agent.sh install --release').stderr).toContain('--release needs a value');
    expect(bash('bash ops/vm/setup-inventory-agent.sh install').stderr).toContain('run this with sudo');
    const help = bash('bash ops/vm/setup-inventory-agent.sh --help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: sudo bash setup-inventory-agent.sh install');
  });

  it('the worker reads the two variables of the drop-in, and the base worker unit does not set them', () => {
    const guard = read('src/worker/profile_guard.ts');
    expect(guard).toContain("env['META_LISTER_INVENTORY_UID']");
    expect(guard).toContain("env['META_LISTER_INVENTORY_UNIT']");
    expect(worker()).not.toContain('META_LISTER_INVENTORY');
  });
});
