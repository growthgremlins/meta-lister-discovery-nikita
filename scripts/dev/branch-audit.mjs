#!/usr/bin/env node
// Branch audit: classify every remote branch against a base ref, write a TSV manifest
// and a short Markdown summary, and optionally create, push and verify archive tags
// for the branches the base does not contain.
//
// Node built-ins only. git and gh run through spawnSync argument arrays (no shell).
//
// Usage:
//   node scripts/dev/branch-audit.mjs [options]
//     --base <ref>          base to compare against (default origin/main)
//     --remote <name>       remote whose branches are audited (default origin)
//     --date <YYYY-MM-DD>   date used in default output names (default today, UTC)
//     --tsv <path>          TSV output (default docs/history/branches-<date>.tsv)
//     --md <path>           Markdown summary (default docs/history/branches-<date>.md)
//     --no-fetch            skip `git fetch --prune <remote>`
//     --skip <prefix>       leave branches starting with <prefix> out of tagging (repeatable)
//     --tag-prefix <p>      create annotated tags <p><branch> for every branch not contained
//     --push                push those tags by explicit refspecs in batches, then verify
//     --batch <n>           refspecs per push (default 40)
//
// Classes: contained (head is an ancestor of base), patch-equivalent (not an ancestor,
// but `git cherry base branch` shows no "+"), unique (at least one "+").
// The script never uses `git push --tags`, `--all` or `--mirror`, and never deletes anything.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function parseArgs(argv) {
  const opts = {
    base: 'origin/main',
    remote: 'origin',
    date: new Date().toISOString().slice(0, 10),
    tsv: null,
    md: null,
    fetch: true,
    skip: [],
    tagPrefix: null,
    push: false,
    batch: 40,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      i += 1;
      return v;
    };
    if (a === '--base') opts.base = next();
    else if (a === '--remote') opts.remote = next();
    else if (a === '--date') opts.date = next();
    else if (a === '--tsv') opts.tsv = next();
    else if (a === '--md') opts.md = next();
    else if (a === '--no-fetch') opts.fetch = false;
    else if (a === '--skip') opts.skip.push(next());
    else if (a === '--tag-prefix') opts.tagPrefix = next();
    else if (a === '--push') opts.push = true;
    else if (a === '--batch') opts.batch = Number(next());
    else if (a === '-h' || a === '--help') {
      console.log('see the header of scripts/dev/branch-audit.mjs');
      process.exit(0);
    } else throw new Error(`unknown argument ${a}`);
  }
  opts.tsv ??= `docs/history/branches-${opts.date}.tsv`;
  opts.md ??= `docs/history/branches-${opts.date}.md`;
  if (opts.push && !opts.tagPrefix) throw new Error('--push needs --tag-prefix');
  if (!Number.isInteger(opts.batch) || opts.batch < 1) throw new Error('--batch must be a positive integer');
  return opts;
}

function run(cmd, args, { allowFail = false } = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr.trim()}`);
  }
  return r;
}
const git = (args, o) => run('git', args, o);
const clean = (s) => String(s ?? '').replace(/[\t\r\n]+/g, ' ').trim();

function openPrs() {
  const r = run('gh', ['pr', 'list', '--state', 'open', '--limit', '500', '--json', 'number,headRefName'], {
    allowFail: true,
  });
  if (r.status !== 0) {
    console.error(`warning: gh pr list failed, PR column left empty: ${r.stderr.trim()}`);
    return new Map();
  }
  const map = new Map();
  for (const pr of JSON.parse(r.stdout)) {
    const list = map.get(pr.headRefName) ?? [];
    list.push(pr.number);
    map.set(pr.headRefName, list);
  }
  return map;
}

function audit(opts) {
  if (opts.fetch) git(['fetch', '--prune', opts.remote]);
  const baseSha = git(['rev-parse', '--verify', `${opts.base}^{commit}`]).stdout.trim();
  const prs = openPrs();
  const sep = '\u001f';
  const refs = git([
    'for-each-ref',
    `--format=%(refname)${sep}%(objectname)${sep}%(committerdate:iso-strict)${sep}%(authorname)${sep}%(subject)`,
    `refs/remotes/${opts.remote}/`,
  ])
    .stdout.split('\n')
    .filter(Boolean);
  const prefix = `refs/remotes/${opts.remote}/`;
  const rows = [];
  for (const line of refs) {
    const [ref, sha, date, author, subject] = line.split(sep);
    const branch = ref.slice(prefix.length);
    if (branch === 'HEAD') continue;
    const contained = git(['merge-base', '--is-ancestor', sha, baseSha], { allowFail: true }).status === 0;
    let ahead = 0;
    let uniquePatches = 0;
    if (!contained) {
      ahead = Number(git(['rev-list', '--count', `${baseSha}..${sha}`]).stdout.trim());
      uniquePatches = git(['cherry', baseSha, sha])
        .stdout.split('\n')
        .filter((l) => l.startsWith('+')).length;
    }
    const cls = contained ? 'contained' : uniquePatches === 0 ? 'patch-equivalent' : 'unique';
    rows.push({
      branch,
      sha,
      date,
      author: clean(author),
      contained,
      cls,
      ahead,
      uniquePatches,
      pr: (prs.get(branch) ?? []).join(','),
      subject: clean(subject),
    });
  }
  rows.sort((a, b) => a.branch.localeCompare(b.branch));
  return { baseSha, rows };
}

function writeOutputs(opts, { baseSha, rows }) {
  const preserved = (r) => {
    if (r.contained) return `history of ${opts.base}`;
    if (opts.tagPrefix && !opts.skip.some((p) => r.branch.startsWith(p))) return `tag ${opts.tagPrefix}${r.branch}`;
    return 'not tagged in this run';
  };
  const header = [
    'branch',
    'head_sha',
    'last_commit_date',
    'last_commit_author',
    'contained_in_base',
    'class',
    'commits_not_in_base',
    'unique_patches',
    'open_pr',
    'preserved_in',
    'subject',
  ];
  const tsv = [header.join('\t')]
    .concat(
      rows.map((r) =>
        [r.branch, r.sha, r.date, r.author, r.contained ? 'yes' : 'no', r.cls, r.ahead, r.uniquePatches, r.pr, preserved(r), r.subject].join(
          '\t',
        ),
      ),
    )
    .join('\n');
  mkdirSync(dirname(opts.tsv), { recursive: true });
  writeFileSync(opts.tsv, `${tsv}\n`);

  const count = (c) => rows.filter((r) => r.cls === c).length;
  const list = (c) =>
    rows
      .filter((r) => r.cls === c)
      .map(
        (r) =>
          `| \`${r.branch}\` | ${r.sha.slice(0, 7)} | ${r.date.slice(0, 10)} | ${r.ahead} | ${r.uniquePatches} | ${r.pr ? `#${r.pr.split(',').join(', #')}` : ''} |`,
      )
      .join('\n');
  const table = '| Branch | Head | Last commit | Commits not in base | Unique patches | Open PR |\n|---|---|---|---|---|---|';
  const md = `# Remote branches on ${opts.date}

Produced by \`node scripts/dev/branch-audit.mjs\`. Base: \`${opts.base}\` at ${baseSha.slice(0, 7)}.
Full manifest: \`${opts.tsv.replace(/\\/g, '/')}\`.

| Class | Count |
|---|---|
| Contained in the base | ${count('contained')} |
| Patch-equivalent (every patch already in the base) | ${count('patch-equivalent')} |
| Unique (at least one patch not in the base) | ${count('unique')} |
| **Total** | **${rows.length}** |

Run with \`--tag-prefix <prefix>\`, the script gives every branch not contained in the base an annotated tag
\`<prefix><branch>\` at the head listed here (except branches matched by \`--skip\`).

## Unique branches

${table}
${list('unique')}

## Patch-equivalent branches

${table}
${list('patch-equivalent')}
`;
  writeFileSync(opts.md, md);
  return md;
}

