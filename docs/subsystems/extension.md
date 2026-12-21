# Subsystem: extension

The Dreidas Market Lister Chrome extension builds this repo pins from `DREIDAS/dreidas-market-lister`: the pins in
`ops/release/release-blocks.ts`, the byte-exact copies in `test/fixtures/extensions/`, and the worker code that loads
them (`src/worker/extension/`). Label: `subsystem:extension`. `ops/release/**` is a shared interface.

## Purpose

The box drives the extension inside the salesperson's browser as one part of a marketplace adapter, never as a
standalone system. Two builds exist: the restricted bridge build (D34) and the original Chrome Web Store build driven
through its own side panel (D35, the live path). A release carries exactly one pinned build. The worker refuses to
launch unless the tree hash, the extension id and the version match. Versions and commits: `docs/DEPENDENCIES.md`.

## Entry points and key files

| Path | Role |
|---|---|
| `ops/release/release-blocks.ts` | `BRIDGE_PIN` and `STORE_UI_PIN` (commit, id, version, tree and manifest sha256, file count), the allowed permissions and host permissions, the box path `/opt/meta-lister-platform/current/extension` |
| `ops/release/make-release.ts`, `ops/release/cli.ts` | `npm run release --headed --extension <dir> --extension-sha256 <sha> [--extension-build store-ui]` checks the block, copies the tree into the release and writes the `extension` block of `RELEASE.json` |
| `ops/release/tree-copy.ts` | Copies a tree with fixed modes (dirs 0755, files 0644, regular files only) |
| `test/fixtures/extensions/market-lister-bridge-1.4.3/`, `test/fixtures/extensions/market-lister-store-1.3.0/` | Byte-exact copies of the pinned builds, each with a `*-constants.ts` |
| `test/fixtures/extensions/cycle2-synthetic/`, `test/fixtures/extensions/cycle3-bridge/` | Synthetic test extensions (loopback only) |
| `src/worker/extension/spec.ts` | Tree hash, id from the manifest key, tree check (no symlinks, no group- or other-writable entries, MV3), launch arguments, post-launch check |
| `src/worker/extension/production_spec.ts` | Reads `META_LISTER_EXTENSION_DIR`, `_ID`, `_VERSION`, `_TREE_SHA256` (all four or none) |
| `src/worker/extension/bridge.ts`, `provider.ts` | Bridge calls (action kinds sent exactly once; unclear outcome is UNKNOWN); access-key check on every call |
| `src/worker/adapters/store_ui_facebook.ts`, `extension_facebook.ts` | The Store UI operator (D35) and the bridge adapter (D34) |
| `scripts/store-source-probe.ts` | One read-only headed load of a dealer vehicle page, no extension (`docs/ops/STORE_SOURCE_CHECK.md`) |

## Tests

```bash
npx vitest run test/worker.extension test/worker.store-ui
npx vitest run test/ops.release
```

Pins: `test/worker.extension-market-lister-pin.test.ts`, `test/worker.extension-market-lister-store-pin.test.ts`.
Real-browser runs: `test/e2e.real-extension-*`, `test/e2e.headed-store-ui-*` (headed tests need Linux and Xvfb).

## Invariants and safety rules

- The cloud job ledger is the only scheduler. The extension's own scheduler, auto-posting, alarms and local dashboard
  are excluded (D34); the bridge build may hold only the `storage` permission.
- The worker checks the tree hash, the manifest key (which derives the id) and the version before the first launch,
  and checks the loaded version after it.
- Every side effect goes through the worker's attempt journal; an unclear outcome is UNKNOWN, never resent.
- The vendored bundles embed the Supabase project's public anon key: never print or log it.
- Never put a setting's value in an error message.

## Updating a pin

Not documented as a procedure. From the code: vendor the new build byte-exact under `test/fixtures/extensions/`
(and mark it `-text` in `.gitattributes`), update its `*-constants.ts` and the pin and permission constants in
`ops/release/release-blocks.ts`, update the pin tests and `test/ops.release*.test.ts`, then tag the source commit in
`DREIDAS/dreidas-market-lister` and record it in `docs/DEPENDENCIES.md`.

## Related decisions

D09 (the extension runtime is never the execution foundation), D34, D35, D36, D46, D59, D60.

## Known gotchas

- The pinned folders are `-text` in `.gitattributes`: adding or re-encoding any file changes the tree hash.
- A checkout with umask 0002 makes files group-writable, which the tree check refuses; release copies fix the modes,
  and CI reproduces this case.
- The Store manifest has no key, so an unpacked load would get a path-derived id. The release writes a keyed copy;
  `tree_sha256` is of that copy, `source_tree_sha256` of the unmodified build.
- The extension needs headed mode.
- The bridge source commit is reachable only from branch `cycle3/pilot-build` in the extension repo.
