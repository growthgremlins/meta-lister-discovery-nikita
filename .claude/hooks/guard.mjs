#!/usr/bin/env node
// PreToolUse guard for the Meta Lister Platform dev workflow.
//   node guard.mjs project     <- every guarded tool call in every session and subagent (.claude/settings.json)
//   node guard.mjs readonly    <- additionally, inside the reviewer and qa subagents (their frontmatter)
//   node guard.mjs release-lock [worktree-dir]   <- free a worktree's writer lock (an agent may free only its own)
//   node guard.mjs check <mode> '<json>'          <- print the decision for a mock hook input (never writes a lock)
// In project mode a call from a subagent whose agent_type is reviewer or qa also gets the read-only
// rules, in case the subagent's own frontmatter hook was not loaded (untrusted workspace).
// Defence in depth, not a sandbox: command matching is heuristic. A founder (Founder A or Founder B) can still run any
// command directly with "! <command>", which does not pass through hooks. The org is on GitHub Team, so server-side
// rulesets are available: ops/github/ruleset-main.json and ops/github/apply-protection.sh are prepared for the owner to
// apply (founders keep admin bypass). Until then, and for anything a ruleset cannot see, these hooks are the backstop.
// Pushes to main, and deletes or rewrites of dev/m0-lean-slice and consolidation/candidate, are refused by the git
// pre-push hook (.claude/git-hooks/pre-push, installed by install-git-hooks.mjs), which sees the real refs whatever the
// spelling. This guard keeps the cheap whole-command rules that stop an agent from skipping that hook.
import { readFileSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Branches whose local tree an agent may not commit, merge or rebase on: main (protected) and the legacy dev branch.
const PROTECTED = ['main', 'dev/m0-lean-slice'];
const READONLY_AGENTS = new Set(['reviewer', 'qa']);
const LOCK_FILE = 'claude-writer.json';
const LOCK_STALE_MS = (Number(process.env.CLAUDE_WRITER_LOCK_STALE_MIN) || 60) * 60 * 1000;
const SPACE = '\u2423'; // stands in for a space inside a kept quoted path, so the path stays one word

// ---- command patterns ------------------------------------------------------------------------
const re = (src, flags = '') => new RegExp(src, flags);
// "git" plus global options before the subcommand: git -C <dir> / -c <key=value> / --work-tree <dir> / --no-pager ...
const QWORD = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const GIT = String.raw`\bgit(?:\.exe)?(?:\s+(?:-[Cc]\s+${QWORD}|--(?:work-tree|git-dir|namespace|config-env|exec-path)\s+(?!-)${QWORD}|--?[A-Za-z][\w-]*(?:=\S*)?))*\s+`;
const SUB_END = String.raw`(?![\w-])`; // "merge" but not "merge-base"
// "gh" and "gh pr" accept -R/--repo before the subcommand: gh -R o/r pr merge, gh pr -R o/r merge.
const GH_REPO = String.raw`(?:\s+(?:-R|--repo)(?:\s+|=)\S+)*`;
const GH = String.raw`\bgh(?:\.exe)?${GH_REPO}\s+`;
// Words that run the next word as a command: sudo, xargs, env, timeout 900, nice -n 5, VAR=value, ...
const RUNNERS = String.raw`(?:(?:sudo|xargs|env|nohup|time|exec|command|builtin|nice|ionice|stdbuf|setsid|timeout)\s+(?:-\S+\s+)*(?:\d+(?:\.\d+)?[smhd]?\s+)?|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"';&|]*)\s+)*`;
// The start of a command: line start, after ; & | ( $( { or a backtick, at the start of a "bash -c '...'" script,
// or after one of the RUNNERS.
const CMD_POS = String.raw`(?:^|[;&|(\n{` + '`' + String.raw`]|\$\(|\s(?:-\w*c|-Command|\/{1,2}[cCkK])\s+["'])\s*` + RUNNERS;
const SEG = String.raw`[^|;&\n]*`; // the rest of the same simple command
const PART_END = String.raw`(?=$|[\s\/\\;&|)"'\u2423])`;
const WORD_END = String.raw`(?=$|[\s;&|)"'])`;
const DATA = String.raw`(?:meta-lister-pilot|(?:^|[\s\/\\"'=])backups?${PART_END}|\.git\b|\.worktrees\b|00_COMMAND_CENTER|\bevidence\b|meta-lister-platform[\\/]*${WORD_END})`;
const ROOTISH = String.raw`\s["']?(?:\/|~|~\/|\$HOME\/?|\.|\.\/|\.\.\/?|\*|\.\/\*|[A-Za-z]:[\\/]?|\/[a-zA-Z]\/?)${WORD_END}`;
const HOMEISH = String.raw`(?:[A-Za-z]:|\/[a-zA-Z])?[\\/](?:Users|home)[\\/][^\\/\s"']+[\\/]?${WORD_END}`;
const DELETE_TARGET = String.raw`(?:${DATA}|${ROOTISH}|${HOMEISH})`;
const RM_R = String.raw`\brm\s+(?:-{1,2}[\w-]+\s+)*?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s)`;
const NOT_SYNTAX_CHECK = String.raw`(?!(?:-\S+\s+)*-[a-zA-Z]*n[a-zA-Z]*\s)`; // bash -n only parses the script
// A shell named as a word of its own (bash, /bin/sh, zsh.exe), not the "sh" of a ".sh" file name.
const SHELL_WORD = String.raw`(?<![\w.-])(?:[^\s"';&|]*[\\/])?(?:bash|sh|zsh|dash)(?:\.exe)?\s+`;
const RUN_SCRIPT = (names) => String.raw`(?:${CMD_POS}(?:(?:bash|sh|zsh|dash|source|\.)\s+${NOT_SYNTAX_CHECK}(?:-\S+\s+)*)?|${SHELL_WORD}${NOT_SYNTAX_CHECK}(?:-\S+\s+)*|(?<![\w.-])(?:source|sudo)\s+(?:-\S+\s+)*)` +
  String.raw`["']?(?:[^\s"';&|]*[\\/])?(?:${names})\b`;
// upgrade-cloud.sh upgrades the pilot cloud: a founder runs it, as deploy.sh (D91, #355).
const DEPLOY_NAMES = String.raw`(?:deploy|seed|upgrade-cloud)\.sh\b`;

const FOUNDER = 'A founder who means it can run it personally: type "! <command>" in the Claude Code prompt.';
const DELETE_REASON = 'Recursive delete of data, backups, evidence, worktrees, home or the repo is blocked.';
const DEPLOY_REASON = 'Deploying or seeding the pilot cloud is a production change: the owner approves and runs it ("! ...").';
const LOCK_REASON = 'The writer lock file is changed only by the guard. A session frees its own lock with: ' +
  'node .claude/hooks/guard.mjs release-lock "<worktree>". A closed session\'s lock is freed by the owner: ' +
  '! node .claude/hooks/guard.mjs release-lock "<worktree>"';
const MCP_REASON = 'Git changes and merges through MCP tools skip the guard\'s checks. Use the git or gh command line instead; the guard checks those.';
const HOOK_SKIP_REASON = 'Skipping or redirecting git hooks on a push is blocked: the pre-push hook keeps main and the shared branches safe. ' +
  'Push a task branch and open a pull request. A founder overrides by running the push personally: "! git push --no-verify ..."';
const MERGE_REASON = 'Merging pull requests (gh pr merge, with or without --admin) or moving branches through GitHub is for a founder; ' +
  'AI never merges. Ask a founder to merge in GitHub, or a founder runs it personally: "! gh pr merge ..."';
const SETTINGS_REASON = 'Changing rulesets, branch protection or repository settings is for a founder (ops/github/apply-protection.sh). ' + FOUNDER;
const PROTECTED_DELETE_REASON = 'Deleting main or consolidation/candidate is refused. ' + FOUNDER;

// Whole-command rules: checked on the raw command text (quotes kept, not split at ; & |), so wrappers such as
// bash -c "...", powershell -Command "...", cmd /c "..." and eval "..." are covered. Search commands (grep, rg,
// Select-String, git grep) are left out first, so a reviewer may search for these words.
const NO_VERIFY = String.raw`--no-v(?:e(?:r(?:i(?:fy?)?)?)?)?(?![\w-])`; // git accepts any unique prefix: --no-veri
const RAW_CMD_START = String.raw`(?:^|[;&|(\n{` + '`' + String.raw`"']|\$\(|(?:^|\s)(?:eval|exec|xargs|sudo|env|nohup|time|timeout|command|builtin|call|iex|Invoke-Expression|-\w*c|-Command|\/{1,2}[cCkK])\s+)\s*`;
// gh api, at the start of a command (also inside bash -c "..."), writing to rulesets, branch protection or settings.
const GH_API_START = RAW_CMD_START + String.raw`(?:[^\s"';&|]*[\\/])?gh(?:\.exe)?["']?${GH_REPO}\s+api\b`;
const SETTINGS_PATH = String.raw`(?:\/rulesets\b|\/protection\b|\brepos\/[^\/\s"']+\/[^\/\s"'?]+\/?(?=["'\s]|$)|\borgs\/[^\/\s"']+\/?(?=["'\s]|$)|\/(?:environments|collaborators|teams|hooks|keys|actions\/permissions|vulnerability-alerts|automated-security-fixes|private-vulnerability-reporting|interaction-limits)\b)`;
// gh api's method and fields in every spelling gh accepts (#20): -X PUT, -XPUT, -X=PUT, --method PUT, --method=PUT, and
// after -i (--include) in one word, -iXPUT; -f k=v, -fk=v, -if k=v, -F, --field, --raw-field, --input, with or without =.
const API_METHOD = String.raw`(?:^|\s)["']?(?:-i*X|--method)["']?(?:\s+|=)?["']?`;
const API_FIELD = String.raw`(?:^|\s)["']?(?:-i*[fF]|--(?:raw-field|field|input)(?=[\s="']|$))`;
const API_WRITE = String.raw`(?:${API_METHOD}(?!(?:GET|HEAD)\b)[A-Za-z]|${API_FIELD})`;
// The rest of a gh api call writes: a method other than GET or HEAD, or fields or --input without -X GET, which gh then
// sends as the query of a read (#52: the read-only rule and the "Changing main" rule, as the contents rule does).
const GH_API_WRITES = String.raw`(?:(?=${SEG}${API_METHOD}(?!(?:GET|HEAD)\b)[A-Za-z])|(?!${SEG}${API_METHOD}(?:GET|HEAD)\b)(?=${SEG}${API_FIELD}))`;
// curl, wget and PowerShell's Invoke-RestMethod / Invoke-WebRequest reach the same REST API as gh api (#52). curl writes
// with a method other than GET or HEAD (-X, --request), or with a body (-d, --data*, --json, -F, -T) unless -G or -X GET
// makes it a query; wget with --method or --post-*; PowerShell with -Method (any abbreviation) or -CustomMethod other
// than GET or HEAD (its -Body alone is a GET). curl's flags keep their case: -d is data, -D is not.
const NOT_READ = String.raw`(?![Gg][Ee][Tt]\b|[Hh][Ee][Aa][Dd]\b)[A-Za-z]`;
const CURL_FLAGS = String.raw`-[sSLfikvqnI]*`; // curl's short flags without a value, which may share one word: -sSX PUT
const CURL_METHOD = String.raw`(?:^|\s)["']?(?:${CURL_FLAGS}X|--request)["']?(?:\s+|=)?["']?`;
const CURL_BODY = String.raw`(?:^|\s)["']?(?:${CURL_FLAGS}[dFT]|--(?:data(?:-[a-z]+)?|json|form(?:-string)?|upload-file)\b)`;
const CURL_QUERY = String.raw`(?:${CURL_METHOD}(?:GET|HEAD)\b|(?:^|\s)["']?(?:${CURL_FLAGS}G|--get\b))`;
const CLIENT = (names) => String.raw`${CMD_POS}(?:[^\s"';&|]*[\\/])?(?:${names})(?:\.exe)?(?=\s)`;
/** Regexes for a curl, wget or PowerShell call that writes, its endpoint matched by the lookaheads in `endpoint`. */
const httpWrites = (endpoint) => [
  re(CLIENT('curl') + endpoint + String.raw`(?:(?=${SEG}${CURL_METHOD}${NOT_READ})|(?!${SEG}${CURL_QUERY})(?=${SEG}${CURL_BODY}))`),
  re(CLIENT('wget') + endpoint + String.raw`(?=${SEG}\s--(?:method[\s=]+${NOT_READ}|post-(?:data|file)\b))`),
  re(String.raw`(?<![\w-])(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)(?=\s)` + endpoint +
    String.raw`(?=${SEG}\s-(?:Me|Cu)\w*(?::|\s+)["']?(?!(?:GET|HEAD)\b)[A-Za-z])`, 'i'),
];
// The GitHub API's host: api.github.com, or /api/v3 on GitHub Enterprise. gh api implies it; these clients name it.
const GITHUB_API_HOST = String.raw`(?=${SEG}(?:\bapi\.github\.com\b|\/api\/v3\/))`;
// The contents API: repos/<o>/<r>/contents/<path>, also with a leading /, a full URL or {owner}/{repo}.
const CONTENTS_PATH = String.raw`\brepos\/[^\s"';&|]*?\/contents(?![\w-])`;
const CONTENTS_REASON = 'Writing or deleting files through the GitHub contents API (gh api ... repos/<o>/<r>/contents/...) makes a ' +
  'commit without git, the pre-push hook or a pull request, on main when no branch is named. Commit with git on your task ' +
  'branch and push it. ' + FOUNDER;
const PIPE_DELETE_TARGET = String.raw`(?:\.worktrees|(?<![\w-])evidence|(?<![\w-])backups?(?![\w-])|00_COMMAND_CENTER|\.git(?![\w-])|meta-lister-pilot)`;
const RAW_RULES = [
  // --no-verify with a push; a push run against another git folder (whose hooks folder may be empty).
  ['deny', re(String.raw`^(?=[\s\S]*\bpush\b)(?=[\s\S]*(?:${NO_VERIFY}|\bGIT_(?:COMMON_)?DIR\s*=|\$env:GIT_(?:COMMON_)?DIR\b))|--git-dir(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)[^;&|\n]*\spush\b`, 'i'), HOOK_SKIP_REASON],
  ['deny', /hooks-?path|\binclude\.path\b|\bincludeif\.\S*?\.path\b|\bGIT_CONFIG_(?:GLOBAL|SYSTEM|PARAMETERS|COUNT|KEY_\d+)\b/i, 'Changing where git reads hooks or configuration is blocked: the pre-push hook must keep running.'],
  ['deny', /\b(?:send-pack|http-push)\b/, 'git send-pack and git http-push update remote branches without running the pre-push hook. Use git push.'],
  // Setting the variable task.mjs sets on its own pushes (#352) would skip the hook's whose-branch check.
  ['deny', /\bDEVFLOW_OWNER_CHECKED\b["']?\s*[=:]|\$env:DEVFLOW_OWNER_CHECKED\b|(?:^|[;&|\n({"'])\s*(?:export|set|setx)\s+(?:-\w+\s+)*DEVFLOW_OWNER_CHECKED\b|SetEnvironmentVariable\([^)]*DEVFLOW_OWNER_CHECKED/i,
    'Setting DEVFLOW_OWNER_CHECKED skips the pre-push check that a task branch is yours (#352). Another founder\'s branch is review only: ' +
    'comment on its pull request. They hand it over with task.mjs release <issue#> --to <you>; on the owner\'s word use ' +
    'task.mjs checkpoint --owner-ok "<the owner\'s words>".'],
  ['deny', re(String.raw`\bpulls\/[^\/\s"'?]+\/merge(?![\w-])|\/merges(?![\w-])|\b(?:mergePullRequest|enablePullRequestAutoMerge|createCommitOnBranch)\b|^(?=[\s\S]*\bgraphql\b)[\s\S]*\b(?:mergeBranch|updateRefs?|deleteRef)\b|\bbranches\/[^\s"']+\/rename\b`), MERGE_REASON],
  ['deny', re(RAW_CMD_START + String.raw`(?:[^\s"';&|]*[\\/])?gh(?:\.exe)?["']?${GH_REPO}\s+pr${GH_REPO}\s+merge(?![\w-])`, 'i'), MERGE_REASON],
  ['deny', re(GH_API_START + String.raw`(?=[^;&|\n]*${SETTINGS_PATH})(?=[^;&|\n]*${API_WRITE})`, 'i'), SETTINGS_REASON],
  ['deny', re(RAW_CMD_START + String.raw`(?:[^\s"';&|]*[\\/])?gh(?:\.exe)?["']?${GH_REPO}\s+repo${GH_REPO}\s+(?:edit|delete|archive|unarchive|rename)(?![\w-])`, 'i'), SETTINGS_REASON],
  ['deny', /^(?=[\s\S]*\bgraphql\b)[\s\S]*\b(?:(?:create|update|delete)BranchProtectionRule|(?:create|update|delete)RepositoryRuleset|updateRepository|archiveRepository|deleteRepository|updateOrganization\w*)\b/, SETTINGS_REASON],
  ['deny', /\bgh(?:\.exe)?\s+alias\s+(?:import\b|set\b[\s\S]*\bmerge\b)/i, 'A gh alias that merges would hide the merge from the guard. Merging needs the owner.'],
  ['deny', re(String.raw`^(?=[\s\S]*\bgit\/refs\b)(?=[\s\S]*(?:PATCH|DELETE|(?:^|\s)(?:-X|--method|-Method|--request)(?:\s+|=)?["']?(?!GET\b)[A-Za-z]|\s(?:-f|-F|--field|--raw-field|--input|-d|--data|-Body)\b))`, 'i'), 'Moving or deleting branches through the GitHub refs API needs the owner.'],
  // A listing of protected folders piped into a delete: Get-ChildItem .worktrees | Remove-Item -Recurse, gci evidence |
  // % { ri $_ -r }, ls backups | xargs rm -rf.
  ['deny', re(String.raw`^(?=[\s\S]*\b(?:Get-ChildItem|gci|Get-Item|gi|ls|dir|Resolve-Path|rvpa|find)\b[^|\n]*${PIPE_DELETE_TARGET})(?=[\s\S]*\|\s*(?:(?:%|ForEach-Object|foreach)\s*\{[^}]*?)?(?:xargs\s+(?:-\S+\s+)*)?(?:(?<![\w-])(?:Remove-Item|ri|rm|del|erase|rd|rmdir)(?![\w-])|\.Delete\())`, 'i'), DELETE_REASON],
  ['ask', /\b(?:pwsh|powershell)(?:\.exe)?\b[^\n]*\s-(?:e|ec|enc|encodedcommand)\s/i, 'An encoded PowerShell command cannot be checked.'],
  ['ask', /\bbase64\b[^\n|]*\s(?:-d|--decode|-D)\b[^\n]*\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|pwsh|powershell|iex|node|python3?)\b/i, 'A decoded script piped into a shell cannot be checked.'],
];

// Each rule: [decision, regex, reason, 'content'?]. "deny" blocks; "ask" makes Claude Code ask the human.
// 'content' rules match words that searches mention (TRUNCATE, ...) and are checked with search commands left out.
const PROJECT_RULES = [
  ['deny', re(GH + String.raw`pr${GH_REPO}\s+merge\b`), MERGE_REASON],
  ['deny', re(GH + String.raw`api\b${SEG}\/merges?\b`), 'Merging through the GitHub API needs the owner.'],
  ['deny', re(GH + String.raw`api\s+graphql\b[\s\S]*\b(?:mergePullRequest|enablePullRequestAutoMerge|mergeBranch|updateRefs?|createCommitOnBranch|deleteRef)\b`), 'Merging or moving branches through the GitHub GraphQL API needs the owner.'],
  ['ask', re(GH + String.raw`api\s+graphql\b[^\n]*(?:--input\b|=@|\$\(|` + '`' + ')'), 'A GraphQL request read from a file or a command cannot be checked for merges.'],
  // Any contents-API write, on any branch: a method other than GET or HEAD, or fields or --input without -X GET (#20).
  // ghApiCall() reads the same from the command's words, for what this text check cannot see (quotes, escapes, variables).
  ['deny', re(GH + String.raw`api\b(?=${SEG}${CONTENTS_PATH})${GH_API_WRITES}`, 'i'), CONTENTS_REASON],
  // The same writes through curl, wget or Invoke-RestMethod (#52), and repository settings changed that way.
  ...httpWrites(`(?=${SEG}${CONTENTS_PATH})`).map((r) => ['deny', r, CONTENTS_REASON]),
  ...httpWrites(`${GITHUB_API_HOST}(?=${SEG}${SETTINGS_PATH})`).map((r) => ['deny', r, SETTINGS_REASON]),
  ['deny', re(GH + String.raw`api\b${GH_API_WRITES}(?=${SEG}\bmain\b)`, 'i'), 'Changing main through the GitHub API needs the owner.'],
  // The pre-push hook is the real check for pushes; these give earlier, clearer feedback for the common spellings.
  ['deny', re(GIT + String.raw`push\b(?:${SEG}\s(?:--delete|-d)\b${SEG}|${SEG}\s\+?:)(?<![\w\/.-])(?:refs\/heads\/)?(?:main|consolidation\/candidate)(?![\w\/.-])`), PROTECTED_DELETE_REASON],
  ['deny', re(GIT + String.raw`branch\s+(?:\S+\s+)*?(?:-[a-zA-Z]*[dD][a-zA-Z]*|--delete)\b${SEG}\s(?:main|consolidation\/candidate)(?=$|[\s;&|)"'])`), PROTECTED_DELETE_REASON],
  ['deny', re(GIT + String.raw`push\b${SEG}(?:\s|:|\+)(?:refs\/heads\/)?main(?=$|[\s;&|)"'<>])`), 'Pushing to main (also force-pushing it) is refused: open a pull request instead. ' + FOUNDER],
  ['deny', re(GIT + String.raw`push\b(?=${SEG}\bconsolidation\/candidate\b)(?=${SEG}(?:\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force|\s\+\S))`), 'Force-pushing consolidation/candidate is refused. ' + FOUNDER],
  ['deny', re(GIT + String.raw`push\b${SEG}\s--(?:all|mirror)\b`), 'git push --all/--mirror can update main; push the task branch by name.'],
  ['deny', re(GIT + String.raw`push\b(?=${SEG}\bdev\/m0-lean-slice\b)(?=${SEG}(?:\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force|\s\+\S))`), 'Force-pushing the shared development branch is never allowed.'],
  ['deny', re(GIT + String.raw`push\b(?:${SEG}\s(?:--delete|-d)\b${SEG}\bdev\/m0-lean-slice\b|${SEG}\s:(?:refs\/heads\/)?dev\/m0-lean-slice\b)`), 'Deleting the shared development branch is never allowed.'],
  // checkout/switch to main and then change it in the same command (a later checkout/switch to another branch ends it;
  // "git checkout main -- <file>" only restores a file).
  ['deny', re(String.raw`\b(?:checkout|switch)\s+main(?![\w.\/-])(?!\s+--(?:\s|$))(?:(?!\b(?:checkout|switch)\s)[\s\S])*` + GIT + String.raw`(?:merge|commit|cherry-pick|rebase|am|revert)${SUB_END}`), 'Changing main locally needs the owner. Work on a task branch.'],
  ['deny', re(RUN_SCRIPT(String.raw`deploy\.sh|seed\.sh|upgrade-cloud\.sh`)), DEPLOY_REASON],
  ['deny', re(RUN_SCRIPT(String.raw`apply-protection\.sh`)), SETTINGS_REASON],
  ['ask', /\btask\.mjs\b[^|;&\n]*\bstart\b[^|;&\n]*\s--force\b/, 'task.mjs start --force claims a task despite a blocking overlap (a duplicate claim or a migration number clash): a founder decides.'],
  // Over ssh the whole remote line counts (ssh host 'cd ~/meta-lister-pilot && timeout 900 ./deploy.sh ...').
  ['deny', re(String.raw`\bssh\b[^\n]*\b(?:${DEPLOY_NAMES}|pilot-seed\b)`), DEPLOY_REASON],
  // The script fed to a shell: cat deploy.sh | ssh host bash -s, bash < deploy.sh.
  ['deny', re(String.raw`${DEPLOY_NAMES}[^\n]*\|\s*(?:sudo\s+)?(?:ssh|bash|sh|zsh|dash)\b|(?<![\w.-])(?:bash|sh|zsh|dash|ssh)(?:\.exe)?\b[^|;&\n]*<\s*["']?(?:[^\s"';&|<>]*[\\/])?${DEPLOY_NAMES}`), DEPLOY_REASON],
  ['deny', /\bpilot-backup\.ps1\b[^|;&]*-RestoreFrom\b/i, 'Restoring pilot data replaces the current data: the owner approves and runs it.'],
  ['deny', /\b(netlify\s+deploy|vercel\b[^|;&]*--prod|supabase\s+(db\s+(push|reset)|functions\s+deploy)|npm\s+publish|gh\s+release\s+create)\b/, 'Deploy/publish commands need the owner.'],
  ['ask', /\binstall-git-hooks\.mjs\b[^|;&\n]*\s--force\b/, 'Replacing an existing pre-push hook: the owner decides.'],
  ['deny', /\bvirsh\b[^|;&\n]*\s(?:destroy|undefine|snapshot-delete|vol-delete|vol-wipe|pool-destroy|pool-delete|pool-undefine)\b/, 'Destroying VMs, snapshots or storage on the box needs the owner.'],
  ['deny', /\bdocker\b[^|;&]*\b(down\b[^|;&]*\s(-v|--volumes)\b|volume\s+(rm|prune)\b|system\s+prune\b)/, 'Deleting Docker volumes deletes pilot data; the owner runs it.'],
  ['deny', re(RM_R + SEG + DELETE_TARGET), DELETE_REASON],
  // PowerShell Remove-Item and its aliases (ri, rm, rmdir, rd, del, erase), cmd rmdir/del /s
  ['deny', re(String.raw`(?:^|[^\w-])(?:Remove-Item|ri|rmdir|rd|del|erase)(?:\.exe)?(?=\s)(?=${SEG}(?:\s-r\w*|\s\/s)\b)${SEG}${DELETE_TARGET}`, 'i'), DELETE_REASON],
  ['deny', re(String.raw`\bfind\b(?=${SEG}\s(?:-delete\b|-exec(?:dir)?\s+(?:\S*\/)?rm\b))${SEG}(?:${DATA}|${HOMEISH}|\s\/(?=\s))`), DELETE_REASON],
  ['deny', /\b(?:DROP\s+(?:DATABASE|SCHEMA|TABLE|OWNED)|TRUNCATE\s+(?!-)(?:TABLE\s+)?[\w."]|DELETE\s+FROM\s+[\w."]+\s*(?:;|"|'|$))/i, 'Dropping, truncating or emptying database tables is blocked; the owner runs data migrations.', 'content'],
  ['deny', re(GIT + String.raw`config\b${SEG}\bcore\.hooksPath\b`), 'Changing git hook configuration is blocked.'],
  ['deny', re(String.raw`^(?=[\s\S]*claude-writer\.json)(?=[\s\S]*(?:\b(?:rm|del|erase|unlink|truncate|mv|move|cp|copy|tee|ri|mi|ni|sc|ac|ren|rename|Remove-Item|Move-Item|Copy-Item|New-Item|Set-Content|Add-Content|Out-File|Clear-Content|Rename-Item|writeFileSync|rmSync|unlinkSync|sed)\b|(?<![\d&<>])>>?(?!&)))`, 'i'), LOCK_REASON],
  ['ask', re(GIT + String.raw`reset\s+(?:\S+\s+)*?--hard\b`), 'git reset --hard throws away uncommitted work.'],
  ['ask', re(GIT + String.raw`clean\s+(?:\S+\s+)*?-[a-zA-Z]*f`), 'git clean -f deletes untracked files.'],
  ['ask', re(GIT + String.raw`(?:checkout|restore)\s+(?:--\s+)?\.(?:\s|$)`), 'This discards uncommitted changes.'],
  ['ask', re(GIT + String.raw`branch\s+(?:\S+\s+)*?-D\b`), 'git branch -D can delete unmerged work.'],
  ['ask', re(GIT + String.raw`worktree\s+remove\b${SEG}--force\b`), 'Force-removing a worktree can lose uncommitted work.'],
  ['ask', re(GIT + String.raw`push\b${SEG}(?:\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force|\s\+\S)`), 'Force push rewrites a remote branch.'],
  ['ask', re(GIT + String.raw`stash\s+(?:drop|clear)\b`), 'This deletes stashed work.'],
];

// Shell commands that change files. Read-only agents may not run them; in project mode they must not run in a
// worktree whose writer lock another session holds.
const REDIRECT = /(?:^|[^<>])(?:\d|&)?>>?(?!&\d|&-)\s*(?!(?:\/dev\/null|NUL|nul|\$null)(?:\s|$|[;&|)]))[^\s&|;)]/;
const FILE_CMD = re(String.raw`(?:${CMD_POS}|\s-(?:exec|execdir|ok)\s+)(?:\S*[\\/])?(?:tee|rm|rmdir|rd|del|erase|ri|mv|move|mi|cp|copy|cpi|mkdir|md|ni|touch|chmod|chown|ln|truncate|dd|install|unlink|shred|ren)(?:\.exe)?(?=\s|$|[;&|)])`, 'i');
const FIND_DELETE = /\bfind\b[^|;&]*\s-delete\b/;
const SED_IN_PLACE = /\bsed\b[^|;&]*?\s(?:-[a-zA-Z]*i[a-zA-Z]*|-i\S*|--in-place\S*)(?=\s|$)/;
const PACKAGE = /\b(npm|pnpm|yarn)\s+(install|i|ci|add|remove|uninstall|update|up|link|publish|version|exec|init)\b/;
const PS_FILE = /\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content)\b/i;
const FORMATTER = /\b(?:prettier|eslint|biome|stylelint)\b[^|;&]*\s(?:--write|--fix|-w)\b|\bvitest\b[^|;&]*\s(?:-u|--update)\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:format|fix|lint:fix|format:write)\b|\b(?:npm|pnpm|yarn)\b[^|;&]*\s--\s(?:[^|;&]*\s)?(?:-u|--update)\b/;
const SHELL_WRITES = [REDIRECT, FILE_CMD, FIND_DELETE, SED_IN_PLACE, PACKAGE, PS_FILE, FORMATTER];

