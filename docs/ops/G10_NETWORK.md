# G10 network: the RTL8125 Ethernet port, and a plan to move the worker off Wi-Fi

Status: **option A RUN on the G10 on 2026-11-29: PASS (LIVE hardware, no Facebook).** The HWE kernel 7.0.0-44 drives
the built-in port (`RTL8125D, XID 689`) at 1 Gbps, and Wi-Fi takes over when the cable is pulled. Results are in
section 7. Since then `ops/host/setup-host.sh` step 6 installs the HWE kernel on every G10. Sections 2 to 6 are the plan
as written before the run, kept unchanged; options B to D were not needed.
Results stay testmarket only; O01/O02 remain unverified gates.

Tags used below:
- **VERIFIED**: read in the primary source at the URL given (source code at a named tag, an Ubuntu archive record, or
  vendor and Ubuntu pages).
- **UNVERIFIED**: an inference or a vendor claim that nobody has checked on this machine yet.

## 1. Why this matters

- **G10 Day 1** (`00_COMMAND_CENTER/evidence/2026-11-07-g10-day1/results.md`): the Ethernet controller is a "Realtek
  RTL8125 2.5GbE (rev 0c)". `lspci` lists `Kernel modules: r8169` for it, but no `Kernel driver in use`. The host
  runs Ubuntu Server 24.04 on kernel `6.8.0-139-generic` and reaches the network over Wi-Fi only (RTL8822CE,
  `rtw_8822ce`, `wlp1s0`, `/etc/netplan/60-wifi.yaml`).
- **Read-only inspection, 2026-11-12**
  (`00_COMMAND_CENTER/evidence/2026-11-12-cycle1-final-verification/g10-readonly-inspection.md`): the worker logs
  `worker tick failed` with `TypeError: fetch failed` or `TimeoutError`. That happens 10 to 152 times a day, in bursts
  about every 3 hours. The cause is **UNVERIFIED**: Wi-Fi is a suspect, not a finding. The same inspection found that
  `systemd-networkd-wait-online.service` had failed, that `/var/run/reboot-required` was set for 6.8.0-147, and that
  unattended-upgrades is on.

A working cable takes Wi-Fi out of the question. `ops/host/check-network.sh` (section 6) gives the evidence either way.

## 2. Which RTL8125 revisions each option supports

The in-kernel driver `r8169` identifies the chip by an **XID**, read from the chip's TxConfig register and masked with
`0x7cf`. It does not use the PCI revision. Both the RTL8125 PCI ids, `10ec:8125` and `10ec:3000`, are in r8169's PCI
table in every version below. So the PCI id and `(rev 0c)` alone do not tell you whether a given kernel supports the
chip. Only the XID does.

| XID | Chip name in r8169 | Mainline kernel (kernel.org) | Ubuntu 24.04 GA kernel 6.8 (incl. 6.8.0-151) | Ubuntu 24.04 HWE kernel 7.0 (7.0.0-43.43~24.04.1) | Ubuntu `r8125-dkms` 9.011.00 | Realtek r8125 9.018.00 |
|---|---|---|---|---|---|---|
| 609 | RTL8125A | 6.8 and later | yes | yes | yes (RTL8125A) | listed (RTL8125) |
| 641 | RTL8125B | 6.8 and later | yes | yes | yes (RTL8125B) | listed (RTL8125B(G)) |
| 688 | RTL8125D | 6.13 and later | **no** | yes | **no** | listed (RTL8125D), UNVERIFIED |
| 689 | RTL8125D | 6.14 and later | **no** | yes | **no** | listed (RTL8125D), UNVERIFIED |
| 681 | RTL8125BP | 6.14 and later | **no** | yes | **no** | listed (RTL8125BP), UNVERIFIED |
| 68a | RTL8125K | UNVERIFIED (first version not checked) | **no** | yes | **no** | listed (RTL8125K), UNVERIFIED |

**Inference (UNVERIFIED until step 4.1 is run):** 6.8's r8169 knows only XIDs 609 and 641, and on Day 1 it bound to
nothing. That fits a newer chip, such as RTL8125D, BP or K, for which 6.8 prints "unknown chip XID" and gives up. The
XID line from the boot log settles it.

Sources (VERIFIED):

