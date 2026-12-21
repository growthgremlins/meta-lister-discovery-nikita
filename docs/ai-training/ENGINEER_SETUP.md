# AI Training MVP: engineer guide

What was built, how the dashboard and the Coach share state, the one-time setup for Trainer D's Mac, the security model,
and the known limits. Trainer D's own guide is `ai-training/START_HERE.md`. Acceptance evidence:
`docs/ai-training/ACCEPTANCE.md`.

## What it is
A training and testing environment for the future sales AI. It is a separate package in `ai-training/`, with no
imports from `src/` and no changes to the cloud, worker, browser runtime, testmarket, migrations or deployment
files (`test/isolation.test.mjs` checks the imports). The one thing it adds outside the folder is three steps in
`.github/workflows/ci.yml`, which run this package's own tests. Nothing in it sends a message anywhere except the
model call.

```
 Browser (Trainer D)                    Claude desktop app, Code tab, opened on ai-training/
      |  http://127.0.0.1:4477         |  CLAUDE.md = Training Coach; .claude/settings.json = scoped permissions
      v                                v
 app/server.mjs (local dashboard)    ./training  (app/cli.mjs: the Coach's only write path)
      \                               /
       +--> app/lib/store.mjs  <-----+      one SQLite file: <training home>/training.db (WAL, busy timeout)
       +--> app/lib/guidance.mjs            instructions + selected feedback + documents -> model input
       +--> app/lib/provider.mjs            anthropic | openai (API key) | claude-cli (signed-in Claude Code) | none
```

### Shared state and how changes flow
Both the dashboard server and `./training` open the same SQLite file and write through the same `TrainingStore`
methods (same validation, transactions and change log). Nothing is cached between requests, so:

| Change made in | Seen by the other | How |
|---|---|---|
| Dashboard (grade, rewrite, edit instructions, create category, upload document) | Coach | its next `./training` command reads the file |
| Coach (`set-draft`, `keep-draft`, `set-instructions`, `create-category`, `add-document`, ...) | Dashboard | the page polls `/api/changes` every 4 s, reloads, and shows "Training Coach: ..." |
| Either | A test reply | each reply is built from the store at the moment it is generated |

Tested in `test/cli.test.mjs` (dashboard feedback visible to the Coach; Coach draft visible in, and used by, the
dashboard) and live in the acceptance run.

