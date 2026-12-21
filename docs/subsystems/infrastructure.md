# Subsystem: infrastructure

`src/infrastructure/runtime/`. Label: `subsystem:infrastructure`.

## Purpose

Linux runtime pieces under the worker's browser supervisor: one Xvfb display per account, kernel profile locks,
`/proc` process checks and a local browser identity report.

## Entry points and key files

| Path | Role |
|---|---|
| `src/infrastructure/runtime/xvfb_provider.ts` | One Xvfb per account (`-nolisten tcp -nolisten local -auth <file>`); never `xhost`, TCP X, `-ac` or a headless fallback; cleans orphans at worker start |
| `src/infrastructure/runtime/display.ts` | Display provider and lease contracts, error codes |
| `src/infrastructure/runtime/x11_handshake.ts`, `xauthority.ts` | X11 MIT-MAGIC-COOKIE handshake and Xauthority entries; the cookie is never logged |
| `src/infrastructure/runtime/profile_lock.ts` | Validates `DREIDAS_LOCK_ROOT` (root-owned, not writable by the worker, worker not root); takes two exclusive flocks per account (anchor and profile directory); checks ownership through `/proc` |
| `src/infrastructure/runtime/process_reconciliation.ts` | Finds processes using a profile: CLEAR, LOCKED or UNCERTAIN; can ignore the inventory agent's unit |
| `src/infrastructure/runtime/browser_identity.ts` | Local-only report of the headed browser (argv redacted); never sent to the cloud |
| `src/infrastructure/runtime/display_probe.ts`, `health_monitor.ts`, `validation_harness.ts`, `types.ts` | Readiness and preflight helpers; only tests import them |

## Tests

```bash
npx vitest run test/infrastructure test/runtime.
```

The lock and bind-mount tests need Linux and passwordless sudo (and must not run as root);
`test/runtime.xvfb-provider.live.test.ts` needs Xvfb. Elsewhere they skip; `DREIDAS_REQUIRE_PRIVILEGED_TESTS=1` turns a
skip into a failure, as in CI.

## Invariants and safety rules

- No X server listens on TCP; every display needs its own cookie.
- A profile is used only while its locks are held and ownership verifies; UNCERTAIN means do not launch.
- The lock root must be root-owned and not writable by the worker; the worker never runs as root.

## Related decisions

D35 (one Xvfb display per account for the Store UI operator), D68 (whole-screen live view reads the account's display).

## Known gotchas

- Everything here is Linux-only. On Windows and macOS the tests skip and the worker runs without locks only under
  `META_LISTER_UNSAFE_NO_PROFILE_LOCKS=1` (development and tests).
- The root-side half of profile locks is `src/ops/profile-anchor.ts` (`docs/subsystems/worker.md`).
- Any other X server that shares the worker's `/tmp` must name a free display number. Our Xvfb has no lock file
  (`-displayfd`) and no abstract socket (`-nolisten local`), so an Xvfb started with `-displayfd` and no number (or on
  our number) unlinks and rebinds our socket file. The worker's display check then meets a foreign cookie, fences the
  account (`AUTH_REJECTED`) and stops its own Xvfb. In production the worker unit's `PrivateTmp=yes` keeps other units
  out; tests pick their own number (`test/e2e.headed-recovery.test.ts`).
