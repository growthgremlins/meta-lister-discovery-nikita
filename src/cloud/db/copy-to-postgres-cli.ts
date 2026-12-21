import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createLogger } from '../../shared/log.js';
import { openDb, type Db } from './db.js';
import {
  DEFAULT_BATCH_BYTES,
  DEFAULT_BATCH_ROWS,
  copyToPostgres,
  describeError,
  failedReport,
  refusedReport,
  verifyCopy,
  type CopyReport,
} from './copy-to-postgres.js';

// #452: the command-line entry of the PGlite -> PostgreSQL copy (src/cloud/db/copy-to-postgres.ts). Runs inside the
// cloud image as node dist/cloud/db/copy-to-postgres-cli.js. The JSON report goes to stdout, progress to stderr; the
// exit code is 0 (every table matches), 1 (a mismatch, or the run failed) or 2 (refused: nothing was written).
// The runbook is docs/ops/POSTGRES_CUTOVER.md.

export const USAGE = `Copy the cloud database from a PGlite folder into an empty PostgreSQL database, and verify it.

  node dist/cloud/db/copy-to-postgres-cli.js --from <pglite folder> (--to <postgres url> | --to-env <VAR>) [options]

  --from <folder>      the PGlite data folder (CLOUD_DATA_DIR/pglite) of a COPY of the cloud's data, never the live one
  --to <url>           postgres://user:password@host:5432/database, an empty database
  --to-env <VAR>       read that URL from the environment variable VAR instead (keeps the password out of ps and history)
  --verify-only        write nothing: compare the target with the source, table by table
  --batch-rows <n>     rows per batch at most (default ${DEFAULT_BATCH_ROWS})
  --batch-mb <n>       megabytes per batch at most (default ${DEFAULT_BATCH_BYTES / (1024 * 1024)})
  --help               this text

Output: a JSON report on stdout (per table: rows and checksums on both sides, milliseconds); progress on stderr.
Exit: 0 every table matches, 1 a mismatch or a failure, 2 refused (nothing written).
`;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: Record<string, string | undefined>;
}

const processIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
};

/** Runs the tool and prints its report; returns the exit code. */
export async function runCli(argv: string[], io: CliIo = processIo): Promise<number> {
  let values: {
    from?: string;
    to?: string;
    'to-env'?: string;
    'verify-only'?: boolean;
    'batch-rows'?: string;
    'batch-mb'?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        'to-env': { type: 'string' },
        'verify-only': { type: 'boolean' },
        'batch-rows': { type: 'string' },
        'batch-mb': { type: 'string' },
        help: { type: 'boolean' },
      },
    }));
  } catch (err) {
    // describeError blanks quoted text: a URL typed as a positional argument is not echoed back.
    return print(io, refusedReport('copy', [`bad arguments: ${describeError(err)}`]), true);
  }
  if (values.help) {
    io.stdout(USAGE);
    return 0;
  }
  const mode: CopyReport['mode'] = values['verify-only'] ? 'verify-only' : 'copy';
  const refuse = (reason: string): number => print(io, refusedReport(mode, [reason]), true);

  if (!values.from) return refuse('--from <pglite folder> is required');
  const from = path.resolve(values.from);
  // Opening a folder that holds no database would create a new, empty one there.
  if (!existsSync(from) || !statSync(from).isDirectory()) return refuse(`--from ${from} is not a folder`);
  if (!existsSync(path.join(from, 'PG_VERSION'))) return refuse(`--from ${from} holds no database (no PG_VERSION): give the pglite folder itself`);

  if (values.to && values['to-env']) return refuse('give --to or --to-env, not both');
  let url: string | undefined;
  if (values['to-env']) {
    url = io.env[values['to-env']]?.trim() || undefined;
    if (!url) return refuse(`the environment variable ${values['to-env']} named by --to-env is not set`);
  } else {
    url = values.to?.trim() || undefined;
  }
  if (!url) return refuse('--to <postgres url> or --to-env <VAR> is required');
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return refuse('the target is not a valid URL (expected postgres://user:password@host:5432/database)');
  }
  if (target.protocol !== 'postgres:' && target.protocol !== 'postgresql:') {
    return refuse('the target is not a postgres:// URL');
  }

  const batchRows = positive(values['batch-rows']);
  const batchMb = positive(values['batch-mb']);
  if (batchRows === null || (batchRows !== undefined && !Number.isInteger(batchRows))) return refuse('--batch-rows must be a whole number above 0');
  if (batchMb === null) return refuse('--batch-mb must be a number above 0');

  // Host and database name only: never the user or the password.
  const where = `${target.hostname}${target.port ? `:${target.port}` : ''}${target.pathname}`;
  io.stderr(`[copy-to-postgres] ${mode}: ${from} -> postgres ${where}\n`);
  let source: Db | undefined;
  let pg: Db | undefined;
  let report: CopyReport;
  try {
    pg = await openDb({ kind: 'pg', connectionString: url, logger: createLogger({ component: 'copy-to-postgres' }, (line) => io.stderr(line)) });
    source = await openDb({ kind: 'pglite', dataDir: from });
    const options = {
      ...(batchRows !== undefined ? { batchRows } : {}),
      ...(batchMb !== undefined ? { batchBytes: Math.floor(batchMb * 1024 * 1024) } : {}),
      progress: (line: string) => io.stderr(`[copy-to-postgres] ${line}\n`),
    };
    report = mode === 'copy' ? await copyToPostgres(source, pg, options) : await verifyCopy(source, pg, options);
  } catch (err) {
    report = failedReport(mode, err);
  } finally {
    await pg?.close().catch(() => undefined);
    await source?.close().catch(() => undefined);
  }
  io.stderr(`[copy-to-postgres] ${report.outcome}: ${report.total.tables} tables, exit ${report.exit_code}\n`);
  return print(io, report, false);
}

/** undefined: not given; null: not a number above 0. */
function positive(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function print(io: CliIo, report: CopyReport, withUsage: boolean): number {
  io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  if (withUsage) io.stderr(`[copy-to-postgres] refused: ${report.reasons.join('; ')}\n\n${USAGE}`);
  return report.exit_code;
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  process.exitCode = await runCli(process.argv.slice(2));
}