- **Mainline r8169**:
  https://git.kernel.org/pub/scm/linux/kernel/git/torvalds/linux.git/tree/drivers/net/ethernet/realtek/r8169_main.c
  - Read with `git fetch --depth 1 origin tag <tag>` and `git show <tag>:drivers/net/ethernet/realtek/r8169_main.c`,
    because the web view sits behind a bot check. Each tag is at `...r8169_main.c?h=<tag>`.
  - Tags `v6.8` and `v6.11`: the chip table has `{ 0x7cf, 0x641, RTL_GIGA_MAC_VER_63 }` (RTL8125B) and
    `{ 0x7cf, 0x609, RTL_GIGA_MAC_VER_61 }` (RTL8125A). v6.11 adds RTL8126A (0x649).
  - Tag `v6.12`: no 0x681, 0x688 or 0x689.
  - Tag `v6.13`: adds `{ 0x7cf, 0x688, RTL_GIGA_MAC_VER_64 }`, RTL8125D, firmware `rtl_nic/rtl8125d-1.fw`.
  - Tag `v6.14`: adds 0x689 (RTL8125D, `rtl_nic/rtl8125d-2.fw`) and 0x681 (RTL8125BP, `rtl_nic/rtl8125bp-2.fw`).
  - Tag `v6.17` keeps them, in the form `{ 0x7cf, 0x689, RTL_GIGA_MAC_VER_64, "RTL8125D", FIRMWARE_8125D_2 }`.
