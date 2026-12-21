# Cycle 2 headed browser runbook (disposable Linux VM only)

Status: **testmarket only**. This runbook covers a disposable Linux VM or CI runner. It does **not** authorize any
change to the G10, its worker VM, cloudhost or the pilot cloud; the G10 proof is the separate one-shot plan in
`docs/specs/CYCLE2_GRAPHICAL_BROWSER_RUNTIME.md` §9 and needs owner approval. No live Marketplace work.

Spec: `docs/specs/CYCLE2_GRAPHICAL_BROWSER_RUNTIME.md` (ADR-02 mode contract, ADR-03 display topology, ADR-04
readiness, ADR-05 lifecycle, ADR-08 revocation). Every item below is NOT RUN on Linux until a V or C run records it.

## 1. What headed mode is

- With `META_LISTER_BROWSER_MODE` **unset or empty** the worker behaves exactly as before Cycle 2 (headless by
  default; `META_LISTER_HEADLESS=false` keeps the old "legacy-headed" path). This is the rollback state.
- With `META_LISTER_BROWSER_MODE=headed` (Linux only) each open account browser gets its **own** worker-owned Xvfb
  (`-nolisten tcp -nolisten local`, MIT-MAGIC-COOKIE auth, 1920x1080x24). Chromium is Playwright's bundled
  `chrome-linux64/chrome` (Chrome for Testing 156.0.8078.4) launched with `headless:false`. No CDP port, no `xhost`,
  no TCP X, no sandbox change.
- Readiness is a live X11 handshake with the account's cookie. Any failure fails closed: the browser never starts
  and the worker never falls back to headless.

## 2. Prerequisites on the VM

```
node --version                                   # 22.x
npm ci
npx playwright install --with-deps chromium      # pulls in xvfb on Debian/Ubuntu
dpkg -s xvfb | head -3 && Xvfb -version          # U9
```

## 3. Enable headed mode

Set exactly:

```
META_LISTER_BROWSER_MODE=headed
META_LISTER_HEADLESS=false        # or leave META_LISTER_HEADLESS unset
```

and pass **no** `--headless` flag. Under systemd, the shipped unit sets `META_LISTER_HEADLESS=true`, so a drop-in
must override it to `false` or use `UnsetEnvironment=META_LISTER_HEADLESS`. An empty `Environment=META_LISTER_HEADLESS=`
is **not** enough: the worker refuses to start.

Startup refusals (exit code 2, nothing launched):

| stderr | cause |
|---|---|
| `Refusing to start: BROWSER_MODE_CONFLICT` | headed with a `--headless` flag, or `META_LISTER_HEADLESS` set to anything but `false`; or `headless` with `headless=false` |
| `Refusing to start: BROWSER_MODE_INVALID` | `META_LISTER_BROWSER_MODE` is not `headless` or `headed` |
| `Refusing to start: NOT_LINUX` | headed requested on a non-Linux host |

### Runtime directory

Display state lives under `<runtimeDir>/x11/<sha256(accountId)[:16]>/` (mode 0700, Xauthority 0600, `owner.json`).
`runtimeDir` is `$TMPDIR`, else `/tmp`. Run the worker with a private temp directory: the shipped worker unit already
has `PrivateTmp=yes`; outside systemd, set `TMPDIR` to a 0700 directory owned by the worker user. If `x11/` or an
account directory is a symlink, is owned by another uid, or has group/other permission bits, display acquisition
fails closed with `AUTH_FILE_INSECURE` (on a shared `/tmp` another local user could create `/tmp/x11` first and
block headed launches; `PrivateTmp` or a private `TMPDIR` prevents that).

## 4. Read the identity report

After each headed launch the worker logs `headed browser identity` with:

| field | expected |
|---|---|
| `mode` / `headless` | `headed` / `false` |
| `executable_path` | ends in `chrome-linux64/chrome` (never `chrome-headless-shell`) |
| `browser_version` | `156.0.8078.4` |
| `display` | `:N`, the account's own display |
| `xvfb_pid`, `browser_pid` | live pids; the browser's parent chain leads to the worker |
| `argv_redacted` | no `--headless`, no `--remote-debugging-port`; URLs dropped; profile shown as `<profile:ACCOUNT_ID>` |
| `process_tree` | browser plus its renderer/gpu/utility children only |
| `pss_kib_total` | total tree PSS in KiB |

The Xauthority path and cookie are never logged. At startup the worker also logs `display orphan reconciliation`
with `killed` (stale Xvfb processes this worker user started, verified by `owner.json` and `/proc`) and `leftAlone`
(`ORPHAN_NOT_OURS` or `NOT_RUNNING`).

## 5. Recover from a lost display

Symptom: `profile ownership lost; stopping this account` with `reason` `DISPLAY_LOST` (or the last readiness code,
for example `HANDSHAKE_FAILED` or `GEOMETRY_MISMATCH`).

What the worker already did: it fenced that account's browser, closed it, released the display and left the Cycle 1
attempt ledger to decide the in-flight attempt. An attempt that may have reached the page is `MAYBE_SENT`/`UNKNOWN`
and is **never** retried blindly; reconcile it through the normal unknown-outcome path.

Operator steps:

1. Check the cause: `journalctl -u meta-lister-worker --since -15min | grep -E "display|Xvfb|ownership"`, memory
   (`free -m`, `cat /proc/pressure/memory`) and `command -v Xvfb`.
2. Let the next job reopen the account: it acquires a **new** display. Nothing needs restarting.
3. If it repeats, restart the unit (`KillMode=mixed` stops the whole tree). On start, orphan reconciliation kills
   only this worker's stale Xvfb processes.
4. Never delete Chromium `Singleton*` files, never kill a browser by hand while the worker runs, never open X access
   (`xhost`, TCP) to debug.

## 6. Account revocation (all modes)

When an account stops being authorized (cloud status other than `READY`/`ENROLLING`), an idle browser is closed
(`ACCOUNT_REVOKED browser closing`). A busy one finishes its current attempt first; if it is still busy after 60 s
the worker logs `ACCOUNT_REVOKE_PENDING` once (local log only; there is no new cloud state in Cycle 2).

## 7. Roll back

Remove the drop-in, or unset `META_LISTER_BROWSER_MODE`, and restart the worker. The worker is then byte-for-byte
the pre-Cycle-2 launch path (same headless options). Profile directories are not moved or reset by switching
modes. Profile compatibility between `chrome` and `chrome-headless-shell` of the same build is NOT RUN on V.

## 8. Evidence to capture on V

```
CI=true DREIDAS_REQUIRE_PRIVILEGED_TESTS=1 META_LISTER_HEADED_TESTS=1 npm run test:unit 2>&1 | tee E/unit-v.log
CI=true DREIDAS_REQUIRE_PRIVILEGED_TESTS=1 DREIDAS_REQUIRE_SYSTEMD_TESTS=1 META_LISTER_HEADED_TESTS=1 npm run test:e2e 2>&1 | tee E/e2e-v.log
npm run build && node scripts/measure-headed-browser.mjs --accounts 1,2 --fixture local | tee E/perf.jsonl
grep -c "HEADED TESTS: required=true" E/unit-v.log
```

`E/` is `00_COMMAND_CENTER/evidence/<date>-cycle2-headed/`. Run `scanForSecrets` over it before committing.
