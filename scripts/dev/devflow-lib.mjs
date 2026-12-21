// Pure logic for scripts/dev/task.mjs, scripts/dev/check-repo.mjs and the task runner (.claude/supervisor): no git and
// no file system. The GitHub parts (the claim protocol, open pull requests, the runner queue) take a `gh` runner as an
// argument, so the same code serves task.mjs (the gh CLI) and the supervisor (its configured ghBin) and is tested with a
// fake. Tested by test/devflow.task.test.ts, test/devflow.check-repo.test.ts and test/devflow.supervisor.test.ts. The
// names come from CONTRIBUTING.md.

// ---- shared names --------------------------------------------------------------------------------
export const SUBSYSTEMS = {
  cloud: ['src/cloud/**', 'test/cloud.*'],
  worker: ['src/worker/**', 'test/worker.*'],
  inventory: ['src/inventory-agent/**', 'test/inventory*'],
  shared: ['src/shared/**', 'test/shared.*'],
  testmarket: ['src/testmarket/**', 'test/testmarket.*'],
  infrastructure: ['src/infrastructure/**', 'test/infrastructure.*'],
  ops: ['src/ops/**', 'ops/**', 'test/ops.*'],
  extension: ['test/fixtures/extensions/**', 'ops/release/**'],
  'ai-training': ['ai-training/**'],
  devflow: ['.claude/**', 'scripts/dev/**', '.github/**', 'test/devflow.*', 'CONTRIBUTING.md'],
};

// A change to one of these must be named in the Scope block's `interfaces:` line and coordinated on the other PR.
export const SHARED_INTERFACES = {
  'src/shared': ['src/shared/**'],
  migrations: ['**/migrations/**'],
  'package.json': ['package.json', 'package-lock.json'],
  '.github': ['.github/**'],
  '.claude': ['.claude/**'],
  'ops/release': ['ops/release/**'],
};

export const LABELS = [
  ['status:in-progress', 'fbca04', 'Claimed: a session is working on it (draft PR with a Scope block)'],
  ['status:blocked', 'b60205', 'Waits on a dependency, a decision or access; reason on the PR'],
  ['status:needs-review', '0e8a16', 'Ready for review; a founder merges'],
  ['type:backlog', 'c5def5', 'Queued work, not claimed yet'],
  ['type:follow-up', 'bfd4f2', 'Found during another task'],
  ['type:owner-decision', 'd93f0b', 'Needs a founder decision before work starts'],
  ...Object.keys(SUBSYSTEMS).map((s) => [`subsystem:${s}`, '0052cc', `Subsystem: ${s} (see CONTRIBUTING.md)`]),
  ['production-critical', 'e11d21', 'Touches production paths: ops, migrations, deploy, guard, release pins'],
  ['runner', '6f42c1', 'Task for the supervisor (task runner)'],
  ['rehearsal', 'ededed', 'Devflow rehearsal item; closed afterwards'],
  ['full-ci', '1d76db', 'Adding it runs the full Linux tests (and the VM rehearsal for box files): about 80 Actions minutes'],
];

// Branches no task tool commits to, checkpoints on, merges into or syncs.
export const PROTECTED_BRANCHES = ['main', 'dev/m0-lean-slice', 'consolidation/candidate', 'staging/program'];

// ---- paths and globs -----------------------------------------------------------------------------
export const toPosix = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');

// ** = any number of folders, * = anything but a slash, ? = one character. A glob without a slash and without a
// wildcard also matches as a folder prefix ("src" matches src/x.ts).
export function globToRegExp(glob) {
  const g = toPosix(glob.trim());
  let src = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      i++;
      if (g[i + 1] === '/') { i++; src += '(?:.*/)?'; } else src += '.*';
    } else if (c === '*') src += '[^/]*';
    else if (c === '?') src += '[^/]';
    else src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const folder = /[*?]/.test(g) ? '' : '(?:/.*)?';
  return new RegExp(`^${src.replace(/\/$/, '')}${folder}$`);
}

export const matchesAny = (path, globs) => globs.some((g) => globToRegExp(g).test(toPosix(path)));