- **Ubuntu noble kernel**: https://git.launchpad.net/~ubuntu-kernel/ubuntu/+source/linux/+git/noble, same file.
  - Tags `Ubuntu-6.8.0-139.139` (the G10's running kernel) and `Ubuntu-6.8.0-151.151` (the newest 6.8 tag) have only
    0x641 and 0x609. **No 6.8 update fixes this chip.**
  - Tag `Ubuntu-hwe-7.0-7.0.0-43.43_24.04.1` has `{ 0x7cf, 0x681, RTL_GIGA_MAC_VER_66, "RTL8125BP", FIRMWARE_8125BP_2 }`,
    `{ 0x7cf, 0x68a, RTL_GIGA_MAC_VER_64, "RTL8125K", FIRMWARE_8125K_1 }` (`rtl_nic/rtl8125k-1.fw`),
    `{ 0x7cf, 0x689, ..., "RTL8125D", FIRMWARE_8125D_2 }`, `{ 0x7cf, 0x688, ..., "RTL8125D", FIRMWARE_8125D_1 }`,
    `{ 0x7cf, 0x641, ..., "RTL8125B", ... }` and `{ 0x7cf, 0x609, ..., "RTL8125A", ... }`. Its PCI table includes
    `0x8125` and `0x3000`.
- **r8169's two boot messages** (same file, tag `v6.8` and `Ubuntu-6.8.0-139.139`):
  - when the XID is unknown, the probe fails with
    `"unknown chip XID %03x, contact r8169 maintainers (see MAINTAINERS file)\n"` (error -ENODEV), so no driver binds;
  - when it is known, it logs `"%s, %pM, XID %03x, IRQ %d\n"`, which is the chip name, MAC, XID and IRQ.
- **Firmware loading**: `drivers/net/ethernet/realtek/r8169_firmware.c`, same tree. When the firmware file is
  missing, it warns `"Unable to load firmware %s (%d)\n"` and the driver carries on without the patch. Whether the
  link then behaves well on this chip is UNVERIFIED.
- **Ubuntu `r8125-dkms` 9.011.00-4ubuntu1.1** (noble-updates, **multiverse**). Source:
  https://launchpad.net/ubuntu/+archive/primary/+sourcefiles/r8125/9.011.00-4ubuntu1.1/r8125_9.011.00.orig.tar.xz
  - `src/r8125_n.c` knows CFG_METHOD_2/3 (RTL8125A), 4/5 (RTL8125B), 6/7 (RTL8168KB) and 8 (RTL8126A).
  - It detects the chip with `reg = val32 & 0x7c800000` (cases 0x60800000, 0x64000000, 0x64800000).
  - For any other chip it prints "unknown chip version (%x)" and then "Realtek unknown chip version, assuming %s"
    (RTL8125A). That means it drives an unknown chip as if it were a different one.
  - There is no RTL8125D, BP or K.
  - Changelog: https://changelogs.ubuntu.com/changelogs/pool/multiverse/r/r8125/r8125_9.011.00-4ubuntu1.1/changelog
    - 4ubuntu1.1: "Support Linux 6.11 (LP: #2092071)";
    - 4ubuntu1: "Linux 6.8 FTBFS fix (LP: #2059256)".
    - The upstream release 9.011.00 dates from about January 2023.
- **Realtek's own driver**: https://www.realtek.com/Download/List?cate_id=584
  - It lists "2.5G Ethernet LINUX driver r8125 for kernel up to 7.1", version 9.018.00, dated 2026/07/03.
  - The page names the chips "RTL8125 / RTL8125B(G) / RTL8125D / RTL8125K" and "RTL8125BP / RTL8125CP". It does not
    say per chip which driver version supports it, so the D, BP and K support is UNVERIFIED.
  - The tarball has not been downloaded or inspected.

## 3. Options

### A. Ubuntu HWE kernel 7.0 (recommended)

- **What it is.** Install `linux-generic-hwe-24.04`, Ubuntu's hardware-enablement kernel for 24.04, now 7.0.
  - Its r8169 knows every RTL8125 XID in the table above.
  - It comes from Ubuntu's main archive, signed by Canonical (so it boots with Secure Boot), with no build tools and
    no out-of-tree module.
- **Archive facts.** Launchpad API: `getPublishedBinaries` for noble amd64 at
  https://api.launchpad.net/1.0/ubuntu/+archive/primary.
  - `linux-generic-hwe-24.04` and `linux-image-generic-hwe-24.04` are at **7.0.0-43.43~24.04.1** in noble-security and
    noble-updates (source `linux-meta-hwe-7.0`). The Release pocket's 6.8.0-31.31 is the old 24.04.0 value.
- **Support.** https://ubuntu.com/kernel/lifecycle
  - "24.04.5 … HWE kernel 7.0 (Jul 2026)": standard support until May 2029, ESM until May 2034.
  - The previous HWE kernel (6.17, 24.04.4) loses standard security maintenance in July 2026.
  - Install command given there: `sudo apt-get install --install-recommends linux-generic-hwe-24.04`.
  - Server installs default to the GA kernel; HWE is opt-in.
- **Firmware.** The Ubuntu `linux-firmware` changelog
  (https://changelogs.ubuntu.com/changelogs/pool/main/l/linux-firmware/linux-firmware_20240318.git3b128b60-0ubuntu2.26/changelog)
  has:
  - 0ubuntu2.15: "rtl_nic: add firmware rtl8125d-1" and "rtl8125d-2";
  - 0ubuntu2.10: "Introduce support for RTL8125BPH 2.5 GbE controller. (LP: #2092384) rtl_nic: add firmware
    rtl8125bp-2".
  - In noble-updates the firmware is now split into packages (`linux-firmware-realtek`
    20240318.git3b128b60-0ubuntu3.1).
  - **UNVERIFIED**: whether any noble package ships `rtl8125k-1.fw`. No changelog line was found. Step 4.1 checks the
    files on the disk.
- **Downsides.**
  - A new kernel line for the whole host: KVM, the Wi-Fi driver `rtw88` and libvirt all run on it.
  - One reboot (the VM stops for a few minutes).
  - HWE kernels move to the next HWE line on a schedule. 7.0 is the last for 24.04 (lifecycle page), so the host stays
    on 7.0 until 2029.

### B. Realtek's r8125 9.018.00 through DKMS (fallback, only if A fails)

- **What it is.** Build Realtek's out-of-tree module for the running kernel and stop r8169 from claiming the port.
- **Downsides.**
  - Needs build tools on the host.
  - Must rebuild on every kernel update: DKMS does this automatically, but a build failure after unattended-upgrades
    leaves the port dead again.
  - With Secure Boot on, the module must be signed with an enrolled MOK key (UNVERIFIED: the G10's Secure Boot state
    was not recorded on Day 1).
  - Realtek's tarball comes from a vendor page, not an archive with signatures; its build steps and DKMS support are
    UNVERIFIED.
  - It replaces r8169 for every Realtek Ethernet controller on the host. The G10 has only this one.
- **Source.** Only from realtek.com (link above). **Do not take an r8125 build from GitHub mirrors, PPAs, forums or
  any other unofficial copy.**

### C. Ubuntu's `r8125-dkms` 9.011.00 (not viable)

It has no RTL8125D, BP or K (section 2). For an unknown chip it "assumes" RTL8125A, which is worse than no driver.
For the chips it does know (A and B), 6.8's r8169 already works, and on the G10 r8169 did not bind. So this package
cannot be the fix. (`r8168-dkms` is for the 1 Gb RTL8168 family and does not apply.)

### D. A USB Ethernet adapter (owner decision, purchase)

A USB 3 2.5G or 1G adapter whose chip the 6.8 kernel supports would avoid any kernel change. It is a purchase, so it
is the owner's call. Chips with an in-kernel 6.8 driver, each with its primary source in `docs/ops/BOX_PREP.md`
section 4: Realtek RTL8153 (1G, `r8152`), Realtek RTL8156 (2.5G, `r8152`) and ASIX AX88179 (1G, `ax88179_178a`). The
driver support is VERIFIED from the v6.8 kernel source and Ubuntu noble's kernel config; whether a given adapter
works on the G10 is UNVERIFIED (session 98 test, NOT RUN).

- Netplan: `ops/host/netplan-usb-ethernet.yaml` matches the adapter by driver with route metric 100, so it wins over
  Wi-Fi (600) while it has a link, and Wi-Fi is the fallback.
- Report: `check-network.sh` prints a `USB Ethernet:` line (interface, driver, link, speed, and whether it carries the
  default route), or `USB Ethernet: none`.

### Recommendation

**For the box that ships to a dealership, use D** (fab-1-box-prep, `docs/ops/BOX_PREP.md`): no kernel change before
shipping. A stays the later option for the built-in port.

For the built-in port later: **use A, the HWE 7.0 kernel**, after the read-only check in 4.1 confirms that the XID is one 7.0 knows. Reasons:

- it is Ubuntu's supported path for new hardware on 24.04;
- it is in the main archive, signed and security-maintained until 2029;
- it needs no out-of-tree code or build tools, and nothing changes again on each kernel update;
- the undo is one GRUB choice, because the 6.8 kernels stay installed.

Use B only if A boots but the port still fails.

## 4. Procedure for the owner-approved session (NOT RUN)

Do this at the box, with a screen and keyboard attached, and with the cable to the router at hand.

- **Timing.** Avoid the backup windows at 00:00, 06:00 and 12:00 UTC: those stop the cloud on cloudhost.
- **Before rebooting.** Tell anyone using the testmarket demo that the worker will be offline for about 5 minutes.
- **Copying the script to the G10.** Use the approved path in `docs/ops/G10_DAY1_RUNBOOK.md`. `check-network.sh`
  needs `ops/lib/common.sh` next to it (`ops/host/` and `ops/lib/` side by side, as in the release).

### 4.1 Read only: identify the chip and record a baseline

On the **host**:

```bash
lspci -nnk | grep -A3 -Ei 'ethernet|network'
# expect: "Ethernet controller [0200]: Realtek ... RTL8125 2.5GbE Controller [10ec:8125] (rev 0c)",
# "Kernel modules: r8169" and NO "Kernel driver in use" line (Day 1)
sudo journalctl -k -b 0 --no-pager | grep -i r8169
# expect: "r8169 0000:XX:00.0: error -ENODEV: unknown chip XID ???, contact r8169 maintainers (see MAINTAINERS file)"
ls -l /lib/firmware/rtl_nic/ | grep -i 8125
dpkg -l 'linux-firmware*' | grep '^ii'
apt-cache policy linux-generic-hwe-24.04
df -h /boot /
uname -r
ls /boot/vmlinuz-*
bash check-network.sh --cloud https://192.168.50.153:8443 | tee ~/network-before.txt
```

**Stop here** if:
- the XID is not 609, 641, 688, 689, 681 or 68a: 7.0 does not know it either, so file it with the evidence;
- `apt-cache policy` does not offer 7.0.0-43 or later;
- `/boot` has less than 300 MB free (UNVERIFIED size estimate).

The firmware file for the XID should be there:
- 688: `rtl8125d-1.fw`;
- 689: `rtl8125d-2.fw`;
- 681: `rtl8125bp-2.fw`;
- 68a: `rtl8125k-1.fw`.

The files may be `.fw.zst`. If yours is missing, the driver still loads without it (section 2), but note it in the
evidence.

On the **VM** (`ssh -J ... metalister@192.168.122.10`):

```bash
bash check-network.sh --cloud https://192.168.50.153:8443 | tee ~/network-before.txt
```

### 4.2 Change: install the HWE kernel and reboot

```bash
sudo apt-get update
sudo apt-get install --install-recommends linux-generic-hwe-24.04
ls /boot/vmlinuz-*        # the 6.8.0 kernels are still there, plus a 7.0.0 one
dpkg -l 'linux-image-*' | grep '^ii'
sudo virsh shutdown meta-lister-vm   # clean stop; the VM has autostart (ops/host/create-vm.sh)
sudo virsh list --all                # wait until meta-lister-vm shows "shut off"
sudo reboot
```

GRUB boots the newest kernel by default, which is now 7.0. This reboot also clears the pending reboot-required for
6.8.0-147.

### 4.3 Working check

Host after the reboot:

```bash
uname -r                                   # 7.0.0-...-generic
lspci -nnk | grep -A3 -i ethernet          # now also "Kernel driver in use: r8169"
sudo journalctl -k -b 0 --no-pager | grep -i r8169   # "RTL8125D, xx:xx:xx:xx:xx:xx, XID 688, IRQ ..." (name, XID vary)
ip -br link                                # the Ethernet interface, e.g. enp2s0 (name UNVERIFIED)
iw dev wlp1s0 link                         # Wi-Fi still connected on the new kernel
sudo virsh list                            # meta-lister-vm running (autostart)
```

Plug in the cable, then add a netplan file for it. Keep Wi-Fi as the fallback; the cable gets the lower route metric
and so wins. Put the real interface name from `ip -br link` in place of `enp2s0`.

```bash
sudo tee /etc/netplan/50-ethernet.yaml >/dev/null <<'EOF'
network:
  version: 2
  ethernets:
    enp2s0:
      dhcp4: true
      optional: true
      dhcp4-overrides:
        route-metric: 100
EOF
sudo chmod 600 /etc/netplan/50-ethernet.yaml
sudo netplan try --timeout 120
```

- `netplan try` applies the change and rolls it back after 120 seconds unless you confirm with Enter
  (https://netplan.readthedocs.io/en/stable/netplan-try/).
- That page also warns about known bugs that can stop the rollback, and says a reboot sets things right. Check the
  connection before confirming.

Checks (expected results):

```bash
sudo ethtool enp2s0 | grep -E 'Speed|Duplex|Link detected'   # Speed: 2500Mb/s (or 1000Mb/s), Link detected: yes
ip route show default            # "default via ... dev enp2s0 ... metric 100" listed before the wlp1s0 route (600)
ip -br addr show enp2s0          # the cable's DHCP address
ping -c 20 192.168.50.153        # 0% loss
bash check-network.sh --cloud https://192.168.50.153:8443 | tee ~/network-after.txt
```

In the VM: libvirt's NAT sends its traffic out of the host's default route, so the cable once it wins. That is
expected behaviour, UNVERIFIED on this box.

```bash
bash check-network.sh --cloud https://192.168.50.153:8443 | tee ~/network-after.txt
# Cloud .../healthz: HTTP 200; Worker tick failures since 6 hours ago: falls to 0 over the next day
```

- Done means: the link is up at 2.5G or 1G, the default route goes over the cable, the VM's health check is HTTP 200,
  and the worker's heartbeat continues.
- Over 24 hours, `worker tick failed` should drop well below the 10 to 152 a day seen on Wi-Fi.
- If the bursts every 3 hours continue on the cable, Wi-Fi was not the cause; that is a separate issue.
- Save `network-before.txt` and `network-after.txt` (and both from the VM) under `00_COMMAND_CENTER/evidence/`. They
  hold no secrets; the script redacts keys and shortens MACs. Label them LIVE G10 results.

### 4.4 Undo

- **The cable config only:** `sudo rm /etc/netplan/50-ethernet.yaml && sudo netplan apply`. Unplugging the cable also
  falls back to Wi-Fi.
- **The kernel (immediately):**
  1. Reboot. When the GRUB menu shows, choose **Advanced options for Ubuntu**, then
     **Ubuntu, with Linux 6.8.0-147-generic** (or 139).
  2. Ubuntu Server hides the menu by default. Pressing **Esc** during the firmware/GRUB hand-off on UEFI shows it;
     on this BIOS that is UNVERIFIED, so try it once before starting.
  3. The host is then back on 6.8 as before (no Ethernet driver, Wi-Fi only).
- **The kernel (permanently)**, booted into 6.8:

  ```bash
  uname -r                                              # must be 6.8.0-...
  sudo apt-get remove linux-generic-hwe-24.04 linux-image-generic-hwe-24.04 linux-headers-generic-hwe-24.04
  dpkg -l | grep -E 'linux-(image|modules|headers)[a-z-]*-7\.0\.0' | awk '{ print $2 }'   # exact 7.0 package names
  sudo apt-get remove <those packages>                 # update-grub runs by itself
  dpkg -l linux-generic | grep '^ii'                    # the 6.8 GA meta package is still installed
  ```

### 4.5 Risks to the running VM

- **Reboot.** The VM and the worker are down for a few minutes.
  - Autostart brings the VM back.
  - The job engine treats any job in flight as unknown-outcome and reconciles it; it does not retry blindly.
  - Testmarket only.
- **Wi-Fi on the new kernel.** If `rtw88` misbehaves on 7.0 and the cable does not work either, the box is offline:
  the reason this is done at the box. Undo by booting 6.8 from GRUB.
- **KVM and libvirt on the new kernel.** If the VM does not start (`sudo virsh start meta-lister-vm` fails), boot 6.8.
- **New address.** The cable gets its own DHCP address, so the host may get a second address next to
  192.168.50.192. The SSH jump path in `docs/ops/DEMO_RUNBOOK.md` uses the Wi-Fi address, which stays while Wi-Fi is
  up. Whether anything on cloudhost allows only the Wi-Fi address is UNVERIFIED: check before cutting Wi-Fi.
- **unattended-upgrades.** It keeps updating the 7.0 line. If a later 7.0 kernel breaks something, the same GRUB undo
  applies.

### 4.6 Fallback B commands (only if A boots but the port still fails; NOT RUN, details UNVERIFIED)

Download the tarball from https://www.realtek.com/Download/List?cate_id=584 ("r8125 for kernel up to 7.1",
9.018.00), on a PC, and copy it over. Record its SHA-256 in the evidence. Then on the host:

```bash
sudo apt-get install dkms build-essential "linux-headers-$(uname -r)"
mokutil --sb-state                     # if "SecureBoot enabled": the module needs signing with an enrolled MOK key
tar -xf r8125-9.018.00.tar.bz2         # exact archive name and layout UNVERIFIED
ls r8125-9.018.00                      # read Realtek's readme and its dkms.conf, if any, before going on
sudo cp -r r8125-9.018.00 /usr/src/r8125-9.018.00
sudo dkms add -m r8125 -v 9.018.00
sudo dkms build -m r8125 -v 9.018.00
sudo dkms install -m r8125 -v 9.018.00
echo 'blacklist r8169' | sudo tee /etc/modprobe.d/blacklist-r8169-for-r8125.conf
sudo update-initramfs -u
sudo reboot
```

- Working check: as in 4.3, but `lspci -nnk` shows `Kernel driver in use: r8125`.
- Undo:

  ```bash
  sudo dkms remove -m r8125 -v 9.018.00 --all
  sudo rm /etc/modprobe.d/blacklist-r8169-for-r8125.conf
  sudo update-initramfs -u
  sudo reboot
  ```

- Risk to the VM: the same reboot as A. In addition, after each kernel update DKMS must build the module again;
  `dkms status` shows whether it did.

## 5. What is still UNVERIFIED

- The G10's XID: step 4.1 reads it.
- The first mainline version with RTL8125K (0x68a), and whether noble ships `rtl8125k-1.fw`.
- How the PCI revision (`rev 0c`) maps to an XID.
- The interface name on 7.0 (e.g. `enp2s0`).
- The key that shows the GRUB menu on this BIOS, and the G10's Secure Boot state.
- How Realtek r8125 9.018.00 supports each chip, its build steps and DKMS support.
- Whether `rtw88` Wi-Fi and KVM behave on 7.0 on this box.
- Whether the Wi-Fi caused the worker's tick failures.

## 6. `ops/host/check-network.sh`: read-only diagnostics

```bash
bash check-network.sh [--since "6 hours ago"] [--cloud https://192.168.50.153:8443] [--ping-count 5] [--ca FILE]
```

It runs on the host or in the VM, needs no root (the journal parts need root or the `systemd-journal` group) and
prints a Markdown report ending in `## Summary`, ready to paste into a support case. It reports:

- every controller from `lspci -nnk`, flagging `NO DRIVER BOUND` when a controller has kernel modules but no driver;
- each interface's state, driver, PCI id, speed and link;
- Wi-Fi signal, frequency, bitrates and the tx retries, tx failed and beacon loss counters from `iw` (no network name);
- NetworkManager, systemd-networkd, wpa_supplicant and netplan Wi-Fi log lines since `--since`, with a disconnect
  count;
- kernel network messages since `--since`, plus this boot's r8169 or r8125 lines;
- the worker's `worker tick failed` count with time and error only (never the device id), per hour;
- failed systemd units;
- the default route, DNS of the cloud host, a short ping and an HTTPS `GET /healthz`. The health check trusts
  `/etc/meta-lister/pilot-ca.crt` when present, or `--ca`.

It never changes a setting:
- no `ip ... set`, `nmcli`, `netplan`, `systemctl restart`, `modprobe` or `rm`;
- it writes no file;
- it redacts `psk=`, `password=` and similar values, and shortens MAC addresses to their last two bytes.

`test/ops.check-network.test.ts` proves this with stub commands. Those are STUB results; the script has not yet run on
the G10.

## 7. Run on the G10, 2026-11-29 (option A): PASS

Run by Founder B with the box owner, over the tailnet (`<box1-host>`, `<box1-vm>`), not at a screen and keyboard.
The kernel install and the first reboot were typed by the owner's side; the rest was run over SSH. Full record:
`00_COMMAND_CENTER/evidence/2026-11-29-g10-hwe-ethernet/results.md`.

- **4.1 baseline (VERIFIED).** Kernel `6.8.0-149-generic`. `r8169 0000:02:00.0: error -ENODEV: unknown chip XID 689,
  contact r8169 maintainers`. `lspci -nnk`: `Kernel modules: r8169`, no `Kernel driver in use`. Only `wlp1s0`.
- **4.2 change.** `sudo apt install -y linux-generic-hwe-24.04` installed `linux-image-7.0.0-44-generic`
  `7.0.0-44.44~24.04.1` (one release newer than the 7.0.0-43 candidate in section 3). 6.8.0-149 and 6.8.0-139 stayed
  in the boot menu. Then a reboot.
- **4.3 working check (VERIFIED).** `uname -r` = `7.0.0-44-generic`. Kernel log:
  `r8169 0000:02:00.0 eth0: RTL8125D, ..., XID 689`, `eno1: renamed from eth0`,
  `PHY [r8169-0-200:00] driver [Realtek Internal NBASE-T PHY]`. `ethtool -i eno1`: firmware `rtl8125d-2_0.0.4 12/10/24`
  (linux-firmware 20240318.git3b128b60.0ubuntu3.1 already ships `rtl_nic/rtl8125d-2.fw`). The interface name is `eno1`
  (altname `enp2s0`); `70-dreidas-wired.yaml` matches it through `en*` with no change.
  - The first cable/switch port gave no carrier (`Link detected: no`) even after `ip link set eno1 down/up` and
    `ethtool -r eno1`. A different cable and port fixed it: the fault was physical, not the driver.
  - With link: `eno1: Link is Up - 1Gbps/Full - flow control rx/tx`, DHCP lease on the LAN, default route via `eno1`
    metric 100 with `wlp1s0` still up at metric 600. Ping to the router 0.5 ms, to 1.1.1.1 5.5 ms, 0% loss; `ethtool -S`
    error, drop and miss counters all 0. The VM's NAT traffic follows the host's route; its HTTPS check returned 200.
- **Wi-Fi failover (VERIFIED).** Simulated (`ip link set eno1 down` for about 50 s): Wi-Fi carried the default route
  within 5 s with 1 lost ping in 5, HTTPS 200 throughout, host online in the tailnet; `eno1` back up took the route
  back within 10 s. Physical: the cable pulled, the host and VM stayed online over Wi-Fi with 0% loss; plugged back in,
  `eno1` relinked at 1 Gbps with the same lease and took the route back.
- **4.5 risks seen.** The VM was shut down cleanly on each host shutdown (`libvirt-guests` `ON_SHUTDOWN=shutdown`) and
  came back by its autostart flag. Latency spiked to a few hundred ms for about a minute after each boot, then settled.
- **Not run.** 4.4 undo (not needed), option B, `check-network.sh --cloud` against the pilot cloud, and a day of worker
  tick failures over the cable.
