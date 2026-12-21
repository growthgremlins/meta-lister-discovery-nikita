# Subsystem: shared

`src/shared/`. Label: `subsystem:shared`. A shared interface: every change is named in the PR's `## Scope` block
(`interfaces:`) and lands on both the cloud and the worker side.

## Purpose

The versioned contract between the cloud and the box, and small pure helpers both use: protocol schemas, signing
texts, crypto, ids, log redaction, the HTTP router.

## Entry points and key files

| Path | Role |
|---|---|
| `src/shared/protocol.ts` | `PROTOCOL_VERSION = 1`, `ENVELOPE_VERSION = 1`, header `x-meta-lister-protocol`; job kinds, side-effect kinds, envelope and lease, outcomes, not-sent reasons; zod schemas for heartbeat, completion, inbox, enrollment, live view (D44), take control, inbox hint (D69) |
| `src/shared/signing.ts` | Signed texts: `meta-lister-lease:v1:`, `meta-lister-device-auth:v1:`, `meta-lister-profile-grant:v1:` |
| `src/shared/crypto.ts` | sha256, canonical JSON (sorted keys), Ed25519, random tokens, password hashing |
| `src/shared/ids.ts` | `newId(prefix)`; `isSafeId` (checked before an id becomes a profile path) |
| `src/shared/inventory-protocol.ts` | The inventory agent's wire contract (its own key and token, `inventory_fetch_v1`, 12 MiB body limit) |
| `src/shared/operator-assist.ts` | The D60 fallback contract: goal SET_LOCATION only, a fixed action list, at most 8 steps. The box never holds a model key |
| `src/shared/vehicle-colors.ts` | A dealer's color name as one of Facebook's colors, for the box (fills the form) and the planner (holds a car with a name nobody knows, #417). A new name goes on the boxes before the cloud |
| `src/shared/log.ts` | JSON-lines logger; `redact()` hides password, token, authorization, cookie, signature, private key, code, secret and similar keys |
| `src/shared/http.ts`, `rate-limit.ts`, `test-hosts.ts` | Router, body and cookie helpers, TLS loading; token bucket; the testmarket address allow-list |

## Tests

```bash
npx vitest run test/shared.          # crypto, test hosts; no browser
npx vitest run test/cloud.api test/cloud.devices test/ghl.log-redaction
```

## Invariants and safety rules

- The cloud answers 426 UNSUPPORTED_PROTOCOL unless the header is exactly `1` (device API, enrollment and live-view
  sockets). Bump `PROTOCOL_VERSION` only with a compatibility plan for boxes still on the old version.
- Additive fields go in without a bump, and the worker advertises new abilities as capabilities in its heartbeat
  (for example `phase1_v1`, `live_view_screen_v1`). The cloud hands out the Phase 1 job kinds only to workers that
  advertise `phase1_v1`; follow the same pattern for a new kind.
- Signed texts are versioned strings; changing one breaks every paired box.
- `redact()` works by key name only. It does not scan message strings, so never put a secret in a log message.

## Related decisions

D44, D47 (envelope `facebook_posting`), D49 (Phase 1 kinds), D60, D69.

## Known gotchas

- Boxes upgrade separately from the cloud, so the cloud must keep accepting the previous worker release
  (`test/cloud.upgrade-compat.test.ts`).
- The inventory agent routes accept a missing protocol header; the device routes do not.
