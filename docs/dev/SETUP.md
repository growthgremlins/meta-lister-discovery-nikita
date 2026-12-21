# Setup from a fresh clone

Everything a developer machine needs to build and test this repo. Deploying is separate (`docs/ops/DEPLOYMENT.md`) and
needs the owner's approval.

## 1. Tools

| Tool | Version | Why |
|---|---|---|
| Node.js | `>=22.13 <23` (`package.json` `engines`; CI uses 22.17.1). There is no `.nvmrc` | Everything |
| git | any recent | Worktrees under `.worktrees/` |
| GitHub CLI `gh` | any recent | Issues, PRs, CI logs, `scripts/dev/task.mjs` |
| Docker or a local Postgres 13+ | optional | Only for `npm run test:pg` |

## 2. Clone, install, check

```bash
git clone https://github.com/DREIDAS/meta-lister-platform.git
cd meta-lister-platform
npm ci
npm run typecheck
npm run test:unit
node scripts/dev/task.mjs doctor
```

`npm ci` also installs Playwright, but not its browser. The end-to-end tests need Chromium:
`npx playwright install chromium` (on Linux: `npx playwright install --with-deps chromium`, as CI does).

`ai-training/` is a separate package with its own lock file: `cd ai-training && npm ci && npm test`. Its type-check
borrows the root's TypeScript, so run the root `npm ci` first.

## 3. Operating system notes

- **Windows** (the owner's dev PC). Use Git Bash for the shell scripts in `ops/` and `scripts/`. Linux-only tests
  (Xvfb, systemd units, the box's display and lock pieces) skip themselves or need CI. File names are case-sensitive on
  Linux: an import whose letter case differs from the file passes here and fails in CI.
- **Linux** (CI, the box VM, cloudhost). Closest to production. Some e2e tests also run privileged or systemd checks
  when `DREIDAS_REQUIRE_PRIVILEGED_TESTS=1` and `DREIDAS_REQUIRE_SYSTEMD_TESTS=1` are set, as in CI.
- **macOS** works for the unit tests and `ai-training/`. The box-only pieces (Xvfb, KVM, systemd) do not run there.

The full suite (`npm run test:ci`) needs about 1.5 GB of free memory and runs test files one at a time
(`vitest.config.ts`); expect tens of minutes.

## 4. Postgres for `test:pg`

`npm run test:pg` runs the cloud test files (`test/cloud.*`) on a real Postgres. It needs `TEST_DATABASE_URL`: the admin
URL of a throwaway Postgres on the same machine. Each test file creates its own database and drops it again; a server
on another host is refused. Details and the PGlite-versus-Postgres differences: `docs/ops/CI.md`.

```bash
docker run -d --name mlp-test-pg -e POSTGRES_PASSWORD=<choose-one> -p 127.0.0.1:5432:5432 postgres:18
export TEST_DATABASE_URL=postgres://postgres:<choose-one>@localhost:5432/postgres
npm run test:pg
```

CI pins the same major version PGlite bundles (Postgres 18.6). Never point `TEST_DATABASE_URL` at a real database.

## 5. GitHub

```bash
gh auth login          # HTTPS, with the repo scope
gh auth status
```

Work items are GitHub issues, and every change goes through a draft PR (`CONTRIBUTING.md`).

## 6. Git hooks

The repo ships a `pre-push` hook (`.claude/git-hooks/pre-push`). It refuses a push that updates or deletes `main`, or
deletes or rewrites `dev/m0-lean-slice`. Install it once per clone; it then covers every worktree:

```bash
node .claude/hooks/install-git-hooks.mjs           # install
node .claude/hooks/install-git-hooks.mjs --check   # 0 if installed and current
```

`package.json` has no `prepare` script, so a clone does not install it by itself. Claude Code's SessionStart hook
reminds you when it is missing.

## 7. Environment variables

The tests set what they need. Running the cloud, the worker or testmarket by hand reads environment variables:
`.env.example` lists the names, and `docs/ops/CLOUD_SETTINGS.md` explains every optional cloud setting. Secrets are
read from files (`*_FILE`, `*_DIR` settings), never from the repo.
