import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * ops/host/check-network.sh is a read-only network report for the G10 host and its worker VM. It cannot run against a
 * real network here, so every tool it calls (ip, ethtool, lspci, iw, journalctl, getent, ping, curl, systemctl, ...)
 * is a stub on PATH that records its arguments and prints canned output. STUB results only: nothing here ran on the G10.
 */

const root = process.cwd();
const SCRIPT = 'ops/host/check-network.sh';
const posix = (p: string) => p.split(path.sep).join('/');

function bashPath(): string {
  const override = process.env['META_LISTER_BASH'];
  if (override) return override;
  if (process.platform !== 'win32') return 'bash';
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Git Bash not found: install Git for Windows or set META_LISTER_BASH to the full path of bash.exe');
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[];
  workDir: string;
}

/** Canned output for the G10 host as seen on Day 1: Wi-Fi up on wlp1s0, the RTL8125 present but with no driver bound. */
const HOST: Record<string, string> = {
  'ip -o link show':
    '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT group default qlen 1000\\    link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00\n' +
    '2: wlp1s0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DORMANT group default qlen 1000\\    link/ether 3c:21:9c:11:22:33 brd ff:ff:ff:ff:ff:ff\n' +
    '3: virbr0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue state UP mode DEFAULT group default qlen 1000\\    link/ether 52:54:00:aa:bb:cc brd ff:ff:ff:ff:ff:ff\n' +
    '4: vnet3@if2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc noqueue master virbr0 state UNKNOWN mode DEFAULT group default qlen 1000\\    link/ether fe:54:00:d2:e1:01 brd ff:ff:ff:ff:ff:ff\n',
  'ip -brief addr show': 'lo UNKNOWN 127.0.0.1/8\nwlp1s0 UP 192.168.50.192/24\nvirbr0 UP 192.168.122.1/24\nvnet3 UNKNOWN\n',
  'ip route show default': 'default via 192.168.50.1 dev wlp1s0 proto dhcp src 192.168.50.192 metric 600\n',
  'ethtool -i wlp1s0': 'driver: rtw_8822ce\nversion: 6.8.0-139-generic\nbus-info: 0000:01:00.0\n',
  'ethtool -i virbr0': 'driver: bridge\nversion: 2.3\nbus-info: N/A\n',
  'ethtool -i vnet3': 'driver: tun\nversion: 1.6\nbus-info: tap\n',
  'ethtool wlp1s0': 'Settings for wlp1s0:\n\tLink detected: yes\n',
  'ethtool virbr0': 'Settings for virbr0:\n\tSpeed: 10000Mb/s\n\tLink detected: yes\n',
  'ethtool vnet3': 'Settings for vnet3:\n\tSpeed: 10000Mb/s\n\tLink detected: yes\n',
  'lspci -nnk':
    '00:00.0 Host bridge [0600]: Advanced Micro Devices, Inc. [AMD] Raven/Raven2 Root Complex [1022:15d0]\n' +
    '01:00.0 Network controller [0280]: Realtek Semiconductor Co., Ltd. RTL8822CE 802.11ac PCIe Wireless Network Adapter [10ec:c822]\n' +
    '\tSubsystem: AzureWave RTL8822CE [1a3b:3040]\n\tKernel driver in use: rtw_8822ce\n\tKernel modules: rtw88_8822ce\n' +
    '02:00.0 Ethernet controller [0200]: Realtek Semiconductor Co., Ltd. RTL8125 2.5GbE Controller [10ec:8125] (rev 0c)\n' +
    '\tSubsystem: Realtek Semiconductor Co., Ltd. RTL8125 2.5GbE Controller [10ec:0123]\n\tKernel modules: r8169\n',
  'lspci -nn -s 0000:01:00.0': '01:00.0 Network controller [0280]: Realtek Semiconductor Co., Ltd. RTL8822CE 802.11ac PCIe Wireless Network Adapter [10ec:c822]\n',
  'iw dev': 'phy#0\n\tInterface wlp1s0\n\t\tifindex 2\n\t\taddr 3c:21:9c:11:22:33\n\t\tssid HomeNetworkName\n\t\ttype managed\n',
  'iw dev wlp1s0 link':
    'Connected to a4:2b:b0:12:34:56 (on wlp1s0)\n\tSSID: HomeNetworkName\n\tfreq: 5180\n\tRX: 123456 bytes (1000 packets)\n\tTX: 65432 bytes (500 packets)\n' +
    '\tsignal: -71 dBm\n\trx bitrate: 390.0 MBit/s VHT-MCS 8 80MHz VHT-NSS 1\n\ttx bitrate: 433.3 MBit/s VHT-MCS 9 80MHz short GI VHT-NSS 1\n',
  'iw dev wlp1s0 station dump':
    'Station a4:2b:b0:12:34:56 (on wlp1s0)\n\tinactive time:\t12 ms\n\ttx retries:\t15230\n\ttx failed:\t37\n\tbeacon loss:\t3\n' +
    '\tsignal:  \t-71 dBm\n\tsignal avg:\t-70 dBm\n\tconnected time:\t5400 seconds\n',
  'uname -r': '6.8.0-139-generic\n',
  'hostname': 'meta-lister-g10-01\n',
  'systemd-detect-virt': 'none\n',
  'systemctl --failed --no-pager --plain --no-legend': 'systemd-networkd-wait-online.service loaded failed failed Wait for Network to be Configured\n',
  'getent ahosts cloud.example.invalid': '192.0.2.10  STREAM cloud.example.invalid\n192.0.2.10  DGRAM\n',
  'ping -c 5 -W 2 cloud.example.invalid':
    'PING cloud.example.invalid (192.0.2.10) 56(84) bytes of data.\n\n--- cloud.example.invalid ping statistics ---\n' +
    '5 packets transmitted, 5 received, 0% packet loss, time 4006ms\nrtt min/avg/max/mdev = 3.1/12.4/40.2/14.1 ms\n',
  'curl -sS -o /dev/null -w %{http_code} %{time_total}s --max-time 10 https://cloud.example.invalid:8443/healthz': '200 0.342s',
};

