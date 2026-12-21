import path from 'node:path';
import { parseArgs } from 'node:util';
import { drill, parseSite, parseSteps, STEPS } from './drill.js';
import { control, DEFAULT_DIR, printFailure, readState, scrub, stateSecrets, StepFailure, type StackState } from './lib.js';
import { recover } from './recover.js';
import { up } from './supervisor.js';

// Staging onboarding tools: a disposable stack on this PC (cloud on file-backed PGlite, testmarket, fixture dealer
// websites, a real paired worker) and the drills that onboard a dealership on it. STAGING ONLY, testmarket only: nothing
// here touches the G10, the cloudhost, the pilot cloud, Facebook or a real dealer website. See docs/ops/STAGING.md.

const USAGE = `Usage: node --import tsx scripts/staging/staging.ts <command> [--dir <folder>]

Commands:
  up [--reset]                       start a stack in --dir (keep it running in its own terminal)
  drill [--steps a,b] [--site name]  onboard the staging dealership; safe to run again
                                     steps: ${STEPS.join(', ')}
                                     sites: ridgeline (default), canvas-only, robots-blocked, challenge
  recover                            kill and restart the worker and the cloud, settle an UNKNOWN job
  status                             show what is running
  down                               stop the stack

--dir defaults to ${DEFAULT_DIR}.`;

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { dir: { type: 'string' }, steps: { type: 'string' }, site: { type: 'string' }, reset: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (err) {
    throw new StepFailure((err as Error).message, 'an option the staging tools do not know', `see the usage:\n${USAGE}`, 2);
  }
  const { values, positionals } = parsed;
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return command || values.help ? 0 : 2;
  }
  const dir = path.resolve(values.dir ?? DEFAULT_DIR);
  if (command === 'up') {
    await up(dir, values.reset ?? false);
    return -1; // keeps running
  }
  if (!['drill', 'recover', 'status', 'down'].includes(command)) {
    throw new StepFailure(`unknown command "${command}"`, 'a typo', `see the usage:\n${USAGE}`, 2);
  }
  // Check the options before looking for the stack, so a typo is reported as such.
  const chosen = command === 'drill' ? parseSteps(values.steps) : [];
  const site = command === 'drill' ? parseSite(values.site) : 'ridgeline';
  const state = readState(dir);
  const out = scrubbing(state);
  try {
    if (command === 'drill') return await drill(state, dir, chosen, site);
    if (command === 'recover') return await recover(state, dir);
    if (command === 'status') {
      console.log(JSON.stringify({ dir, cloud_url: state.cloud_url, dashboard: `${state.cloud_url}/admin/login`, admin_email: state.admin_email, ...(await control(state.control_url, state.control_token, '/status')) }, null, 2));
      return 0;
    }
    await control(state.control_url, state.control_token, '/down', {});
    console.log(`staging stack in ${dir} is stopping`);
    return 0;
  } finally {
    out();
  }
}

/** While a command runs, every line it prints has the stack's secrets removed. Returns the function that stops it. */
function scrubbing(state: StackState): () => void {
  const secrets = stateSecrets(state);
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => write(scrub(String(chunk), secrets), ...rest)) as typeof process.stdout.write;
  return () => {
    process.stdout.write = write;
  };
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (err: unknown) => {
    const failure = err instanceof StepFailure ? err : new StepFailure((err as Error).message, 'an unexpected error in the staging tools', 'read the stack logs and report it');
    printFailure('staging', failure);
    process.exitCode = failure.exitCode;
    // "up" may have started servers before it failed; they must not keep this process alive.
    setTimeout(() => process.exit(failure.exitCode), 500).unref();
  },
);