// Commands a read-only agent (reviewer, qa) may not run, in addition to the project rules.
const READONLY_RULES = [
  [re(GIT + String.raw`(?:add|commit|push|merge|rebase|reset|checkout|switch|stash(?!\s+(?:list|show)\b)|restore|rm|mv|tag(?=\s+(?!-l\b|--list\b|-n\d*\b|--contains\b|--points-at\b|--sort\b|--format\b|--merged\b|--no-merged\b)\S)|cherry-pick|apply|am|clean|revert|pull|clone|init|update-ref|notes(?!\s+(?:list|show)\b)|reflog\s+(?:expire|delete)|worktree\s+(?:add|remove|move|prune|lock|unlock|repair))${SUB_END}`), 'git write command'],
  [re(GIT + String.raw`branch\s+(?:(?:-[a-zA-Z]*[dDmMcCfu][a-zA-Z]*|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))\b|[^-\s|;&>])`), 'git branch change'],
  [re(GIT + String.raw`config\s+(?:--(?:add|unset|unset-all|replace-all|rename-section|remove-section|edit)\b|-e\b|(?:--(?:local|global|system|worktree)\s+)?[A-Za-z][\w.-]*\s+[^-\s|;&>])`), 'git config change'],
  [re(GH + String.raw`(?:pr|issue|release|repo|workflow|run|label|secret|variable|gist|cache|ruleset|alias)${GH_REPO}\s+(?:create|edit|merge|close|reopen|comment|review|delete|rerun|cancel|enable|disable|run|checkout|ready|lock|unlock|pin|unpin|transfer|develop|set|fork|clone|sync|upload|archive|rename|add|remove|import)\b`), 'GitHub write command'],
  [re(GH + String.raw`api\b${GH_API_WRITES}`, 'i'), 'GitHub API write'],
  ...httpWrites('').map((r) => [r, 'network write']),
  [REDIRECT, 'output redirect to a file'],
  [FILE_CMD, 'file-changing command'],
  [FIND_DELETE, 'file-changing command'],
  [SED_IN_PLACE, 'in-place edit'],
  [PACKAGE, 'package change'],
  [FORMATTER, 'formatter or snapshot update that rewrites files'],
  [/\b(node|python3?|py|deno|bun|perl|ruby|tsx|ts-node)(?:\.exe)?\s+(?:-\S+\s+)*?(?:-[a-zA-Z]*[ec]\b|--eval\b|-p\b|--print\b)/, 'inline script (could write files)'],
  [/\bhandoff-draft\.mjs\b[^|;&]*\s--out\b|\bguard\.mjs\s+release-lock\b/, 'workflow script that writes files'],
  // Run as a command, not mentioned: "grep -rn ssh ops/" and "cat docs/ssh-setup.md" are reads.
  [re(CMD_POS + String.raw`(?:[^\s"';&|]*[\\/])?(?:ssh|scp|rsync|sftp)(?:\.exe)?(?=\s|$)`, 'i'), 'remote command'],
  [/\bcurl\b[^|;&]*(-X\s*(POST|PUT|PATCH|DELETE)|\s-d\s|--data|-F\s|--upload-file|\s-o\s|\s-O\b|--output)/i, 'network write or file download'],
  [/\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^|;&]*\s-(?:Method\s+(?:Post|Put|Patch|Delete)\b|Body\b|InFile\b|OutFile\b)/i, 'network write or file download'],
  [re(CMD_POS + String.raw`(?:[^\s"';&|]*[\\/])?wget(?:\.exe)?(?=\s|$)`), 'file download'],
  [PS_FILE, 'PowerShell file change'],
];

