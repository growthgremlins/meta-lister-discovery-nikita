# D91: Claude builds, checks and installs worker releases; a founder only says yes

- **ID:** D91
- **Date:** 2026-12-07
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-07 about 00:55Z
- **Source:** Owner, in the session that shipped the 42290d8 worker release for PR #341; recorded in issue #355
  (filed by `founder-a-gh`, 2026-12-07)
- **Amends:** D86 ("the session guard still refuses release and deploy commands, so a founder runs them"), for
  worker releases only

## Decision

The owner's direction, in summary: Claude does all of this, and the owner does not want to handle releases. It was said about
the 42290d8 worker release: building it, checking it and installing it on the Pilot Dealer box.

(a) A Claude session builds a release (`npm run release`) and checks it (`ops/release/cli.ts verify-release`) itself,
in a clean release worktree: `.worktrees/release-<sha7>`, detached at a commit that is on `origin/main`, with no
uncommitted changes to tracked files. The session guard allows exactly that and still refuses a release built anywhere
else (#355).
(b) A Claude session copies the worker tarball to the box's VM and runs `install-worker.sh` there once a founder has
said yes to that install in the session. The founder does not type the commands.
(c) Still a founder's yes, each time: every deploy (D86), every cloud upgrade (`upgrade-cloud.sh`), every Netlify deploy,
and anything that applies a migration. The session guard keeps refusing `deploy.sh`, `seed.sh` and `netlify deploy`,
and refuses `upgrade-cloud.sh` too from #355 on (it was not refused before), so a founder runs those.

## Notes and precedence

Why: on 2026-12-07 the guard refused `npm run release` and `verify-release`, so the founder pasted both with `!`, and
Claude Code's own permission check refused the ssh to the VM. A worker release is reproducible from a commit on `main`
and `verify-release` checks it, so building it needs no founder; installing it still changes a dealership box, so the
founder's yes stays (D86).

The ssh refusal is a per-PC Claude Code permission, not something the repo can grant: `docs/ops/PILOT_RELEASE.md`
names the rule a founder adds on their own PC.
