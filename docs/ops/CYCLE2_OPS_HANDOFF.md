# Cycle 2 ops handoff (proposal only; nothing here is applied)

Owner of the files named below: the program release tasks (rel-3, rel-4). Cycle 2 never edits `ops/vm/*`,
`ops/pilot-linux/*`, `ops/release/*`, `ops/lib/common.sh`, `ops/host/*`, `test/vm.rehearsal.test.ts`,
`test/ops.scripts.test.ts` or `test/ops.release.test.ts` (spec §6). Applying any item needs a coordinator-approved
release task; enabling headed mode on a real device additionally needs owner approval. The running G10 release
stays as it is until then. Status: every item is **testmarket only** and NOT RUN on Linux at this SHA.

Source: `docs/specs/CYCLE2_GRAPHICAL_BROWSER_RUNTIME.md` §6 ("Ops handoff patch"), ADR-02, ADR-05, §9.

## 1. No default change to the worker unit

`ops/vm/meta-lister-worker.service` stays headless (`Environment=META_LISTER_HEADLESS=true`). Headed mode is enabled
per device only by an approved drop-in:

```
# /etc/systemd/system/meta-lister-worker.service.d/10-headed.conf   (proposal)
[Service]
Environment=META_LISTER_BROWSER_MODE=headed
Environment=META_LISTER_HEADLESS=false
```

Notes for the release task:
- `META_LISTER_HEADLESS` must be `false` or removed with `UnsetEnvironment=META_LISTER_HEADLESS`. An empty
  `Environment=META_LISTER_HEADLESS=` makes the worker exit 2 with `BROWSER_MODE_CONFLICT`; `RestartPreventExitStatus=2`
  (already in the unit) stops a restart loop.
- `PrivateTmp=yes` (already in the unit) gives the worker a private `/tmp`, so the Xvfb auth directories
  (`/tmp/x11/<hash>/`, 0700) cannot be pre-created by another local user. Keep it.
- `META_LISTER_MAX_CONCURRENT=2` means up to two open accounts, so up to two Xvfb processes (ADR-03 is one Xvfb per open
  account browser). The measurement script reports the per-account memory and CPU (T1–T7).

## 2. `install-worker.sh` asserts Xvfb

`install-worker.sh:211` (at staging 1cf152f) already runs `playwright install --with-deps chromium`, which installs `xvfb` on
Debian/Ubuntu. Add an explicit assertion after it so a missing package fails the install instead of the first headed
launch (which would fail closed with `XVFB_BINARY_MISSING`):

```
dpkg -s xvfb >/dev/null 2>&1 || die "xvfb is not installed (needed for headed mode)"
command -v Xvfb >/dev/null || die "Xvfb binary not found"
```

## 3. Headed self-check inside the unit's sandbox

The current browser check (`install-worker.sh:235`) uses `runuser`, which does not apply the unit's hardening. A
headed self-check must run with the same properties via a transient unit, only when the drop-in from item 1 exists:

```
systemd-run --wait --pipe --uid=meta-lister-worker -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes \
  -p NoNewPrivileges=yes -p UMask=0077 -p ReadWritePaths=/var/lib/meta-lister-worker \
  --setenv=PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright \
  /usr/local/bin/node /opt/meta-lister-platform/current/scripts/measure-headed-browser.mjs --accounts 1 --settle 5 --fixture local
```

Pass condition: exit 0, `headless:false`, executable `chrome-linux64/chrome`, a display `:N`, no `--headless` and
no `--remote-debugging-port` in argv. Synthetic temporary profile and the local TestMarket fixture only; no
production profile is opened. (Spec U4 is the same check run on V.) The release must ship `scripts/` and the TestMarket
fixture next to `dist/`; whether today's release bundle does is for rel-4 to confirm.

## 4. `TimeoutStopSec=60` against the measured stop sequence

`meta-lister-worker.service:28` sets `TimeoutStopSec=60` with `KillMode=mixed`. In headed mode a stop closes each
browser, then its Xvfb, then releases the lease. Measure the full stop with two headed accounts on V
(`systemctl stop` wall time, plus spec U5: `kill -9` of the main pid leaves no Xvfb or chrome in `systemd-cgls`)
and keep 60 s only if the measured worst case is well below it. No change is proposed until V data exists.

## 5. A headed variant of the VM rehearsal

Extend `test/vm.rehearsal.test.ts` (rel-4 owns it) with a variant that installs the drop-in from item 1, runs the
item 3 self-check, runs one TestMarket job headed, removes the drop-in (item 6) and confirms the next launch is
headless again. It must report `HEADED TESTS: required=true` on Linux CI and fail, not skip, when no headed browser
starts.

## 6. Rollback removes only the override

```
rm /etc/systemd/system/meta-lister-worker.service.d/10-headed.conf
systemctl daemon-reload && systemctl restart meta-lister-worker
```

Nothing else changes: same release, same data dir, same profiles, same lock root. With `META_LISTER_BROWSER_MODE`
absent the worker takes the pre-Cycle-2 launch path. Verify with the startup log (no `headed browser identity` line)
and `pgrep -u meta-lister-worker Xvfb` returning nothing.

## Open items carried from the spec

- Q5: whether the profile anchor helper can provision anchors outside `/var/lib/meta-lister-worker`. Until it can,
  a G10 proof (spec §9) proves display and browser only, never lock behaviour.
- Q4: the G10 release identity (`0.1.0-6f6b6ea` vs `0.1.0-26f7a4d`) is settled by the §9 Phase 0 read-only capture.
- Q7: sandbox enablement is a separate posture task; this handoff changes no sandbox setting.
