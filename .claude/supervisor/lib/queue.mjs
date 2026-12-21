// The runner's queue comes from GitHub (#311): open issues labelled cfg.queueLabel ('runner') by a founder
// (cfg.queuers). importQueue() reads them, parses each with devflow-lib's runnerTaskFromIssue and upserts the tasks by
// issue number. An issue with problems is not queued and gets one comment per body version; a task the queue imported
// (ledger queue_task:<n>) whose issue left the list while it had not started (PENDING or READY) is cancelled. A CANCELLED
// task whose issue was seen off the list (ledger queue_unlisted:<n>) is requeued when a queuer labels it again; one
// cancelled while its issue stayed labelled waits for the label to be removed and added again. The engine runs it as the
// tick phase `queue` (not during a soft stop), the CLI as `queue`. The relative import works from the pinned harness too (lib/pin.mjs keeps the layout).
import { GhError, labelAddedBy, postComment, runnerTaskFromIssue } from '../../../scripts/dev/devflow-lib.mjs';
import { insertTask, normalizeNewTask } from './tasks.mjs';
import { errorText, sha256 } from './util.mjs';

export const QUEUE_LIMIT = 500;
const EDITABLE = ['PENDING', 'READY'];

const fields = (t) => ({ title: t.title, brief: t.brief ?? '', files: t.files ?? [], acceptance: t.acceptance ?? [], verification: t.verification ?? [],
  deps: t.deps ?? [], lanes: t.lanes ?? [], priority: t.priority ?? 50, kind: t.kind ?? 'task', allow_web: t.allow_web ? 1 : 0, max_attempts: t.max_attempts ?? 3 });
// what a fresh task starts with (insertTask's defaults): a requeued task gets them back
const FRESH = { attempt: 0, conflict_attempts: 0, findings: null, blocked_kind: null, blocked_reason: null, blocked_from: null, waiting_on: null,
  triage_needed: 0, resume_to: null,
  // #311: a requeued task claims its issue again and looks its PR up again (pr, pr_url and the ledger pr:<branch> go:
  // ensureDraftPr reuses an open PR of the branch and opens a new draft PR after a closed or merged one); its branch and
  // worktree are kept and reused
  pr: null, pr_url: null, claim_comment_id: null, claim_nonce: null, claim_login: null, claim_beat_at: null };
const same = (row, f) => Object.entries(f).every(([k, v]) => JSON.stringify(row[k] ?? null) === JSON.stringify(v));

function problemComment(n, problems, label) {
  return [`The task runner cannot queue #${n} yet (it carries the \`${label}\` label). Missing or wrong in the issue:`, '',
    ...problems.map((p) => `- ${p}`), '', 'Edit the issue body: the runner reads it again on its next pass and comments again only if the edited body still has problems.'].join('\n');
}

/**
 * One pass over the queue issues. Returns { imported, updated, requeued, skipped: [{issue, reason}], problems: [{issue, problems}],
 * cancelled: [{task, issue, reason}] }. Throws (GhError) only when the issue list itself fails: nothing is changed then.
 */
