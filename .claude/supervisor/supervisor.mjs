#!/usr/bin/env node
// Program supervisor: runs the harness roles (.claude/agents: coordinator, builder, reviewer, qa) as headless
// `claude -p` sessions, with durable state in node:sqlite outside any model context. See docs/dev/SUPERVISOR.md and
// `node .claude/supervisor/supervisor.mjs --help`. Plain Node 22 ESM, no npm dependencies.

// node:sqlite prints an ExperimentalWarning on load; keep the CLI output clean (other warnings still print).
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning?.message ?? warning))) return;
  return emitWarning.call(process, warning, ...rest);
};

const { main } = await import('./lib/cli.mjs');
process.exitCode = await main(process.argv.slice(2));