// MCP tools: git writes and merges skip the command checks above, so they are refused; read-only agents get only
// tools whose name says they read.
const MCP_GIT_WRITE = /^mcp__.+__(?:git_(?:add|branch|checkout|commit|commit_composer|pull|push|stash|worktree|resolve|merge|rebase|reset|tag|cherry_pick|revert)|[\w-]*merge[\w-]*)$/i;
const MCP_READ = /^mcp__.+__(?:[\w-]*_)?(?:status|log|diff|blame|graph|get|list|search|read|view|query|detail|fetch|content|comments|launchpad)(?:_[\w-]*)?$/i;

// Text inside quotes is usually data (a commit message, a PR body, a grep pattern), not a command.
// The rules see quoted phrases blanked out and heredoc bodies dropped, so a commit message that
// mentions "gh pr merge" is not blocked. A quoted single word made of name/path characters keeps its
// text ("main" stays main, '=>' does not), and so does a quoted path, even with spaces or backslashes
// ("D:\My Projects\repo\..." stays a path). When the command hands quoted text to another shell or
// interpreter (bash -c, ssh, psql -c, a heredoc or pipe into bash, gh api graphql), the rules see it all.
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g;
const PATHLIKE = /^(?:[A-Za-z]:[\\/]|[\\/~]|\.{1,2}(?:[\\/]|$)|\$\{?\w+\}?(?:[\\/]|$)|\$env:\w+(?:[\\/]|$)|[\w.-]+[\\/])/;
// (xargs is not listed: "xargs grep '=>'" hands over a pattern, and "xargs sh -c '...'" is caught by the first line.)
const RUNS_QUOTED = new RegExp([
  String.raw`\b(?:bash|sh|zsh|dash|node|python3?|py|deno|bun|tsx|perl|ruby|pwsh|powershell|cmd)(?:\.exe)?\s+(?:-\S+\s+)*?(?:-\w*c|-e|--eval|-p|--print|-Command|\/{1,2}[cCkK])(?=\s|$)`,
  String.raw`\b(?:ssh|eval|psql|sqlite3|mysql|su|wsl|iex|Invoke-Expression)\b`,
  String.raw`\bdocker\s+(?:exec|run|compose\s+(?:exec|run))\b`,
  String.raw`\bgh(?:\.exe)?\s+api\s+graphql\b`,
  String.raw`\b(?:bash|sh|zsh|dash|python3?|node|perl|ruby|psql|sqlite3|mysql|ssh|pwsh|powershell)(?:\.exe)?\b[^|;&\n]*<<`,
  String.raw`\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash|python3?|node|perl|ruby|psql|sqlite3|ssh|pwsh|powershell|iex|Invoke-Expression)\b`,
].join('|'), 'i');

