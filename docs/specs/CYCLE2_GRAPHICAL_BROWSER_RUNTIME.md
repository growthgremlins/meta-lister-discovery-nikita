# Cycle 2: Graphical Browser Runtime (engineering specification)

| Field | Value |
|---|---|
| Status | Engineering specification for development and controlled TestMarket verification. **Not** authorization to change the running G10, its worker VM, cloudhost, the pilot cloud or anything on live Facebook Marketplace. |
| Baseline | `origin/staging/program` at `6b311208ba92ea42eb2357471c366a73e9e8b5f8` ("docs(build-log): task ghl-5-e2e-live-tools"), branch `task/cycle2-graphical`. Re-checked at commit time against `16688a686c3b8c3597b90433f5a3fb3a0e90c717`: the 14 changed files (cloud entrypoint, upgrade-compat test, ops/host network script, three new cloud-entry test helpers) touch no file this spec cites, so every contract still holds. |
| Date | 2026-11-13 |
| Author | Claude (orchestrator session). No code was written for this document. |
| Controlling reference | Owner companion spec `DREIDAS_CYCLE2_GRAPHICAL_BROWSER_SPEC.md` (92 lines, cited as "companion §n"). If the two disagree, the companion and the owner decisions win. |
| Preserved | `docs/deepseek-handoff/PHASE1_RESULTS.md` is historical evidence and is not modified. |
| Implementer prompt | `docs/specs/CYCLE2_DEEPSEEK_IMPLEMENTATION_PROMPT.md` |

**Provenance of the research.** Gemini was **not available**: no CLI and no API key on this machine. DeepSeek was **not run**: aider is installed, but there is no `DEEPSEEK_API_KEY` and no repo config. Two independent Claude subagents did the research instead; this document calls them "Claude research pass A" and "Claude research pass B". No Linux host was available: no WSL, no Docker. Every Linux claim below is therefore either read from source/docs or marked unverified.

**Tags.**
- **[V]** means verified from a file in this repo, from local `playwright-core@1.64.1` source, from a primary document read by a research pass, or from a run whose output was observed.
- **[U]** means unverified. Each [U] has a named conversion step in §3.3.
- Repo claims cite `path:line` at the baseline SHA.

---

## 1. Audit of the repo against the companion spec

### 1.1 Fact checks done for this spec

| # | Question | Result |
|---|---|---|
| a | Where does CI run the vitest suite, and does it have Xvfb? | [V] There is one job, `linux`, on `ubuntu-24.04` (`.github/workflows/ci.yml:27-29`). Root vitest runs in two steps: `npm run test:unit` with `DREIDAS_REQUIRE_PRIVILEGED_TESTS=1` (`:70-75`) and `npm run test:e2e` with the privileged and systemd flags (`:85-91`). The `npm test` at `:120` is a different suite: `ai-training`'s node:test (`working-directory: ai-training`, `:116-120`). Browsers are installed by `npx playwright install --with-deps chromium` (`:65-66`). The workflow has no explicit xvfb step. [V, from source] `installDeps` always adds the `tools` dependency group (`playwright-core/lib/coreBundle.js:34877`), and that group lists `xvfb` for ubuntu24.04-x64 (`:32559`ff, reused at `:33320`). So `--with-deps` should install xvfb on the runner. Confirm with `dpkg -s xvfb` in the first headed CI run. |
| b | What does the ledger record if Xvfb or Chromium dies mid-action? | [V] After `markMaybeSent` (`src/worker/executor.ts:207`), an `act()` throw is caught (`:209-216`) and `verify()` still runs. The outcome is `VERIFIED`, or `UNKNOWN` with reason `NO_CONFIRMATION_AFTER_SEND` / `NOT_VERIFIED_AFTER_SEND` / `VERIFICATION_FAILED_AFTER_SEND` (`:219-226`). It is **never** `FAILED_NOT_SENT`. An exception that escapes while the attempt is MAYBE_SENT becomes `UNKNOWN WORKER_ERROR_AFTER_POSSIBLE_SEND` (`:74-82`). A failed `assertOwnership` before MAYBE_SENT gives `FAILED_NOT_SENT BROWSER_ERROR_BEFORE_SEND` (`:201-205`). A failed `browsers.page()` gives `BROWSER_ERROR_BEFORE_SEND` or `ACCOUNT_NOT_READY` (`:101-109`). After a worker crash, `journal.recover` turns MAYBE_SENT into UNKNOWN (`journal.ts:118`). |
| c | What happens to a browser when its account is disabled? | [V] Each heartbeat replaces `this.accounts` with `Map<account_id,{status}>` (`src/worker/runner.ts:204`). New work is picked only for `status==='READY'` accounts that are not busy, enrolling or requested (`:102`). `authorize` is `knowsAccount`, which means "present in the map, or enrolling" (`:73-75`); it does not check READY. The only browser close is `closeAll()` in `stop()` (`:217`). So **a disabled account's open browser stays open** until the worker stops. The coordinator confirmed this defect has no owner. |
| d | Which test files does each npm script pick up? | [V] `vitest.config.ts` includes `test/**/*.test.ts`, with pool `forks`, `fileParallelism: false`, testTimeout 60 s and hookTimeout 120 s. `test:unit` = `vitest run --exclude "test/e2e.*"`. `test:e2e` = `vitest run test/e2e`, which is a filename prefix filter. `test:ci` = typecheck + unit + e2e + build. `test:pg` = `test/cloud.`; `test:ops` = `test/build.smoke test/ops.`. So `test/worker.headed-*.test.ts` runs in unit and `test/e2e.headed-*.test.ts` runs in e2e. |

### 1.2 Status against the companion

BUILT means it exists and production uses it. PARTIAL means it exists but is incomplete, or only tests use it. MISSING means it is absent.

| Companion item | Status | Evidence |
|---|---|---|
| §2 `BrowserSupervisor`: per-account `launchPersistentContext`, guard claim before launch, reverify, retain lease, fence | BUILT | `src/worker/browser.ts:119-203` (launch sequence), `:166-170` (launch), `:237-245` (finishWithLease), `:264-276` (fence), `:282` (assertOwnership) |
| §2 Profile ownership: KernelProfileGuard, root anchor, flock, /proc reconciliation | BUILT, Gate 1 PASS on G10 | `src/worker/profile_guard.ts:94,114,196-228`; `src/worker/profile_anchor.ts:16,22,106,144`; `src/infrastructure/runtime/profile_lock.ts:117,159,359`; `process_reconciliation.ts:243,261`; evidence `00_COMMAND_CENTER/evidence/2026-11-12-cycle1-final-verification/` |
| §2 `META_LISTER_HEADLESS` | BUILT | `src/worker/main.ts:29` (`--headless` flag), `:100,123` (default `'true'`; any value except `'false'` means headless) |
| §2 `display_probe.ts` | PARTIAL, tests only | It stats `XAUTHORITY` and `/tmp/.X11-unix/X<n>` and never opens an X connection (`display_probe.ts:9-43`). **Bug at `:25`:** `(stat.mode & 0o600) !== 0` accepts group- or world-readable files. The fix is `(mode & 0o077) === 0` plus an owner-uid check. PHASE1_RESULTS `:102` already notes the missing connectivity check. |
| §2 `health_monitor.ts` | PARTIAL, tests only | `collectProcessMetrics` returns `[]` on non-Linux (`:125`) |
| §2 `validation_harness.ts` | PARTIAL, tests only | `isLocked` comes from Singleton files via `existsSync` (`:116-126`), which is **not** an ownership proof. `runVersionCommand` is hard-coded false (`:44`). |
| §2 Executor, signed lease, MAYBE_SENT/UNKNOWN ledger | BUILT | `executor.ts:63-140,181-228`; `journal.ts:11,84,118`; `lease.ts:8,19` |
| §2 TestMarket-only registry | BUILT | `src/worker/adapters/registry.ts:16` |
| §2 Remote sign-in viewer (P03) | BUILT | `src/worker/enrollment.ts:267` (acks), `:287` (screencast JPEG 1280x900, q60), `:301-323` (key and mouse input), `:443` |
| §2 Release scripts and units | BUILT for headless only | `ops/vm/install-worker.sh:124` (`--with-deps chromium`), `:148` (headless self-check via `runuser`, outside the sandbox); `ops/vm/meta-lister-worker.service:14` (`META_LISTER_HEADLESS=true`) |
| §3 Pinned bundled Chromium | BUILT | `package.json:31` playwright `1.64.1` (exact). [V S10] Bundled `chromium-1248` is Chrome for Testing `156.0.8078.4`. The G10 plan expects `156.0.8078.4` (`docs/superpowers/plans/2026-11-06-g10-provisioning.md:4163`). |
| §3 Headed launch | MISSING | The launch passes only `headless`, `viewport` and `acceptDownloads`: no `args`, `env`, `executablePath` or `channel` (`browser.ts:166-170`) |
| §4 DisplayLease and Xvfb manager | MISSING | No Xvfb code under `src/` |
| §4 Live X connectivity check | MISSING | see `display_probe` above |
| §4 Fixed screen, depth and DPR | PARTIAL | Viewport 1280x900 (`browser.ts:168`). `deviceScaleFactor` is not set and there is no screen definition. |
| §4 Works inside the systemd sandbox | PARTIAL | Unit hardening is in place (`meta-lister-worker.service:29-34`). How Xvfb behaves under it has not been measured. |
| §4 Fail closed with no headless fallback | MISSING | There is no headed path yet |
| §4 Recovery and orphan handling | PARTIAL | Unexpected browser exit is handled (`browser.ts:187-194`). There is no display handling. |
| §4 Shared or per-account display, measured | MISSING | — |
| §5 Opt-in headed mode | MISSING | There is no `META_LISTER_BROWSER_MODE` in `main.ts` |
| §5 Keep profiles; one launch per account | BUILT | `browser.ts:68-69,93,103-116,140-151` |
| §5 Never delete Singleton files | BUILT | No deletion code was found in `src/worker` (earlier inventory). The rule must be kept. |
| §5 Account disable closes its own browser | MISSING | Check c |
| §5 Secret-safe identity log (binary, headless state, display, process tree) | MISSING | — |
| §5 Session continuity across close, restart and reboot | PARTIAL | Proven headless (Gate 1). Headed is not proven. |
| §5 No automatic reauthentication | BUILT | A session that is not LOGGED_IN gives `ACCOUNT_NOT_READY` (`executor.ts:121`) |
| §6 Synthetic MV3 load, service-worker detection, content script, messaging, persistence | MISSING | No extension code or fixture. Founder B's source is **NOT AVAILABLE**: no MV3 manifest under the repo, Downloads, Desktop or Documents (depth ≤3). The folder `Desktop\Dreidas Studio - for Founder B\` was not opened because it holds a `.env`. |
| §7 Visual operator | PARTIAL | Human-driven CDP input exists in the viewer (`enrollment.ts:301-323`), and the executor saves evidence screenshots (`executor.ts:169-178`). There is no typed operator. |
| §8 Diagnostics and benchmarks | PARTIAL | The memory benchmark is headless-shell only (`scripts/measure-browser-memory.mjs:3,97-99,119`; 1 browser 156 MiB, 8 browsers 555 MiB). Headed numbers: none. |
| §8 The 15 fault tests | MISSING for headed | Cycle 1 lock faults are covered (`test/worker.browser-supervisor*.test.ts`, `test/worker.profile-guard.test.ts`) |
| §9 Coordinator registration and file ownership | DONE (2026-11-13) | No conflicts. Pilot tasks treat `browser.ts`, `main.ts`, `profile_guard.ts`, `adapters/` and `runtime/` as read-only. rel-4 owns the install and rollback scripts; dev-20 and dev-52 own `.claude/hooks/guard.mjs`. With `BROWSER_MODE` unset, behaviour must stay exactly as it is today. |
| §10 Definition of done | NOT MET | All ten items are open (§7) |