// The part of a glob before its first wildcard: "src/worker/inbox/**" -> "src/worker/inbox/".
export const staticPrefix = (glob) => toPosix(glob).split(/[*?[]/)[0];

// Two globs may cover a common file when one's static prefix starts with the other's.
export function globsMayOverlap(a, b) {
  const pa = staticPrefix(a), pb = staticPrefix(b);
  if (!/[*?]/.test(a) && !/[*?]/.test(b)) return toPosix(a) === toPosix(b) || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
  return pa.startsWith(pb) || pb.startsWith(pa);
}

export function subsystemsFor(paths) {
  const out = new Set();
  for (const p of paths) for (const [name, globs] of Object.entries(SUBSYSTEMS)) if (matchesAny(p, globs)) out.add(name);
  return out;
}

export function interfacesFor(paths) {
  const out = new Map();
  for (const p of paths) {
    for (const [name, globs] of Object.entries(SHARED_INTERFACES)) {
      if (matchesAny(p, globs)) out.set(name, [...(out.get(name) ?? []), toPosix(p)]);
    }
  }
  return out;
}

// ---- issues, branches, PR bodies -----------------------------------------------------------------
export function slugify(title, max = 40) {
  const words = String(title).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  let slug = '';
  for (const w of words) {
    const next = slug ? `${slug}-${w}` : w;
    if (next.length > max) break;
    slug = next;
  }
  return slug || (words[0] ?? 'task').slice(0, max);
}

export const branchFor = (issue, slug) => `task/${issue}-${slug}`;
export const worktreeNameFor = (branch) => toPosix(branch).replace(/^task\//, '').replace(/\//g, '-');
export const issueFromBranch = (branch) => { const m = /^task\/(\d+)-/.exec(String(branch ?? '')); return m ? Number(m[1]) : null; };

export function issuesClosedBy(body) {
  const out = new Set();
  for (const m of String(body ?? '').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi)) out.add(Number(m[1]));
  return [...out];
}

// GitHub closes an issue when a commit that reaches the default branch has a closing keyword right before a reference
// to it. PRs merge with merge commits, so every commit on a task branch, and the PR title (the merge commit's body),
// reaches main: a closing keyword there closes the issue even when the PR body says the PR is only part of it (#430).
// Only the PR body may close an issue. "issue" between the keyword and the reference keeps the link and stops the close.
const CLOSING_REF = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)([\s:]*)(?=(?:[\w.-]+\/[\w.-]+)?#\d|https?:\/\/github\.com\/)/gi;
export const withoutClosingKeywords = (text) => String(text ?? '').replace(CLOSING_REF, (_, kw, sep) => `${kw}${sep || ' '}issue `);

const SCOPE_KEYS = ['subsystems', 'paths', 'interfaces', 'migrations'];

// The `## Scope` block of a PR body (code fences allowed). Each line is "key: a, b". "none", "tbd" and an empty value
// give an empty list; a note after " — ", " - " or " (" is dropped from each entry ("src/shared/x.ts — coordinated in
// #123" -> "src/shared/x.ts"). found=false when the block is missing.
export function parseScope(body) {
  const scope = { found: false, subsystems: [], paths: [], interfaces: [], migrations: [], notes: {} };
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^#{2,3}\s+Scope\s*$/i.test(l.trim()));
  if (start < 0) return scope;
  scope.found = true;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (/^#{1,3}\s/.test(l)) break;
    const m = /^[-*]?\s*(subsystems|paths|interfaces|migrations)\s*:\s*(.*)$/i.exec(l);
    if (!m) continue;
    const key = m[1].toLowerCase();
    scope.notes[key] = m[2].trim();
    scope[key] = m[2].split(',').map((x) => x.replace(/`/g, '').split(/\s+(?:—|–|-|\()\s*/)[0].trim())
      .filter((x) => x && !/^(?:none|tbd|n\/a|-)$/i.test(x));
  }
  return scope;
}

export function renderScope({ subsystems = [], paths = [], interfaces = [], migrations = [] } = {}) {
  const v = (a, empty = 'none') => (a.length ? a.join(', ') : empty);
  return ['## Scope', `subsystems: ${v(subsystems, 'tbd')}`, `paths: ${v(paths, 'tbd')}`,
    `interfaces: ${v(interfaces)}`, `migrations: ${v(migrations)}`].join('\n');
}

// Replace (or append) the Scope block of a PR body.
export function withScope(body, scope) {
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{2,3}\s+Scope\s*$/i.test(l.trim()));
  if (start < 0) return `${text.trimEnd()}\n\n${renderScope(scope)}\n`;
  let end = start + 1;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end].trim())) end++;
  return [...lines.slice(0, start), ...renderScope(scope).split('\n'), '', ...lines.slice(end)].join('\n');
}

export function specMessage({ issue, title, scope, base, baseSha, login, host }) {
  return [`spec(#${issue}): ${withoutClosingKeywords(title)}`, '', `Issue: #${issue}`, '', renderScope(scope), '',
    `Base: origin/${base} @ ${String(baseSha).slice(0, 12)}`, `Claimed by: ${login || 'unknown'}${host ? ` on ${host}` : ''}`,
    'Lifecycle: CONTRIBUTING.md (checkpoint every 10-15 minutes; a founder merges).'].join('\n');
}

export const prTitle = ({ issue, title }) => `${withoutClosingKeywords(title)} (#${issue})`;

export function prBody({ issue, title, scope, base, baseSha, login, host }) {
  return [`Closes #${issue}`, '', `**Task:** ${title}`, '', renderScope(scope), '',
    '## Status', `- Claimed by ${login || 'unknown'}${host ? ` on ${host}` : ''}; base \`origin/${base}\` @ \`${String(baseSha).slice(0, 12)}\`.`,
    '- Draft until `node scripts/dev/task.mjs finish` passes. Blockers, scope changes and dependencies are recorded as PR comments.',
    '', '## Verification (real output)', '_Filled in by `task.mjs finish`._', '',
    'A founder merges; AI never merges. See CONTRIBUTING.md.'].join('\n');
}

// ---- migrations ----------------------------------------------------------------------------------
// Folders named "migrations" among the paths; a migration is a file directly inside one whose name starts with digits.
export function findMigrationDirs(paths) {
  const dirs = new Set();
  for (const p of paths.map(toPosix)) {
    const parts = p.split('/');
    for (let i = 0; i < parts.length - 1; i++) if (parts[i] === 'migrations') dirs.add(parts.slice(0, i + 1).join('/'));
  }
  return [...dirs].sort();
}

export function migrationOf(path, dirs) {
  const p = toPosix(path);
  const slash = p.lastIndexOf('/');
  const dir = p.slice(0, slash), file = p.slice(slash + 1);
  if (!dirs.includes(dir)) return null;
  const m = /^(\d+)[_.-]/.exec(file);
  return m ? { dir, number: Number(m[1]), file, path: p } : null;
}

// A declared entry ("0047_add_x.sql", "0047") to its number, or null.
export const declaredMigrationNumber = (entry) => { const m = /^(\d+)/.exec(String(entry).trim()); return m ? Number(m[1]) : null; };

// Duplicate numbers inside each migrations folder of one tree (check-repo).
export function duplicateMigrationNumbers(paths) {
  const dirs = findMigrationDirs(paths);
  const seen = new Map();
  for (const p of paths) {
    const m = migrationOf(p, dirs);
    if (!m) continue;
    const key = `${m.dir}#${m.number}`;
    seen.set(key, [...(seen.get(key) ?? []), m.path]);
  }
  return [...seen.entries()].filter(([, files]) => files.length > 1).map(([key, files]) => ({ dir: key.split('#')[0], number: Number(key.split('#')[1]), files }));
}

// ---- overlap -------------------------------------------------------------------------------------
// mine:   { issue, branch, files: [{ path, change }], scope }       change: ADDED | MODIFIED | DELETED | RENAMED
// others: [{ number, branch, author, title, issues: [n], files: [{ path, change }], scope }]
// basePaths: every file in origin/<base> (for migration numbers already taken there).
// Returns { blocking, warnings, notes, code } with code 2 = blocking, 1 = warnings, 0 = clear.
export function overlapReport(mine, others, { basePaths = [] } = {}) {
  const blocking = [], warnings = [], notes = [];
  const allPaths = [...basePaths, ...mine.files.map((f) => f.path), ...others.flatMap((o) => o.files.map((f) => f.path))];
  const dirs = findMigrationDirs(allPaths);
  const myPaths = mine.files.map((f) => toPosix(f.path));
  const myScope = mine.scope ?? parseScope('');
  const mySubs = new Set([...myScope.subsystems, ...subsystemsFor(myPaths)]);
  const myIfaces = interfacesFor([...myPaths, ...myScope.paths.map(staticPrefix)]);
  const addedMigrations = (files) => files.filter((f) => f.change === 'ADDED').map((f) => migrationOf(f.path, dirs)).filter(Boolean);
  const myMigrations = addedMigrations(mine.files);
  const myDeclared = myScope.migrations.map(declaredMigrationNumber).filter((n) => n != null);

  // Migration numbers already used in the base.
  const baseNumbers = new Map();
  for (const p of basePaths) { const m = migrationOf(p, dirs); if (m) baseNumbers.set(`${m.dir}#${m.number}`, m.path); }
  for (const m of myMigrations) {
    const taken = baseNumbers.get(`${m.dir}#${m.number}`);
    if (taken && taken !== m.path) blocking.push(`migration number ${m.number} in ${m.dir} is already used on the base by ${taken}: renumber ${m.file} to the next free number`);
  }

  // Undeclared shared-interface touches in this branch.
  const declaredIfaces = myScope.interfaces.join(' ');
  for (const [name, files] of myIfaces) {
    const named = myScope.interfaces.some((i) => matchesAny(i, SHARED_INTERFACES[name]) || i === name) || declaredIfaces.includes(name) ||
      (name === 'migrations' && myScope.migrations.length > 0);
    if (!named && files.some((f) => myPaths.includes(f))) {
      warnings.push(`this branch changes the shared interface ${name} (${files.slice(0, 3).join(', ')}) but the Scope block's interfaces: line does not name it`);
    }
  }

  for (const o of others) {
    const tag = `#${o.number} (${o.branch}${o.author ? `, ${o.author}` : ''})`;
    const oPaths = o.files.map((f) => toPosix(f.path));
    const oScope = o.scope ?? parseScope('');

    if (mine.issue != null && (o.issues.includes(mine.issue) || issueFromBranch(o.branch) === mine.issue)) {
      blocking.push(`issue #${mine.issue} is already claimed by ${tag}`);
    }

    const same = myPaths.filter((p) => oPaths.includes(p));
    if (same.length) warnings.push(`same files as ${tag}: ${same.slice(0, 8).join(', ')}${same.length > 8 ? ` and ${same.length - 8} more` : ''}`);
    const inTheirScope = myPaths.filter((p) => !same.includes(p) && oScope.paths.length && matchesAny(p, oScope.paths));
    const theirsInMine = oPaths.filter((p) => !same.includes(p) && myScope.paths.length && matchesAny(p, myScope.paths));
    const scopes = myScope.paths.flatMap((a) => oScope.paths.filter((b) => globsMayOverlap(a, b)).map((b) => `${a} ~ ${b}`));
    if (inTheirScope.length || theirsInMine.length || (scopes.length && !same.length)) {
      const what = [...inTheirScope.map((p) => `${p} (in their paths)`), ...theirsInMine.map((p) => `${p} (theirs, in your paths)`), ...scopes].slice(0, 6);
      warnings.push(`declared scope overlaps ${tag}: ${what.join(', ')}`);
    }

    const oIfaces = interfacesFor([...oPaths, ...oScope.paths.map(staticPrefix)]);
    for (const [name] of myIfaces) {
      if (oIfaces.has(name) && name !== 'migrations') warnings.push(`both touch the shared interface ${name}: coordinate with ${tag} (name it in interfaces: and comment on that PR)`);
    }

    const oMigrations = addedMigrations(o.files);
    const oDeclared = oScope.migrations.map(declaredMigrationNumber).filter((n) => n != null);
    for (const m of myMigrations) {
      const clash = oMigrations.find((x) => x.dir === m.dir && x.number === m.number);
      if (clash) blocking.push(`migration number ${m.number} is also added by ${tag} (${clash.file}): the later PR renumbers`);
      else if (oDeclared.includes(m.number)) blocking.push(`migration number ${m.number} is declared by ${tag}: the later PR renumbers`);
    }
    for (const n of myDeclared) {
      if (!myMigrations.some((m) => m.number === n) && (oDeclared.includes(n) || oMigrations.some((x) => x.number === n))) {
        blocking.push(`declared migration number ${n} is also used by ${tag}: take the next free number`);
      }
    }

    const oSubs = new Set([...oScope.subsystems, ...subsystemsFor(oPaths)]);
    const subs = [...mySubs].filter((s) => oSubs.has(s));
    if (subs.length && !same.length) notes.push(`same subsystem as ${tag}: ${subs.join(', ')} (no shared files)`);
  }
  for (const n of myDeclared) {
    for (const [key, taken] of baseNumbers) {
      if (Number(key.split('#')[1]) === n && !myMigrations.some((m) => m.number === n)) blocking.push(`declared migration number ${n} is already used on the base by ${taken}`);
    }
  }
  const uniq = (a) => [...new Set(a)];
  const out = { blocking: uniq(blocking), warnings: uniq(warnings), notes: uniq(notes) };
  return { ...out, code: out.blocking.length ? 2 : out.warnings.length ? 1 : 0 };
}

// "A\tpath", "M\tpath", "R100\told\tnew" (git diff --name-status) and porcelain lines to { path, change }.
export function filesFromNameStatus(text) {
  const out = [];
  for (const line of String(text).split('\n').filter(Boolean)) {
    const [st, a, b] = line.split('\t');
    const change = st.startsWith('A') ? 'ADDED' : st.startsWith('D') ? 'DELETED' : st.startsWith('R') ? 'RENAMED' : 'MODIFIED';
    out.push({ path: toPosix(b ?? a), change: change === 'RENAMED' ? 'ADDED' : change });
  }
  return out;
}

export function filesFromPorcelain(text) {
  const out = [];
  for (const line of String(text).split('\n').filter(Boolean)) {
    const st = line.slice(0, 2), rest = line.slice(3);
    const path = rest.includes(' -> ') ? rest.split(' -> ')[1] : rest;
    const change = st === '??' || st.includes('A') ? 'ADDED' : st.includes('D') ? 'DELETED' : st.includes('R') ? 'ADDED' : 'MODIFIED';
    out.push({ path: toPosix(path.replace(/^"|"$/g, '')), change });
  }
  return out;
}

// The paths `git add -A --` should take from `git status --porcelain` output: every changed path except a deletion that
// git rm already staged (index status D). Such a path is in neither the index nor the working tree, so git refuses it as
// a pathspec (#346); its deletion is already in the index and is committed as it is. Each path once, in order.
export function pathsToStage(text) {
  const out = new Set();
  for (const line of String(text).split('\n').filter(Boolean)) {
    if (line[0] === 'D') continue;
    out.add(filesFromPorcelain(line)[0].path);
  }
  return [...out];
}

// Committed changes plus uncommitted ones; the later entry wins for a path changed in both.
export function mergeFileLists(...lists) {
  const m = new Map();
  for (const list of lists) {
    for (const f of list) {
      const prev = m.get(f.path);
      m.set(f.path, prev?.change === 'ADDED' && f.change === 'MODIFIED' ? prev : f);
    }
  }
  return [...m.values()];
}

// ---- secrets -------------------------------------------------------------------------------------
const SAFE_ENV = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i;
const SECRET_FILES = [
  [/(?:^|\/)\.env(?:\.[^/]*)?$/i, 'an .env file'],
  [/\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i, 'a key or certificate file'],
  [/(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i, 'an SSH key'],
  [/(?:^|\/)(?:credentials|service-account|client_secret)[^/]*\.json$/i, 'a credentials file'],
  [/(?:^|\/)secrets?\.(?:env|json|ya?ml|txt)$/i, 'a secrets file'],
  [/(?:^|\/)\.(?:npmrc|netrc|pgpass)$/i, 'a credentials dotfile'],
  [/(?:^|\/)\.dreidas(?:-secrets|-live-verify)?\//i, 'a file from a local secrets folder'],
  [/(?:^|\/)(?:cookies?|storage-state|storageState)[^/]*\.json$/i, 'browser session data'],
];
export function secretFileReason(path) {
  const p = toPosix(path);
  if (SAFE_ENV.test(p)) return null;
  for (const [re, why] of SECRET_FILES) if (re.test(p)) return why;
  return null;
}

// Test fixtures use obviously fake values ("sk-test-...", "...PRIVATE KEY-----\nMIIstub"); those are not reported.
const FAKE = String.raw`(?!(?:ant-|proj-)?(?:test|fake|dummy|example|stub|placeholder|x{3}))`;
const SECRET_PATTERNS = [
  // A PEM header alone on its line (a key file), or followed by real key material (a key inside JSON or a string).
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----(?:["',]?\s*$|(?:\\\\?n|\s)+[A-Za-z0-9+/=]{40,})/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Anthropic key', new RegExp(String.raw`\bsk-ant-${FAKE}[A-Za-z0-9_-]{20,}`)],
  ['OpenAI key', new RegExp(String.raw`\bsk-${FAKE}(?:proj-)?[A-Za-z0-9_-]{32,}`)],
  ['Stripe live key', /\b[rs]k_live_[A-Za-z0-9]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  // NAME_TOKEN=literal in an env-style line; $VAR, ${VAR}, <placeholder>, regexes and test values are not literals.
  ['secret assignment', /^\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*=\s*["']?(?![$<{]|changeme|example|dummy|test|fake|xxx|\*\*\*)[A-Za-z0-9_\-+/=.]{12,}["']?\s*(?:#.*)?$/],
];

// Findings for text being committed: [{ name, line }]. The matched text is never returned, so it is never printed.
export function secretFindings(text) {
  const out = [];
  String(text).split('\n').forEach((line, i) => {
    for (const [name, re] of SECRET_PATTERNS) if (re.test(line)) { out.push({ name, line: i + 1 }); break; }
  });
  return out;
}

// Added lines of a unified diff, by file: { path: 'text\n...' }.
export function addedLinesByFile(diff) {
  const out = {};
  let file = null;
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); if (file === '/dev/null') file = null; continue; }
    if (file && line.startsWith('+') && !line.startsWith('+++')) out[file] = `${out[file] ?? ''}${line.slice(1)}\n`;
  }
  return out;
}

// ---- time and CI ---------------------------------------------------------------------------------
export function fmtAge(ms) {
  if (ms == null || Number.isNaN(ms)) return '?';
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h${m % 60 ? `${m % 60}m` : ''}` : `${Math.floor(h / 24)}d`;
}

export const ciLabel = (state) => ({ SUCCESS: 'pass', FAILURE: 'fail', ERROR: 'fail', PENDING: 'running', EXPECTED: 'waiting' }[state] ?? 'none');

// PRs with no push in `hours`, and in-progress issues with no PR after `issueHours`.
export function staleItems({ prs, issues, now, hours = 24, issueHours = 2 }) {
  const old = (iso, h) => iso && now - Date.parse(iso) > h * 3600_000;
  const claimed = new Set(prs.flatMap((p) => [...p.issues, issueFromBranch(p.branch)]).filter((n) => n != null));
  return {
    prs: prs.filter((p) => old(p.lastPush, hours)).map((p) => ({ ...p, idle: fmtAge(now - Date.parse(p.lastPush)), takeover: old(p.lastPush, 72) })),
    issues: issues.filter((i) => !claimed.has(i.number) && old(i.updatedAt, issueHours)).map((i) => ({ ...i, idle: fmtAge(now - Date.parse(i.updatedAt)) })),
  };
}

// ---- targeted tests ------------------------------------------------------------------------------
// Test files to run for a change: changed test files, plus test files whose text names a changed source file
// (its folder and name without extension, "cloud/server", or a script's file name, "guard.mjs").
export function targetedTests(changed, tests, readTest, max = 25) {
  const picked = new Set(changed.filter((p) => /^test\/.*\.test\.ts$/.test(p)));
  const sources = changed.filter((p) => !p.startsWith('test/') && /\.(?:ts|mts|mjs|js|tsx)$/.test(p));
  const needles = sources.map((p) => {
    const parts = toPosix(p).split('/');
    const file = parts.pop();
    const stem = file.replace(/\.[^.]+$/, '');
    return [parts.length ? `${parts[parts.length - 1]}/${stem}` : stem, /\.m?js$/.test(file) ? file : null].filter(Boolean);
  });
  for (const t of tests) {
    if (picked.has(t) || !needles.length) continue;
    const text = readTest(t);
    if (needles.some((n) => n.some((x) => text.includes(x)))) picked.add(t);
  }
  const all = [...picked].sort();
  return { files: all.slice(0, max), dropped: all.slice(max) };
}

// ---- repository checks (check-repo.mjs) ----------------------------------------------------------
export function duplicateDecisionIds(paths) {
  const seen = new Map();
  for (const p of paths.map(toPosix)) {
    const m = /^docs\/decisions\/D0*(\d+)[-_.]/i.exec(p);
    if (!m) continue;
    seen.set(Number(m[1]), [...(seen.get(Number(m[1])) ?? []), p]);
  }
  return [...seen.entries()].filter(([, f]) => f.length > 1).map(([id, files]) => ({ id: `D${String(id).padStart(3, '0')}`, files }));
}

// Relative paths a markdown document names: link targets and backticked words that look like paths. A backticked
// word counts when its first folder is a top-level entry of the repo, it starts with ./ or ../, or it is a bare file
// name with an extension (then any file with that name satisfies it). Placeholders (<x>, {x}, $X, ...), globs past
// their static prefix, URLs and commands (words with spaces) are skipped.
export function referencedPaths(markdown, topLevel) {
  const out = [];
  const text = String(markdown);
  const clean = (s) => s.trim().replace(/^<|>$/g, '').replace(/[#?].*$/, '').replace(/:\d+(?:-\d+)?$/, '').replace(/[.,;:)]+$/, '');
  const skip = (s) => !s || /^[a-z][\w+.-]*:\/\//i.test(s) || /^(?:mailto|node|npm|git|gh):/i.test(s) || /[<>{}$|\s"']|\.\.\.|^-|^@|^~|^\//.test(s);
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const p = clean(m[1]);
    if (!skip(p) && !p.startsWith('#')) out.push({ path: p, kind: 'link' });
  }
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    let p = clean(m[1]);
    if (skip(p)) continue;
    // A glob claims only that its folder exists: test/e2e.* -> test, src/x/** -> src/x.
    if (/[*?]/.test(p)) { const s = staticPrefix(p); p = s.slice(0, s.lastIndexOf('/') + 1).replace(/\/$/, ''); if (!p.includes('/')) continue; }
    const first = p.split('/')[0];
    if (p.startsWith('./') || p.startsWith('../') || (p.includes('/') && topLevel.has(first))) out.push({ path: p.replace(/\/$/, ''), kind: 'code' });
    else if (!p.includes('/') && /^[\w.-]+\.(?:md|mjs|js|ts|json|ya?ml|sh|ps1|sql|txt)$/i.test(p)) out.push({ path: p, kind: 'name' });
  }
  return out;
}

// Developer absolute paths: a Windows or Git Bash user folder, a macOS user folder or a Linux home folder.
const ABS = [
  new RegExp(String.raw`(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]+Users[\\/]`, 'i'),
  new RegExp(String.raw`(?:^|[\s"'` + '`' + String.raw`(=,\[])/[a-zA-Z]/Users/`),
  new RegExp(String.raw`(?:^|[\s"'` + '`' + String.raw`(=,\[])/Users/[A-Za-z]`),
  new RegExp(String.raw`(?:^|[\s"'` + '`' + String.raw`(=,\[])/home/[A-Za-z]`),
];
export function absolutePathLines(text) {
  const out = [];
  String(text).split('\n').forEach((line, i) => { if (ABS.some((re) => re.test(line))) out.push(i + 1); });
  return out;
}

export const ABS_PATH_SCOPE = ['CLAUDE.md', 'AGENTS.md', '.claude/**', 'scripts/dev/**', 'docs/dev/**'];
export const ABS_PATH_EXCLUDE = ['.claude/supervisor/**'];
export const REFERENCE_DOCS = ['CLAUDE.md', 'AGENTS.md', 'docs/README.md', 'docs/dev/DEVELOPER_START_HERE.md'];

// ---- GitHub through an injected runner -----------------------------------------------------------
// gh(args, { input, timeout }) -> { code, out, err }: task.mjs passes the gh CLI, the supervisor its configured ghBin,
// the tests a fake. Nothing below starts a process itself.
export class GhError extends Error {
  constructor(what, r) { super(`gh ${what} failed: ${r?.err || r?.out || `exit ${r?.code}`}`); this.result = r; }
}
function ghOut(gh, args, opts = {}, what = args.slice(0, 3).join(' ')) {
  const r = gh(args, opts);
  if (r.code !== 0) throw new GhError(what, r);
  return r.out ?? '';
}
const ghJsonOut = (gh, args, opts, what) => JSON.parse(ghOut(gh, args, opts, what) || 'null');

// Open pull requests with their files and Scope blocks (task.mjs status, overlap, start; the runner's scope check).
export const PR_QUERY = `query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){
pullRequests(states:OPEN,first:40,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor}
nodes{number title url isDraft headRefName baseRefName updatedAt body author{login} labels(first:20){nodes{name}}
commits(last:1){nodes{commit{oid committedDate statusCheckRollup{state}}}} files(first:100){totalCount nodes{path changeType}}}}}}`;

const CHANGE = { ADDED: 'ADDED', COPIED: 'ADDED', RENAMED: 'ADDED', DELETED: 'DELETED', added: 'ADDED', copied: 'ADDED', renamed: 'ADDED', removed: 'DELETED' };

export function prFromNode(n) {
  const c = n.commits?.nodes?.[0]?.commit ?? {};
  const issues = new Set(issuesClosedBy(n.body));
  const bi = issueFromBranch(n.headRefName);
  if (bi != null) issues.add(bi);
  return {
    number: n.number, title: n.title, url: n.url, draft: Boolean(n.isDraft), branch: n.headRefName, base: n.baseRefName,
    author: n.author?.login ?? '?', updatedAt: n.updatedAt, lastPush: c.committedDate ?? n.updatedAt, ci: ciLabel(c.statusCheckRollup?.state),
    labels: (n.labels?.nodes ?? []).map((l) => l.name), body: n.body ?? '', scope: parseScope(n.body), issues: [...issues],
    files: (n.files?.nodes ?? []).map((f) => ({ path: f.path, change: CHANGE[f.changeType] ?? 'MODIFIED' })), filesTotal: n.files?.totalCount ?? 0,
  };
}

export function openPRs(gh, slug) {
  const [owner, name] = String(slug).split('/');
  const out = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const args = ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-f', `query=${PR_QUERY}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const data = ghJsonOut(gh, args, { timeout: 30_000 }, 'api graphql (open pull requests)');
    const prs = data?.data?.repository?.pullRequests;
    for (const n of prs?.nodes ?? []) out.push(prFromNode(n));
    if (!prs?.pageInfo?.hasNextPage) break;
    cursor = prs.pageInfo.endCursor;
  }
  for (const p of out.filter((x) => x.filesTotal > x.files.length)) {
    const r = gh(['api', `repos/${slug}/pulls/${p.number}/files`, '--paginate', '--jq', '.[] | [.filename, .status] | @tsv'], { timeout: 60_000 });
    if (r.code === 0) p.files = r.out.split('\n').filter(Boolean).map((l) => { const [path, st] = l.split('\t'); return { path, change: CHANGE[st] ?? 'MODIFIED' }; });
  }
  return out;
}

// ---- issues and comments --------------------------------------------------------------------------
const COMMENT_JQ = '.[] | {id, author: .user.login, body, createdAt: .created_at, updatedAt: .updated_at}';

export function readIssue(gh, slug, issue) {
  const i = ghJsonOut(gh, ['api', `repos/${slug}/issues/${issue}`], {}, `api issues/${issue}`);
  return { number: i.number, title: i.title ?? '', body: i.body ?? '', state: String(i.state ?? '').toUpperCase(), author: i.user?.login ?? null,
    labels: (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)), assignees: (i.assignees ?? []).map((a) => a.login),
    url: i.html_url ?? null, updatedAt: i.updated_at ?? null, isPr: Boolean(i.pull_request) };
}

/** Every comment of an issue, oldest first: [{ id, author, body, createdAt, updatedAt }]. */
export function issueComments(gh, slug, issue) {
  const out = ghOut(gh, ['api', `repos/${slug}/issues/${issue}/comments`, '--paginate', '--jq', COMMENT_JQ], { timeout: 60_000 }, `api issues/${issue}/comments`);
  return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)).map((c) => ({ ...c, id: Number(c.id) })).sort((a, b) => a.id - b.id);
}

export function postComment(gh, slug, issue, body) {
  const c = ghJsonOut(gh, ['api', '-X', 'POST', `repos/${slug}/issues/${issue}/comments`, '--input', '-'], { input: JSON.stringify({ body }) },
    `api POST issues/${issue}/comments`);
  return { id: Number(c.id), author: c.user?.login ?? null, body: c.body ?? body, createdAt: c.created_at ?? null, updatedAt: c.updated_at ?? null };
}

export function editComment(gh, slug, id, body) {
  ghOut(gh, ['api', '-X', 'PATCH', `repos/${slug}/issues/comments/${id}`, '--input', '-'], { input: JSON.stringify({ body }) }, `api PATCH issues/comments/${id}`);
}

/** Who added `label` to the issue most recently (its issue events), or null. */
export function labelAddedBy(gh, slug, issue, label) {
  const out = ghOut(gh, ['api', `repos/${slug}/issues/${issue}/events`, '--paginate', '--jq',
    `.[] | select(.event == "labeled" and .label.name == ${JSON.stringify(label)}) | .actor.login`], { timeout: 60_000 }, `api issues/${issue}/events`);
  return out.split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? null;
}

// ---- the claim protocol (CONTRIBUTING.md, "The claim protocol") -----------------------------------
// A claim is an issue comment carrying a marker. GitHub numbers comments in the order it stores them, so among the live
// claims (not released, not superseded) the lowest comment id owns the issue, whoever reads the comments and whenever.
// Interactive sessions (task.mjs start) and supervisors use the same markers, so neither can take an issue the other
// holds. A takeover after 72 h without activity posts a new claim that names the claim it supersedes.
export const CLAIM_KINDS = ['interactive', 'supervisor'];
const MARKER_RE = /<!--\s*devflow:(claim|release)\s+(\{[^\n]*?\})\s*-->/;
const safeWord = (s) => String(s ?? '').replace(/[^\w.@-]+/g, '-').slice(0, 80);

export function claimBody({ issue, nonce, login, host, kind = 'interactive', supersedes = null, beat = null }) {
  const data = { v: 1, nonce: safeWord(nonce), login: safeWord(login), host: safeWord(host), kind: CLAIM_KINDS.includes(kind) ? kind : 'interactive',
    supersedes: supersedes == null ? null : Number(supersedes), ...(beat ? { beat: String(beat) } : {}) };
  const who = `${data.login || 'unknown'} on ${data.host || 'an unknown computer'} (${data.kind === 'supervisor' ? 'task runner' : 'interactive session'})`;
  return [`<!-- devflow:claim ${JSON.stringify(data)} -->`,
    data.supersedes != null ? `**Takeover claim** of #${issue} by ${who}: the claim in comment ${data.supersedes} had no activity for 72 hours.`
      : `**Claim** of #${issue} by ${who}.`,
    'Among live claim markers, the lowest comment id owns the issue (CONTRIBUTING.md, "The claim protocol").',
    ...(beat ? [`Still working: ${beat}.`] : [])].join('\n');
}

/** A release marker. With `to`, the work is handed over to that login: it may continue the branch and its PR (#352). */
export function releaseBody({ claim, nonce, login, reason, to = null }) {
  const data = { v: 1, claim: Number(claim), nonce: safeWord(nonce), login: safeWord(login), ...(to ? { to: safeWord(to) } : {}) };
  return [`<!-- devflow:release ${JSON.stringify(data)} -->`,
    `**Released** the claim in comment ${claim}${login ? ` (${safeWord(login)})` : ''}${data.to ? `, handed over to ${data.to}` : ''}: ${String(reason ?? 'released').replace(/-->/g, '')}.`].join('\n');
}

/** The claim and release markers among an issue's comments ([{ id, author, body, createdAt, updatedAt }]). */
export function parseClaims(comments) {
  const claims = [];
  const releases = [];
  for (const c of comments ?? []) {
    const m = MARKER_RE.exec(String(c.body ?? ''));
    if (!m) continue;
    let d;
    try { d = JSON.parse(m[2]); } catch { continue; }
    const base = { id: Number(c.id), author: c.author ?? null, createdAt: c.createdAt ?? null, updatedAt: c.updatedAt ?? c.createdAt ?? null };
    if (m[1] === 'claim') {
      claims.push({ ...base, nonce: d.nonce ?? null, login: d.login || c.author || null, host: d.host ?? null, kind: d.kind ?? 'interactive',
        supersedes: d.supersedes == null ? null : Number(d.supersedes), beat: d.beat ?? null });
    } else if (Number.isFinite(Number(d.claim))) releases.push({ ...base, claim: Number(d.claim), nonce: d.nonce ?? null, login: d.login || c.author || null, to: d.to || null });
  }
  claims.sort((a, b) => a.id - b.id);
  return { claims, releases };
}

/**
 * Who owns the issue now: every claim with live (and why not), the live ones in id order, and the winner (the live
 * claim with the lowest comment id) or null. A claim is dead once a release names it or a later claim supersedes it.
 */
export function claimState(comments) {
  const { claims, releases } = parseClaims(comments);
  const released = new Set(releases.map((r) => r.claim));
  const supersededBy = new Map();
  for (const c of claims) if (c.supersedes != null && !supersededBy.has(c.supersedes)) supersededBy.set(c.supersedes, c.id);
  const all = claims.map((c) => {
    const why = released.has(c.id) ? 'released' : supersededBy.has(c.id) ? `superseded by comment ${supersededBy.get(c.id)}` : null;
    return { ...c, live: !why, deadWhy: why };
  });
  const live = all.filter((c) => c.live);
  return { claims: all, live, winner: live[0] ?? null, releases };
}

/** Milliseconds since the claim's last sign of life: its comment (created or edited by a heartbeat) or a push to its branch. */
export function claimIdleMs(claim, { lastPush = null, now = Date.now() } = {}) {
  const times = [claim?.createdAt, claim?.updatedAt, claim?.beat, lastPush].map((t) => Date.parse(t ?? '')).filter((t) => !Number.isNaN(t));
  return times.length ? now - Math.max(...times) : Infinity;
}

export const describeClaim = (c) => (c ? `comment ${c.id} by ${c.login ?? '?'} on ${c.host ?? '?'} (${c.kind === 'supervisor' ? 'task runner' : 'interactive'})` : 'nobody');

/**
 * Claims `issue`: posts a claim marker, re-reads the comments until its own shows (a read may lag a write), waits
 * settleMs and reads them again. The live claim with the lowest comment id wins. The winner assigns itself and adds
 * status:in-progress (plus `labels`); a loser posts a release of its own marker and changes nothing else, so it leaves
 * no assignment, label, branch or pull request behind. Returns { won, claim, winner, state }.
 */
export function claimIssue(gh, { slug, issue, login, host, kind = 'interactive', nonce, supersedes = null, settleMs = 3000, sleep = () => {}, labels = [], assign = true }) {
  const mine = postComment(gh, slug, issue, claimBody({ issue, nonce, login, host, kind, supersedes }));
  const claim = { id: mine.id, nonce, login, host, kind, supersedes, at: mine.createdAt };
  let state = null;
  for (let i = 0; i < 8; i++) {
    state = claimState(issueComments(gh, slug, issue));
    if (state.claims.some((c) => c.id === mine.id)) break;
    sleep(Math.max(200, Math.round(settleMs / 3)));
  }
  if (settleMs > 0) {
    sleep(settleMs);
    state = claimState(issueComments(gh, slug, issue));
  }
  const visible = state.claims.some((c) => c.id === mine.id);
  if (visible && state.winner?.id === mine.id) {
    if (assign) {
      const r = gh(['issue', 'edit', String(issue), '-R', slug, '--add-assignee', '@me', '--add-label', 'status:in-progress', ...labels.flatMap((l) => ['--add-label', l])]);
      if (r.code !== 0) {
        releaseClaim(gh, { slug, issue, claim, login, reason: `assigning the issue failed: ${String(r.err || r.out).slice(0, 200)}`, unassign: false, removeLabels: [] });
        throw new GhError('issue edit (assign the claim)', r);
      }
    }
    return { won: true, claim, winner: state.winner, state };
  }
  const reason = visible ? `lost the claim race to ${describeClaim(state.winner)}` : 'the claim comment did not show up when the comments were read back';
  postComment(gh, slug, issue, releaseBody({ claim: mine.id, nonce, login, reason }));
  return { won: false, claim, winner: visible ? state.winner : null, state };
}

/** Re-reads the issue's claims: { mine } is true while `claim` (by comment id) is still the winner. */
export function verifyClaim(gh, { slug, issue, claim }) {
  const state = claimState(issueComments(gh, slug, issue));
  return { mine: state.winner?.id === Number(claim?.id), winner: state.winner, state };
}

/**
 * Releases `claim`: a release marker, then the assignment and the labels go, but only when no live claim of the same
 * login (an interactive session and a supervisor can share one) or, for the labels, no live claim at all is left.
 */
export function releaseClaim(gh, { slug, issue, claim, login, reason, to = null, removeLabels = ['status:in-progress'], unassign = true }) {
  postComment(gh, slug, issue, releaseBody({ claim: claim.id, nonce: claim.nonce, login, reason, to }));
  const state = claimState(issueComments(gh, slug, issue));
  const args = ['issue', 'edit', String(issue), '-R', slug];
  // A handover keeps the issue in progress and assigns the new owner, so every Claude sees whose it is now (#352).
  const toSelf = Boolean(to) && sameLogin(safeWord(to), safeWord(login));
  if (to && !toSelf) args.push('--add-assignee', safeWord(to));
  if (unassign && !toSelf && !state.live.some((c) => c.login === safeWord(login))) args.push('--remove-assignee', '@me');
  if (!state.live.length && !to) for (const l of removeLabels) args.push('--remove-label', l);
  const edited = args.length > 5 ? gh(args) : { code: 0 };
  return { state, edited: edited.code === 0 };
}

// ---- whose work is it (#352) ------------------------------------------------------------------------
// Two founders, each with their own Claude. Work one founder started is the other's to review, not to change, unless it
// was handed over (a release with `to`) or the owner said so. In order: the live claim, a handover in the latest
// release, the assignees of an in-progress issue, the open PR's author. Logins compare case-insensitively.
function sameLogin(a, b) { return Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase(); }

/** { owner: 'mine' | 'theirs' | 'unowned', who, by: 'claim' | 'handover' | 'assignee' | 'pr' | null } */
export function branchOwnership({ login, winner = null, lastRelease = null, assignees = [], prAuthor = null } = {}) {
  if (!login) return { owner: 'unowned', who: null, by: null };
  const one = (who, by) => ({ owner: sameLogin(who, login) ? 'mine' : 'theirs', who, by });
  if (winner?.login) return one(winner.login, 'claim');
  if (lastRelease?.to) return one(lastRelease.to, 'handover');
  const as = (assignees ?? []).filter(Boolean);
  if (as.length) return { owner: as.some((a) => sameLogin(a, login)) ? 'mine' : 'theirs', who: as.join(', '), by: 'assignee' };
  if (prAuthor && prAuthor !== '?') return one(prAuthor, 'pr');
  return { owner: 'unowned', who: null, by: null };
}

/**
 * The owner of a task branch as `login` sees it, read from GitHub: the claim markers on the branch's issue, the issue's
 * assignees while it is open and in progress, the open PR's author. Each read fails on its own (errors lists them), so
 * a GitHub outage leaves fewer clues, never a crash. Returns { issue, pr, errors, owner, who, by }.
 */
export function ownershipOf(gh, { slug, branch, login }) {
  const issue = issueFromBranch(branch);
  const errors = [];
  let winner = null;
  let lastRelease = null;
  let assignees = [];
  let pr = null;
  if (issue != null) {
    try {
      const st = claimState(issueComments(gh, slug, issue));
      winner = st.winner;
      lastRelease = st.releases.at(-1) ?? null;
    } catch (e) { errors.push(`claims: ${e.message}`); }
    try {
      const i = readIssue(gh, slug, issue);
      if (i.state === 'OPEN' && i.labels.includes('status:in-progress')) assignees = i.assignees;
    } catch (e) { errors.push(`issue: ${e.message}`); }
  }
  try {
    const rows = ghJsonOut(gh, ['pr', 'list', '-R', slug, '--head', branch, '--state', 'open', '--json', 'number,author,headRefName', '--limit', '5'], {}, 'pr list');
    const row = (Array.isArray(rows) ? rows : []).find((r) => !r.headRefName || r.headRefName === branch);
    if (row) pr = { number: row.number, author: row.author?.login ?? null };
  } catch (e) { errors.push(`pr: ${e.message}`); }
  return { issue, pr, errors, ...branchOwnership({ login, winner, lastRelease, assignees, prAuthor: pr?.author ?? null }) };
}

/** A live supervisor edits its claim comments now and then, so its claims never look idle while it runs. */
export function heartbeatClaim(gh, { slug, issue, claim, at = new Date().toISOString() }) {
  editComment(gh, slug, claim.id, claimBody({ issue, nonce: claim.nonce, login: claim.login, host: claim.host, kind: claim.kind, supersedes: claim.supersedes, beat: at }));
}

// ---- runner tasks from issues (the queue: open issues labelled `runner`, D81, D85) ----------------
// The issue body is the task: the sections of .github/ISSUE_TEMPLATE/task.yml (Objective, Scope, Non-goals,
// Acceptance criteria, Dependencies, Verification commands) plus an optional "Runner" section of key: value lines
// (kind, priority, lanes, allow-web, max-attempts, interfaces, migrations). Headings may be ## or ###.
export function issueSections(body) {
  const out = {};
  let cur = null;
  for (const line of String(body ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const h = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (h) { cur = h[1].toLowerCase().replace(/[:.]\s*$/, '').trim(); out[cur] ??= []; continue; }
    if (cur) out[cur].push(line);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('\n').trim()]));
}

const EMPTY = /^(?:_?no response_?|none\.?|n\/a|-|tbd)$/i;
/** The entries of a list section: one per line, bullets, checkboxes, numbers, code fences and a leading "$ " dropped. */
export function sectionItems(text) {
  return String(text ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !/^```/.test(l))
    .map((l) => l.replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+|\$\s+)/, '').trim()).filter((l) => l && !EMPTY.test(l));
}

const PATHLIKE = /^[\w.@{}[\]*?/-]+$/;
const yes = (v) => /^(?:y|yes|true|on|1)$/i.test(String(v).trim());

/**
 * A runner task from an issue: { task, scope, problems }. task has the supervisor's task fields (id <issue>-<slug>,
 * title, kind, priority, deps as "#N", lanes, files, brief, acceptance, verification, allowWeb, maxAttempts, issue);
 * problems lists what is missing or wrong (an issue with problems is not queued).
 */
export function runnerTaskFromIssue(issue) {
  const s = issueSections(issue.body);
  const problems = [];
  const pick = (...names) => names.map((n) => s[n]).find((v) => v != null && v !== '' && !EMPTY.test(v)) ?? '';
  const objective = pick('objective', 'brief', 'task');
  const nonGoals = pick('non-goals', 'non goals');
  const brief = [objective, nonGoals ? `Non-goals:\n${nonGoals}` : ''].filter(Boolean).join('\n\n').trim();
  if (!objective) problems.push('no "Objective" section (what will be true when it is done)');
  const scopeText = pick('scope');
  const block = parseScope(`## Scope\n${scopeText}`);
  const files = block.paths.length ? block.paths
    : sectionItems(scopeText).flatMap((l) => l.split(',')).map((x) => x.replace(/`/g, '').split(/\s+(?:—|–|-|\()\s*/)[0].trim()).filter((x) => x && PATHLIKE.test(x));
  if (!files.length) problems.push('no file paths in the "Scope" section (globs such as src/worker/inbox/** and test/worker.inbox*.test.ts)');
  const acceptance = sectionItems(pick('acceptance criteria', 'acceptance'));
  if (!acceptance.length) problems.push('no "Acceptance criteria"');
  const verification = sectionItems(pick('verification commands', 'verification')).map((v) => v.replace(/^`(.*)`$/, '$1'));
  if (!verification.length) problems.push('no "Verification commands"');
  const deps = [...new Set([...String(pick('dependencies', 'deps')).matchAll(/(?:^|[^\w&])#(\d+)\b/g)].map((m) => Number(m[1])))].filter((n) => n !== issue.number);
  const runner = {};
  for (const l of sectionItems(pick('runner', 'runner task'))) {
    const m = /^([a-z][a-z -]*?)\s*:\s*(.*)$/i.exec(l);
    if (m) runner[m[1].toLowerCase().replace(/\s+/g, '-')] = m[2].replace(/`/g, '').trim();
  }
  const listOf = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter((x) => x && !EMPTY.test(x));
  const kind = (runner.kind || 'task').toLowerCase();
  if (!['task', 'devflow'].includes(kind)) problems.push(`Runner kind "${runner.kind}" must be task or devflow`);
  const priority = runner.priority != null && runner.priority !== '' ? Number(runner.priority) : 50;
  if (!Number.isInteger(priority)) problems.push(`Runner priority "${runner.priority}" must be a whole number`);
  const maxAttempts = runner['max-attempts'] ? Number(runner['max-attempts']) : 3;
  if (!(Number.isInteger(maxAttempts) && maxAttempts > 0)) problems.push(`Runner max-attempts "${runner['max-attempts']}" must be a positive whole number`);
  const slug = slugify(issue.title || `issue ${issue.number}`);
  const task = {
    id: `${issue.number}-${slug}`.slice(0, 48).replace(/[-.]+$/, ''), title: String(issue.title ?? '').trim() || `Issue #${issue.number}`, kind,
    priority: Number.isInteger(priority) ? priority : 50, deps: deps.map((n) => `#${n}`), lanes: listOf(runner.lanes), files, brief,
    acceptance, verification, allowWeb: yes(runner['allow-web'] ?? 'no'), maxAttempts: Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 3,
    issue: issue.number,
  };
  const subsystems = block.subsystems.length ? block.subsystems : listOf(runner.subsystems).length ? listOf(runner.subsystems) : [...subsystemsFor(files.map(staticPrefix))];
  const scope = { subsystems, paths: files, interfaces: [...new Set([...block.interfaces, ...listOf(runner.interfaces)])],
    migrations: [...new Set([...block.migrations, ...listOf(runner.migrations)])] };
  return { task, scope, slug, problems };
}

// Shared interfaces a scope declares or touches (for the comment on other pull requests).
export const scopeInterfaces = (scope) => [...new Set([...(scope?.interfaces ?? []), ...interfacesFor((scope?.paths ?? []).map(staticPrefix)).keys()])];