const QUOTED = /'([^']*)'|"((?:[^"\\]|\\.)*)"/g;
const joinPath = (t) => (!t.includes('\n') && PATHLIKE.test(t) ? t.replace(/\s/g, SPACE) : null);

function keepPaths(s) {
  return s.replace(QUOTED, (_m, a, b) => {
    const t = a ?? b;
    if (/^[\w.:\/@+~=,$*%-]*$/.test(t)) return t;
    return joinPath(t) ?? "''";
  });
}

export function commandText(cmd) {
  const text = keepPaths(cmd.replace(HEREDOC, '<<$2$3\n'));
  if (!RUNS_QUOTED.test(text)) return text;
  // The rules see the whole command, plus a copy in which each quoted path is one word.
  const joined = cmd.replace(QUOTED, (m, a, b) => joinPath(a ?? b) ?? m);
  return joined === cmd ? cmd : `${cmd}\n${joined}`;
}

// A protected folder written with a shell escape is the same folder to the shell (#391): Bash drops an unquoted
// backslash before a character and a backslash-newline (rm -rf .worktree\s); PowerShell drops a backtick before a
// character and a backtick-newline continues the line (Remove-Item .worktree`s). The recursive-delete rules also see
// these two copies of the command; a refusal from any copy wins. Quotes are not followed, so a backslash or backtick
// inside quotes is dropped too: that can only add a refusal, for a name that has one of them in it.
export function unescapedCopies(cmd) {
  const posix = cmd.replace(/\\\r?\n/g, '').replace(/\\(.)/g, '$1');
  const powershell = cmd.replace(/`\r?\n/g, ' ').replace(/`(.)/g, '$1');
  return [...new Set([posix, powershell])].filter((t) => t !== cmd);
}