---

## 2. Claude research pass A: browser and extension compatibility

Sources:
- S1 https://playwright.dev/docs/release-notes
- S2 https://playwright.dev/docs/browsers
- S3 https://playwright.dev/docs/chrome-extensions
- S4 https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
- S5 https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY/m/S0ET5wPjCAAJ
- S6 https://groups.google.com/a/chromium.org/g/chromium-extensions/c/FxMU1TvxWWg
- S7 https://developer.chrome.com/blog/chrome-for-testing
- S8 https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md
- S9 https://github.com/SeleniumHQ/selenium/issues/16540 and https://github.com/seleniumbase/SeleniumBase/issues/3778
- S10 local `playwright-core@1.64.1`: `browsers.json`, `lib/coreBundle.js`, `types/types.d.ts`

| Finding | Tag |
|---|---|
| Since Playwright 1.57 the bundled `chromium` **is** Chrome for Testing. In 1.64.1 it is `156.0.8078.4` (revision `chromium-1248`, title "Chrome for Testing", downloaded from `cdn.playwright.dev` `builds/cft/...`). "Bundled Chromium vs CfT" is therefore a false choice. | [V] S1, S10 |
| `headless:false` launches the full `chrome` binary. `headless:true` launches `chrome-headless-shell`. `channel:'chromium'` with headless launches full `chrome --headless`. | [V] S2, S10 |
| Branded Chrome 137 removed `--load-extension` from the command line. CfT and Chromium keep it. | [V] S5 |
| Branded Chrome 139 also removed `--disable-extensions-except` and `--extensions-on-chrome-urls`. The reviewer could not confirm this from S6. It does not affect the pinned CfT build either way. | [U] S6 (U12) |
| The documented MV3 loading is `--disable-extensions-except=<dir>` plus `--load-extension=<dir>` with `launchPersistentContext`. Find the service worker with `context.serviceWorkers()` or `waitForEvent('serviceworker')`; the extension ID is the URL host. | [V] S3 |
| The extension loads even with Playwright's default `--disable-extensions` in argv, because the explicit flags override it. | [V] Windows probe, S10 |
| An MV3 service worker suspends after about 30 s idle. The Playwright `Worker` handle survives a restart, but in-flight `evaluate` calls throw "Service worker restarted". A stop can be forced with CDP `ServiceWorker.stopAllWorkers`. | [V] S4, Windows probe |
| The extension ID is derived from the path unless the manifest has a `key`. | [V] S3, S4 |
| The default headless mode (headless-shell) did **not** load the extension (service-worker wait timed out). Headed mode and `channel:'chromium'` headless did load it. | [V] Windows probe only |
| Coordinates are CSS pixels relative to the viewport. `screenshot({scale})` defaults to `"device"`; at DPR 1 the PNG is 1280x900. The headed window measured inner 1280x900 and outer 1296x1034. | [V] S10 types; Windows probe |
| `context.browser()` is non-null for a persistent context, but there is no PID API. Find the PID through `DEBUG=pw:browser`, or by scanning /proc for the `--user-data-dir=<dir>` process with no `--type=` (incomplete for a retitled main process; §5 adds a token match and the SingletonLock pid). | [V] S10 |
| `chrome://crash` fires `page.on('crash')`. Killing the browser fires `page.close` → `context.close` → `browser.disconnected`. | [V] Windows probe |
| "Profile in use" message on Linux: "Failed to create a ProcessSingleton for your profile directory." | [U] S9 |
| Ubuntu 23.10 and later restrict unprivileged user namespaces through AppArmor, which affects Chromium's namespace sandbox. | [V] S8 |
| Playwright adds `--no-sandbox` unless `chromiumSandbox:true`; other defaults include `--disable-dev-shm-usage`, `--enable-unsafe-swiftshader` and `--password-store=basic`. | [V] S10 |
| `--password-store=basic` leaves cookies only obfuscated, not encrypted, on disk. | [U] |
| Download checksums for Playwright browser archives were not found. | [U] |
| Proprietary codec support in CfT is unknown. | [U] |
| Ubuntu 22.04, 24.04 and 26.04 are supported hosts. | [V] S2, S10 |

**The Windows probe is a Windows 11 data point only; Linux/Xvfb was not tested.** Probe directory: `C:\Users\Founder A\AppData\Local\Temp\claude\987c8da4378076da\a774cc7a-4ef4-49c5-aa18-97be9b7be173\scratchpad\mv3-probe`. Observed:
- headed `chrome.exe` with no `--headless`, UA `Chrome/156.0.0.0`;
- service worker `chrome-extension://bahhnhbgnfjhabhklilofkhbjajnfnhe/sw.js`, content script loaded, page ↔ content script ↔ service worker round trip OK;
- after `stopAllWorkers`, the round trip still worked and the worker start time changed (1794614247299 → 1794614249079);
- relaunching the same profile showed the service worker immediately, with the same ID.

---

## 3. Claude research pass B: Linux display and process security

### 3.1 Sources

1. https://xorg.freedesktop.org/archive/current/doc/man/man1/Xserver.1.xhtml
2. https://xorg.freedesktop.org/archive/current/doc/man/man1/Xvfb.1.xhtml
3. https://xorg.freedesktop.org/archive/X11R7.7/doc/xproto/x11protocol.html
4. local `playwright-core@1.64.1` `lib/coreBundle.js`
5. https://mirror.csclub.uwaterloo.ca/x.org/current/doc/xproto/x11protocol.pdf
6. https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html
7. https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html
8. https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html
9. https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces
10. https://chromium.googlesource.com/chromium/src/+/main/docs/linux/sandboxing.md
11. https://man7.org/linux/man-pages/man7/unix.7.html
12. https://playwright.dev/docs/api/class-browsertype

### 3.2 Findings