/** journalctl output, keyed by which call it is (network units, kernel, worker). */
const JOURNAL = {
  net:
    '2026-11-12T18:14:58+00:00 meta-lister-g10-01 wpa_supplicant[811]: wlp1s0: CTRL-EVENT-DISCONNECTED bssid=a4:2b:b0:12:34:56 reason=4 locally_generated=1\n' +
    '2026-11-12T18:15:03+00:00 meta-lister-g10-01 wpa_supplicant[811]: wlp1s0: CTRL-EVENT-CONNECTED - Connection to a4:2b:b0:12:34:56 completed [id=0 id_str=]\n' +
    '2026-11-12T18:15:04+00:00 meta-lister-g10-01 wpa_supplicant[811]: wlp1s0: psk=hunter2-should-never-print\n' +
    '2026-11-12T18:15:05+00:00 meta-lister-g10-01 systemd-networkd[700]: wlp1s0: Gained carrier\n' +
    '2026-11-12T18:15:06+00:00 meta-lister-g10-01 systemd-networkd[700]: wlp1s0: DHCPv4 address 192.168.50.192/24, gateway 192.168.50.1\n',
  kernel:
    '2026-11-07T10:02:11+00:00 meta-lister-g10-01 kernel: r8169 0000:02:00.0: error -ENODEV: unknown chip XID 688, contact r8169 maintainers (see MAINTAINERS file)\n' +
    '2026-11-12T18:14:57+00:00 meta-lister-g10-01 kernel: wlp1s0: deauthenticating from a4:2b:b0:12:34:56 by local choice (Reason: 4=DISASSOC_DUE_TO_INACTIVITY)\n' +
    '2026-11-12T18:14:57+00:00 meta-lister-g10-01 kernel: usb 1-1: new high-speed USB device number 3 using xhci_hcd\n',
  worker:
    '2026-11-12T18:15:01+00:00 meta-lister-vm node[15322]: {"ts":"2026-11-12T18:15:01.698Z","level":"warn","msg":"worker tick failed","svc":"worker","device_id":"dev_0mw6bg93a33385620bb2d1b82","error":"TypeError: fetch failed"}\n' +
    '2026-11-12T18:16:10+00:00 meta-lister-vm node[15322]: {"ts":"2026-11-12T18:16:10.213Z","level":"warn","msg":"worker tick failed","svc":"worker","device_id":"dev_0mw6bg93a33385620bb2d1b82","error":"TimeoutError: The operation was aborted due to timeout"}\n' +
    '2026-11-12T18:20:00+00:00 meta-lister-vm node[15322]: {"ts":"2026-11-12T18:20:00.000Z","level":"info","msg":"job verified","svc":"worker"}\n',
};

