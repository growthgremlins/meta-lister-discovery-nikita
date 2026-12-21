# Headed worker on the VM: drop-in, install checks, self-check and rollback (rel-6)

Testmarket only. This page covers **how the worker runs headed on one device** and how to undo it. It does not
approve a deploy. Putting any of this on the G10 is step W3, which needs the owner's approval for that device in the
issue. The base unit `ops/vm/meta-lister-worker.service` **stays headless**. Headed mode is one systemd drop-in, and
removing it brings back exactly the old headless launch.

Related: `docs/ops/CYCLE2_HEADED_RUNBOOK.md` (what headed mode is, how to read the identity report, recovery from a
lost display), `docs/ops/PILOT_FACEBOOK_GATE.md` (the pilot gate) and `docs/ops/PILOT_RELEASE.md` (the release steps,
owned by doc-3).

## 1. The headed drop-in

The release ships the file at `ops/vm/meta-lister-worker.service.d/10-headed.conf`. Its whole configuration is three
lines:

```
[Service]
Environment=META_LISTER_BROWSER_MODE=headed
Environment=META_LISTER_HEADLESS=false
```

Install it only on a device the owner approved for headed mode:

```
install -d -m 0755 /etc/systemd/system/meta-lister-worker.service.d
install -m 0644 /opt/meta-lister-platform/current/ops/vm/meta-lister-worker.service.d/10-headed.conf \
  /etc/systemd/system/meta-lister-worker.service.d/10-headed.conf
systemctl daemon-reload && systemctl restart meta-lister-worker
```

Copy the file exactly as shipped. `install-worker.sh` compares the installed copy with the release copy (`cmp`) and
refuses to switch releases if they differ.

### Pitfalls

- **An empty `META_LISTER_HEADLESS=` stops the worker.** The base unit sets `META_LISTER_HEADLESS=true`. The drop-in
  must override it with `false`. Clearing it (`Environment=META_LISTER_HEADLESS=`) or leaving the line out keeps a
  value other than `false`. `resolveBrowserMode` then throws `BROWSER_MODE_CONFLICT`, and the worker exits with code 2
  ("Refusing to start: BROWSER_MODE_CONFLICT"). `RestartPreventExitStatus=2` stays in the base unit, so systemd does
  not restart it in a loop: the unit just stays failed until the drop-in is fixed. `test/ops.scripts.test.ts`
  replays this merge.
- **`PrivateTmp=yes` stays.** Each Xvfb display socket lives in the worker's own `/tmp`, which no other service sees.
  Do not turn PrivateTmp off to "find" a display. Read the startup log's identity report instead
  (`CYCLE2_HEADED_RUNBOOK.md` section 4).
- **Up to 2 Xvfb.** `META_LISTER_MAX_CONCURRENT=2` means up to two headed browsers at a time, and each has its own
  Xvfb display. `TimeoutStopSec=60` stays. How long a headed stop takes on the G10 has NOT been measured (an open
  rel-6 follow-up).
- **Fonts.** Headed Chromium with no fonts draws no text. `install-worker.sh` requires `fc-list` to list at least one
  font. `fonts-dejavu-core` is the owner-approved package. The script never installs it: install it with that
  approval (`apt-get install fonts-dejavu-core`), then run the installer again.
- **No other Chromium on the VM while the worker holds profiles.** Before every launch, profile reconciliation scans
  every process. Chromium running under any other user (an operator's desktop session, a manual Playwright run as
  root) has a `/proc/PID/exe` the worker cannot read, so the scan cannot prove the process is not using a profile.
  It fails closed with `RECONCILIATION_UNCERTAIN`, and the job is refused rather than launched. Close it before the
  worker runs. Never run the worker's profiles under another user.

## 2. What `install-worker.sh` checks when the drop-in is present

The drop-in decides it: `/etc/systemd/system/meta-lister-worker.service.d/10-headed.conf` exists. Without the
drop-in the installer checks only what it checked before. Every failure stops **before** the `current` symlink
switches, and the message ends with "nothing was switched".

1. The installed drop-in is byte-identical to this release's `ops/vm/meta-lister-worker.service.d/10-headed.conf`.
2. After `playwright install --with-deps chromium`:
   - `dpkg -s xvfb`, else "xvfb is not installed (needed for headed mode)";
   - `command -v Xvfb`, else "Xvfb binary not found";
   - `fc-list` lists at least 1 font, else the fonts-dejavu-core message above.