| Finding | Tag |
|---|---|
| The Xvfb default screen is `1280x1024x8`, so always pass `-screen 0 WxHxD`. The framebuffer is malloc'd, about 5 MiB at 1280x1024x32. | [V] 2 |
| `-auth <file>` with a MIT-MAGIC-COOKIE-1 entry; `-noreset` keeps the server alive when the last client disconnects; `-nolisten tcp`. | [V] 1 |
| SIGUSR1 readiness needs an inherited *ignored* SIGUSR1, which Node's `child_process` cannot arrange. Use another readiness method. | [V] 1 |
| `-displayfd <fd>` writes the chosen display number to the fd once the server is ready. | [U] 1 |
| `-nolisten local` disables the Linux abstract socket `@/tmp/.X11-unix/Xn`. That socket lives in the network namespace, so **PrivateTmp does not hide it**. | [U] 1, 11 |
| Do not use `xvfb-run`: it races on display allocation and cleans up only on a normal exit. | [V] 2 (B's analysis) |
| X11 connection-setup handshake (for a live readiness check). Request is 48 bytes: `0x6C` (little-endian), pad, u16 major=11, u16 minor=0, u16 name-length=18, u16 data-length=16, u16 pad, `"MIT-MAGIC-COOKIE-1"` + 2 pad bytes, 16-byte cookie. Reply header is 8 bytes: status (0 failed, 1 success, 2 authenticate), reason length, version, additional length ×4 bytes. Success body: vendor-length at offset 24, screens count at 28, formats count at 29, vendor string at 40, then formats ×8 bytes, then the first SCREEN (width +20, height +22, root visual +32, root depth +38). | [U] 3, 5 (verify live in M2) |
| An Xvfb child works inside `PrivateTmp`, and the private /tmp is deleted when the unit stops. | [U] 6 |
| `KillMode=mixed` sends SIGTERM to the main process only, then SIGKILL to the whole cgroup on the final kill. The worker must therefore SIGTERM its own Xvfb children during a graceful stop. | [U] 7 |
| `NoNewPrivileges` blocks Chromium's setuid sandbox, and AppArmor's userns restriction blocks the namespace sandbox. `MemoryDenyWriteExecute` would break the V8 JIT, so it must never be added to the worker unit. | [U] 6, 9, 10 |
| `--no-sandbox` is the Playwright default today, so renderers already run as the worker uid. This is the **existing posture** and Cycle 2 does not change it. | [V] 4 |
| Chromium exits when its X server dies; the existing unexpected-exit path (`browser.ts:187-194`) handles that. | [U] |
| The "no X server" error text is `kNoXServerRunningError` ("Looks like you launched a headed browser without having a XServer running…"). | [V] 4 (`coreBundle.js:41069`) |
| Clean up a stale lock or socket only if the pid is alive, `/proc/<pid>/exe` is Xvfb, the uid is ours and the cgroup matches ours. Otherwise leave it. | design rule |
| Headed mode runs full `chrome`, so the headless-shell membench numbers do not carry over. Xvfb memory has not been measured. | [V] 4; measurement pending |
| X11 has **no client isolation** between clients of one server (XQueryTree, XGetImage, XTEST, XRecord, selections). A shared display would let one account's browser read or drive another's. It still does not isolate processes running as the same uid. | [V] 3 |
| D-Bus and `XDG_RUNTIME_DIR` absence under the unit may make Chromium log errors or degrade. | [U] |
| Xvfb is in Playwright's install-deps. Pass B left this [U]; fact check a resolves it from source (`coreBundle.js:34877`). Runtime confirmation is pending. | [V-source] 4 |

### 3.3 Unverified items and how to verify each

| # | Item | How to verify (disposable Ubuntu 24.04 or CI) |
|---|---|---|
| U1 | X11 handshake byte offsets | Unit test against a recorded real Xvfb reply plus a live test against a real Xvfb, both in `test/runtime.x11-handshake.test.ts` |
| U2 | `-nolisten local` disables the abstract socket and the filesystem socket still works | `ss -xlp` shows no `@/tmp/.X11-unix/X<n>`; the handshake succeeds over `/tmp/.X11-unix/X<n>` |
| U3 | `-displayfd` behaviour and timing | live test reads the number and then the handshake succeeds |
| U4 | Xvfb under `PrivateTmp`/`ProtectSystem=strict`/`NoNewPrivileges` | `systemd-run --wait -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes -p NoNewPrivileges=yes -p UMask=0077 ...` runs the headed self-check (disposable VM only) |
| U5 | `KillMode=mixed` after a worker SIGKILL | in a disposable VM, `kill -9` the main pid and run `systemd-cgls`; the pass condition is no surviving Xvfb or chrome |
| U6 | D-Bus and XDG errors | capture browser stderr in the headed test; classify the errors and confirm nothing functional breaks |
| U7 | Codecs | out of scope for Cycle 2; record only |
| U8 | userns/AppArmor effect if the sandbox is ever enabled | out of scope (ADR-06); record only |
| U9 | xvfb installed by `--with-deps` | the first headed CI run logs `dpkg -s xvfb` and `Xvfb -version` |
| U10 | Content-script match patterns for `http://127.0.0.1` on an ephemeral port | the fixture test asserts injection on the TestMarket port |
| U11 | `CI=true` is set on GitHub-hosted runners | the headed helper logs the flag it used; the first CI run shows `required=true` |
| U12 | Chrome 139 removed `--disable-extensions-except` from branded builds (S6) | M0 reads S6 and the Chromium release notes; record the result. Not on the critical path, because ADR-01 uses CfT. |
| U13 | Headed mode works on the G10 build | §9 Phase 1, after separate approval. Today the G10 runs headless-shell from the same `chromium-1248` download. |

---

## 4. Architecture decisions

Each decision gives the decision, why, the alternatives rejected, the consequences, and what would make us reverse it.

### ADR-01: Browser binary is Playwright 1.64.1 bundled Chromium (CfT 156.0.8078.4), headed

- **Decision.**
  - Headed mode is `chromium.launchPersistentContext(dir, { headless: false, ... })` with no `channel` and no `executablePath`. It uses the same pinned `chromium-1248` that the release installs into `PLAYWRIGHT_BROWSERS_PATH`.
  - The Playwright version stays exactly `1.64.1` (`package.json:31`). Any upgrade is its own task, with a rerun of this spec's gate matrix.
- **Why.**
  - Bundled Chromium is already Chrome for Testing (§2). Against companion §3's CfT conditions:
    - (a) extension loading is documented for it (S3, S5) and worked headed in the Windows probe;
    - (b) G10 compatibility is **partial**: the G10 installs this `chromium-1248` download and runs its headless-shell (plan `:4163`), but headed `chrome` on the G10 is [U13] until the §9 plan runs;
    - (c) it installs reproducibly from the pinned Playwright release;
    - (d) the persistent context does not change.
  - Headless-shell does not load extensions (Windows probe). Headed full `chrome` does.
- **Rejected.**
  - Branded Chrome Stable: no `--load-extension` from 137, and the companion says not to migrate "merely to look more like an ordinary browser".
  - A separately downloaded CfT: duplicates the bundled one for no gain.
  - `channel:'chromium'` headless as the "graphical" mode: not headed, so it fails companion §1.
- **Consequences.**
  - The headed binary is `chrome-linux64/chrome` under the browsers path; the identity report records it (§5).
  - Headless mode stays on headless-shell, exactly as today.
- **Reverse if** the pinned build cannot load the synthetic MV3 extension headed on Linux, or an owner decision requires another binary.

### ADR-02: Mode contract is opt-in `META_LISTER_BROWSER_MODE`; unset means today's behaviour

- **Decision.** `resolveBrowserMode({ headlessFlag }, env, platform)` in a new `src/worker/browser_mode.ts`. `main.ts` passes the `values.headless` it already parsed; the function parses no argv itself, so the two parsers cannot drift.

`--headless` takes a value (`parseArgs` type `string`, `main.ts:29`). Today the flag's value, else `META_LISTER_HEADLESS`, else `'true'` decides, and only exactly `'false'` is headed (`main.ts:100,123`). Call that value *h*.

| `META_LISTER_BROWSER_MODE` | *h* (flag, else `META_LISTER_HEADLESS`) | Result |
|---|---|---|
| unset or empty | unset or anything but `'false'` | headless (today) |
| unset or empty | `'false'` | `legacy-headed`: inherited DISPLAY, no owned display, today's code path unchanged |
| `headless` | unset or anything but `'false'` | headless |
| `headless` | `'false'` | **refuse to start** (`BROWSER_MODE_CONFLICT`, exit 2) |
| `headed` | unset, or `META_LISTER_HEADLESS='false'` with no flag | **headed** (owned display) |
| `headed` | the `--headless` flag present with any value, or `META_LISTER_HEADLESS` set to anything but `'false'` | **refuse to start** (`BROWSER_MODE_CONFLICT`, exit 2) |
| any other value | any | **refuse to start** (`BROWSER_MODE_INVALID`, exit 2) |

- **Why.**
  - The coordinator requires that rel-3 and e2e-2, which run the worker unchanged, see identical behaviour while the variable is unset.
  - An explicit headed request must never silently become headless (companion §4). A conflict therefore stops the worker; it does not pick a winner.
- **Rejected.**
  - Reusing `META_LISTER_HEADLESS=false` as the headed switch: it already means "headed with whatever DISPLAY is inherited", which has no owned display and does not fail closed.
  - A config file: the units already use environment variables.
- **Consequences.**
  - `main.ts` builds a `DisplayProvider` only in `headed` mode. `legacy-headed` builds none, accepts no `extension`, and skips the `NOT_LINUX` check, exactly as today.
  - Headed mode on a non-Linux host refuses to start (`NOT_LINUX`). Windows development keeps `META_LISTER_HEADLESS=false` (`legacy-headed`) for manual debugging, unchanged.
- **Reverse if** the coordinator asks for a different variable name before integration. Only the name changes; the semantics stay.

### ADR-03: Display topology is one worker-owned Xvfb per open account browser, at 1920x1080x24

- **Decision.**
  - Each account browser gets its own Xvfb, spawned by the worker as a child process. Arguments:

    ```
    Xvfb -displayfd <fd> -screen 0 1920x1080x24 -nolisten tcp -nolisten local -auth <xauth> -noreset
    ```

  - The auth file is `<runtime>/x11/<account-key>/Xauthority`: mode 0600, owned by the worker uid, inside a 0700 directory. `<runtime>` is `$TMPDIR` or `/tmp`, which is the unit's PrivateTmp in production. The cookie is 16 bytes from `crypto.randomBytes`, written with `xauth`-compatible framing by Node. It is never logged.
  - The provider creates `<runtime>/x11` itself with mode 0700, owned by the worker uid. Before use it checks `<runtime>/x11` and `<runtime>/x11/<account-key>` with `lstat`: each must be a real directory (not a symlink), owned by the worker uid, with no group or other bits. The auth file must be a regular file with mode exactly 0600 and the worker uid. Any other result is `AUTH_FILE_INSECURE`, and the provider never chmods or chowns something it did not create.
  - The display number comes from `-displayfd`, with no fixed number. Do not pass `-nocursor`: a visible cursor helps replay review.
  - The browser keeps viewport `1280x900` with `deviceScaleFactor: 1`. The window is placed at `--window-position=0,0`, with `--window-size` left to Playwright.
- **Why.**
  - X11 has no client isolation (§3.2), so a shared display would let one salesperson's browser read or inject into another's. That contradicts the persistent isolated profiles promise.
  - The cost is one small process per browser. Pass B estimates about 8 MiB framebuffer at 1920x1080x32 internal; the real RSS and PSS are measured in M8.
  - 1920x1080 holds the measured outer window of 1296x1034. Pass B's 1280x1024 would clip the window's bottom 10 px plus its chrome. This is a recorded disagreement with pass B (§10).
  - Depth 24 is the standard TrueColor visual that Chromium expects; the default depth 8 is unusable.
- **Rejected.**
  - One shared display for all accounts: cross-account read and inject risk.
  - A display per worker with nested X servers: complexity with no isolation gain.
  - Xvfb on a fixed `:99`: collides and races.
  - `xvfb-run`: races and cleans up badly.
- **Consequences.**
  - Isolation between accounts' X clients relies on separate servers and separate cookies. It does **not** isolate same-uid processes; that is the existing posture, see ADR-06.
  - The companion requires it to be "a measured decision". M8 therefore measures both topologies on V with two headed accounts: (i) one shared Xvfb with both browsers, and (ii) one Xvfb per account. It records total tree PSS, CPU and startup time for each in `E/perf.md`. The shared variant exists only in the measurement script, never in `src/`.
  - The decision stays per-account unless the owner accepts the shared display's cross-account read and inject risk in writing. Measured RAM savings alone do not reverse it.
- **Reverse if** measured Xvfb PSS per instance is above 64 MiB, **or** two headed browsers exceed the §7 thresholds because of Xvfb. The reversal would need a written isolation analysis and owner sign-off.

### ADR-04: Readiness is a live X11 handshake; every failure fails closed

- **Decision.**
  - A display is ready only when both hold:
    1. `-displayfd` reported a number;
    2. a Node `net` connection to `/tmp/.X11-unix/X<n>` completes the connection-setup handshake with our cookie (status 1), and the first screen reports `1920x1080`, depth 24.
  - `DisplayLease.verify()` runs the live handshake before every launch, inside `browsers.page()` / `context()`, and from the supervisor monitor every `monitorMs`. It does not run per click. Readiness timeout is 10 s.
  - `assertOwnership` **stays synchronous** and returns `void`. `executor.ts:202` calls it without `await`, right before `markMaybeSent` (`:207`). A rejected promise there would go unhandled and MAYBE_SENT would proceed. So in headed mode `assertOwnership` throws, and fences, when `lease.isAlive()` is false or the monitor's last `verify()` failed. It never awaits anything.
- **Failure classes.**

  | Code | Meaning |
  |---|---|
  | `XVFB_BINARY_MISSING` | Xvfb is not installed or not runnable |
  | `DISPLAY_START_TIMEOUT` | no ready display within the timeout |
  | `DISPLAY_IN_USE` | the display is already claimed |
  | `STALE_SOCKET` | a socket exists with no live server behind it |
  | `AUTH_FILE_INSECURE` | auth file mode or owner is wrong |
  | `AUTH_REJECTED` | handshake status 0 or 2 |
  | `HANDSHAKE_FAILED` | protocol or I/O error during the handshake |
  | `GEOMETRY_MISMATCH` | screen size or depth is not what was requested |
  | `NOT_LINUX` | headed mode on a non-Linux host |
  | `DISPLAY_LOST` | the server exited during the session |

- **Ledger mapping** (check b):
  - Before launch or before MAYBE_SENT, a display error makes `browsers.page()` throw or `assertOwnership` throw synchronously. The outcome is `FAILED_NOT_SENT BROWSER_ERROR_BEFORE_SEND` (`executor.ts:101-109,201-205`).
  - After MAYBE_SENT, a lost display kills Chromium, `act()`/`verify()` throw, and the outcome is `UNKNOWN` (`:219-226`). Nothing retries it blindly; existing reconciliation handles it.
  - In headed mode no code path may call `launchPersistentContext` with `headless: true`. A test asserts this.
- **Why.** A socket file proves nothing (PHASE1 `:102`), so a real handshake is the cheapest true liveness check. Fail-closed is mandatory (companion §4).
- **Rejected.**
  - `xdpyinfo` or `xset q` subprocesses: extra packages, slower, and parsing them is fragile.
  - Socket existence alone: proves nothing.
  - Retrying launch with headless: forbidden.
- **Consequences.**
  - The handshake code has to be correct against the protocol (U1). The implementation reads only the fixed header plus the first SCREEN and never parses beyond it.
- **Reverse if** U1 shows the handshake cannot be made reliable. Fallback: an `xdpyinfo` subprocess under the same fail-closed rules.

### ADR-05: Lifecycle order, recovery and orphan handling

- **Decision.** Launch order for one account:
  1. `authorize`
  2. provisioning checks
  3. `guard.claim` (unchanged), then the existing `stopping` check
  4. `display.acquire(account)`, which returns `displayLease`
  5. `displayLease.verify()`
  6. **profile** `lease.verify()`, which stays the last call before launch, as today (`browser.ts:157-163`)
  7. `launchPersistentContext` with `env.DISPLAY` / `env.XAUTHORITY`
  8. identity report
  9. extension validation, only if an extension is configured
  10. the monitor watches the profile lease **and** `displayLease.lost`

  The display is acquired **after** the claim, so a refused claim never spawns Xvfb. If `display.acquire` fails, the profile lease is released at once, because nothing was launched in it.
- **Display release on every path.** Every exit after a successful `display.acquire` releases that display:
  - the stopping check;
  - a failed `displayLease.verify()` or profile `lease.verify()`;
  - a `launchPersistentContext` throw;
  - an identity or extension failure after launch.

  On the three teardown paths, `displayLease.release()` is **awaited inside the same promise**, after `finishWithLease`:
  - `close()` inside its `track()`;
  - `fence()` inside its `done`;
  - an unexpected browser exit inside `track(finishWithLease)`.

  `launch()` already awaits `closing` and `fenced` for the account (`browser.ts:121-123`), so a relaunch never starts before the old display is released.
- **Shutdown order** is the companion §4 order:
  1. stop issuing work (`runner.stop`);
  2. close the browser (`context.close`, then the existing kill timers);
  3. `finishWithLease`, which reconciles the processes and releases the profile;
  4. only then `display.release()`: SIGTERM our own Xvfb child, wait 5 s, then SIGKILL it only while `child.exitCode === null && child.signalCode === null` (so a reaped pid that the kernel has reused is never signalled); remove our auth directory.
- **Xvfb death mid-session.**
  - `display.lost` triggers the existing fence path (`browser.ts:264-276`). The browser exits, `finishWithLease` runs, and the display is released.
  - The next job relaunches with a **new** display.
  - Nothing retries the in-flight attempt: before MAYBE_SENT it gives FAILED_NOT_SENT; after MAYBE_SENT it gives UNKNOWN.
- **Chromium crash.** No new behaviour (`browser.ts:187-194`). The display is released after `finishWithLease`.
- **Worker SIGKILL or reboot.**
  - At startup, `DisplayProvider.reconcileOrphans()` reads records from earlier incarnations in `<runtime>/x11/*/owner.json` (pid, start time, uid, cgroup).
  - It kills a recorded pid only if all of these hold: the pid is alive; `/proc/<pid>/exe` resolves to the Xvfb binary; `/proc/<pid>/stat` start time matches the record; the uid is ours; and the cgroup equals ours.
  - Anything else is left alone and reported as `ORPHAN_NOT_OURS`.
  - In production the PrivateTmp of the previous incarnation is already gone [U4], so the scan usually finds nothing.
  - The profile side is unchanged: `waitUntilProfileFree` and reconciliation (`profile_guard.ts:196-228`).
- **Never** delete Chromium `Singleton*` files, and never kill an X server we did not start.
- **Why.** This keeps every Cycle 1 invariant in its present order and adds the display strictly inside it.
- **Rejected.**
  - Acquiring the display before the claim: it would spawn Xvfb for a launch that can be refused.
  - A long-lived display pool: it outlives profile ownership and complicates fencing.
- **Reverse if** measured Xvfb startup (p50 above 1 s) makes per-launch start too slow. Then keep each display alive per account while that account's profile lease is held, and still release it after `finishWithLease`.

### ADR-06: X access and sandbox posture: change nothing, weaken nothing

- **Decision.**
  - Keep Playwright's current Chromium args exactly; the sandbox stays at the existing `--no-sandbox` default.
  - Add only `--window-position=0,0` and, when an extension is configured, the two extension flags (ADR-07).
  - Use no `--remote-debugging-port`: Playwright's pipe transport stays, and CDP never leaves the worker (P03).
  - Use no `xhost`, no `-listen tcp` and no `-ac`.
  - The worker unit's hardening (`meta-lister-worker.service:29-34`) is unchanged. Never add `MemoryDenyWriteExecute` (V8 JIT) and never copy the anchor unit's restrictions to the worker.
- **Why.** The companion forbids weakening the sandbox to make Xvfb work. Enabling Chromium's sandbox is a separate posture change: it needs an AppArmor userns profile (S8, U8), an ops-owned file and an owner decision.
- **Consequences.** Renderer processes keep running as the worker uid without a Chromium sandbox. That is an existing risk, now recorded (§8 R07).
- **Reverse if** the owner approves a sandbox-hardening task (separate ops scope).

### ADR-07: Extension loading and bridge contract (synthetic fixture only)

- **Decision.**
  - `ExtensionSpec` names an absolute directory, an expected ID, an expected version and a SHA-256 of the whole directory tree, computed over sorted relative paths and file bytes.
  - **Before** launch the worker re-hashes the directory. Any of these refuses the launch: a mismatch, a writable-by-others directory, a symlink inside the tree, or a manifest that is not MV3 or is missing. The outcome is `EXTENSION_INVALID`, the account gets an attention state and the job ends before send.
  - Launch args: `--disable-extensions-except=<dir>` and `--load-extension=<dir>` (S3). Do not use `ignoreDefaultArgs` unless a test proves it necessary; record the effective argv in the identity report.
  - After launch, wait up to 10 s for a service worker whose URL host equals the expected ID, then read `chrome.runtime.getManifest().version` through `worker.evaluate`. Absent or mismatched means `EXTENSION_NOT_LOADED` or `EXTENSION_VERSION_MISMATCH`: close the browser, fail closed.
  - Extensions require headed mode; headless plus an extension refuses to start.
  - The fixture lives at `test/fixtures/extensions/cycle2-synthetic/`: MV3, a `key` for a stable ID, `background.service_worker`, a content script matching only the local TestMarket origin (U10), and **no** `nativeMessaging`, `debugger`, `externally_connectable`, `<all_urls>`, `cookies` or `webRequest`.
- **Bridge.**
  - Message path: Node talks to the extension **only** through the service worker's Playwright `Worker` handle (`worker.evaluate`). The page ↔ content script path (`window.postMessage`) exists only for the U10 injection check. The content script accepts a message only when `event.source === window`, and only the idempotent read kinds. Cycle 3 action kinds never cross the page world, where any page script could forge them.
  - Typed envelope: `{ v: 1, kind, correlation_id, nonce, body }`. Replies echo `correlation_id`; unknown `kind` or `v` gives a typed `UNSUPPORTED` error.
  - The Node side talks only through the `Worker` handle. The extension has no network path to the cloud or host, and no listener reachable from another profile, which is a separate browser process with a separate display.
  - Retries are bounded (2 attempts, 500 ms apart) and only for idempotent read kinds (`ping`, `version`, `read_state`) after "Service worker restarted". **Action kinds are never retried by the bridge**; they belong to Cycle 3 and the executor ledger.
- **Why.** This proves companion §6 items 1–5 with a fixture we own, and keeps Cycle 3's action path under the signed job plus ledger.
- **Rejected.**
  - A CDP `Extensions.loadUnpacked` path: not needed, and widens CDP use.
  - A path-derived ID without `key`: the ID would change between dev, CI and VM paths, so identity checks would be brittle.
- **Consequences.** No production extension is configured in Cycle 2. `main.ts` reads no extension environment variable; tests construct `ExtensionSpec` directly.
- **Open.** No owner decision authorizes loading any extension in production (D09; plan Q9). §10 lists this.
- **Requirements Founder B's extension must meet** (companion §6.6; Cycle 3 entry criteria; Founder B's source not inspected because it is not available):
  1. Manifest V3, with a `key` or an agreed pinned ID.
  2. A minimal `permissions`/`host_permissions` list, named per origin, with a justification for each.
  3. No `nativeMessaging`, `debugger`, broad `externally_connectable`, remote code, or self-update URL.
  4. Delivered as a reviewed source tree at a commit SHA, built reproducibly, version pinned and tree-hashed in the release.
  5. No secrets in `chrome.storage`, the console or messages.
  6. Speaks the versioned envelope above.
  7. Takes no action on timers or its own initiative. Every consequential action starts from a worker request inside a signed job's `act()` step.
  8. Fails safely (typed error) on a version mismatch.

  None of this is proof that the real extension works; only Cycle 3 tests on its real source can show that.