/** Commands that would change the machine. The stubs record them so a test can prove the script never runs one. */
const WRITE_TOOLS = ['nmcli', 'modprobe', 'rmmod', 'insmod', 'rm', 'mv', 'cp', 'tee', 'dd', 'sudo', 'netplan', 'ifup', 'ifdown', 'dhclient', 'wpa_cli', 'resolvectl', 'reboot', 'shutdown', 'apt', 'apt-get', 'dpkg', 'grub-reboot', 'update-grub', 'virsh'];
const READ_TOOLS = ['ip', 'ethtool', 'lspci', 'iw', 'journalctl', 'getent', 'ping', 'curl', 'systemctl', 'uname', 'hostname', 'systemd-detect-virt', 'networkctl'];

/** Every call the script may make, as "tool args". Anything else is a failure, so a new write command cannot slip in. */
const ALLOWED: RegExp[] = [
  /^ip (-o link show|-brief addr show|route show default)$/,
  /^ethtool (-i )?[A-Za-z0-9_.-]+$/,
  /^lspci (-nnk|-nn -s [0-9a-f:.]+)$/,
  /^iw dev( [A-Za-z0-9_.-]+ (link|station dump))?$/,
  /^journalctl --no-pager -o short-iso( --since .+)? (-k|-u meta-lister-worker|-u NetworkManager -u systemd-networkd -u wpa_supplicant -u netplan-wpa-\*)$/,
  /^getent ahosts [A-Za-z0-9.-]+$/,
  /^ping -c [0-9]+ -W 2 [A-Za-z0-9.-]+$/,
  /^curl -sS -o \/dev\/null -w %\{http_code\} %\{time_total\}s --max-time 10 (--cacert \S+ )?https?:\/\/\S+\/healthz$/,
  /^systemctl --failed --no-pager --plain --no-legend$/,
  /^networkctl list --no-pager --no-legend$/,
  /^(uname -r|hostname|systemd-detect-virt)$/,
];

const FORBIDDEN: RegExp[] = [
  /^ip .*\b(set|add|del|delete|flush|change|replace)\b/,
  /^nmcli\b/,
  /^systemctl .*\b(start|stop|restart|reload|enable|disable|mask|kill|isolate)\b/,
  /^(modprobe|rmmod|insmod|rm|mv|cp|tee|dd|sudo|netplan|ifup|ifdown|dhclient|wpa_cli|resolvectl|reboot|shutdown|apt|apt-get|dpkg|grub-reboot|update-grub|virsh)\b/,
  /^ethtool -[^i]/,
  /^iw .*\b(set|connect|disconnect|scan|del|add)\b/,
];

const isAllowed = (call: string) => ALLOWED.some((re) => re.test(call)) && !FORBIDDEN.some((re) => re.test(call));

// The script forks dozens of stub tools under Git Bash: seconds alone, but one run passed 60 s while the whole unit suite
// ran (and once on a busy PC with this file alone). Same fix as ops.cloud-upgrade.test.ts: a longer limit per script
// run, and a test limit that covers the most runs one test makes (three, in the options test).
const SCRIPT_RUN_MS = 180_000;
const SCRIPT_TESTS = { timeout: 3 * SCRIPT_RUN_MS + 60_000 };

interface Options {
  args?: string;
  outputs?: Record<string, string>;
  journal?: Partial<typeof JOURNAL>;
  /** Tools that fail (exit 1, no output) in this run. */
  failing?: string[];
}

