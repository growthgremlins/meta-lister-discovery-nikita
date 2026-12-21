# Subsystem: inventory

`src/inventory-agent/` (on the box) and the cloud's inventory pipeline in `src/cloud/inventory/`. Label:
`subsystem:inventory`.

## Purpose

Read each dealership's vehicles from its own public website (D24) and keep the cloud's inventory current. The
inventory agent is a separate systemd unit in the box VM, next to the worker. It only fetches pages: one ordinary
headed Chromium loads a dealer page for the cloud and returns the raw response. The cloud does robots.txt, rate
limits, extraction, normalization and sync (D53, `docs/ops/INVENTORY_BOX_COLLECTION.md`).

## Entry points and key files

| Path | Role |
|---|---|
| `src/inventory-agent/main.ts` | Entry (`dist/inventory-agent/main.js`). Exit 0 after a stop signal, 2 for a settings problem (no restart), 1 otherwise |
| `src/inventory-agent/config.ts` | Settings from the environment |
| `src/inventory-agent/agent.ts` | Poll loop: one request at a time, backoff 5 s to 5 min; states connected, waiting-for-key-registration, cloud-refused, cloud-unreachable |
| `src/inventory-agent/cloud.ts` | Outbound-only client; signs the challenge with the agent's own key |
| `src/inventory-agent/fetcher.ts` | Checks every redirect hop, refuses subresources, streams the body up to the limit |
| `src/inventory-agent/identity.ts`, `xvfb.ts`, `memory.ts` | Agent Ed25519 key; private Xvfb; free-memory floor |
| `src/inventory-agent/fetch-once.ts` | Manual one-URL check; prints status, length and sha256, never the body |
| `src/shared/inventory-protocol.ts` | Wire contract (`/v1/device/inventory/*`, `inventory_fetch_v1`, 25 s poll, 12 MiB) |
| `src/cloud/api/device-inventory-api.ts`, `src/cloud/services/box-fetch.ts`, `src/cloud/services/device-agents.ts` | Cloud side: agent auth and the in-memory fetch broker (BOX_UNAVAILABLE after 90 s without a poll) |
| `src/cloud/inventory/` | `fetch/`, `extract/` (structured, html, json, probe, sitemap), `normalize/`, `preview/`, `sync/` (engine, scheduler, freshness, rules) |
| `src/worker/inventory_agent_key.ts` | The worker registers the agent's public key with the cloud |
| `ops/vm/meta-lister-inventory.service`, `ops/vm/setup-inventory-agent.sh` | The unit (memory and CPU caps, dealership LAN denied) and its installer |
| `docs/ops/inventory-configs/` | Per-site extraction configs (for example `dealer-com.json`) |

## Tests

```bash
npx vitest run test/inventory-agent test/inventory.
npx vitest run test/cloud.inventory test/cloud.device-inventory-api
npx vitest run test/e2e.inventory-box test/e2e.inventory-testmarket
```

Helper: `test/helpers/inventory-box.ts`. Dealer page fixtures are in `test/fixtures/dealer-sites/` and
`test/fixtures/inventory/`.

## Invariants and safety rules

- Production fetches are always headed. No stealth, no user-agent override, no page scripts, no subresources.
- A site's own 403 or challenge is a result, not a failure. robots.txt is obeyed; a challenge, CAPTCHA or denial stops
  the run and is never solved or worked around (D24).
- Public addresses only, checked on every redirect hop; loopback only through the test-only symbol in
  `src/inventory-agent/for-tests.ts`.
- A refusal is never retried; only "no answer" is, a few times.
- A `website_json` page the site did serve, but without its car list, is read again after 15 s and then 45 s, at most
  twice in a run and never on the first page (#411). Still without it, the run ends PARTIAL as before. A PARTIAL or
  FAILED run holds new posts (`SOURCE_STALE`) until the next good one, except a car whose own page a run read within
  the freshness window (2 refresh intervals) and did not show sold or sale pending (#444, `isRecordFreshForCreate`).
  Not after a `MASS_DISAPPEARANCE_HOLD` or `MASS_REMOVAL_HOLD`. Take-downs still wait for a SUCCEEDED run.
- The agent cannot read the worker's identity or profiles; its key is never logged.
- The collecting device must belong to the same dealership; there is no fallback to fetching from the cloud.

## Related decisions

D24 (website first), D53 (the inventory production sprint; the label D53 is also used by reply review), D57 (in-transit
vehicles held until they arrive), D63 (dealer page price wins; not built yet), D50 (distributed inventory spec, PR #245,
not merged).

## Known gotchas

- The fetch broker and challenges live in memory: one cloud process only.
- On PGlite a statement never gives the event loop a turn, so a loop of statements with no network wait in it stops the
  whole cloud until it ends (#416: the pilot logged 5.2 s in every hourly read of Pilot Dealer's 440 vehicles; on the
  fixtures that block was storing and reconciling the records). The sync engine takes a turn with every heartbeat and
  every 25 rows of a large transaction (`loopTurn` in `sync/engine.ts`); a new loop of database work there needs the
  same. `test/cloud.inventory-sync-event-loop.test.ts` counts the turns of a 440-vehicle read.
- One vehicle per VIN (#468): `FOR UPDATE` locks only rows that exist and the only unique key is (dealership, VIN,
  stock number), so on PostgreSQL two syncs of different sources, or a sync and a staff create, could both see no
  vehicle and both insert one. Every path that may create a vehicle therefore takes `lockVin` first
  (`services/vehicles.ts`: `pg_advisory_xact_lock(7314468, hashtext(dealership_id ':' upper(vin)))`, held to the end of
  the transaction): the sync before its same-VIN read, `createVehicle` and `createSyncedVehicle` before their INSERT. A
  new path that inserts vehicles takes it too. Tests: `test/cloud.inventory-vin-lock.test.ts` (PGlite: where the lock
  is taken) and `test/cloud.pg-vin-lock.test.ts` (Postgres only: the races).
- After the worker's cloud URL changes, run `setup-inventory-agent.sh install` again, then start.
- "waiting-for-key-registration" is normal until the worker registers the agent's key.
- Dealer.com sites behind Akamai answer 403 to headless clients and 200 to a headed browser (measured 2026-12-01),
  which is why the agent runs headed on Xvfb. One site was stopped by a Cloudflare challenge on robots.txt
  (2026-12-03).