### ADR-08: Account revocation closes that account's browser

- **Decision** (pending coordinator confirmation that Cycle 2 may edit `src/worker/runner.ts`; the coordinator called the defect unowned):
  - New runner method `isAuthorized(id): boolean` = the account's current status is READY, **or** it is currently enrolling. `main.ts:102` passes `runner.isAuthorized` as `authorize` instead of `knowsAccount`. `knowsAccount` stays as it is for its other callers. The implementer reads the status enum in `src/shared/protocol.ts`.
  - In `heartbeat()`, before replacing the map (`runner.ts:204`), compute `revoked` = ids that were previously present and are now absent, or whose new status is not READY, and that are not enrolling.
  - For a revoked id that is **not** in `this.busy`: start `browsers.close(id)` as a **tracked, non-awaited** promise (kept in a `closing` map, errors logged), so the heartbeat never blocks on a close. Log `ACCOUNT_REVOKED browser closing`.
  - For a busy id: leave its browser open and record when the revocation was first seen. The next heartbeats retry the close once the task settles. If the account is still busy 60 s after the first sighting, log `ACCOUNT_REVOKE_PENDING` (once) and keep retrying on each heartbeat. The running task is never killed; the executor's own check stops it before MAYBE_SENT.
  - **New in M5:** `BrowserSupervisor.assertOwnership` (`browser.ts:282`, which today checks only the fence, the entry and the lease) also calls the synchronous `authorize(accountId)`. If `authorize` fails, it throws `ProfileOwnershipError('NOT_AUTHORIZED', …)` and **does not fence**. A busy browser is not closed by this check: the heartbeat path handles closing. The executor turns the throw into `FAILED_NOT_SENT BROWSER_ERROR_BEFORE_SEND` (`executor.ts:201-205`), so an account revoked mid-job cannot reach MAYBE_SENT.