/** Writes one stub per tool, runs the script from an empty working folder and returns its output and the calls made. */
function run({ args = '--cloud https://cloud.example.invalid:8443 --since "2026-11-12 15:00 UTC"', outputs = HOST, journal = JOURNAL, failing = [] }: Options = {}): Run {
  const dir = mkdtempSync(path.join(tmpdir(), 'meta-lister-netcheck-'));
  const bin = path.join(dir, 'bin');
  const fixtures = path.join(dir, 'fixtures');
  const workDir = path.join(dir, 'work');
  for (const d of [bin, fixtures, workDir]) mkdirSync(d);
  const calls = path.join(dir, 'calls.log');
  writeFileSync(calls, '');
  const keys = Object.keys(outputs);
  keys.forEach((key, i) => writeFileSync(path.join(fixtures, `${i}.out`), outputs[key]!));
  writeFileSync(path.join(fixtures, 'keys'), keys.join('\n') + '\n');
  for (const [name, text] of Object.entries(journal)) writeFileSync(path.join(fixtures, `journal-${name}.out`), text ?? '');
  for (const tool of [...READ_TOOLS, ...WRITE_TOOLS]) {
    const lines = [
      '#!/usr/bin/env bash',
      // "tool args", or just "tool" when called without arguments.
      `printf '%s\\n' "${tool}\${*:+ $*}" >> '${posix(calls)}'`,
      ...(failing.includes(tool) ? ['exit 1'] : []),
    ];
    if (tool === 'journalctl') {
      lines.push(
        `f='${posix(fixtures)}'`,
        'case "$*" in',
        '  *" -k") cat "$f/journal-kernel.out" 2>/dev/null ;;',
        '  *"-u meta-lister-worker") cat "$f/journal-worker.out" 2>/dev/null ;;',
        '  *"-u NetworkManager"*) cat "$f/journal-net.out" 2>/dev/null ;;',
        'esac',
        'exit 0',
      );
    } else if (READ_TOOLS.includes(tool)) {
      lines.push(
        `f='${posix(fixtures)}'`,
        `n=0; while IFS= read -r key; do if [ "$key" = "${tool}\${*:+ $*}" ]; then cat "$f/$n.out"; exit 0; fi; n=$((n + 1)); done < "$f/keys"`,
        'exit 1',
      );
    } else {
      lines.push('exit 0');
    }
    const file = path.join(bin, tool);
    writeFileSync(file, lines.join('\n') + '\n');
    chmodSync(file, 0o755);
  }
  // `pwd -P` gives the folder in the shell's own form (/c/... under Git Bash), which PATH needs. Before the script runs,
  // every tool must resolve to its stub: a real ping, curl or journalctl never runs from this test.
  const script = [
    `B="$(cd '${posix(bin)}' && pwd -P)"`,
    'export PATH="$B:$PATH"',
    `for t in ${[...READ_TOOLS, ...WRITE_TOOLS].join(' ')}; do [ "$(command -v "$t")" = "$B/$t" ] || { echo "stub not first on PATH: $t" >&2; exit 97; }; done`,
    `cd '${posix(workDir)}'`,
    `bash '${posix(path.join(root, SCRIPT))}' ${args}`,
  ].join('\n');
  const r = spawnSync(bashPath(), ['-c', script], { cwd: root, encoding: 'utf8', timeout: SCRIPT_RUN_MS });
  if (r.status === 97) throw new Error(r.stderr);
  return {
    status: r.status ?? -1,
    stdout: r.stdout ?? '',
    // A run killed by the time limit has no exit code (status -1): say so instead of failing with no reason.
    stderr: (r.stderr ?? '') + (r.error ? `\n[test harness] ${r.error.message}` : ''),
    calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean),
    workDir,
  };
}

const summaryOf = (out: string) => out.slice(out.indexOf('## Summary'));

