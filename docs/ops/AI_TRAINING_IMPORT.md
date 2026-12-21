# Importing Trainer D's training export

**Status (2026-11-19): built and tested with SIMULATED evidence only (a synthetic export, PGlite, loopback HTTP). No
real export has been imported, and no real cloud has been contacted. Every result is testmarket only (O01/O02 closed).**

Task `ai-6-training-import`, owner decision D38: Trainer D owns the sales behaviour, the training examples and the
approval of the production sales instructions. The training workspace (`ai-training/`) stays separate from production
(D28). Its data reaches production only as one reviewed export file, imported by
`scripts/ai-import-training-export.mjs` into a **DRAFT** version of the assistant configuration
(`docs/specs/ASSISTANT_CONFIG.md`). The import never makes anything active.

Trainer D's training database is on his Mac. Nobody else reads it, and nothing here assumes access to it.

## 1. Trainer D exports

In the training folder on his Mac:

```
./training export --out dreidas-training-2026-11-19-a.json
```

Pick a new file name every time. The export never overwrites a file and refuses an existing name. The file holds
each category's permanent instructions (not drafts), its approved examples and rewrites, and the titles of its
reference documents (titles only). Its `status` line says `TRAINING ONLY`: it is not production policy until Trainer D
approves the imported draft (step 4).

## 2. The file travels securely

The file holds Trainer D's sales examples. It goes from Trainer D to the engineer who imports it:

- **not** through GitHub (never commit it, never attach it to an issue or a pull request);
- **not** through chat (Slack, WhatsApp, SMS, e-mail body, an AI chat);
- by hand on a USB stick, or through a private shared folder that only Trainer D and the engineer can open. Delete it
  from the shared folder after the import.

Trainer D also sends the file's sha256 by a different path (for example a phone call or a text message: a hash is not
secret). On his Mac: `shasum -a 256 dreidas-training-2026-11-19-a.json`. The engineer checks that it matches what
step 3 prints, so the file is known to be the one Trainer D exported.

Keep the file outside the repository folder. Only synthetic exports are in the repository
(`test/fixtures/ai-import/`).

## 3. The engineer imports it into a DRAFT

Check the file first. This step needs no cloud and no token:

```
node scripts/ai-import-training-export.mjs --file <path>/dreidas-training-2026-11-19-a.json --check
```

Then create the draft. Give `--global` for the Dreidas configuration (a platform admin's token) or `--dealership <id>`
for one dealership's override (that tenant's admin):

```
export META_LISTER_CLOUD_URL=<cloud address>
export META_LISTER_ADMIN_TOKEN=<token from: node ops/tools/meta-lister-admin.mjs login --email <you>>
node scripts/ai-import-training-export.mjs --file <path>/dreidas-training-2026-11-19-a.json --global
```

Until the follow-up registers the assistant configuration routes in the cloud's admin API, a real cloud answers 404
here (see `docs/specs/ASSISTANT_CONFIG.md`).

What the script checks. It refuses the whole file, and creates nothing, when:

- the file is larger than 2 MB, is not UTF-8 JSON, or has a field the export does not have (anywhere in the file) or
  lacks one;
- `format` is not `dreidas-ai-training-export`, `version` is not `1`, the `status` line is changed, or `exportedAt` is
  not a time;
- a category id is not the training tool's id, or repeats; a text is empty where it must not be;
- a text is too long for production: instructions over 20,000 characters (also all of them together with the active
  instructions), a buyer message or a reply over 2,000 characters (the training tool allows 4,000 for a reply:
  shorten it in the training tool and export again), more than 200 examples in a category, more than 20 example
  sets in all;
- the same file (the same bytes, whatever its name) was already imported into this scope. Then it answers exit 3 and
  names the earlier version.

What the draft holds:

| From the export | In the draft |
|---|---|
| Each category's permanent instructions (non-empty ones) | One block at the end of the instructions, between `=== Training instructions by category ...` and `=== End of training instructions ===`, one `## <category name>` section each, with its goal. The next import replaces this block; the rest of the instructions stays. |
| Each category's approved examples and rewrites | One example set `training-<category id>` per category with examples (ids `ex-1`, `ex-2`, ...). The buyer message is the conversation; the approved or rewritten reply is the reply. The intent follows the category (Vehicle Availability is `vehicle_availability`, Price Objections `price_objection`, and so on); Free conversation and Trainer D's own categories are `general`. The next import replaces every `training-` set. |
| Example notes, reference document titles | Not imported. Documents stay in the training workspace. |
| Nothing | Settings (provider, model, limits) and replays: copied unchanged from the ACTIVE version. |

The draft has `source = TRAINING_IMPORT` and
`source_ref = training-export sha256=<file sha256> exported=<exportedAt>`, and it is based on the ACTIVE version. A
global import needs an ACTIVE global version (its settings). A dealership with no override yet gets an override that
holds only the training content.

The script prints the counts, the file's sha256, the draft's id and the review diff against the ACTIVE version:
the instruction lines removed (`-`) and added (`+`), the settings that changed and the example sets added, removed or
changed. `--json` prints the same as JSON.

If the cloud's answer to the create step is lost (a timeout), the draft may or may not exist. Run the same command
again: it first looks for the file's sha256 among the versions and never creates a second draft.

## 4. Trainer D reviews and approves

1. The engineer sends Trainer D the review diff (it holds Trainer D's own text, so the same rules as step 2 apply), or
   they read it together. Trainer D checks that the instructions and examples are what he means production to use.
2. If something is wrong, Trainer D fixes it in the training tool and exports a new file. The wrong draft is simply
   never activated.
3. Trainer D approves in writing (a reply or a message that names the draft id and the file's sha256). The engineer
   keeps that approval with the review note.
4. Only then does the engineer activate the draft. That is the ai-4 command, never this script:

```
node ops/tools/meta-lister-admin.mjs assistant-config activate --id <draft version_id> \
  --note "Trainer D approved the training export <sha256> on <date>: <where the approval is>" --approver Trainer D
```

The cloud refuses to activate a training import without `--approver` (409 `APPROVAL_REQUIRED`), and the database
refuses it whatever the code path. A rollback (`assistant-config rollback ... --current <id>`) goes back to the version
that was active before.

## Not built or not run

- No real export has been imported, and no real cloud has been used (NOT RUN; needs session 98, which owns the
  deployed cloud, and Trainer D's file).
- The reply path does not read the assistant configuration yet (see `docs/specs/ASSISTANT_CONFIG.md`), so an
  activated import does not change replies yet.
- The duplicate check reads the versions before it creates the draft. Two imports of the same file started at the
  same moment could both pass it. Run one import at a time.