- **Why.** Companion §5 requires it. Check c shows it is missing.
- **Rejected.**
  - Closing a busy browser immediately: it could turn a pre-send failure into an unknown outcome for no benefit.
  - Doing it cloud-side: out of scope.
- **Consequences.** Adds one test file (`test/worker.runner-revocation.test.ts`) and touches a file pilot tasks treat as read-only, so it needs the coordinator's ack before M5.
- **Reverse if** the coordinator assigns the defect to another task. Then Cycle 2 drops M5 and keeps the `assertOwnership` part only if that owner agrees.

### ADR-09: Visual operator scope is bounded, typed and has no hidden retries

- **Decision.**
  - `VisualOperator` is bound to one account's `Page` and offers: `screenshot`, `locate` (Playwright locator first; coordinates only when a caller supplies them), `click`, `drag`, `scroll`, `type`, `expectVisible`.
  - **Coordinates** are viewport CSS pixels at DPR 1. A screenshot returns a `frameToken`: a hash of URL origin+path, viewport size, scroll offsets, DPR and a counter. Coordinate input must present a token from the last 5 s that still matches; otherwise it fails with `STALE_COORDINATES` or `VIEWPORT_CHANGED`.
  - **Input methods** need a scope:
    - `TestScope`: only constructible while `NODE_ENV==='test'` or through the test fixture factory;
    - `AttemptScope`: minted by the executor inside `act()`, after `markMaybeSent`; it carries `job_id`/`attempt_no` and is **single-use** for any method marked `commit`;
    - `InspectionScope` allows only screenshot, locate and expectVisible.
  - There are no retries for input. Read methods retry at most twice.
  - **Movement.** `page.mouse.move(x, y, { steps })` with `steps = clamp(ceil(distancePx / 40), 5, 25)` along a fixed ease-in-out curve. There is no randomness: the same start, target and viewport always give the same plan. The plan and an optional caller `replayId` are logged for replay.
  - **Screenshots.** In memory by default, stored only to the existing executor evidence path or a test evidence directory. `sensitive: true` blocks persistence unless the caller is a test.
- **Why.** Companion §7: locators first, deterministic replay, no person-simulation, no second retry channel.
- **Rejected.**
  - AI vision targeting: forbidden.
  - Randomized "human-like" jitter as a feature: forbidden purpose.
  - Pixel-matching templates: out of scope.
- **Consequences.** Cycle 3 wires `AttemptScope` into its adapter. Cycle 2 ships the type and a factory in `scopes.ts` for the executor to call later, but no production caller; `executor.ts` is not edited in Cycle 2 (§6).
- **Reverse if** the reviewer finds a scope bypass. That is a blocking defect.

### ADR-10: Headed tests are required in Linux CI, so a pass cannot be faked

- **Decision.**
  - A helper `test/helpers/headed.ts` decides `required = META_LISTER_HEADED_TESTS==='1' || (process.platform==='linux' && process.env.CI==='true')`.
  - When required, missing Xvfb or Chromium is a **test failure**, not a skip. The helper logs `Xvfb -version` and the flag that made it required.
  - When not required (for example on Windows development), the suites skip, and the run prints `HEADED TESTS: NOT RUN (<reason>)`.
  - **Launch proof.** Every headed file has at least one positive test that asserts all of:
    1. `realpath(/proc/<pid>/exe)` ends in `chrome-linux64/chrome` under the pinned `chromium-1248` directory;
    2. no argument in `/proc/<pid>/cmdline` starts with `--headless`;
    3. the browser is bound to the lease's display by its X connections, not by its environment (amended, PR #108 departure 17):
       - 3a the browser pid is a client of the lease's X socket (`ss -xpnH`);
       - 3b that socket's server-side rows belong to the lease's `serverPid`;
       - 3c the browser has no connection to any other `/tmp/.X11-unix/X*` server (filesystem sockets only: an abstract-namespace peer of another X server is not visible, so the host must run no other X server reachable that way, or the worker runs in a private network namespace);
       - 3d `DISPLAY` in `/proc/<pid>/environ` must equal the lease's display only when environ is readable, non-empty and contains `DISPLAY`; 3a-3c poll for up to 2 s; an `ss` failure fails the proof.
       Reason (observed, not isolated to one factor): in CI launches that inherited `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` from a live systemd user manager (also with root-owned `/opt` browsers and a minimal login env), Chromium's headed main process retitled itself, which zeroed `/proc/<pid>/environ` and joined argv into one field (CI probe runs 43713374665 and 43714646113);
    4. a live handshake succeeds on that display;
    5. killing the owned Xvfb makes the supervisor fence that account within `monitorMs` (plus one second of slack).
  - A test that reaches its assertions without a launched browser fails.
- **CI fit** (checks a and d): new `test/worker.headed-*.test.ts` and `test/runtime.*.test.ts` files run in `test:unit`; `test/e2e.headed-*.test.ts` runs in `test:e2e`. Xvfb arrives with `--with-deps` (check a). **No workflow edit is needed.** If the headed suites push `test:unit` past its 10-minute step limit (`ci.yml:72`), moving them or raising the limit is a `.github/workflows` change and goes in a separate devflow PR for owner review.
- **Why.** The companion says skipped tests count as not run and forbids false greens. Keying "required" on `CI=true` means CI cannot skip quietly.
- **Rejected.**
  - Gating only on `META_LISTER_HEADED_TESTS=1`: CI would skip silently unless the workflow changed.
  - Always required: breaks Windows development.
- **Reverse if** the owner prefers an explicit workflow env flag. That is a devflow PR, and this helper keeps working.

---

## 5. TypeScript contracts

New modules sit next to the existing ones. Every existing export keeps its signature.

