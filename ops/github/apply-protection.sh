#!/usr/bin/env bash
# Applies the main-branch ruleset (ops/github/ruleset-main.json) and turns on delete_branch_on_merge.
# PREPARED, NOT APPLIED: the owner runs it personally (the guard refuses it for agents):
#   ! bash ops/github/apply-protection.sh --dry-run          print what would be sent; change nothing
#   ! bash ops/github/apply-protection.sh                    apply (creates the ruleset, or updates the one named "main")
#   ! bash ops/github/apply-protection.sh --founders-team    bypass = the org team "founders" instead of all admins
# Notes for the owner:
# - The org admins are founder-a-gh, founder-b-gh and dreidas-ops. With the default bypass actors (OrganizationAdmin
#   and the repository admin role, bypass_mode "always") dreidas-ops can bypass too. The alternative, --founders-team,
#   gives bypass only to the members of a "founders" team: create it first with Founder A and Founder B and give it admin on the
#   repo (GitHub: Organization > Teams > New team), then rerun with --founders-team.
# - bypass_mode "always" lets a founder push or merge past the rules. "pull_request" (edit the JSON) would allow bypass
#   only when merging a pull request, never on a direct push: stricter against accidents, same freedom to merge.
# - The required status checks typecheck, unit, postgres, e2e and repo-checks are PLACEHOLDERS: they must match the CI
#   workstream's final job names. This script warns about every name it cannot find in .github/workflows/*.yml.
# - Code-owner review is required on CODEOWNERS paths with 0 approvals otherwise. A PR's author cannot approve their own
#   PR: the other founder approves, or the author merges with admin bypass.
# - Agents run every gh call with a founder's credentials, so server-side bypass does not stop an agent; the guard and
#   the pre-push hook do. This ruleset protects against accidents from any other path.
set -euo pipefail

REPO="${REPO:-DREIDAS/meta-lister-platform}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
RULESET="$HERE/ruleset-main.json"
DRY=0
TEAM=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --founders-team) TEAM=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done
command -v gh >/dev/null || { echo "gh (GitHub CLI) is not installed" >&2; exit 1; }
command -v node >/dev/null || { echo "node is not installed" >&2; exit 1; }

BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT
if [ "$TEAM" = 1 ]; then
  TEAM_ID="$(gh api "orgs/${REPO%%/*}/teams/founders" --jq .id)"
  node -e 'const fs = require("fs"); const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
r.bypass_actors = [{ actor_id: Number(process.argv[2]), actor_type: "Team", bypass_mode: "always" }];
process.stdout.write(JSON.stringify(r, null, 2));' "$RULESET" "$TEAM_ID" > "$BODY"
else
  cp "$RULESET" "$BODY"
fi

# Required checks that no workflow defines: warn, do not stop (the CI workstream names the jobs).
while IFS= read -r ctx; do
  [ -n "$ctx" ] || continue
  # GitHub reports an Actions check under the job's name: line (four spaces), not its job id, once the job has a name
  # (owner 2026-12-05: the single required check is "CI result", job `result` in ci.yml)
  if ! grep -qsF "    name: ${ctx}" "$ROOT"/.github/workflows/*.yml; then
    echo "WARNING: required check '$ctx' is not a job in .github/workflows/*.yml; merges will wait for it (admins can bypass)." >&2
  fi
done < <(node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
for (const x of r.rules) for (const c of (x.parameters?.required_status_checks ?? [])) console.log(c.context);' "$BODY")

EXISTING="$(gh api "repos/$REPO/rulesets" --jq '.[] | select(.name == "main") | .id' 2>/dev/null || true)"
if [ "$DRY" = 1 ]; then
  echo "Dry run for $REPO. Would ${EXISTING:+update ruleset $EXISTING}${EXISTING:-create the ruleset} with:"
  cat "$BODY"
  echo
  echo "Would set delete_branch_on_merge=true."
  exit 0
fi

if [ -n "$EXISTING" ]; then
  gh api -X PUT "repos/$REPO/rulesets/$EXISTING" --input "$BODY" --jq '"updated ruleset \(.id) (\(.name)): \(.enforcement)"'
else
  gh api -X POST "repos/$REPO/rulesets" --input "$BODY" --jq '"created ruleset \(.id) (\(.name)): \(.enforcement)"'
fi
gh api -X PATCH "repos/$REPO" -F delete_branch_on_merge=true --jq '"delete_branch_on_merge: \(.delete_branch_on_merge)"'
echo "Check: gh api repos/$REPO/rulesets ; gh api repos/$REPO --jq .delete_branch_on_merge"
