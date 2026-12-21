# Cross-repo and external dependencies

What this repo depends on outside itself. npm packages are in `package.json`; what is deployed where is in
`docs/ops/DEPLOYMENT.md`. Values that are secrets (keys, tokens, passwords) never appear here.

## Other DREIDAS repositories

| Repo | Relation |
|---|---|
| `DREIDAS/dreidas-market-lister` | **Build dependency.** The Chrome extension. Two builds are pinned and vendored byte-exact (below) |
| `DREIDAS/dreidas-app` | **Runtime, indirect.** app.dreidas.example and the Supabase project the shipped extension calls for access keys and its registry (`docs/ops/PILOT_DEALER_PILOT.md`, section 2). This repo has no code for it |
| Others (`dreidas-site`, `dreidas-partners`, `dreidas-studio`, `dreidas-discovery`, `dreidas-service-connect`) | None |

## Pinned extension builds

Pins live in `ops/release/release-blocks.ts`. Both builds have the extension id `hjioofifbjbeieneiaebbfglmjfahlio`
(the Store build gets the bridge's public key added so the id matches).

| Pin | Source commit | Version | Source branch | Tag | Vendored copy |
|---|---|---|---|---|---|
| `BRIDGE_PIN` (D34) | `0c37f10c26d035b0133021011bfcd05f2b7538cc` | 1.4.3 ("1.4.3 bridge") | Reachable **only** from `cycle3/pilot-build` | `bridge-v1.4.3-0c37f10` | `test/fixtures/extensions/market-lister-bridge-1.4.3/` |
| `STORE_UI_PIN` (D35, the live path) | `0d14a5c1dbcaf212c30db0a244e5192e839cb1db` | 1.3.0 | `master` | `store-ui-v1.3.0-0d14a5c` | `test/fixtures/extensions/market-lister-store-1.3.0/` |

- Each pin also records `tree_sha256`, `manifest_sha256` and a file count; the worker refuses a build whose tree hash,
  id or version differs (`src/worker/extension/`).
- Both tags exist in the extension repo and point at the pinned commits (checked 2026-12-05), so deleting
  `cycle3/pilot-build` there no longer orphans the bridge source. The vendored copy here is a second copy.
- The vendored folders are `-text` in `.gitattributes` so line endings never change the hash.
- How to move a pin: `docs/subsystems/extension.md`.
- The synthetic test extensions `cycle2-synthetic` and `cycle3-bridge` in `test/fixtures/extensions/` are ours and
  depend on nothing outside.

## Supabase host permission

Both real manifests grant `https://example-project-ref.supabase.co/*` (also listed in `BRIDGE_HOST_PERMISSIONS` and
`STORE_UI_HOST_PERMISSIONS` in `ops/release/release-blocks.ts`). That is the dreidas-app project: the extension checks
its access key and the colleague registry there. The vendored bundles contain that project's public anon key: never
print or log it. The box's activation page is set by `META_LISTER_EXTENSION_ACTIVATION_URL`.

## External services the code calls

| Service | Who calls it | Where | Credentials |
|---|---|---|---|
| Facebook (`www.facebook.com`) | The worker, through each salesperson's own browser | `src/worker/adapters/` | The salesperson's session, inside the box profile only |
| Dealer websites | The inventory agent (and the cloud's fetcher when enabled) | `src/inventory-agent/`, `src/cloud/inventory/fetch/` | None |
| GoHighLevel (`services.leadconnectorhq.com`) | The cloud | `src/cloud/ghl/client.ts` | Private integration tokens, stored encrypted with the key file `META_LISTER_GHL_KEY_FILE` |
| OpenAI (`api.openai.com`) | The cloud: assistant replies, operator fallback (D60), photo check (D67) | `src/cloud/assistant/runtime/adapters.ts`, `src/cloud/services/operator-assist.ts`, `src/cloud/services/photo-duplicates.ts` | Key files in `META_LISTER_MODEL_CREDENTIAL_DIR` |
| Anthropic (`api.anthropic.com`) | The cloud's assistant adapter; `ai-training/` (SDK) | `src/cloud/assistant/runtime/adapters.ts`, `ai-training/app/lib/` | Key files; the training home's Keychain or file |
| Supabase (dreidas-app) | The extension inside the box browser | the vendored builds | The salesperson's access key, typed on the box |
| Tailscale | Boxes and cloudhost (tailnet, D39); Funnel for the public dashboard (D45) | `ops/net/` | Auth keys from files, never printed |
| Netlify | Site `example-netlify-site` forwards `/admin` to the Funnel address; deployed by hand from the owner's PC | `ops/netlify-front/` | The owner's Netlify CLI login |
| Docker Hub and npm | The cloud image build on cloudhost (`node:22.17.1-bookworm-slim`, `npm ci`) | `ops/pilot-linux/deploy.sh`, `ops/pilot-linux/cloud-lib.sh` | None |
| nodejs.org and the Playwright CDN | `ops/vm/install-worker.sh` on the box VM | `ops/vm/install-worker.sh` | None |
| GitHub | Developers and CI only. No host or box pulls from GitHub | `.github/workflows/` | gh login |

## Hosts

| Host | What runs there | Reached how |
|---|---|---|
| cloudhost | The owner's always-on Linux machine (D20): Docker containers `meta-lister-cloud` and `meta-lister-testmarket`, backups every 6 hours on the same disk (D21), the helper scripts in the pilot folder | ssh from the owner's PC; tailnet (`docs/ops/PILOT_CLOUD.md`, "From the dev PC to cloudhost, the G10 and its VM") |
| Box 1 | G10 mini PC at Founder B's dealership (Pilot Toyota of Fairview): host plus one worker VM; the live pilot | Tailscale (`docs/ops/G10_OFFSITE.md`) |
| Box 2 | G10 at home: host plus one worker VM | Not checked here; see `docs/ops/DEPLOYMENT.md` |
| Owner's dev PC | Builds releases, deploys, holds the ssh key, the Netlify login and the secret files | — |

Exact live versions and who can deploy: `docs/ops/DEPLOYMENT.md`. Today only the owner's PC can deploy or roll back.