```ts
// src/worker/browser_mode.ts
export type BrowserMode = 'headless' | 'headed' | 'legacy-headed'; // legacy-headed = META_LISTER_HEADLESS=false today: inherited DISPLAY, no owned display
export interface BrowserModeConfig { mode: BrowserMode; source: 'flag' | 'META_LISTER_BROWSER_MODE' | 'META_LISTER_HEADLESS' | 'default'; }
export class BrowserModeConfigError extends Error { readonly code: 'BROWSER_MODE_CONFLICT' | 'BROWSER_MODE_INVALID' | 'NOT_LINUX'; }
export function resolveBrowserMode(input: { headlessFlag: string | undefined }, env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): BrowserModeConfig; // headlessFlag = main.ts's parsed values.headless

// src/infrastructure/runtime/display.ts
export interface DisplayGeometry { width: number; height: number; depth: 24; }
export type DisplayErrorCode =
  | 'XVFB_BINARY_MISSING' | 'DISPLAY_START_TIMEOUT' | 'DISPLAY_IN_USE' | 'STALE_SOCKET' | 'AUTH_FILE_INSECURE'
  | 'AUTH_REJECTED' | 'HANDSHAKE_FAILED' | 'GEOMETRY_MISMATCH' | 'NOT_LINUX' | 'DISPLAY_LOST';
export class DisplayError extends Error { readonly code: DisplayErrorCode; readonly detail: Record<string, string | number>; } // detail is secret-free
export interface DisplayReadiness { ok: true; display: string; geometry: DisplayGeometry; vendor: string; handshakeMs: number; }
export type DisplayLossReason = { code: 'DISPLAY_LOST'; exitCode: number | null; signal: string | null };
export interface DisplayLease {
  readonly accountId: string;
  readonly display: string;          // ":<n>"
  readonly xauthorityPath: string;   // a path; the cookie never leaves the provider
  readonly geometry: DisplayGeometry;
  readonly serverPid: number;
  readonly startedAt: string;        // ISO-8601
  readonly lost: Promise<DisplayLossReason>;
  env(): { DISPLAY: string; XAUTHORITY: string };
  verify(): Promise<DisplayReadiness>; // live handshake; throws DisplayError
  isAlive(): boolean;                  // sync: child has not exited && process.kill(serverPid, 0) succeeds
  lastVerify(): { ok: true; at: string } | { ok: false; code: DisplayErrorCode; at: string } | null; // sync; last monitor result
  release(): Promise<void>;            // idempotent; signals only serverPid
}
export interface OrphanReport { killed: number[]; leftAlone: { pid: number; reason: 'ORPHAN_NOT_OURS' | 'NOT_RUNNING' }[]; }
export interface DisplayProvider {
  acquire(accountId: string, signal?: AbortSignal): Promise<DisplayLease>; // one live lease per account, else DISPLAY_IN_USE
  reconcileOrphans(): Promise<OrphanReport>;
  active(): readonly { accountId: string; display: string; serverPid: number }[];
}
// src/infrastructure/runtime/x11_handshake.ts
export function x11Handshake(socketPath: string, cookie: Buffer, timeoutMs: number): Promise<DisplayReadiness & { rawStatus: 1 }>;
// src/infrastructure/runtime/xvfb_provider.ts
export interface XvfbProviderOptions { runtimeDir: string; xvfbPath?: string; geometry?: DisplayGeometry; readyTimeoutMs?: number; logger?: Logger; }
export class XvfbDisplayProvider implements DisplayProvider { constructor(opts: XvfbProviderOptions); /* … */ }

// src/worker/browser.ts: additive options; existing fields unchanged
export interface BrowserSupervisorOptions {
  /* existing: headless, guard, authorize?, anchors?, logger?, monitorMs, closeTimeoutMs, killAfterMs */
  mode?: BrowserMode;                // default: headless ? 'headless' : 'legacy-headed' (today's behaviour)
  display?: DisplayProvider;         // required when mode === 'headed'
  extension?: ExtensionSpec;         // allowed only when mode === 'headed'
  // Constructor throws BrowserModeConfigError('BROWSER_MODE_CONFLICT') when: mode === 'headed' with headless !== false;
  // mode === 'headed' without display; mode === 'headless' with headless !== true; mode === 'legacy-headed' with
  // headless !== false; display or extension set while mode !== 'headed'. No combination falls back silently.
  onIdentity?: (r: BrowserIdentityReport) => void;
}
// Headed launch options (headless path passes no env/args, exactly as today):
//   { headless: false, viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, acceptDownloads: false,
//     args: ['--window-position=0,0', ...extensionArgs], env: { ...sanitizedEnv, DISPLAY, XAUTHORITY } }
// sanitizedEnv = process.env without DISPLAY, XAUTHORITY or WAYLAND_DISPLAY. Nothing else is added or removed.

// src/worker/extension/spec.ts
export interface ExtensionSpec { dir: string; expectedId: string; expectedVersion: string; treeSha256: string; serviceWorkerTimeoutMs?: number; }
export type ExtensionErrorCode = 'EXTENSION_INVALID' | 'EXTENSION_NOT_LOADED' | 'EXTENSION_VERSION_MISMATCH' | 'SW_RESTARTED' | 'BRIDGE_TIMEOUT' | 'UNSUPPORTED';
export class ExtensionError extends Error { readonly code: ExtensionErrorCode; }
// src/worker/extension/bridge.ts
export interface BridgeEnvelope<K extends string = string, B = unknown> { v: 1; kind: K; correlation_id: string; nonce: string; body: B; }
export type IdempotentKind = 'ping' | 'version' | 'read_state';
export interface ExtensionBridge {
  readonly id: string; readonly version: string;
  request<K extends IdempotentKind>(scope: InspectionScope | TestScope, kind: K, body: unknown, timeoutMs?: number): Promise<BridgeEnvelope<K>>;
  // action kinds: Cycle 3 only, AttemptScope required, never retried
}

// src/worker/operator/scopes.ts
declare const brand: unique symbol;
export type InspectionScope = { readonly [brand]: 'inspection' };
export type TestScope = { readonly [brand]: 'test' };
export type AttemptScope = { readonly [brand]: 'attempt'; readonly job_id: string; readonly attempt_no: number };
// src/worker/operator/visual_operator.ts
export type OperatorErrorCode =
  | 'WRONG_PAGE' | 'PAGE_CRASHED' | 'PAGE_CLOSED' | 'TARGET_NOT_FOUND' | 'TARGET_NOT_VISIBLE' | 'TARGET_OBSCURED'
  | 'STALE_COORDINATES' | 'VIEWPORT_CHANGED' | 'NAVIGATED' | 'TIMEOUT' | 'SCOPE_REQUIRED' | 'SCOPE_CONSUMED'
  | 'SENSITIVE_CAPTURE_BLOCKED';
export interface Shot { png: Buffer; sha256: string; takenAt: string; viewport: { width: number; height: number }; dpr: 1; origin: string; frameToken: string; sensitive: boolean; }
export type Target = { locator: string } | { x: number; y: number; frameToken: string };
export interface VisualOperator {
  screenshot(scope: InspectionScope | TestScope | AttemptScope, opts?: { sensitive?: boolean }): Promise<Shot>;
  locate(scope: InspectionScope | TestScope | AttemptScope, locator: string): Promise<{ x: number; y: number; width: number; height: number }>;
  click(scope: TestScope | AttemptScope, target: Target, opts?: { replayId?: string; commit?: boolean }): Promise<void>;
  drag(scope: TestScope | AttemptScope, from: Target, to: Target, opts?: { replayId?: string }): Promise<void>;
  scroll(scope: TestScope | AttemptScope, dx: number, dy: number): Promise<void>;
  type(scope: TestScope | AttemptScope, target: Target, text: string, opts?: { delayMs?: number; secret?: boolean }): Promise<void>;
  expectVisible(scope: InspectionScope | TestScope | AttemptScope, locator: string, timeoutMs?: number): Promise<void>;
}

// src/infrastructure/runtime/browser_identity.ts: logged locally, never sent to the cloud in Cycle 2
export interface BrowserIdentityReport {
  account_id: string; mode: BrowserMode; headless: boolean;
  executable_path: string; browser_version: string;          // chromium.executablePath(); context.browser()?.version(), else `<exe> --version`
  argv_redacted: string[];                                   // --user-data-dir=<profile:account_id>; no URLs
  display: string | null; xauthority_path: string | null;    // a path only
  xvfb_pid: number | null; browser_pid: number;              // non-null (PR #108 departure 17): /proc scan accepts only comm `chrome`, a worker descendant, no `--type=`, exe kind not headless_shell/other
  browser_match: 'argv_element' | 'argv_token' | 'singleton_lock'; // argv_element: an exact `--user-data-dir=<this profile>` argv element; argv_token: that token inside a retitled, space-joined cmdline; singleton_lock: the pid in the profile's Chromium SingletonLock
  // Exactly one accepted candidate, else `BrowserIdentityError` code `BROWSER_IDENTITY_UNPROVEN` (zero or several, fail closed; the launch is aborted and the diagnostic holds only pids, comms, counts, booleans and enums).
  process_tree: { pid: number; ppid: number; comm: string; type: string | null }[];
  pss_kib_total: number | null; started_at: string;
}
```

Redaction rules for every new log line: no cookie or Xauthority bytes, no URL query strings or fragments, no page text, no screenshot bytes, no profile file contents, no typed text when `secret: true`. Origins only.

---

## 6. File ownership

| Class | Files | Owner and rule |
|---|---|---|
| **New** (Cycle 2 implementer) | `src/worker/browser_mode.ts`; `src/infrastructure/runtime/{display,x11_handshake,xvfb_provider,browser_identity}.ts`; `src/worker/extension/{spec,bridge}.ts`; `src/worker/operator/{scopes,visual_operator}.ts`; `test/helpers/headed.ts`; `test/fixtures/extensions/cycle2-synthetic/**`; `test/runtime.*.test.ts`, `test/worker.headed-*.test.ts`, `test/worker.extension-bridge.test.ts`, `test/worker.visual-operator.test.ts`, `test/worker.runner-revocation.test.ts`, `test/worker.browser-mode.test.ts`, `test/e2e.headed-*.test.ts`; `scripts/measure-headed-browser.mjs`; `docs/ops/CYCLE2_HEADED_RUNBOOK.md`; `docs/ops/CYCLE2_OPS_HANDOFF.md`; `docs/specs/CYCLE2_*`; `00_COMMAND_CENTER/evidence/<date>-cycle2-headed/**` | Cycle 2 task branch |
| **Modify, additive** (coordinator ack required; pilot tasks treat these as read-only) | `src/worker/browser.ts` (options, headed launch, display lifecycle, synchronous `assertOwnership` authorize and display check); `src/worker/main.ts` (mode resolution, provider construction, `authorize: runner.isAuthorized` in M5); `src/infrastructure/runtime/display_probe.ts:25` (permission bug) and its existing test | Cycle 2, after the coordinator confirms |
| **Modify, pending confirmation** | `src/worker/runner.ts` (ADR-08 revocation diff) | Cycle 2 only if the coordinator confirms; otherwise drop M5 |
| **Read-only** | `src/worker/{profile_guard,profile_anchor,executor,journal,lease,enrollment,cloud-client}.ts`; `src/worker/adapters/**`; `src/infrastructure/runtime/{profile_lock,process_reconciliation,validation_harness,health_monitor,types}.ts`; `src/shared/protocol.ts`; all of `src/cloud/**`; `docs/deepseek-handoff/PHASE1_RESULTS.md`; `package.json` / `package-lock.json` (no new dependencies without stop-and-report) | — |
| **Handoff only** (never edited by Cycle 2) | `ops/vm/*`, `ops/pilot-linux/*`, `ops/release/*`, `ops/lib/common.sh`, `ops/host/*` | program release tasks (rel-3, rel-4) |
| | `test/vm.rehearsal.test.ts`, `test/ops.scripts.test.ts`, `test/ops.release.test.ts` (these exercise `install-worker.sh` and the release scripts) | rel-4 / release |
| | `.github/workflows/*`, `.claude/**`, `CLAUDE.md` | devflow PR, owner review |
| | `.claude/hooks/guard.mjs`, `test/devflow.hooks.test.ts`, `docs/dev/AGENT_WORKFLOW.md` | dev-20, dev-52 |
| | `00_COMMAND_CENTER/PROJECT_STATE.md`, `BUILD_LOG.md` | supervisor, at integration |
| | `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md` | owner |