// A protected folder the command first puts in a variable is the same delete (#394): D=.worktrees; rm -rf $D,
// for d in .worktrees/*; do rm -rf "$d"; done, $d = '.worktrees'; Remove-Item $d -Recurse. Each variable the command
// itself sets (Bash NAME=value, also after export or local, and for NAME in words; PowerShell $NAME = value and
// foreach ($NAME in ...)) is replaced by every value it is given there, in one more copy for the delete rules. Variables
// from outside the command ($TMPDIR, $env:TEMP) stay as written. Names are matched without case (PowerShell ignores
// it): a Bash $d and $D then share their values, which can only add a refusal.
const ASSIGNMENTS = [
  /(?:^|[\s;&|(`{])([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&|)`]*)/g,
  /\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]*)/g,
  /\$([A-Za-z_]\w*)\s*=\s*("[^"]*"|'[^']*'|[^\s;|)}]*)/g,
  /\bforeach\s*\(\s*\$([A-Za-z_]\w*)\s+in\s+([^)]*)\)/gi,
];
export function substitutedCopy(cmd) {
  const values = new Map();
  for (const re of ASSIGNMENTS) {
    for (const m of cmd.matchAll(re)) {
      const v = m[2].replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
      const k = m[1].toLowerCase();
      if (v) values.set(k, [...(values.get(k) ?? []), v]);
    }
  }
  const out = cmd.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a, b) => values.get((a ?? b).toLowerCase())?.join(' ') ?? m);
  return out === cmd ? null : out;
}

/** The copies of `cmd` the recursive-delete rules see besides `cmd` itself: escapes removed (#391), variables replaced (#394). */
export function deleteCheckCopies(cmd) {
  const sub = substitutedCopy(cmd);
  return [...new Set([...unescapedCopies(cmd), ...(sub ? [sub, ...unescapedCopies(sub)] : [])])].filter((t) => t !== cmd);
}

// A protected folder reached through an earlier cd / Set-Location / pushd in the same command, or through a .. path out
// of the folder the command starts in, is the same delete (#398): cd .worktrees && rm -rf 2-p2, Set-Location
// 00_COMMAND_CENTER; Remove-Item x -Recurse, rm -rf ../other-task inside .worktrees/task. The delete rules also see each
// rm, rmdir, rd, del, erase, Remove-Item, ri and find with its paths written from the start folder, never as absolute
// paths, so a session inside .worktrees/<task>/ may still run rm -rf dist. The start folder itself is '.', a folder
// above it '..', and a path outside it starts at the folder above the closest folder the two share (../other-task from
// .worktrees/task is .worktrees/other-task). Not followed: subshells, ( cd x ) and $(cd x), whose cd is taken to last
// (that can only add a refusal), popd, and a listing piped into a delete after a cd.
const DELETERS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'find']);
const GLOB_MARK = { '*': '\u0002', '?': '\u0003' }; // kept through expandPath, which refuses globs
export function startPath(word, dir, cwd) {
  const p = expandPath(word.replace(/[*?]/g, (c) => GLOB_MARK[c]), dir);
  if (!p) return word;
  const r = relative(cwd, p);
  let base = cwd; // the closest folder the start folder and the target share
  while (/^\.\.(?:[\\/]|$)/.test(relative(base, p)) && dirname(base) !== base) base = dirname(base);
  const out = r === '' ? '.' : /^\.\.(?:[\\/]\.\.)*$/.test(r) ? '..' : base === cwd ? r : relative(dirname(base), p);
  return out.replace(/\\/g, '/').replace(/\u0002/g, '*').replace(/\u0003/g, '?');
}
export function startRelativeCopy(cmd, cwd) {
  const lines = walk(cmd, cwd).filter((s) => DELETERS.has(s.name)).map((s) => [s.name, ...s.args.map((a) =>
    (/^-|^\/[a-zA-Z?]$/.test(a) ? a : startPath(a, s.dir, cwd).replace(/\s/g, SPACE)))].join(' '));
  return lines.length ? lines.join('\n') : null;
}

// The same text with search commands (grep, rg, git grep, Select-String, findstr) left out, up to the next unquoted
// ; & | or newline and never past a $( or backtick (also inside double quotes, where they still run). Searches that
// run commands (rg --pre, git grep -O) are kept.
const BT = '`';
const SEARCH_ARGS = String.raw`(?:'[^'\n]*'|"[^"\n$${BT}]*"|[^;&|\n$${BT}"'])*`;
const SEARCH_SEGMENT = new RegExp(String.raw`(^\s*|[;&|\n(]\s*)` +
  String.raw`(?:(?:[^\s"';&|]*[\\/])?(?:grep|egrep|fgrep|rg|ag|ack|findstr|FINDSTR|[Ss]elect-[Ss]tring|sls)(?:\.exe)?|git\b[^;&|\n$${BT}]*?\sgrep)(?=\s|$)${SEARCH_ARGS}`, 'g');
export const withoutSearches = (s) => (/--pre\b|--open-files-in-pager|\s-O/.test(s) ? s : s.replace(SEARCH_SEGMENT, '$1'));

// Paths inside a git dir that decide which hooks run: .git/hooks, .git/config, .git/worktrees/<n>/config.worktree.
const GIT_INTERNAL = /\.git[\\/]+(?:worktrees[\\/]+[^\\/\s"']+[\\/]+)?(?:hooks(?![\w-])|config(?:\.worktree)?(?![\w.-]))|--git-path[\s=]+["']?hooks\b|git-common-dir[^\n]*[\\/]hooks\b/i;
const GIT_INTERNAL_PATH = /[\\/]\.git[\\/](?:worktrees[\\/][^\\/]+[\\/])?(?:hooks(?:[\\/]|$)|config(?:\.worktree)?$)/i;
const READ_NAMES = new Set(['ls', 'cat', 'head', 'tail', 'stat', 'file', 'test', '[', 'diff', 'cmp', 'sha256sum', 'sha1sum', 'md5sum',
  'wc', 'grep', 'rg', 'od', 'xxd', 'get-childitem', 'gci', 'dir', 'get-content', 'gc', 'type', 'get-item', 'gi', 'test-path',
  'get-filehash', 'select-string', 'sls', 'findstr', 'more', 'less']);
const GIT_READ_SUBS = new Set(['rev-parse', 'ls-files', 'diff', 'log', 'show', 'status']);

// ---- reading a command as words: which directory each simple command runs in -------------------
const SEPARATOR = new Set([';', '&', '|', '\n', '(', ')', '`']);

// An unquoted output redirect becomes its own word, marked with REDIR: "x>f" -> x, REDIR+">", f. A redirect to another
// stream (2>&1, >&2) becomes REDIR_DUP and has no target.
const REDIR = '\u0001';
const REDIR_DUP = `${REDIR}dup`;

// Split a command line into simple commands, each a list of words with quotes removed.
// Approximate: quotes, separators, output redirects and heredocs are understood; other shell syntax is not.
export function simpleCommands(cmd) {
  const src = cmd.replace(HEREDOC, '<<$2$3\n');
  const out = [];
  let words = [], w = '', has = false, q = null;
  const endWord = () => { if (has) words.push(w); w = ''; has = false; };
  const endCmd = () => { endWord(); if (words.length) out.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && c === '\\' && i + 1 < src.length && '"\\$`'.includes(src[i + 1])) w += src[++i];
      else w += c;
    } else if (c === '"' || c === "'") { q = c; has = true; }
    else if (c === '\\' && src[i + 1] === '\n') i++;
    else if (c === '>' || (c === '&' && src[i + 1] === '>')) {
      if (c === '&') i++; // &> and &>> send both streams to a file
      else if (has && /^\d$/.test(w)) { w = ''; has = false; } // 2>file: the digit names the stream
      endWord();
      if (src[i + 1] === '>') i++;
      if (src[i + 1] === '&') { i++; while (i + 1 < src.length && /[\d-]/.test(src[i + 1])) i++; words.push(REDIR_DUP); }
      else words.push(`${REDIR}>`);
    }
    else if (SEPARATOR.has(c)) endCmd();
    else if (/\s/.test(c)) endWord();
    else { w += c; has = true; }
  }
  endCmd();
  return out;
}

