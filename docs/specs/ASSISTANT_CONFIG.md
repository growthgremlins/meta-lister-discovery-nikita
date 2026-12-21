# Assistant configuration versions

**Status (2026-11-19): built and tested with SIMULATED evidence only (PGlite, loopback HTTP). No production reply
path reads this configuration yet, and no model is called. Every result is testmarket only (O01/O02 closed).**

Tasks `ai-4-assistant-config-versions` and `ai-4b-assistant-config-routes` (route registration, training lineage). Owner decision D38 (as given in the task brief; not yet in
`DECISIONS_AND_NONNEGOTIABLES.md`): Trainer D owns the sales behaviour, the training examples and the approval of the
production sales instructions; engineering builds and runs the cloud-side runtime.

Code: `src/cloud/assistant/config/`. Migration: `src/cloud/migrations/0024_assistant_config.ts`. Tests:
`test/cloud.ai-config.test.ts` (store and resolver), `test/cloud.ai-config-api.test.ts` (admin routes and CLI, served
by the real cloud server).

## What a version holds

| Part | Global version | Dealership override |
|---|---|---|
| `instructions` | the Dreidas sales instructions, required | extra text, added after a blank line |
| `settings` | `provider` (`none` or `http`), `model`, `maxDraftChars`, `timeoutMs` required; `temperature`, `maxExamplesInPrompt`, `credentialFile` optional | any of those keys; each replaces the global value |
| `exampleSets` | named sets of approved examples (conversation, intent, approved reply) | a set with the same name replaces the global set |
| `replays` | fixture conversations with expected properties (`mustMention`, `mustNotMention`, `maxChars`, `suggestsBooking`, `asksContactInfo`, `handOffToPerson`) | a replay with the same id replaces the global one |

Settings never hold a secret. `credentialFile` is only the name of a file kept next to the cloud (letters, digits,
`.`, `_`, `-`). A path is refused, and so is a value that looks like a key (`sk-`, `eyJ`, `AKIA`, ...). Unknown keys
are refused too, so no `apiKey` can be stored. The limits and the intent list copy the reply provider contract
(`docs/specs/REPLY_PROVIDER_CONTRACT.md`). A test checks that both still agree.

The content of a version never changes after it is created. Only its state, its times, `previous_active_id` and
`approved_by` (the approver named at its latest activation) change. `content_sha256` is the SHA-256 of its canonical
JSON. `based_on_version_id` must be a version of the same scope: a global version for a global draft, or an earlier
override of the same dealership for an override (`400 INVALID_INPUT` otherwise, also for a platform admin).

## States, activation and rollback

- A version starts as `DRAFT`. Activating it makes it `ACTIVE`, and the version that was active before becomes
  `RETIRED`. There is exactly one `ACTIVE` global version and at most one `ACTIVE` override per dealership. A partial
  unique index enforces this in the database.
- Activation and rollback both need a review note. Each one writes a row in `assistant_config_events` (who, the
  note, the approver) and an audit event.