**Ops handoff patch.** Cycle 2 writes it as `docs/ops/CYCLE2_OPS_HANDOFF.md`, a proposal only; nothing in it is applied.
1. The worker unit gets **no** default change; headed mode is enabled per device only by an approved override adding `Environment=META_LISTER_BROWSER_MODE=headed` and removing or setting `META_LISTER_HEADLESS=false`.
2. `install-worker.sh` asserts `dpkg -s xvfb`. It already installs `--with-deps chromium` (`:124`), which pulls in xvfb [V-source].
3. A headed self-check runs **inside** the unit's sandbox via `systemd-run` with the same properties, not via `runuser` (`:148`).
4. `TimeoutStopSec=60` (`service:28`) is checked against the measured stop sequence.
5. A vm.rehearsal headed variant.
6. A rollback that only removes the override.

---

## 7. Acceptance matrix (all NOT RUN at this SHA)

**Where tests run.**

| Code | Environment |
|---|---|
| W | Windows 11 development; headed Linux not possible |
| C | GitHub `ubuntu-24.04` CI, job `linux` |
| V | disposable Ubuntu 24.04 VM (KVM or cloud), systemd, sudo |
| G | G10: **NOT AUTHORIZED**, see §9 |

Evidence root: `00_COMMAND_CENTER/evidence/<YYYY-MM-DD>-cycle2-headed/`, shortened to `E/` below. Skipped means NOT RUN.

**Thresholds** (declared before any test, per companion §8). These are provisional engineering defaults, measured in C and V. A miss is a defect; the criterion is not lowered.