// A path word to an absolute path: ~, $VAR, ${VAR}, $env:VAR and Git Bash /c/... are understood; anything else
// that needs the shell ($(...), globs) gives null.
export function expandPath(p, base) {
  if (p == null || p === '' || p === '-') return null;
  let s = String(p).replace(/^~(?=$|[\\/])/, homedir())
    .replace(/\$\{(\w+)\}|\$env:(\w+)|\$(\w+)/gi, (m, a, b, c) => process.env[a ?? b ?? c] ?? m);
  if (process.platform === 'win32') s = s.replace(/^\/([a-zA-Z])(?:[\\/]|$)/, (_m, d) => `${d}:/`);
  if (/[$`*?]/.test(s)) return null;
  return resolve(base, s);
}

const PREFIX = new Set(['sudo', 'env', 'nohup', 'time', 'exec', 'command', 'builtin', 'xargs', 'call']);
const CD = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location']);
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const OTHER_SHELLS = new Set(['pwsh', 'powershell', 'cmd']);

// Every simple command with the directory it runs in and the files it redirects output to, following
// cd / Set-Location and "bash -c" scripts.
export function walk(cmd, cwd, depth = 0) {
  const out = [];
  let dir = cwd;
  for (const all of simpleCommands(cmd)) {
    const words = [], redirects = [];
    for (let j = 0; j < all.length; j++) {
      if (!all[j].startsWith(REDIR)) words.push(all[j]);
      else if (all[j] !== REDIR_DUP && all[j + 1] !== undefined && !all[j + 1].startsWith(REDIR)) redirects.push(all[++j]);
    }
    let i = 0;
    for (;;) {
      if (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) { i++; continue; }
      if (i < words.length && PREFIX.has(words[i].toLowerCase())) { i++; while (i < words.length && words[i].startsWith('-')) i++; continue; }
      break;
    }
    if (i >= words.length) { if (redirects.length) out.push({ name: '', args: [], dir, redirects }); continue; }
    const name = basename(words[i].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    const args = words.slice(i + 1);
    if (CD.has(name)) {
      const rest = args.filter((x) => !x.startsWith('-'));
      // cmd: "cd /d C:\some dir" takes the rest of the line as the folder, spaces included
      const a = name === 'cd' && rest.length > 1 && /^\/d$/i.test(rest[0]) ? rest.slice(1).join(' ') : rest[0];
      dir = a === undefined ? homedir() : (expandPath(a, dir) ?? dir);
      continue;
    }
    out.push({ name, args, dir, redirects });
    if (depth < 3 && (POSIX_SHELLS.has(name) || OTHER_SHELLS.has(name))) {
      const k = args.findIndex((x) => (POSIX_SHELLS.has(name) ? /^-\w*c$/.test(x) : /^(?:-c|-command|\/{1,2}c|\/{1,2}k)$/i.test(x)));
      if (k >= 0 && args[k + 1] !== undefined) {
        out.push(...walk(POSIX_SHELLS.has(name) ? args[k + 1] : args.slice(k + 1).join(' '), dir, depth + 1));
      }
    }
  }
  return out;
}

// A gh api call read from its words as gh reads them (#20): whether it writes (a method other than GET or HEAD, the last
// one given counting, or else a field or --input, which make it a POST) and its other words (the endpoint). Short flags
// may share one word after -i: -iXPUT, -ifk=v. Null when the step is not gh api.
const GH_API_LONG_VALUE = /^--(?:header|preview|jq|template|cache|hostname)$/i;
export function ghApiCall({ name, args }) {
  if (name !== 'gh') return null;
  let i = 0;
  while (i < args.length && args[i] !== 'api') { if (!args[i].startsWith('-')) return null; i += /^(?:-R|--repo)$/.test(args[i]) ? 2 : 1; }
  if (i >= args.length) return null;
  let method = null, body = false, m;
  const words = [];
  for (let j = i + 1; j < args.length; j++) {
    const a = args[j];
    if (a === '--') { words.push(...args.slice(j + 1)); break; }
    if ((m = /^--method(?:=(.*))?$/i.exec(a))) method = m[1] ?? args[++j];
    else if (/^--(?:field|raw-field|input)(?:=|$)/i.test(a)) { body = true; if (!a.includes('=')) j++; }
    else if (a.startsWith('--')) { if (GH_API_LONG_VALUE.test(a)) j++; }
    else if ((m = /^-i*([XfFHpqt])=?(.*)$/.exec(a))) {
      const value = m[2] !== '' ? m[2] : args[++j];
      if (m[1] === 'X') method = value; else if (m[1] === 'f' || m[1] === 'F') body = true;
    } else if (!a.startsWith('-')) words.push(a);
  }
  return { write: method != null ? !/^(?:GET|HEAD)$/i.test(method) : body, words };
}
const CONTENTS = re(CONTENTS_PATH, 'i');
const writesContents = (s) => { const g = ghApiCall(s); return Boolean(g?.write && g.words.some((w) => CONTENTS.test(w))); };

// A git invocation's subcommand and the tree it acts on (-C, --work-tree, --git-dir; else where it runs).
function gitCall({ name, args, dir }, cwd) {
  if (name !== 'git') return null;
  let d = dir, j = 0;
  while (j < args.length && args[j].startsWith('-')) {
    const o = args[j];
    if (o === '-C') { d = expandPath(args[j + 1], d) ?? cwd; j += 2; }
    else if (o === '--work-tree' || o === '--git-dir') { d = expandPath(args[j + 1], d) ?? d; j += 2; }
    else if (/^--(?:work-tree|git-dir)=/.test(o)) { d = expandPath(o.slice(o.indexOf('=') + 1), d) ?? d; j += 1; }
    else if (o === '-c' || o === '--namespace' || o === '--config-env') j += 2;
    else j += 1;
  }
  return { sub: args[j] ?? '', rest: args.slice(j + 1), dir: d };
}

// A push that sends the current branch: no refspec (push.default) or HEAD / @ as the source.
function pushesCurrentBranch(c) {
  if (c.sub !== 'push') return false;
  const pos = [];
  for (let j = 0; j < c.rest.length; j++) {
    const a = c.rest[j];
    if (/^(?:-o|--push-option|--repo|--receive-pack|--exec)$/.test(a)) j++;
    else if (!a.startsWith('-')) pos.push(a);
  }
  const specs = pos.slice(1);
  return specs.length === 0 || specs.some((x) => /^\+?(?:HEAD|@)$/.test(x));
}

// A pull that merges something other than main: git pull . task/1-x, git pull origin task/1-x.
function pullsOtherBranch(c) {
  if (c.sub !== 'pull') return false;
  const pos = [];
  for (let j = 0; j < c.rest.length; j++) {
    const a = c.rest[j];
    if (/^(?:-s|--strategy|-X|--strategy-option|-o|--push-option|--depth|--upload-pack)$/.test(a)) j++;
    else if (!a.startsWith('-')) pos.push(a);
  }
  return pos[0] === '.' || pos.slice(1).some((x) => !/^(?:refs\/heads\/)?main$/.test(x.replace(/^\+/, '').split(':')[0]));
}

// The paths a simple command writes to, as words ('.' is the folder it runs in). Approximate on purpose: it covers
// redirects, rm/mv/cp/tee/touch/mkdir/..., sed -i, dd of=, find -delete, PowerShell Set-Content/Out-File/...
// (-Path/-LiteralPath/-FilePath/-Destination or the first positional), package managers and formatters.
const NULL_DEVICE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|\$null)$/i;
const POSIX_ALL = new Set(['rm', 'rmdir', 'unlink', 'shred', 'truncate', 'touch', 'mkdir', 'md', 'mv', 'move', 'tee', 'del', 'erase', 'rd', 'ren', 'rename']);
const POSIX_LAST = new Set(['cp', 'copy', 'install', 'ln']);
const POSIX_VALUE_OPT = /^-(?:[smdrtogl]|-(?:size|mode|date|reference|owner|group))$/; // truncate -s N, mkdir -m M, touch -d D, ...
// PowerShell cmdlets: how many leading positionals are written (Copy-Item writes only its second, the destination).
const PS_CMDLETS = new Map([['set-content', 1], ['sc', 1], ['add-content', 1], ['ac', 1], ['out-file', 1], ['new-item', 1], ['ni', 1],
  ['clear-content', 1], ['clc', 1], ['tee-object', 1], ['remove-item', 1], ['ri', 1], ['rename-item', 1], ['rni', 1],
  ['move-item', 2], ['mi', 2], ['copy-item', -2], ['cpi', -2]]);
const PS_PATH_OPT = /^-(?:path|literalpath|lp|pspath|filepath|destination|target)$/i;
const PS_SWITCH = /^-(?:force|fo|recurse|r|append|nonewline|noclobber|passthru|confirm|whatif|verbose|debug|asbytestream|raw|wait|directory|file|hidden|container)(?::.*)?$/i;
const RUNS_IN_DIR = new Set(['npm', 'pnpm', 'yarn', 'npx', 'prettier', 'eslint', 'biome', 'stylelint', 'vitest', 'node', 'python', 'python3', 'py', 'deno', 'bun', 'tsx', 'perl', 'ruby']);

export function writeTargets({ name, args, redirects = [] }) {
  const out = redirects.filter((t) => !NULL_DEVICE.test(t));
  const psCount = PS_CMDLETS.get(name);
  if (psCount !== undefined) {
    const pos = [];
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (PS_PATH_OPT.test(a)) { if (args[j + 1] !== undefined && (psCount !== -2 || /^-(?:destination)$/i.test(a))) out.push(args[j + 1]); j++; }
      else if (a.startsWith('-')) { if (!PS_SWITCH.test(a) && !a.includes(':')) j++; }
      else pos.push(a);
    }
    out.push(...(psCount === -2 ? pos.slice(1, 2) : pos.slice(0, psCount)));
  } else if (POSIX_ALL.has(name) || POSIX_LAST.has(name) || name === 'chmod' || name === 'chown' || name === 'chgrp') {
    const pos = [];
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a === '-t' || a === '--target-directory') { if (args[j + 1] !== undefined) out.push(args[++j]); }
      else if (a.startsWith('--target-directory=')) out.push(a.slice(a.indexOf('=') + 1));
      else if (POSIX_VALUE_OPT.test(a) && /^(?:truncate|mkdir|md|touch|install)$/.test(name)) j++;
      else if (!a.startsWith('-') || a === '-') pos.push(a);
    }
    if (POSIX_LAST.has(name)) out.push(...pos.slice(-1));
    else if (name === 'chmod' || name === 'chown' || name === 'chgrp') out.push(...pos.slice(1));
    else out.push(...pos);
  } else if (name === 'sed' && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) {
    const pos = [];
    let script = false;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (/^(?:-e|-f|--expression|--file|-l)$/.test(a)) { script = true; j++; }
      else if (/^--(?:expression|file)=/.test(a)) script = true;
      else if (!a.startsWith('-')) pos.push(a);
    }
    out.push(...(script ? pos : pos.slice(1)));
  } else if (name === 'dd') {
    out.push(...args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)));
  } else if (name === 'find' && args.some((a) => a === '-delete' || a === '-exec' || a === '-execdir')) {
    const k = args.findIndex((a) => /^[-(!]/.test(a));
    const roots = args.slice(0, k < 0 ? args.length : k);
    out.push(...(roots.length ? roots : ['.']));
  } else if (RUNS_IN_DIR.has(name)) {
    out.push('.');
  }
  return out;
}

// The folder whose writer lock covers a written path (the path itself when it is a folder).
function lockDirFor(word, base) {
  const p = expandPath(word, base);
  if (!p) return base;
  let d = p;
  try { if (!statSync(p).isDirectory()) d = dirname(p); } catch { d = dirname(p); }
  while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
  return d;
}

// ---- decisions -------------------------------------------------------------------------------
function decide(decision, reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: `[guard] ${reason}` } };
}

function gitDirFor(path) {
  try {
    return execFileSync('git', ['-C', path, 'rev-parse', '--absolute-git-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { return null; }
}

function currentBranch(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'branch', '--show-current'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { return ''; }
}

// Releases (D91, #355): Claude builds and checks a release itself (npm run release, ops/release/cli.ts) only in a clean
// release worktree: a folder .worktrees/release-<sha7>, detached at that commit, which is on origin/main, with no
// uncommitted changes to tracked files (untracked .tmp/release and node_modules are fine). Anywhere else, in a run the
// guard cannot follow (eval, ssh) and for the reviewer and qa agents it stays refused.
const RELEASE_CMD = /\b(?:npm|pnpm|yarn)\s+(?:run(?:-script)?\s+)?release\b|\b(?:npm|pnpm|yarn)\b[^|;&\n]*\srun(?:-script)?\s+release\b|\b(?:node|tsx|npx|bun|deno|ts-node)(?:\.exe)?\b[^|;&\n]*\bops[\\/]release[\\/](?:cli|make-release)\b/;
const RELEASE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'node', 'tsx', 'npx', 'bun', 'deno', 'ts-node']);
const RELEASE_REASON = 'Cutting a release is an owner-approved step, except in a clean release worktree (D91): ' +
  'git fetch origin && git worktree add --detach .worktrees/release-<sha7> <sha of a commit on origin/main>, then run ' +
  'npm ci, npm run release and verify-release there, with no changes to tracked files. Deploying it still needs a founder\'s yes (D86).';
// The step builds this tree's own release, from clean files: no --allow-dirty, no npm --prefix / -C (pnpm --dir, yarn
// --cwd) to another folder, and the release script named inside the tree (ops/release/..., not an absolute or .. path).
const ownRelease = (s) => !s.args.some((a) => a === '--allow-dirty' ||
    (/^(?:npm|pnpm|yarn)$/.test(s.name) && /^(?:-C|--(?:prefix|cwd|dir)(?:=.*)?)$/.test(a))) &&
  s.args.every((a) => !/ops[\\/]release[\\/]/.test(a) || /^(?:\.[\\/])?ops[\\/]release[\\/]/.test(a));
const gitOut = (dir, args) => {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  } catch { return null; }
};
export function cleanReleaseTree(dir) {
  const m = /(?:^|[\\/])\.worktrees[\\/]release-([0-9a-f]{7,40})$/i.exec(gitOut(dir, ['rev-parse', '--show-toplevel']) ?? '');
  const head = m && gitOut(dir, ['rev-parse', 'HEAD']);
  return Boolean(head && head.startsWith(m[1].toLowerCase()) &&
    gitOut(dir, ['symbolic-ref', '-q', 'HEAD']) === null && // detached
    gitOut(dir, ['merge-base', '--is-ancestor', 'HEAD', 'origin/main']) !== null &&
    gitOut(dir, ['status', '--porcelain', '--untracked-files=no']) === '');
}

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Fallbacks for git commands the word reader cannot see (eval, ssh, backtick tricks): judged by the session cwd.
const GIT_MUTATION = re(GIT + String.raw`(?:add|commit|merge|rebase|reset|checkout|switch|stash(?!\s+(?:list|show)\b)|restore|rm|mv|cherry-pick|apply|am|revert|pull)${SUB_END}`);
const GIT_CHANGES_BRANCH = re(GIT + String.raw`(?:commit|merge|rebase|cherry-pick|am|revert)${SUB_END}`);
// Subcommands that change the current branch of the tree they act on. Also checked: a push of the current branch
// (pushesCurrentBranch; a push that names a task branch is not, and the pre-push hook checks every push) and a pull
// of another branch (pullsOtherBranch; a plain "git pull" of main only syncs it).
const BRANCH_SUBS = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'am', 'revert']);
const MUTATING_SUBS = new Set(['add', 'commit', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'stash', 'restore', 'rm', 'mv', 'cherry-pick', 'apply', 'am', 'revert', 'pull']);

// The lock another live session holds on the worktree at dir, or null (free, stale, ours, or not a worktree).
function heldByOther(dir, me, now) {
  const gitDir = gitDirFor(dir);
  if (!gitDir) return null;
  let held = null;
  try { held = JSON.parse(readFileSync(join(gitDir, LOCK_FILE), 'utf8')); } catch { return null; }
  if (held && held.session_id && held.session_id !== me && now - Date.parse(held.at) < LOCK_STALE_MS) return held;
  return null;
}

// One writer session per worktree: the first session that edits a worktree holds it until it has
// been idle for CLAUDE_WRITER_LOCK_STALE_MIN minutes (default 60) or the lock is released.
// Subagents share their parent's session_id, so they share its lock. take=false only checks.
function writerLock(input, targetDir, now, take) {
  const me = String(input.session_id ?? '');
  const held = heldByOther(targetDir, me, now);
  if (held) {
    return decide('deny', `Another Claude session (${String(held.session_id).slice(0, 8)}, last write ${held.at}) is the writer in ` +
      `${targetDir}. Two sessions never edit the same tree. Use your own worktree: ` +
      `node scripts/dev/task.mjs start <issue#> (or recover <issue#>). If that session is closed, ask the ` +
      `owner to free it by typing: ! node .claude/hooks/guard.mjs release-lock "${targetDir}" (agents cannot free another session's lock).`);
  }
  if (take && me) {
    const gitDir = gitDirFor(targetDir);
    if (gitDir) {
      try { writeFileSync(join(gitDir, LOCK_FILE), JSON.stringify({ session_id: me, at: new Date(now).toISOString(), cwd: targetDir })); } catch { /* best effort */ }
    }
  }
  return null;
}