- A version imported from a training export (`source = TRAINING_IMPORT`, with a `source_ref` naming the reviewed
  export) cannot be activated without the approver's name (Trainer D). The service refuses it with `409
  APPROVAL_REQUIRED`. The database also refuses it, whatever the code path:
  - on the version row: a training-imported version can leave `DRAFT` (to `ACTIVE` or `RETIRED`) only with a
    non-empty `approved_by` (`assistant_config_versions_training_approval`), so a direct
    `UPDATE ... SET state = 'ACTIVE'` fails;
  - on the event row: an `ACTIVATE` event must name its version and that version's real source (a CHECK plus a
    foreign key on both columns), and one of a training-imported version must name the approver.
  What the database cannot check is that the name is really Trainer D's: that stays the review note's job.
- **Training lineage.** A draft created as `MANUAL` is labelled `TRAINING_IMPORT` when it derives from a training
  export: its `based_on_version_id` is a `TRAINING_IMPORT` version (approved or not), or its `content_sha256` equals
  that of a `TRAINING_IMPORT` version of the same scope that has no approver yet. The draft inherits the training
  version's `source_ref` (unless the caller gave one), so every rule above applies to it: no activation without
  `approved_by`, in the service and in the database. The label passes down, so an edit of an edit of an import is
  still training-derived. The draft's audit row records `requested_source` and `training_lineage` (the version id and
  `BASED_ON` or `SAME_CONTENT`). Not relabelled: content equal to a training version that was already approved
  (Trainer D approved that content), a training version of another scope, and a training version imported only after
  the manual draft was created (only versions that exist at draft time are compared). Content typed in by hand
  without any import is not detectable, as before.
- Rollback returns to the version that was active before the current one, with exactly the same content. The caller
  names the version that is active now (`expected_active_version_id`, CLI `--current`). If another version is active,
  nothing moves (`409 ACTIVE_VERSION_CHANGED`): a repeated request, for example after a lost answer, never goes back
  a second step. The global configuration is never rolled back to nothing (`409 NOTHING_TO_ROLL_BACK`). If a
  dealership's first override is rolled back, the dealership is left on the global configuration alone. A retired
  version can be activated again. Activating a version that is already active is refused too (`409 ALREADY_ACTIVE`),
  so a repeated activation changes nothing either.

## Who may do what

- **Global configuration:** every staff member may read it. Only a Dreidas platform admin may change it (`403
  PLATFORM_ADMIN_ONLY`). Global rows have no tenant: they belong to Dreidas.
- **A dealership's override:** its tenant's staff may read it. Its tenant admins and platform admins may change it.
  An operator gets `403 ADMIN_ONLY`. Another tenant gets `404` on every read and write.
- **Audit rows** hold ids, the scope, version numbers, the source, content hashes, the note and the approver. They
  never hold the instructions, the examples or the settings values.

## The resolver

`resolveAssistantConfig(db, { tenantId, dealershipId })` returns the effective configuration: the active global
version with the dealership's active override laid over it, plus a hash of the merged content. It reads the
database on every call and keeps no cache. A new activation or rollback therefore changes the next resolve without
any change to a worker, a VM or the G10. If no global version is active, it answers `NOT_CONFIGURED`. For a
dealership outside the tenant, it answers `NOT_FOUND`.

The evidence for "changing the configuration changes future replies with no G10 change" is resolver-level only
(SIMULATED): the test `a new activation changes the next resolve with nothing else to do` shows the resolver follows
each activation. No reply path calls the resolver yet, so today's replies do not change with it. Wiring the reply
path to the resolver is a follow-up task. Because the configuration lives only in the cloud database, that wiring
will not need a G10 change either.

## Admin API and CLI

Routes under `/v1/admin/assistant-config`:

- `GET versions?dealership_id=`: list one scope's versions (global when the id is absent).
- `POST versions`: create a draft.
- `GET versions/:id`: show a version with its history.
- `GET versions/:id/diff?to=`: compare two versions.
- `POST versions/:id/activate`: activate a version.
- `POST rollback`: roll back one scope.
- `GET dealerships/:id/effective`: the effective configuration of a dealership.

The module exports `assistantConfigRoutes(router, cloud, helpers)`. `adminRoutes` (`src/cloud/api/admin-api.ts`)
registers it with the same `staffOnly` sign-in and body helpers as every other admin route, so a cloud started by
`startCloudServer` answers these routes and the CLI below. With no assistant config rows, nothing else in the cloud
changes: the routes only add paths under `/v1/admin/assistant-config`.

```
node ops/tools/meta-lister-admin.mjs assistant-config list (--global | --dealership <id>)
node ops/tools/meta-lister-admin.mjs assistant-config show --id <version_id>
node ops/tools/meta-lister-admin.mjs assistant-config show --dealership <id> --effective
node ops/tools/meta-lister-admin.mjs assistant-config create-draft (--global | --dealership <id>) --file content.json [--based-on <id>] [--from-training --source-ref <export>]
node ops/tools/meta-lister-admin.mjs assistant-config diff --id <version_id> --to <version_id>
node ops/tools/meta-lister-admin.mjs assistant-config activate --id <version_id> --note "<review note>" [--approver Trainer D]
node ops/tools/meta-lister-admin.mjs assistant-config rollback (--global | --dealership <id>) --current <version_id> --note "<review note>" [--approver Trainer D]
```

`--global` or `--dealership` is always required, so a rollback never hits the global configuration by accident.
`--current` names the version active now (see `list`); if another version is active, the rollback answers
`409 ACTIVE_VERSION_CHANGED` and changes nothing.

## Not built yet

- The reply path does not read the resolver yet.
- No replay runner checks the stored expectations against real drafts.
- There is no export or import tool between the training workspace and this store. That workspace stays separate,
  and no code in `src/` imports or names it (`ai-training/test/isolation.test.mjs`).