3. After the usual headless Chromium start check, the **headed self-check**. It runs as the service user under the
   unit's hardening:

   ```
   systemd-run --wait --pipe --quiet --collect --uid=meta-lister-worker \
     -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes -p NoNewPrivileges=yes -p UMask=0077 \
     -p ReadWritePaths=/var/lib/meta-lister-worker --working-directory=<release dir> \
     --setenv=PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright \
     /usr/local/bin/node <release dir>/scripts/measure-headed-browser.mjs \
     --accounts 1 --settle 5 --fixture local --out /tmp/meta-lister-headed-self-check
   ```

   It **passes** only if all of these hold:
   - exit 0;
   - every identity record has `"headless":false`;
   - a display `:N`;
   - an executable ending `chrome-linux64/chrome` (the pinned Chromium, not `chrome-headless-shell`);
   - no `--headless` in the browser's argv;
   - no DevTools debugging-port flag in the browser's argv;
   - the measurement's summary is PASS.

   Anything else fails the install, and the last 30 lines of the output go to stderr. The check loads only the local
   fixture page and never contacts Facebook. The pass line reads "headed self-check passed: display :N, <executable>,
   no --headless, no CDP port, N font(s) seen".

All of this is covered against a STUB box by `test/ops.install-worker.test.ts` (fake dpkg, Xvfb, fc-list and
systemd-run). The first real self-check runs in the VM rehearsal's headed variant or at W3.

## 3. Roll back to headless

```
rm /etc/systemd/system/meta-lister-worker.service.d/10-headed.conf
systemctl daemon-reload && systemctl restart meta-lister-worker
```

Then verify:

- `journalctl -u meta-lister-worker -b --since "-5 min" | grep 'headed browser identity'` prints nothing once the
  worker has launched a browser. A headless launch logs no identity report.
- `pgrep -u meta-lister-worker Xvfb` prints nothing (exit 1).

Profile directories are not moved or reset by switching modes.

## 4. The Facebook pilot drop-in (`20-pilot-facebook.conf`)

A release made with `--pilot-account <acc id>` carries
`ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf`. It sets:

- `META_LISTER_FACEBOOK_VIA=extension`;
- `META_LISTER_PILOT_FACEBOOK_ACCOUNT=<acc id>`;
- `META_LISTER_EXTENSION_DIR=/opt/meta-lister-platform/current/extension`;
- the pinned extension's `META_LISTER_EXTENSION_ID`, `META_LISTER_EXTENSION_VERSION` and
  `META_LISTER_EXTENSION_TREE_SHA256`.

Install it **only at the owner-approved W3**, with the same `install -m 0644` / `daemon-reload` / `restart` steps
as section 1. At the same time, the cloud's pil-3 setting `META_LISTER_PILOT_FACEBOOK_ACCOUNT` must name **the same**
account id (`docs/ops/PILOT_FACEBOOK_GATE.md`). Every live Facebook action still needs the owner's explicit approval
for that operation, and owner consent does not open O01/O02.

While this drop-in is installed, `install-worker.sh` refuses a release that carries no `extension/`, and a release
whose extension tree sha256 differs from the drop-in's `META_LISTER_EXTENSION_TREE_SHA256`.

Rollback: remove `20-pilot-facebook.conf`, `systemctl daemon-reload && systemctl restart meta-lister-worker`, and
clear the cloud's pil-3 setting. `rollback-worker.sh` does not yet check that the release it goes back to carries the
extension (a rel-6 follow-up). Remove the pilot drop-in first.

## 5. RELEASE.json blocks and the extension tree

`npm run release` (dev PC only) takes these optional flags:

- `--headed` adds a `headed` block (the drop-in's file, install path, text and sha256);
- `--extension <built bridge dir> --extension-sha256 <sha>` copies the built bridge into the tarball's `extension/`
  and adds an `extension` block;
- `--pilot-account <acc id>` adds a `pilot` block, and needs `--headed` and `--extension`.

A release made without them keeps the old RELEASE.json byte for byte. The only bridge build a release may carry is
the pin `DREIDAS/dreidas-market-lister` v1.4.3, tree sha256
`016ff3c79806124ecd45f044467461276d28f451b428412e92aecf61a0f02f87` (`ops/release/release-blocks.ts`). `verify-release`
checks every block against the tarball's files.

On the box, when the release has an `extension/` tree, `install-worker.sh`:

- refuses symlinks and anything that is not a plain file or folder;
- sets folders to 0755 and files to 0644, whatever the umask was;
- recomputes the tree sha256, with the same algorithm as `computeTreeSha256`;
- refuses the release if that sha256 differs from RELEASE.json's `tree_sha256`.

STUB-tested, including under umask 0002. The mode and symlink asserts run only off Windows.

## 6. Not run

- The reboot gate: headed worker, then a reboot, then a headed launch again with the drop-in still applied. **NOT RUN.**
- A real self-check on the G10: **NOT RUN** (W3).
- Measuring TimeoutStopSec on a headed stop: **NOT RUN**.