| Threshold | Value |
|---|---|
| T1 Xvfb ready (spawn → handshake OK) | p50 ≤ 1 s, max ≤ 3 s |
| T2 Headed browser ready (launch → first `page()`) | p50 ≤ 5 s, max ≤ 15 s |
| T3 Idle tree PSS per headed account, browser + Xvfb, 60 s after load | ≤ 450 MiB |
| T4 Two accounts | total tree PSS ≤ 1.0 GiB, VM `MemAvailable` ≥ 4 GiB |
| T5 Idle CPU per account, 60 s average | ≤ 5 % of one core |
| T6 Display recovery (Xvfb SIGKILL → next job's browser ready) | ≤ 20 s |
| T7 Clean teardown | 0 processes left 10 s after stop: on V, in the test's systemd cgroup; on C, in the test's process tree and session (a `/proc` scan by ppid chain and session id) |

Run 3–4 accounts only if `MemAvailable` ≥ 6 GiB after T4.

| Row | Where | Criterion | Evidence | Status |
|---|---|---|---|---|
| DoD1 headed under an owned display | C, V | ADR-10 launch proof 1–5: exe realpath is the pinned `chrome-linux64/chrome`; no `--headless*` argv; the browser is a client of the lease's X socket owned by the lease's Xvfb, with no connection to another `/tmp/.X11-unix` X server (ADR-10 item 3a-3c; environ `DISPLAY` is checked only when present, 3d); handshake OK; Xvfb kill fences within `monitorMs`. Xvfb pid is a child of the worker. | `E/identity-*.json` | NOT RUN |
| DoD2 locks preserved; fail-closed launch | C, V | existing guard tests green; headed launch refused without a claim; no Xvfb spawned on a refused claim | test output | NOT RUN |
| DoD3 two persistent TestMarket profiles | C, V | 2 accounts headed; the TestMarket session survives a close and a worker restart (TestMarket stays up). VM reboot (V only): the same profile directories relaunch headed without a reset, the guard claims them, reconciliation is CLEAR, the pre-reboot `owner.json` is reported `NOT_RUNNING` and nothing is killed, and the extension ID matches. Server-side session survival across a reboot is NOT RUN (Q11). | `E/e2e-two-accounts.log`, `E/reboot.json` | NOT RUN |
| DoD4 synthetic MV3 load and round trip | C, V | ID and version match; content script on TestMarket origin; ping round trip; survives `stopAllWorkers` and a relaunch | `E/extension.json` | NOT RUN |
| DoD5 screenshots and interactions, replayable | C, V | deterministic click/drag/type/scroll on fixture; the same inputs give the same plan | `E/operator-replay.json` | NOT RUN |
| DoD6 crash, restart, reconciliation | C, V | fault rows F5–F7, F15 | test output | NOT RUN |
| DoD7 no regression | C | `test:ci` and `test:pg` green, with headless default unchanged | summary lines | NOT RUN |
| DoD8 CI plus independent reviewer and QA | C | review-task verdict posted | PR | NOT RUN |
| DoD9 measured resources plus G10 plan | V (C indicative) | T1–T7 reported; §9 plan approved separately | `E/perf.md` | NOT RUN |
| DoD10 no live Marketplace | all | registry is testmarket-only (`registry.ts:16`); grep for facebook URLs in new code finds 0 | grep output | NOT RUN |
| Gates: `typecheck` / `build` / `test:unit` / `test:pg` / `test:e2e` / `test:ci` | C (W for non-headed) | green; record the summary lines | CI run URL | NOT RUN |
| vm.rehearsal | C (`vm-rehearsal.yml`, path filter covers `src/infrastructure/runtime/**`) | green, unchanged headless | run URL | NOT RUN |
| Headed suite not skipped | C | log shows `HEADED TESTS: required=true` and no skips | CI log | NOT RUN |

**The 15 required faults.** Each one is a named test that must fail closed.

**Guard rule for these tests.** The identity test and F5, F6, F7, F8, F9 and F15 run with the production `KernelProfileGuard` on a `ProvisionedLockRoot` (`test/helpers/lock-root.ts:41`), Linux only, gated by `requirePrivilegedOrSkip()` (`:22-30`). They are required, not skippable, when `DREIDAS_REQUIRE_PRIVILEGED_TESTS=1` (set on V, and in CI wherever the existing privileged step sets it). `UnsafeDevelopmentProfileGuard` is allowed only in pure unit tests that launch no browser. A run where these tests skip counts as NOT RUN for DoD2 and DoD6.

| # | Fault | Test (file › name) | Required outcome |
|---|---|---|---|
| F1 | Missing DISPLAY / Xvfb unavailable | `worker.headed-faults` › `refuses headed launch when Xvfb is missing` | `XVFB_BINARY_MISSING`; no browser; no headless launch; outcome before send |
| F2 | Stale X socket | `runtime.xvfb-provider` › `ignores a stale socket and never deletes it` | `-displayfd` picks a free display, or `STALE_SOCKET`; the stale file is untouched |
| F3 | Inaccessible Xauthority | `runtime.xvfb-provider` › `rejects an insecure or wrong cookie` | `AUTH_FILE_INSECURE` (mode 0644) / `AUTH_REJECTED` (wrong cookie) |
| F4 | Duplicate display claim | `runtime.xvfb-provider` › `one lease per account` | second `acquire` gives `DISPLAY_IN_USE`; an X server owned by someone else is never killed |
| F5 | Xvfb killed mid-session | `worker.headed-faults` › `xvfb death fences the browser` | browser exits; `finishWithLease`; display released after; next job gets a new display. A test adapter holds the job at a barrier so the kill lands at a known point: killed **before** `markMaybeSent` gives `FAILED_NOT_SENT`; killed **after** it gives `UNKNOWN` with no retry. Both cases are separate tests. |
| F6 | Chromium crash | `worker.headed-faults` › `browser crash releases profile then display` | existing unexpected-exit path; order verified; reconciliation CLEAR before relaunch |
| F7 | Worker SIGKILL | `e2e.headed-recovery` › `restart after SIGKILL` | journal MAYBE_SENT → UNKNOWN; `reconcileOrphans` kills only verified own Xvfb; profile free before relaunch |
| F8 | Incomplete profile lock | `worker.headed-faults` › `claim failure spawns no display` | launch refused; `DisplayProvider.acquire` never called |
| F9 | Lock helper death | `worker.headed-faults` › `fence on helper death closes browser then display` | fence; browser closed; display released last |
| F10 | Revoked or disabled account | `worker.runner-revocation` › `closes an idle revoked account` / `waits for a busy one` / `assertOwnership refuses revoked` | browser closed; no MAYBE_SENT after revocation |
| F11 | Malformed extension | `worker.extension-bridge` › `refuses tampered or non-MV3 extension` | `EXTENSION_INVALID` before launch; `EXTENSION_NOT_LOADED` / `EXTENSION_VERSION_MISMATCH` closes the browser |
| F12 | MV3 service-worker suspension | `worker.extension-bridge` › `survives stopAllWorkers` | ping recovers; in-flight request gives typed `SW_RESTARTED`. No retry path for actions: a type test shows `request()` does not accept a non-idempotent kind, and a runtime test shows that an unknown kind gives `UNSUPPORTED` and is sent exactly once. |
| F13 | Slow UI | `worker.visual-operator` › `slow fixture times out with typed error` | `TIMEOUT`; input not repeated |
| F14 | Concurrent accounts | `e2e.headed-two-accounts` › `two accounts, two displays, no cross access` | distinct displays and cookies. The cross-check (A's cookie is rejected by B's server) runs inside the provider's test seam, so the cookie never leaves the provider or reaches a log. |
| F15 | Shutdown during launch | `worker.headed-faults` › `stop during launch leaves nothing behind` | launch aborted; browser closed; profile released; display released; T7 |

---

## 8. Risk register

| ID | Risk | Likelihood / impact | Mitigation |
|---|---|---|---|
| R01 | X11 handshake offsets wrong (U1) | M / H | recorded-reply unit test plus live Xvfb test; fallback in ADR-04 |
| R02 | Abstract X socket reachable by other uids in the netns (U2) | M / M | `-nolisten local`, verified with `ss -xlp`; the cookie is still required |
| R03 | Orphan Xvfb or chrome after worker SIGKILL (U5) | M / M | orphan scan with strict identity checks; T7; V test |
| R04 | Headed full chrome uses much more memory than headless-shell | H / M | T3/T4 measured before any density claim; O05 stays open |
| R05 | A headed request silently runs headless | L / H | ADR-02 conflict refusal; test asserts no `headless:true` launch in headed mode |
| R06 | Revocation change regresses runner behaviour | M / H | the change only adds closes; tests for idle, busy and enrolling; coordinator ack |
| R07 | `--no-sandbox` renderers as the worker uid (existing) | existing / H | recorded; sandbox enablement is a separate ops and owner task (ADR-06) |
| R08 | Cookies only obfuscated with `--password-store=basic` [U] | existing / M | recorded; no change in Cycle 2; profiles stay out of CI artifacts (`ci.yml:130-131`) |
| R09 | Screenshots capture personal data | M / H | in memory by default; the `sensitive` flag blocks persistence; tests use fixtures only |
| R10 | Extension bridge becomes a hidden action or retry channel | M / H | idempotent kinds only in Cycle 2; `AttemptScope` single-use; reviewer check |
| R11 | Headed tests skip in CI and the run looks green | M / H | ADR-10 required-on-CI; proof-of-launch asserts |
| R12 | `test:unit` exceeds its 10-minute step limit | M / M | heavy tests go in `e2e.*`; any limit change is a devflow PR |
| R13 | D-Bus or XDG errors destabilize chrome (U6) | M / L | capture stderr; classify; no functional reliance |
| R14 | Content-script match patterns miss the ephemeral port (U10) | M / L | fixture uses a host-only pattern; test asserts injection |
| R15 | Cycle 2 edits collide with pilot or release tasks | M / M | ownership matrix; coordinator ack before modifying files; integration window |
| R16 | Someone presents synthetic extension success as Founder B's extension working | M / H | §4 ADR-07 wording; Cycle 3 entry criteria; report language |
| R17 | Launch proof 3c sees only filesystem X sockets, so a connection to another X server over an abstract socket goes unseen | L / M | our Xvfb runs `-nolisten local`; host precondition in ADR-10 item 3c (no other X server reachable that way, or a private network namespace); check with a read-only `ss -xlp` before host acceptance |

---

## 9. G10 one-shot test plan (for separate approval; not authorized here)

**Scope.** Run inside the **worker VM** on the G10. The running `meta-lister-worker` unit, its release under `/opt/meta-lister-platform`, its data in `/var/lib/meta-lister-worker` and its profiles are **not touched**. Use no production profiles and no live Marketplace.

**Phase 0: read-only, allowed under existing access.** Save the output to `E/g10-phase0.txt`.

```
systemctl status meta-lister-worker --no-pager; systemctl show meta-lister-worker -p ActiveState,SubState,MainPID,NRestarts
cat /opt/meta-lister-platform/RELEASE.json; ls /opt/meta-lister-platform/ms-playwright
dpkg -s xvfb | head -3; command -v Xvfb; uname -r; nproc; free -m; cat /proc/pressure/memory
systemd-analyze security meta-lister-worker --no-pager | tail -1
```

**Phase 1: needs owner approval.**

1. **Copy.** Build the candidate with `npm run build` off the G10, then copy it, including `dist/`, to `/opt/meta-lister-cycle2-proof`. The measure script imports the compiled `dist/` modules, because a `.mjs` file cannot import `.ts`. With `--fixture local` it starts the TestMarket fixture itself on 127.0.0.1 and stops it at the end. Create a proof user `meta-lister-cycle2` with no login shell and data dir `/var/lib/meta-lister-cycle2-proof`, mode 0700.
2. **Run.** Start a transient unit:

   ```
   systemd-run --unit=meta-lister-cycle2-proof --uid=meta-lister-cycle2 -p MemoryMax=2G -p CPUQuota=200% \
     -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes -p NoNewPrivileges=yes -p UMask=0077 \
     -p ReadWritePaths=/var/lib/meta-lister-cycle2-proof -p KillMode=mixed \
     --setenv=PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright \
     /usr/bin/node /opt/meta-lister-cycle2-proof/scripts/measure-headed-browser.mjs --accounts 1,2 --fixture local
   ```

   This runs the local TestMarket fixture and synthetic profiles only.
3. **Measure.** Collect T1–T7, the identity report and unit `memory.peak` / `cpu.stat`.
4. **Abort** immediately (`systemctl stop meta-lister-cycle2-proof`) if any of these happens:
   - VM `MemAvailable` drops below 3 GiB;
   - the production unit's `NRestarts` changes, or its state leaves active/running;
   - any production job reports an error during the window;
   - Xvfb is missing. Installing packages is a separate approval.
5. **Roll back.**

   ```
   systemctl stop meta-lister-cycle2-proof
   rm -rf /opt/meta-lister-cycle2-proof /var/lib/meta-lister-cycle2-proof
   userdel meta-lister-cycle2
   ```

   Then rerun Phase 0 and diff it against the first capture. Expected: identical apart from times, uptime and memory figures.

**Open, blocking the kernel-guard part of Phase 1.** Can the profile anchor helper (`meta-lister-profile-anchor@`, socket `/run/meta-lister-profile-anchor.sock`, `profile_anchor.ts:16`) provision anchors for a data dir outside `/var/lib/meta-lister-worker`? If it cannot, Phase 1 proves display and browser only. It must **not** use `UnsafeDevelopmentProfileGuard` as a stand-in for a lock proof. Lock behaviour on hardware then stays proven by Gate 1 only.

---

## 10. Open issues

| # | Issue | Owner |
|---|---|---|
| Q1 | No owner decision authorizes loading any extension in production (D09; plan Q9). Cycle 2 loads only the synthetic fixture, in tests. | owner |
| Q2 | Whether Cycle 2 may edit `runner.ts` (ADR-08) and the additive files in §6 | coordinator |
| Q3 | Who owns Cycles 2 and 3 (`BROWSER_CYCLES_INTEGRATION_PLAN.md` Q6; D27 names the separate browser pipeline) | owner |
| Q4 | G10 release identity: PROJECT_STATE (2026-11-12) says `0.1.0-6f6b6ea`; the companion says `0.1.0-26f7a4d`. Phase 0 settles it read-only. | ops |
| Q5 | Anchor helper outside the production data dir (§9) | ops / rel-4 |
| Q6 | Screen size: this spec chooses 1920x1080x24, research pass B suggested 1280x1024x24. Reason: measured outer window 1296x1034. | engineering; settle with V data |
| Q7 | Sandbox enablement (R07) is a separate posture task | owner / ops |
| Q8 | Founder B's extension source: not found; needs read-only access in Cycle 3 | owner |
| Q9 | Status files. CLAUDE.md rule 5 says to update `PROJECT_STATE.md` and `BUILD_LOG.md` in the same branch. The Cycle 2 kickoff says to commit only the specification, and the supervisor updates the status files at integration. This spec follows the kickoff: the implementer records status in the PR body and in `E/`, and does not edit the status files. | coordinator |
| Q10 | Attention state for `EXTENSION_INVALID`. The executor is read-only in Cycle 2, so there is no new attention outcome. The error is thrown before send, becomes `FAILED_NOT_SENT BROWSER_ERROR_BEFORE_SEND`, and is logged locally with its code. A cloud-visible attention state is a Cycle 3 item. | engineering |
| Q11 | Reboot session check. TestMarket keeps its sessions in memory (`src/testmarket/store.ts:69`), so a VM reboot erases every server-side session, whatever the browser profile kept. Cycle 2 proves the profile side of a reboot (DoD3) and reports server-side session survival NOT RUN. It does not read cookies to work around this. A persistent TestMarket session store would be a separate task. | coordinator |

---

## 11. Defaults chosen

1. Bundled Playwright Chromium (CfT 156.0.8078.4), headed; Playwright pinned at 1.64.1.
2. `META_LISTER_BROWSER_MODE=headed|headless`; unset means today's behaviour; conflicts refuse to start.
3. One Xvfb per open account browser, spawned by the worker, `-displayfd`, `1920x1080x24`, `-nolisten tcp -nolisten local`, `-auth` cookie, `-noreset`.
4. Readiness is a live X11 handshake plus a geometry check; timeout 10 s; re-verified before launch, in `page()` and by the monitor. `assertOwnership` stays synchronous and checks `isAlive()` and `lastVerify()`.
5. Display acquired after `guard.claim`; released after `finishWithLease`.
6. Viewport 1280x900, `deviceScaleFactor: 1`, `--window-position=0,0`.
7. Sandbox posture and systemd hardening unchanged; no CDP port; no `xhost`.
8. Extension: tree SHA-256, a `key`-pinned ID, 10 s service-worker wait, envelope `v:1`, two retries for idempotent reads only.
9. Revocation: `isAuthorized` = READY or enrolling. Idle browsers get a tracked, non-awaited close. Busy ones stay open and are retried each heartbeat, with `ACCOUNT_REVOKE_PENDING` logged after 60 s. `assertOwnership` re-authorizes synchronously.
10. Visual operator: locators first; frame tokens valid for 5 s; deterministic distance-based movement with 5–25 steps; screenshots kept in memory by default.
11. Headed tests are required when `META_LISTER_HEADED_TESTS=1`, or on Linux with `CI=true`. When required they fail, never skip. Otherwise they report NOT RUN. Launch proof follows ADR-10 items 1–5.
12. Thresholds T1–T7 as in §7.
13. Evidence goes to `00_COMMAND_CENTER/evidence/<date>-cycle2-headed/`.
14. Ops and systemd changes are proposed only in `docs/ops/CYCLE2_OPS_HANDOFF.md`.
