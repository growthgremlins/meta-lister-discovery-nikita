# Inventory collection through the dealership box

Owner mandate, 2026-12-01 ("Immediate Inventory Production Sprint"): website inventory must work now, through the box
at the dealership, on the existing cloud pipeline. D50 (`docs/specs/DISTRIBUTED_INVENTORY.md`) stays the long-term
reference; this page describes what is built for the first dealerships and how to operate it.

## Shape

```
dealer website  <--  box: meta-lister-inventory.service (ordinary headed browser, own user, own key)
                          ^  one page request at a time, raw response back
cloud: safe fetcher (robots.txt, rate limits, host rules, challenge detection)
       -> extraction adapters -> normalization -> sync engine -> vehicles -> listing planner / dashboard
```

- **The box is a page fetcher.** For a source whose collector is `BOX`, every request the cloud's safe fetcher would
  make itself is handed to that dealership's box. Everything else (robots.txt rules, politeness, extraction, sync,
  preview, the planner) is the existing cloud code, unchanged in behaviour. A site fix is a config edit in the cloud;
  the box needs no release for it.
- **Why not a second VM (option A):** the G10 has 16 GB and the Marketplace VM holds 12 GB; a second VM would need
  memory taken from it, unmeasured. **Chosen: option B**, a separate systemd unit in the existing VM with its own
  system user, key, browser profile, memory and CPU limits and restart policy, shipped in the same worker release.
- **Why a browser:** the first dealership's site (Dealer.com behind Akamai) answers `403 Access Denied` to a plain
  HTTP client and to a headless browser, and `200` to an ordinary headed browser (measured 2026-12-01). The agent
  runs Playwright's ordinary headed Chromium under its own Xvfb display with no stealth settings. It navigates to the
  address, returns the raw main response, runs none of the page's scripts and loads no subresource.
- **Access rules (D24, unchanged):** robots.txt is read first and obeyed (through the same box). A challenge, CAPTCHA,
  login wall, denial or rate limit stops the run with its code; nothing is solved, retried around or disguised.

## Contract (source of truth: `src/shared/inventory-protocol.ts`)

| Piece | Rule |
|---|---|
| `inventory_sources.collector` | `'CLOUD'` (default) or `'BOX'`; `collector_device_id` names a device of the **same dealership** (service-checked). No automatic fallback to the cloud |
| `FetchSource.via` | `{ deviceId }` set by the sync engine and the preview from the source row; the safe fetcher sends each exchange of such a run through `BoxFetchBroker` instead of opening a socket |
| `BoxFetchBroker` (`src/cloud/services/box-fetch.ts`) | In memory. `request(deviceId, req): Promise<FetchResultBody>`; `take(deviceId, waitMs)`; `complete(deviceId, id, body)`. No agent poll for 90 s → `BOX_UNAVAILABLE`; no result within the request timeout → `BOX_TIMEOUT` |
| Agent identity | Own Ed25519 key in `/var/lib/meta-lister-inventory`; public half world-readable; the worker registers it on every start; the agent signs `inventory-agent:<device>:<nonce>`; tokens live in `device_agent_tokens` and are checked by `authenticateAgent` only |
| Agent fetch | One request at a time; the pause between navigations to one host is the cloud's job (the dealership site's host: the fetcher's normal interval, 2 s or the site's Crawl-delay when longer; the source's listed photo hosts: the source rule `photoHostIntervalMs`, default 500 ms); the agent enforces `allowed_hosts`, public addresses only, `max_bytes`, the timeout, and a free-memory floor before starting the browser |
| Worker process scan | Skips a browser whose uids are the inventory user's **and** whose cgroup is `meta-lister-inventory.service`; everything else unchanged |

## Dealer.com sites (first config)

Listing pages embed the inventory as data: `DDC.WS.state['ws-inv-data']['inventory-data-bus…'] = {…}` with
`WIS.pageInfo.totalCount` and `WIS.inventory[]` (24 per page, `?start=<offset>`). One page gives VIN, stock number,
year, make, model, trim, prices, mileage, colours, the description, every photo address and the vehicle page link, so
a full read of 633 vehicles is 27 requests. The config is `docs/ops/inventory-configs/dealer-com.json` (kind
`website_json` with `embedded`).

## Evidence

`00_COMMAND_CENTER/evidence/2026-12-01-inventory-m1/`: the first real read (dev PC, home connection, not yet a box).
