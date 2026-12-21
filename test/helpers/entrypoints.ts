import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ENTRY_ARGS = ['--disable-warning=ExperimentalWarning', '--import', 'tsx'];

/**
 * This process's environment without anything a pilot shell may have loaded (scripts/pilot-env.ps1), so a test can
 * never reach the real pilot cloud, its database or its certificates.
 */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(PILOT_|TESTMARKET_|CLOUD_|BOOTSTRAP_|META_LISTER_|META_LISTER_)/i.test(key) || /^(DATABASE_URL|NODE_EXTRA_CA_CERTS)$/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

export interface RunningEntry {
  child: ChildProcess;
  url: string;
  exited: Promise<number | null>;
  output(): string;
  /** Kills the process and waits until it is gone. tsx runs inside it, so there are no children to stop. */
  stop(): Promise<void>;
}

/** Starts an entry point (for example src/cloud/main.ts) as its own process; resolves once it logs `readyMsg` with a url. */
export function startEntry(script: string, env: NodeJS.ProcessEnv, readyMsg: string, timeoutMs = 60_000): Promise<RunningEntry> {
  const child = spawn(process.execPath, [...ENTRY_ARGS, path.resolve(script)], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${script} was not ready after ${timeoutMs} ms:\n${out}`)), timeoutMs);
    child.stderr!.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      for (const line of out.split('\n')) {
        if (!line.includes(readyMsg)) continue;
        try {
          const record = JSON.parse(line) as { url?: string };
          if (record.url) {
            clearTimeout(timer);
            resolve({ child, url: record.url, exited, output: () => out, stop });
          }
        } catch {
          // half a line; the next chunk completes it
        }
      }
    });
    void exited.then((code) => {
      clearTimeout(timer);
      reject(new Error(`${script} exited with code ${code} before it was ready:\n${out}`));
    });
  });
}

/** Runs an entry point or script to the end. Rejects (with .code, .stdout, .stderr) when it exits non-zero. */
export function runEntry(script: string, env: NodeJS.ProcessEnv, args: string[] = [], timeoutMs = 60_000) {
  return execFileAsync(process.execPath, [...ENTRY_ARGS, path.resolve(script), ...args], { cwd: process.cwd(), env, timeout: timeoutMs });
}

export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function waitUntil(probe: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}
