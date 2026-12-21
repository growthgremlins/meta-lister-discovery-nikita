// Prompt templates in ../prompts/*.md with {{name}} placeholders. Prompts never carry secrets: only task text from the
// queue, git facts and review findings.
import { readFileSync } from 'node:fs';

export function render(name, vars = {}) {
  const text = readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8');
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k]))).replace(/\r\n/g, '\n').trim() + '\n';
}

const list = (items) => (Array.isArray(items) && items.length ? items.map((x) => `- ${x}`).join('\n') : '- (none given)');

/** The task block every task prompt starts from. */
export function taskBlock(t) {
  return [
    `Task: ${t.id} — ${t.title}${t.issue ? ` (GitHub issue #${t.issue})` : ''}`,
    `Kind: ${t.kind ?? 'task'}`,
    '',
    'Brief:',
    t.brief?.trim() || '(no brief)',
    '',
    'Acceptance criteria:',
    list(t.acceptance),
    '',
    'Verification commands:',
    list(t.verification),
    '',
    `Files in scope: ${Array.isArray(t.files) && t.files.length ? t.files.join(', ') : '(not restricted)'}`,
    `Lanes: ${Array.isArray(t.lanes) && t.lanes.length ? t.lanes.join(', ') : '(none)'}`,
  ].join('\n');
}