export function evaluate(mode, input, now = Date.now(), { dryRun = false } = {}) {
  const tool = String(input.tool_name ?? '');
  const ti = input.tool_input ?? {};
  const cwd = input.cwd ?? process.cwd();
  const me = String(input.session_id ?? '');
  const isShell = tool === 'Bash' || tool === 'PowerShell';
  const isMcp = tool.startsWith('mcp__');
  const raw = isShell ? String(ti.command ?? '') : '';
  const cmd = isShell ? commandText(raw) : '';
  const readonly = mode === 'readonly' || (mode === 'project' && READONLY_AGENTS.has(String(input.agent_type ?? '')));
  const lock = (dir, take = true) => writerLock(input, dir, now, take && !dryRun);

  if (readonly) {
    const who = input.agent_type ? `the ${input.agent_type} agent` : 'a read-only agent (reviewer/qa)';
    if (WRITE_TOOLS.has(tool)) return decide('deny', `${tool} is not available to ${who}. Report the change instead.`);
    if (isMcp && !MCP_READ.test(tool)) return decide('deny', `${tool} can change things and ${who} only reads. Report the change instead.`);
    if (isShell) {
      for (const [rule, what] of READONLY_RULES) if (rule.test(cmd)) return decide('deny', `Read-only agent: ${what} is blocked. Report what should change instead.`);
    }
  }

  if (isMcp) return MCP_GIT_WRITE.test(tool) ? decide('deny', MCP_REASON) : null;

  if (isShell) {
    const rawText = withoutSearches(raw);
    for (const [d, rule, reason] of RAW_RULES) if (rule.test(rawText)) return decide(d, reason);
    const cmdText = withoutSearches(cmd);
    for (const [d, rule, reason, kind] of PROJECT_RULES) if (rule.test(kind === 'content' ? cmdText : cmd)) return decide(d, reason);
    // The delete rules again: escapes removed (#391), variables replaced (#394), paths written from the start folder (#398).
    // The contents-API rules too, for a curl or Invoke-RestMethod endpoint in a variable or written with an escape (#52).
    const copies = deleteCheckCopies(raw);
    const fromStart = [raw, ...copies].map((c) => startRelativeCopy(c, cwd)).filter(Boolean);
    for (const copy of new Set([...copies, ...fromStart])) {
      const [copyRaw, copyCmd] = [withoutSearches(copy), commandText(copy)];
      for (const [d, rule, reason] of RAW_RULES) if (reason === DELETE_REASON && rule.test(copyRaw)) return decide(d, reason);
      for (const [d, rule, reason] of PROJECT_RULES) if ((reason === DELETE_REASON || reason === CONTENTS_REASON) && rule.test(copyCmd)) return decide(d, reason);
    }
    const steps = walk(raw, cwd);

    // A release only in a clean release worktree (D91): every step that builds or checks one must run in one.
    if (RELEASE_CMD.test(cmd)) {
      const builds = steps.filter((s) => RELEASE_RUNNERS.has(s.name) && RELEASE_CMD.test([s.name, ...s.args].join(' ')));
      if (readonly || !builds.length || !builds.every((s) => ownRelease(s) && cleanReleaseTree(s.dir))) return decide('deny', RELEASE_REASON);
    }

    // A contents-API write read from the command's words (#20), also with escapes removed and variables replaced.
    if ([steps, ...copies.map((c) => walk(c, cwd))].some((ss) => ss.some(writesContents))) return decide('deny', CONTENTS_REASON);

    // Writing into a git dir's hooks or config could switch the pre-push hook off; reading is fine, and so is the installer.
    if (GIT_INTERNAL.test(raw)) {
      const reads = steps.every((s) => READ_NAMES.has(s.name) ||
        (s.name === 'git' && GIT_READ_SUBS.has(gitCall(s, cwd).sub)) ||
        (s.name === 'node' && s.args.some((a) => /(?:^|[\\/])install-git-hooks\.mjs$/.test(a))));
      if (!reads || REDIRECT.test(raw) || steps.some((s) => s.redirects.length)) {
        return decide('deny', 'Changing git hooks or git configuration files is blocked. The pre-push hook is installed only by ' +
          'node .claude/hooks/install-git-hooks.mjs (or by the owner).');
      }
    }

    // A session frees only its own writer lock; a closed session's lock is freed by the owner with "! ...".
    for (const s of steps) {
      const k = s.args.findIndex((a) => /(?:^|[\\/])guard\.mjs$/.test(a));
      if (s.name === 'node' && k >= 0 && s.args[k + 1] === 'release-lock') {
        const target = expandPath(s.args[k + 2] ?? '.', s.dir) ?? s.dir;
        const held = heldByOther(target, me, now);
        if (held) {
          return decide('deny', `Only the session that holds a worktree's writer lock may free it; ${target} is held by ` +
            `${String(held.session_id).slice(0, 8)} (last write ${held.at}). If that session is closed, the owner frees it by typing: ` +
            `! node .claude/hooks/guard.mjs release-lock "${target}"`);
        }
      }
    }

    // Branch and lock checks use the tree each git command acts on: git -C <dir>, cd <dir> && git ..., else cwd.
    const calls = steps.map((s) => gitCall(s, cwd)).filter(Boolean);
    const branchDirs = new Set(calls.filter((c) => BRANCH_SUBS.has(c.sub) || pushesCurrentBranch(c) || pullsOtherBranch(c)).map((c) => c.dir));
    const mutDirs = new Set(calls.filter((c) => MUTATING_SUBS.has(c.sub) && !(c.sub === 'stash' && /^(?:list|show)$/.test(c.rest[0] ?? ''))).map((c) => c.dir));
    if (!branchDirs.size && GIT_CHANGES_BRANCH.test(cmd)) branchDirs.add(cwd);
    if (!mutDirs.size && GIT_MUTATION.test(cmd)) mutDirs.add(cwd);
    for (const d of branchDirs) {
      const b = currentBranch(d);
      if (PROTECTED.includes(b)) return decide('deny', `The tree ${d} is on ${b}. Changing ${b} needs the owner; create a task branch first.`);
    }
    for (const d of mutDirs) { const r = lock(d); if (r) return r; }
    // Shell file writes (redirects, sed -i, rm, Set-Content, npm install, ...) may not land in another session's tree:
    // each path the command writes to is checked against the lock of the tree that holds it. When no path can be read
    // from the command (eval, ssh, an interpreter's own writes), the folders its commands run in are checked.
    if (SHELL_WRITES.some((r) => r.test(cmd))) {
      const dirs = new Set();
      for (const s of steps) for (const t of writeTargets(s)) dirs.add(lockDirFor(t, s.dir));
      if (!dirs.size) for (const s of steps.length ? steps : [{ dir: cwd }]) dirs.add(s.dir);
      for (const d of [...dirs].slice(0, 16)) { const r = lock(d, false); if (r) return r; }
    }
    return null;
  }

  if (WRITE_TOOLS.has(tool)) {
    const p = ti.file_path ?? ti.notebook_path;
    if (!p) return null;
    if (basename(String(p).replace(/\\/g, '/')).toLowerCase() === LOCK_FILE) return decide('deny', LOCK_REASON);
    if (GIT_INTERNAL_PATH.test(resolve(cwd, p))) {
      return decide('deny', 'Editing git hooks or git configuration files is blocked. The pre-push hook is installed only by ' +
        'node .claude/hooks/install-git-hooks.mjs (or by the owner).');
    }
    let dir = dirname(resolve(cwd, p));
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    return lock(dir);
  }
  return null;
}

function main() {
  const mode = process.argv[2];
  if (mode === 'release-lock') {
    const gd = gitDirFor(resolve(process.argv[3] ?? '.'));
    if (gd) rmSync(join(gd, LOCK_FILE), { force: true });
    console.log(gd ? `released ${join(gd, LOCK_FILE)}` : 'not a git worktree');
    return;
  }
  if (mode === 'check') {
    console.log(JSON.stringify(evaluate(process.argv[3], JSON.parse(process.argv[4] ?? '{}'), Date.now(), { dryRun: true })));
    return;
  }
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return; }
  const out = evaluate(mode, input);
  if (out) process.stdout.write(JSON.stringify(out));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