export function importQueue(store, cfg, gh, { now = Date.now() } = {}) {
  const repo = cfg.repo;
  const label = cfg.queueLabel ?? 'runner';
  const queuers = (cfg.queuers ?? []).map((q) => String(q).toLowerCase());
  const res = { imported: [], updated: [], requeued: [], skipped: [], problems: [], cancelled: [] };
  const r = gh(['issue', 'list', '-R', repo, '--label', label, '--state', 'open', '--json', 'number,title,body,labels', '--limit', String(QUEUE_LIMIT)], { timeout: 60_000 });
  if (r.code !== 0) throw new GhError(`issue list --label ${label}`, r);
  const list = JSON.parse(r.out || '[]');
  const listed = new Map(); // issue -> why it is not queued (null when queued)
  for (const issue of list) {
    const n = Number(issue.number);
    let by;
    try { by = labelAddedBy(gh, repo, n, label); } catch (err) {
      res.skipped.push({ issue: n, reason: `could not read who added the label: ${errorText(String(err?.message ?? err), 300)}` });
      listed.set(n, 'unknown'); // not cancelled on an unreadable answer
      continue;
    }
    if (!by || !queuers.includes(by.toLowerCase())) {
      const reason = by ? `the ${label} label was added by ${by}, who is not a queuer (${queuers.join(', ')})` : `no record of who added the ${label} label`;
      res.skipped.push({ issue: n, reason });
      listed.set(n, reason);
      if (store.ledgerSet(`queue_skipped:${n}:${String(by).toLowerCase()}`, { at: now })) store.event('warn', 'queue_skipped', { issue: n, by, reason });
      continue;
    }
    const parsed = runnerTaskFromIssue({ number: n, title: issue.title ?? '', body: issue.body ?? '' });
    if (parsed.problems.length) {
      res.problems.push({ issue: n, problems: parsed.problems });
      listed.set(n, 'the issue has problems');
      const key = `queue_problem:${n}`;
      const hash = sha256(String(issue.body ?? ''));
      if (store.meta(key) !== hash) {
        store.event('warn', 'queue_problem', { issue: n, problems: parsed.problems });
        postComment(gh, repo, n, problemComment(n, parsed.problems, label)); // a failure throws before the meta: tried again next pass
        store.setMeta(key, hash);
      }
      continue;
    }
    listed.set(n, null);
    const t = normalizeNewTask(parsed.task);
    store.tx(() => {
      const row = store.tasks('issue = ?', n)[0];
      if (!row) {
        if (store.task(t.id)) { res.skipped.push({ issue: n, reason: `a task with id ${t.id} already exists without this issue` }); return; }
        insertTask(store, t, { issue: n, source: 'github' });
        store.ledgerSet(`queue_task:${n}`, { task: t.id }); // only what the queue imported is cancelled by it
        res.imported.push(t.id);
      } else if (EDITABLE.includes(row.status)) {
        const f = fields(t);
        if (same(row, f)) return;
        store.updateTask(row.id, f);
        store.event('info', 'task_updated', { task: row.id, issue: n, source: 'github' });
        res.updated.push(row.id);
      } else if (row.status === 'CANCELLED') {
        if (!store.ledgerGet(`queue_unlisted:${n}`)) {
          const reason = `cancelled here: remove the ${label} label and add it again to requeue`;
          res.skipped.push({ issue: n, reason });
          if (store.ledgerSet(`queue_cancelled_skip:${n}`, { at: now })) store.event('warn', 'queue_skipped', { task: row.id, issue: n, reason });
          return;
        }
        if (!store.updateTaskIf(row.id, 'CANCELLED', { ...fields(t), ...FRESH, status: 'PENDING' })) return;
        for (const b of new Set([`task/${row.id}`, row.branch].filter(Boolean))) store.ledgerDelete(`pr:${b}`); // found again or made anew
        store.ledgerDelete(`queue_unlisted:${n}`);
        store.ledgerDelete(`queue_cancelled_skip:${n}`);
        store.ledgerSet(`queue_task:${n}`, { task: row.id }); // back from the queue: removing the label cancels it again
        store.event('info', 'task_requeued', { task: row.id, issue: n, source: 'github' });
        res.requeued.push(row.id);
      }
    });
  }
  if (list.length >= QUEUE_LIMIT) {
    store.event('warn', 'queue_truncated', { count: list.length, limit: QUEUE_LIMIT });
    return res;
  }
  store.tx(() => {
    for (const row of store.tasks(`issue IS NOT NULL AND status IN ('PENDING', 'READY', 'CLAIMED_ELSEWHERE')`)) {
      if (store.ledgerGet(`queue_task:${row.issue}`)?.task !== row.id) continue; // seeded or made elsewhere: not the queue's to cancel
      const why = listed.get(row.issue);
      if (why === null || why === 'unknown') continue;
      const reason = why ?? `issue #${row.issue} is no longer an open issue labelled ${label}`;
      if (!store.updateTaskIf(row.id, row.status, { status: 'CANCELLED', waiting_on: null })) continue;
      store.event('info', 'task_status', { task: row.id, from: row.status, to: 'CANCELLED', issue: row.issue, reason, caller: 'queue' });
      res.cancelled.push({ task: row.id, issue: row.issue, reason });
    }
    // a CANCELLED task whose issue is off the list (the list is whole here): labelling it again requeues it
    for (const row of store.tasks(`issue IS NOT NULL AND status = 'CANCELLED'`)) {
      if (!listed.has(row.issue)) store.ledgerSet(`queue_unlisted:${row.issue}`, {});
    }
  });
  return res;
}