describe('check-network.sh: options', SCRIPT_TESTS, () => {
  it('prints its usage and refuses unknown options', () => {
    const help = run({ args: '--help' });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('Usage: bash check-network.sh');
    expect(help.calls).toEqual([]);
    const bad = run({ args: '--no-such-option' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('unknown option: --no-such-option');
    const empty = run({ args: '--since' });
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain('--since needs a value');
  });
});

describe('check-network.sh on the G10 host (STUB)', SCRIPT_TESTS, () => {
  const r = run();

  it('finishes and says it changed nothing', () => {
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Read-only: this report changed no setting.');
    expect(r.stdout).toContain('meta-lister-g10-01');
    expect(r.stdout).toContain('6.8.0-139-generic');
  });

  it('lists interfaces with driver, PCI id, state and speed, and flags the controller with no driver', () => {
    expect(r.stdout).toMatch(/wlp1s0 .*state UP.*driver rtw_8822ce.*PCI 10ec:c822/);
    expect(r.stdout).toMatch(/virbr0 .*driver bridge.*virtual/);
    expect(r.stdout).toMatch(/vnet3 .*driver tun/);
    expect(r.stdout).not.toMatch(/^- lo /m);
    expect(r.stdout).toContain('02:00.0 Ethernet controller [0200]: Realtek Semiconductor Co., Ltd. RTL8125 2.5GbE Controller [10ec:8125] (rev 0c)');
    expect(summaryOf(r.stdout)).toContain('NO DRIVER BOUND: 02:00.0 [10ec:8125] (rev 0c) (kernel modules: r8169)');
  });

  it('reports Wi-Fi signal, bitrates and the retry counters, without the network name', () => {
    const s = summaryOf(r.stdout);
    expect(s).toContain('wlp1s0 Wi-Fi: signal -71 dBm (avg -70 dBm), 5180 MHz, tx 433.3 MBit/s, rx 390.0 MBit/s');
    expect(s).toContain('tx retries 15230, tx failed 37, beacon loss 3, connected 5400 seconds');
    expect(r.stdout).not.toContain('HomeNetworkName');
  });

  it('passes the start time to journalctl and shows disconnects and kernel network messages', () => {
    expect(r.calls).toContain('journalctl --no-pager -o short-iso --since 2026-11-12 15:00 UTC -k');
    expect(r.stdout).toContain('CTRL-EVENT-DISCONNECTED');
    expect(r.stdout).toContain('Gained carrier');
    expect(r.stdout).toContain('unknown chip XID 688');
    expect(r.stdout).toContain('deauthenticating from');
    expect(r.stdout).not.toContain('new high-speed USB device');
    const s = summaryOf(r.stdout);
    expect(s).toContain('Network log lines since 2026-11-12 15:00 UTC: 5 (disconnects 1)');
    expect(s).toContain('Kernel network lines since 2026-11-12 15:00 UTC: 2');
    expect(s).toContain('Failed units: systemd-networkd-wait-online.service');
  });

  it('shows the default route, DNS, ping and the cloud health check', () => {
    const s = summaryOf(r.stdout);
    expect(s).toContain('Default route: via 192.168.50.1 dev wlp1s0');
    expect(s).toContain('DNS cloud.example.invalid: 192.0.2.10');
    expect(s).toContain('Ping cloud.example.invalid: 5 packets transmitted, 5 received, 0% packet loss');
    expect(s).toContain('rtt min/avg/max/mdev = 3.1/12.4/40.2/14.1 ms');
    expect(s).toContain('Cloud https://cloud.example.invalid:8443/healthz: HTTP 200 in 0.342s');
  });

  it('never prints a secret and shortens MAC addresses', () => {
    expect(r.stdout).not.toContain('hunter2');
    expect(r.stdout).toContain('psk=[redacted]');
    expect(r.stdout).not.toContain('a4:2b:b0:12:34:56');
    expect(r.stdout).toContain('xx:xx:xx:xx:34:56');
  });

  it('calls only read commands: no ip link set, nmcli, systemctl restart, modprobe, rm or any other write', () => {
    expect(r.calls.length).toBeGreaterThan(10);
    for (const call of r.calls) expect(isAllowed(call), call).toBe(true);
    for (const tool of WRITE_TOOLS) expect(r.calls.filter((c) => c.split(' ')[0] === tool), tool).toEqual([]);
    // The checker itself is not vacuous: each write the brief names is caught.
    for (const write of ['ip link set enp2s0 up', 'nmcli connection up wifi', 'nmcli connection down wifi', 'nmcli connection modify wifi x y', 'systemctl restart systemd-networkd', 'modprobe r8169', 'rm -f /etc/netplan/60-wifi.yaml']) {
      expect(isAllowed(write), write).toBe(false);
    }
  });

  it('writes no file: the working folder stays empty', () => {
    expect(readdirSync(r.workDir)).toEqual([]);
  });
});

describe('check-network.sh inside the worker VM (STUB)', SCRIPT_TESTS, () => {
  const vm: Record<string, string> = {
    'ip -o link show':
      '1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN mode DEFAULT\\    link/loopback 00:00:00:00:00:00\n' +
      '2: enp1s0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UP mode DEFAULT\\    link/ether 52:54:00:d2:e1:01\n',
    'ip -brief addr show': 'lo UNKNOWN 127.0.0.1/8\nenp1s0 UP 192.168.122.10/24\n',
    'ip route show default': 'default via 192.168.122.1 dev enp1s0 proto dhcp src 192.168.122.10 metric 100\n',
    'ethtool -i enp1s0': 'driver: virtio_net\nversion: 1.0.0\nbus-info: 0000:01:00.0\n',
    'ethtool enp1s0': 'Settings for enp1s0:\n\tSpeed: Unknown!\n\tLink detected: yes\n',
    'lspci -nnk': '01:00.0 Ethernet controller [0200]: Red Hat, Inc. Virtio 1.0 network device [1af4:1041] (rev 01)\n\tKernel driver in use: virtio-pci\n',
    'lspci -nn -s 0000:01:00.0': '01:00.0 Ethernet controller [0200]: Red Hat, Inc. Virtio 1.0 network device [1af4:1041] (rev 01)\n',
    'uname -r': '6.8.0-149-generic\n',
    'hostname': 'meta-lister-vm\n',
    'systemd-detect-virt': 'kvm\n',
    'systemctl --failed --no-pager --plain --no-legend': '',
    'ping -c 3 -W 2 192.0.2.10':
      '--- 192.0.2.10 ping statistics ---\n3 packets transmitted, 2 received, 33.3333% packet loss, time 2003ms\nrtt min/avg/max/mdev = 4.0/5.0/6.0/1.0 ms\n',
    'curl -sS -o /dev/null -w %{http_code} %{time_total}s --max-time 10 https://192.0.2.10:8443/healthz': '200 0.120s',
  };
  const r = run({ args: '--cloud https://192.0.2.10:8443/ --ping-count 3', outputs: vm, failing: ['iw'] });

  it('works without Wi-Fi, skips the DNS lookup for an IP address and uses the default start time', () => {
    expect(r.status, r.stderr).toBe(0);
    const s = summaryOf(r.stdout);
    expect(s).toContain('Machine: meta-lister-vm, kernel 6.8.0-149-generic, virtualization kvm');
    expect(s).toMatch(/enp1s0 .*state UP.*driver virtio_net.*PCI 1af4:1041/);
    expect(s).toContain('DNS 192.0.2.10: an IP address, no lookup needed');
    expect(s).toContain('33.3333% packet loss');
    expect(s).toContain('Wi-Fi: none on this machine');
    expect(s).toContain('Failed units: none');
    expect(r.calls).not.toContain('getent ahosts 192.0.2.10');
    expect(r.calls).toContain('journalctl --no-pager -o short-iso --since 6 hours ago -u meta-lister-worker');
  });

  it('counts the worker tick failures with their times and errors, without the device id', () => {
    const s = summaryOf(r.stdout);
    expect(s).toContain('Worker tick failures since 6 hours ago: 2');
    expect(r.stdout).toContain('2026-11-12T18:15:01+00:00 TypeError: fetch failed');
    expect(r.stdout).toContain('2026-11-12T18:16:10+00:00 TimeoutError: The operation was aborted due to timeout');
    expect(r.stdout).not.toContain('dev_0mw6bg93a33385620bb2d1b82');
    for (const call of r.calls) expect(isAllowed(call), call).toBe(true);
  });
});

describe('check-network.sh with a USB Ethernet adapter (STUB, task fab-1-box-prep)', SCRIPT_TESTS, () => {
  // The G10 with a USB 2.5G adapter (RTL8156, driver r8152) on the cable and Wi-Fi as the fallback (route metric 600).
  const usb: Record<string, string> = {
    ...HOST,
    'ip -o link show':
      HOST['ip -o link show']! +
      '5: enx00e04c680001: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc fq_codel state UP mode DEFAULT group default qlen 1000\\    link/ether 00:e0:4c:68:00:01 brd ff:ff:ff:ff:ff:ff\n',
    'ip -brief addr show': HOST['ip -brief addr show']! + 'enx00e04c680001 UP 192.168.50.20/24\n',
    'ip route show default':
      'default via 192.168.50.1 dev enx00e04c680001 proto dhcp src 192.168.50.20 metric 100\ndefault via 192.168.50.1 dev wlp1s0 proto dhcp src 192.168.50.192 metric 600\n',
    'ethtool -i enx00e04c680001': 'driver: r8152\nversion: v1.12.13\nbus-info: usb-0000:00:14.0-2\n',
    'ethtool enx00e04c680001': 'Settings for enx00e04c680001:\n\tSpeed: 2500Mb/s\n\tLink detected: yes\n',
  };
  const r = run({ outputs: usb });
  const plain = run();

  it('reports the USB adapter with its driver, link and speed, and the route it carries', () => {
    expect(r.status, r.stderr).toBe(0);
    const s = summaryOf(r.stdout);
    expect(s).toMatch(/enx00e04c680001 .*state UP.*driver r8152.*USB at usb-0000:00:14\.0-2/);
    expect(s).toContain('USB Ethernet: enx00e04c680001 driver r8152, link yes, speed 2500Mb/s, carries the default route (metric 100)');
    expect(s).toContain('Default route: via 192.168.50.1 dev enx00e04c680001');
    expect(r.stdout).not.toContain('00:e0:4c:68:00:01');
    for (const call of r.calls) expect(isAllowed(call), call).toBe(true);
  });

  it('says when no USB Ethernet adapter is plugged in', () => {
    expect(plain.status, plain.stderr).toBe(0);
    expect(summaryOf(plain.stdout)).toContain('USB Ethernet: none (see docs/ops/BOX_PREP.md for the adapter list)');
  });
});

describe('check-network.sh when tools fail (STUB)', SCRIPT_TESTS, () => {
  it('keeps going and says what failed', () => {
    const r = run({ journal: {}, failing: ['iw', 'journalctl', 'getent', 'ping', 'curl', 'ethtool', 'systemctl'] });
    expect(r.status, r.stderr).toBe(0);
    const s = summaryOf(r.stdout);
    expect(s).toContain('DNS cloud.example.invalid: FAILED (no address)');
    expect(s).toContain('Ping cloud.example.invalid: FAILED');
    expect(s).toContain('Cloud https://cloud.example.invalid:8443/healthz: FAILED');
    expect(s).toContain('Network log lines since 2026-11-12 15:00 UTC: could not read the journal');
    expect(s).toContain('Failed units: could not ask systemd');
    expect(s).toContain('NO DRIVER BOUND');
  });

  it('without --cloud, skips DNS, ping and the health check and says how to add them', () => {
    const r = run({ args: '' });
    expect(r.status, r.stderr).toBe(0);
    expect(summaryOf(r.stdout)).toContain('Cloud: not checked (give --cloud https://CLOUD_HOST:PORT)');
    expect(r.calls.filter((c) => /^(getent|ping|curl) /.test(c))).toEqual([]);
  });

  it('trusts the pilot certificate authority given with --ca for the health check', () => {
    const r = run({ args: '--cloud https://cloud.example.invalid:8443 --ca /etc/meta-lister/pilot-ca.crt' });
    expect(r.status, r.stderr).toBe(0);
    const curl = r.calls.filter((c) => c.startsWith('curl '));
    expect(curl).toEqual(['curl -sS -o /dev/null -w %{http_code} %{time_total}s --max-time 10 --cacert /etc/meta-lister/pilot-ca.crt https://cloud.example.invalid:8443/healthz']);
    for (const call of r.calls) expect(isAllowed(call), call).toBe(true);
  });
});

describe('check-network.sh source', () => {
  const text = readFileSync(path.join(root, SCRIPT), 'utf8');
  const code = text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

  it('contains no write command and writes no file', () => {
    expect(code).not.toMatch(/\b(nmcli|modprobe|rmmod|insmod|sudo|ifup|ifdown|dhclient|wpa_cli|resolvectl|tee|mktemp)\b/);
    // The only netplan word allowed is the journal unit name netplan-wpa-* (netplan's Wi-Fi service).
    expect(code).not.toMatch(/\bnetplan\b(?!-wpa-)/);
    expect(code).not.toMatch(/\b(rm|mv|cp|dd) /);
    expect(code).not.toMatch(/systemctl (start|stop|restart|reload|enable|disable)/);
    expect(code).not.toMatch(/ip [a-z -]*\b(set|add|del|flush|change|replace)\b/);
    // Output redirections only go to /dev/null or between standard streams.
    for (const m of code.matchAll(/[0-9&]?>>?\s*([^\s;|)]+)/g)) expect(m[1], m[0]).toMatch(/^(\/dev\/null|&[12])$/);
  });
});