**Location of the training home** (`DREIDAS_TRAINING_HOME` overrides it):
macOS `~/Library/Application Support/DreidasAITraining/`, Windows `%APPDATA%\DreidasAITraining\`, Linux
`$XDG_DATA_HOME/dreidas-ai-training/`. It holds `training.db`, `config.json` (dashboard key, port, provider choice),
`secrets/` (API key file on non-Mac systems only), `logs/dashboard.log` and `runtime/node` (Mac setup).

**No cross-device sync.** Each computer has its own training home. GitHub does not carry training data; two clones
of the repository do **not** share training. To move or review training, use `./training export --out <file>`
(permanent instructions and approved/rewritten examples only; no drafts, no document text). A hosted shared backend
is a later step if Trainer D needs more than one computer.

### The improvement mechanism (no retraining)
`app/lib/guidance.mjs` builds the system prompt for each reply: fixed simulator rules (only vehicle-sheet facts; no
invented discounts, financing, trade-in values or bookings), the synthetic vehicle sheet, the category's instructions
(the draft when testing a draft), up to 6 of Trainer D's rewrites, 4 approved replies and 4 disliked-with-a-reason
replies (chosen by word overlap with the buyer message plus a recency bonus; the newest item is always included),
**drawn from every category, not just the one being tested** (owner decision D29): same-category examples get a small
score bonus so they win ties, and a borrowed example is labelled with the category it came from. Written instructions
and reference documents stay with their own category. The reserved `free-conversation` category has no lane of its
own: it carries its own instructions plus every other category's, so a whole conversation is governed by the rules
Trainer D wrote for each topic as that topic comes up,
and up to 8,000 characters of reference documents wrapped as background material whose own instructions are
ignored. A thumbs-down without a reason is stored but never used. Each saved reply records exactly what it was given
(`guidance` on the reply; shown as "Guided by ..." in the dashboard). Drafts let the Coach try a change without
touching the permanent instructions; every version is kept (`./training history`).

### Pattern recognition
A rewrite only helps when retrieval happens to pull it in; a written rule applies every time. So
`app/lib/patterns.mjs` reads Trainer D's corrections back to him: the dashboard sends them to the configured model and
asks which habits repeat, and shows each as a one-line summary plus wording he could adopt. He never has to ask —
a banner appears when there is something standing, and the dashboard offers another look once he has saved
`PATTERN_NUDGE` (3) more corrections.

Nothing is applied by itself. "Add as a draft" appends the suggested rule to that category's instructions **as a
draft**, so the existing "nothing permanent without Trainer D's yes" rule still holds; "Not a pattern" dismisses the
suggestion and leaves the corrections untouched. The model's answer is untrusted text: `parsePatterns` keeps only
patterns citing feedback ids Trainer D really saved, maps an unknown category to "every conversation" rather than
guessing, caps the count and clips the text. A pattern needs at least two corrections behind it, and with fewer than
two corrections stored the model is never asked, so it cannot invent one to have something to say. Suggestions live
in the `patterns` table (`CREATE TABLE IF NOT EXISTS`, so existing training homes pick it up on the next open) and
the Coach can read them with `./training patterns`.

> Add `"Bash(./training patterns:*)"` to the `allow` list in `ai-training/.claude/settings.json` so the Coach can
> read them without prompting Trainer D. It is a read-only command.

### For the future production AI
`./training export` emits `{format: "dreidas-ai-training-export", version: 1, status: "TRAINING ONLY ...",
categories: [{id, name, goal, instructions, instructionsVersion, examples: [{buyer, reply, kind, note}],
referenceDocuments}]}`. Nothing here is production policy until the owner approves it; the deterministic inbox reply
system is untouched.

## One-time setup for Trainer D's Mac
Owner or engineer, before the session:
1. Add Trainer D's GitHub account to `DREIDAS/meta-lister-platform` with **Read** access (all he needs; he does not push).
2. Decide the model connection:
   - **A Dreidas Claude API key.** Create it in a dedicated Claude Console workspace with a monthly
     spend limit, so it can be revoked without touching anything else. Default model `claude-opus-5-5`, effort
     `low`, server-side refusal fallback on. Stored in the Mac's Keychain (service `dreidas-ai-training`,
     account `anthropic-api-key`); never printed, never in Git.
   - **A Dreidas OpenAI API key.** Same storage, under account `openai-api-key`, so the two keys live side by side
     and switching back does not need a re-paste. Default model `gpt-6.1-terra`, `reasoning_effort` `low`,
     `max_completion_tokens` 4096. The adapter calls `POST /v1/chat/completions` with plain `fetch`, so this
     provider adds **no new dependency** (`OPENAI_BASE_URL` redirects it in tests). `max_tokens` is deprecated and
     rejected by reasoning models, and the cap counts reasoning tokens too, which is what stops a runaway reply.
   - **Alternative: Trainer D's own Claude plan** through the Claude Code CLI (`claude-cli` provider). Install the CLI
     with Anthropic's installer, run `claude` once and sign in as Trainer D. This is the path used in the acceptance run
     on the Windows engineering PC. Replies then count against Trainer D's plan limits.

With Trainer D, on his Mac:
1. GitHub Desktop: clone the repository, switch to branch `main`.
2. Double-click `ai-training/Setup AI Training.command`. It installs Node.js 22.17.1 into the training home (official
   nodejs.org build, SHA-256 checked against `SHASUMS256.txt`, no admin rights), runs `npm ci --omit=dev --ignore-scripts` (one
   dependency: `@anthropic-ai/sdk` 1.3.0, pinned in `ai-training/package-lock.json`), writes
   `ai-training/.claude/settings.local.json` (git-ignored) so this clone's root `CLAUDE.md` is excluded from Coach
   sessions, seeds the 7 starter categories, asks for the model connection (option 1 reads the key with hidden input
   and pipes it to `./training provider set anthropic`), offers a Desktop shortcut and opens the dashboard.
3. Claude desktop app: sign in as Trainer D, open the Code tab on the `ai-training` folder, and check the Coach answers
   as the Training Coach (ask "what can you help me with?").
4. Run one test in the dashboard together.

Run these engineer commands in Terminal, not through Claude (they are refused when `CLAUDECODE` is set). Manual
equivalents: `./training provider set anthropic|openai` (key on stdin), `./training provider set claude-cli [--bin
<path>]`, `./training provider status`, `./training dashboard [--stop]`. Each key is checked against its own shape
before anything is stored, so an `sk-ant-...` key pasted into the OpenAI provider (or the reverse) is refused rather
than saved and later rejected by the API. On Windows use `ai-training\training.cmd`;
on Linux `./training` (no setup script; install Node 22.13+ and run `npm ci --omit=dev` in `ai-training/`).

## Security model
- **Dashboard:** listens on `127.0.0.1` only. Every API call needs the dashboard key, a random 48-hex-character value
  in `config.json`. The launcher opens `/?key=...` once, the server sets it as an `HttpOnly; SameSite=Strict` cookie
  and redirects to `/`. The server refuses other `Host` headers (DNS rebinding), cross-site `Origin`s and non-JSON
  writes, and sends a strict CSP (`script-src 'self'`, no frames). The page renders all text with `textContent`.
- **Model credential:** the operator's key lives in the macOS Keychain (or a `0600` file on other systems); no
  command prints it; Trainer D never sees it. Saving it passes the key to `/usr/bin/security` as an argument, so it is
  visible in the local process list for that moment (single-user Mac; accepted for the MVP). The `claude-cli` provider starts the CLI with a minimal environment (no
  session tokens, no API keys), no tools, no MCP servers, no setting files and an empty working folder.
- **The Coach's permissions** (`ai-training/.claude/settings.json`): an explicit allow-list of the reading commands
  plus `try`, `set-draft`, `discard-draft`, `create-category`, `add-document` and `dashboard`, and reading the
  `ai-training` folder. Every other `./training` command, including all permanent changes (`keep-draft`,
  `set-instructions`, `add-example`, `retire-feedback`, `restore-feedback`, `remove-document`, `restore-document`,
  `use-document`, `update-category`, `export`, also listed as `ask` rules), shows Trainer D an approval prompt; a quoted
  or oddly spaced command word matches no allow rule, so it is asked too (seen: headless runs, which cannot approve,
  refused `keep-draft` twice while `show` ran without a prompt). Denied: file edits and
  writes, web access, `./training provider`, `./training dashboard --print-url`, `git push`, `git commit`,
  `git reset`, `security`, `sqlite3`, `curl`, `ssh`, `scp`, and reading `~/.ssh`, `~/.aws`, `.env*`, `*.key`,
  `secrets/` and `training.db`. Any other command needs Trainer D's approval, and his guide tells him to deny it.
  These rules match command prefixes, so they are defence in depth. `./training` itself refuses flags before the
  command name (so a prefix rule always sees the command), refuses `provider` and `--print-url` when run inside a
  Claude session (`CLAUDECODE` set; engineers run those in Terminal), accepts only a `claude` binary for
  `provider set claude-cli --bin`, and never overwrites a file on `export --out` (`.json` only). Nothing the Coach
  can run deletes history: instructions are versioned, feedback is retired and restored, documents are removed and
  restored. Trainer D's Mac holds no production secrets, device credentials or Facebook sessions.
- **Uploaded documents:** `.txt`, `.md`, `.docx` (read as ZIP + XML) and text-based `.pdf` only, 10 MB maximum,
  decompression capped at 40 MB (ZIP bombs refused). Only the extracted text is stored, in the training home, never in
  the repository. In prompts it is wrapped as reference material that cannot close its own wrapper. The
  `ai-training/documents/` drop folder is git-ignored apart from its README.

## Tests
```
cd ai-training
npm test            # node:test, 59 tests, no network, no model
npm run typecheck   # tsc checkJs over app/ and test/ (uses the repo's TypeScript)
```
The tests use a provider stand-in that only exists in `test/helpers.mjs`. The Anthropic and OpenAI adapters are each
checked against a local fake API (request shape, `fallbacks`/`reasoning_effort`, error mapping), and
`test/scripts.test.mjs` checks the shell scripts Trainer D double-clicks (LF endings, `bash -n`, no `| grep -q` under
pipefail, and that the setup menu offers every provider the CLI supports). The live model run is `acceptance/dashboard-flow.mjs`
(Playwright from the repo's dev dependencies) plus `acceptance/coach-turn.mjs` (headless Claude Code in the
workspace); see ACCEPTANCE.md. These training tests run in CI: the "AI Training checks" job installs the root
dependencies, then this package's one dependency (`npm ci --omit=dev --ignore-scripts`), type-checks it and runs
`npm test`, so every pull request is checked on Linux too (`docs/ops/CI.md`). The type-check uses the repository's
TypeScript, which is why that job runs the root `npm ci` first.

## Known limits
- **macOS verified on 2026-11-12** (Apple Silicon, macOS 26.3.1, Node 26.7.0): the setup script (first run and a
  repeat run), Keychain storage, `open`, both `.command` launchers including the Desktop symlink, the dashboard, and a
  live `gpt-6.1-terra` run through the dashboard's own HTTP path
  (`docs/ai-training/evidence/2026-11-12-macos-openai/`). Still unverified on a Mac: the Claude desktop Code tab Coach
  flow (`acceptance/coach-turn.mjs` was not re-run there; only the `settings.local.json` it depends on was checked),
  and a Mac with no Node installed, where setup downloads Node 22.17.1 — this Mac already had Node, so that branch did
  not execute. Everything else ran on Windows 11 with Node 22.17.1.
- **A dashboard left running from an older checkout is stale.** It serves the code it started with. After a `git pull`
  that changes the training tools, run `./training dashboard --stop` and open it again, or Trainer D keeps using the old
  build. Reading a newer config no longer damages it (see `test/config.test.mjs`), but the running server is still old.
- Restart persistence is shown by stopping and restarting the dashboard and starting new Claude sessions; the data is
  a file with `synchronous=FULL`. A literal reboot was not tested.
- PDF reading handles ordinary text PDFs; scanned or unusually encoded PDFs are refused with a message pointing
  Trainer D to the Coach, which can read them itself and save the text.
- Claude desktop may offer to run sessions in a separate Git worktree. The training data is unaffected (it lives
  outside the repository) and `./training` installs its dependency in a fresh checkout by itself, but the Coach must
  still be opened on an `ai-training` folder, and a worktree lacks the git-ignored `settings.local.json` (the
  Coach's `CLAUDE.md` then overrides the engineering one in words only).
- One person per computer. Two browser windows work, but the dashboard has no user accounts.
