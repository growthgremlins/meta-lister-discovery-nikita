# Subsystem: testmarket

`src/testmarket/`. Label: `subsystem:testmarket`.

## Purpose

A small marketplace we own (sign-in, listings with photos, inbox, threads, a security-check page). The worker and the
whole stack are tested end to end against it. In its own words (`src/testmarket/store.ts`): passing tests here prove
our engineering, not Marketplace viability. Since D47 (2026-11-22) the pilot runs on live Facebook and testmarket is a
test tool.

The fake-Facebook pages used to test the Facebook adapters are a different thing: `test/fixtures/facebook-fake/`.

## Entry points and key files

| Path | Role |
|---|---|
| `src/testmarket/main.ts` | Standalone start (`npm run testmarket`, or `npm run start:testmarket` on `dist/`) |
| `src/testmarket/server.ts` | Routes `/login`, `/logout`, `/listings/...`, `/inbox`, `/photos/:id`; control routes under `/__control/` (users, buyer messages, challenges, session revocation, state) need the `x-control-token` header |
| `src/testmarket/store.ts` | In-memory users, sessions, listings and threads |
| `src/testmarket/pages.ts` | HTML. Its `data-testid` and `data-*` attributes are the contract with `src/worker/adapters/testmarket.ts` |

## Running it

```bash
TESTMARKET_CONTROL_TOKEN=<16+ characters> TESTMARKET_USERS=seller1:<password> npm run testmarket   # 127.0.0.1:4100
```

## Tests

```bash
npx vitest run test/testmarket
npx vitest run test/e2e.slice test/worker.adapter
```

About a hundred other test files use it (for example `test/e2e.inventory-testmarket.test.ts`,
`test/e2e.ghl-testmarket.test.ts`, `test/worker.extension-testmarket-adapter.test.ts`).

## Invariants and safety rules

- Owned test data only. It refuses to start without a control token of at least 16 characters, and binds to
  127.0.0.1 by default.
- The control token is compared in constant time.
- A listing owned by someone else answers 403 NOT_YOUR_LISTING.

## Related decisions

D25 (the TestMarket end-to-end proof), D47 (live Facebook is now the target; testmarket stays as the test harness).

## Known gotchas

- State is in memory and lost on restart.
- Changing `pages.ts` breaks the worker's testmarket adapter: change both together.
- A user flagged as challenged gets the security-check page on every signed-in route (used to test the "stop, never
  work around it" path).
- A testmarket container still runs on cloudhost next to the cloud (`docs/ops/PILOT_CLOUD.md`).