function tagAndPush(opts, rows) {
  const targets = rows.filter((r) => !r.contained && !opts.skip.some((p) => r.branch.startsWith(p)));
  const skipped = rows.filter((r) => !r.contained && opts.skip.some((p) => r.branch.startsWith(p)));
  const results = [];
  for (const r of targets) {
    const tag = `${opts.tagPrefix}${r.branch}`;
    const existing = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], { allowFail: true });
    if (existing.status === 0) {
      const at = existing.stdout.trim();
      results.push({ ...r, tag, status: at === r.sha ? 'exists' : `exists-at-${at.slice(0, 7)}` });
      continue;
    }
    const msg = `Archive of branch ${r.branch} at ${r.sha.slice(0, 7)} (${r.cls}, ${r.ahead} commits not in ${opts.base})${
      r.pr ? `\nOpen PR: #${r.pr.split(',').join(', #')}` : ''
    }\nCreated by scripts/dev/branch-audit.mjs on ${opts.date}.`;
    git(['tag', '-a', tag, '-m', msg, r.sha]);
    results.push({ ...r, tag, status: 'created' });
  }
  if (opts.push) {
    for (let i = 0; i < results.length; i += opts.batch) {
      const refspecs = results.slice(i, i + opts.batch).map((t) => `refs/tags/${t.tag}:refs/tags/${t.tag}`);
      git(['push', opts.remote, ...refspecs]);
      console.log(`pushed tags ${i + 1}-${Math.min(i + opts.batch, results.length)} of ${results.length}`);
    }
    const remote = new Map();
    const ls = git(['ls-remote', '--tags', opts.remote, `refs/tags/${opts.tagPrefix}*`]).stdout.split('\n').filter(Boolean);
    for (const l of ls) {
      const [sha, ref] = l.split('\t');
      if (ref.endsWith('^{}')) remote.set(ref.slice('refs/tags/'.length, -3), sha);
    }
    let bad = 0;
    for (const t of results) {
      const got = remote.get(t.tag);
      if (got !== t.sha) {
        bad += 1;
        console.error(`MISMATCH ${t.tag}: expected ${t.sha}, remote ${got ?? 'missing'}`);
      }
    }
    console.log(`verify: ${results.length} tags expected, ${remote.size} remote tags under ${opts.tagPrefix}, ${bad} mismatches`);
    if (bad) process.exitCode = 1;
  }
  return { results, skipped };
}

const opts = parseArgs(process.argv.slice(2));
const data = audit(opts);
writeOutputs(opts, data);
const counts = data.rows.reduce((m, r) => ({ ...m, [r.cls]: (m[r.cls] ?? 0) + 1 }), {});
console.log(`base ${opts.base} ${data.baseSha.slice(0, 7)}; ${data.rows.length} branches: ${JSON.stringify(counts)}`);
if (opts.tagPrefix) {
  const { results, skipped } = tagAndPush(opts, data.rows);
  const by = results.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
  console.log(`tags: ${JSON.stringify(by)}; not tagged (skipped by prefix): ${skipped.map((r) => r.branch).join(', ') || 'none'}`);
}
