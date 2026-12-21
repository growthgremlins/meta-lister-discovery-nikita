// @ts-check
// Model providers behind one small interface. An engineer configures one per computer
// (`training provider set ...`); Trainer D never handles a key.
//   anthropic  - the Claude API with an operator-supplied API key (macOS Keychain, a private
//                file in the training home, or ANTHROPIC_API_KEY for engineers).
//   openai     - the OpenAI API with an operator-supplied API key (same storage, OPENAI_API_KEY).
//   claude-cli - the signed-in Claude Code CLI on this computer (the person's own Claude plan).
//   none       - not configured: testing is shown as unavailable. There is no fake fallback.
// Each provider's key is stored under its own name, so switching back does not need a re-paste.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_MODEL = 'claude-opus-5-5';
export const DEFAULT_OPENAI_MODEL = 'gpt-6.1-terra';
const KEYCHAIN_SERVICE = 'dreidas-ai-training';
const MAX_TOKENS = 4096;
const OPENAI_BASE_URL = 'https://api.openai.com/v1';

/**
 * Where each provider's API key lives and what one looks like. The patterns only catch a key
 * pasted into the wrong provider; the API is the real check.
 */
const KEY_KINDS = {
  anthropic: {
    env: 'ANTHROPIC_API_KEY',
    account: 'anthropic-api-key',
    label: 'Dreidas AI Training (Anthropic API key)',
    pattern: /^sk-ant-[A-Za-z0-9_-]{20,}$/,
    hint: 'That does not look like an Anthropic API key (it should start with "sk-ant-").',
  },
  openai: {
    env: 'OPENAI_API_KEY',
    account: 'openai-api-key',
    label: 'Dreidas AI Training (OpenAI API key)',
    pattern: /^sk-(?!ant-)[A-Za-z0-9_-]{20,}$/,
    hint: 'That does not look like an OpenAI API key (it should start with "sk-"; an "sk-ant-" key is an Anthropic one).',
  },
};

/** @typedef {keyof typeof KEY_KINDS} KeyKind */
const CLI_TIMEOUT_MS = 180_000;

export class ProviderError extends Error {
  /** @param {string} message plain English @param {'unavailable'|'model_error'|'refused'} code */
  constructor(message, code = 'model_error') {
    super(message);
    this.code = code;
  }
}

/**
 * @typedef {{system: string, messages: {role: 'user'|'assistant', content: string}[]}} ChatRequest
 * @typedef {{text: string, model: string}} ChatResult
 * @typedef {{name: string, model: string, available: boolean, reason?: string, generate: (req: ChatRequest) => Promise<ChatResult>}} Provider
 */

/** @param {string} home @param {KeyKind} kind */
function keyFile(home, kind) {
  return path.join(home, 'secrets', KEY_KINDS[kind].account);
}

/**
 * @param {string} cmd @param {string[]} args @param {{input?: string, timeout?: number}} [opts]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: opts.timeout ?? 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** @param {string} home @param {KeyKind} [kind] @returns {Promise<{key: string, source: string} | null>} */
export async function findApiKey(home, kind = 'anthropic') {
  const spec = KEY_KINDS[kind];
  const fromEnv = process.env[spec.env]?.trim();
  if (fromEnv) return { key: fromEnv, source: spec.env };
  if (process.platform === 'darwin') {
    const r = await run('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', spec.account, '-w']);
    if (r.code === 0 && r.stdout.trim()) return { key: r.stdout.trim(), source: 'macOS Keychain' };
  }
  try {
    const key = fs.readFileSync(keyFile(home, kind), 'utf8').trim();
    if (key) return { key, source: 'private key file' };
  } catch { /* not there */ }
  return null;
}

/**
 * Stores an API key for a key-based provider: macOS Keychain on a Mac, else a private file.
 * @param {string} home @param {string} key @param {KeyKind} [kind]
 */
export async function storeApiKey(home, key, kind = 'anthropic') {
  const spec = KEY_KINDS[kind];
  const clean = key.trim();
  if (!spec.pattern.test(clean)) throw new ProviderError(spec.hint, 'unavailable');
  if (process.platform === 'darwin') {
    // -U updates an existing item. The key goes in as an argument to `security`, which is a
    // local process; it is never written to disk by us or printed.
    const r = await run('/usr/bin/security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', spec.account, '-l', spec.label, '-w', clean]);
    if (r.code !== 0) throw new ProviderError(`Could not save the key in the Keychain: ${r.stderr.trim() || `exit ${r.code}`}`, 'unavailable');
    return 'macOS Keychain';
  }
  fs.mkdirSync(path.dirname(keyFile(home, kind)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile(home, kind), clean + '\n', { mode: 0o600 });
  return 'private key file';
}

/** Common install locations for the Claude Code CLI. */
export function claudeCliCandidates() {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  return [
    path.join(home, '.local', 'bin', exe),
    path.join(home, '.claude', 'local', exe),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ];
}

/** @param {string} [configured] */
export function findClaudeCli(configured) {
  for (const p of [configured, ...claudeCliCandidates()]) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Environment for the child CLI: what it needs to run and find its sign-in, nothing from the
 * calling Claude session (session ids, messaging tokens) and no API keys.
 */
export function cliEnv() {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'SHELL', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'ProgramFiles', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH', 'XDG_CONFIG_HOME'];
  /** @type {Record<string, string>} */
  const env = {};
  for (const k of keep) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/**
 * Flattens the conversation into one prompt for the CLI, which takes a single user message.
 * @param {ChatRequest['messages']} messages
 */
export function cliPrompt(messages) {
  const lines = messages.map((m) => `${m.role === 'user' ? 'Buyer' : 'You (salesperson)'}: ${m.content}`);
  return `Here is the Marketplace conversation so far. Write only your next message to the buyer.\n\n<conversation>\n${lines.join('\n\n')}\n</conversation>`;
}

/**
 * @param {import('./home.mjs').ProviderConfig} config
 * @param {string} home
 * @returns {Promise<Provider>}
 */
export async function createProvider(config, home) {
  const model = config.model || (config.kind === 'openai' ? DEFAULT_OPENAI_MODEL : DEFAULT_MODEL);
  if (config.kind === 'anthropic') {
    const found = await findApiKey(home);
    if (!found) return unavailable('anthropic', model, 'The AI model is set up to use the Claude API, but no API key is stored on this computer. An engineer needs to run the one-time setup.');
    const client = new Anthropic({ apiKey: found.key, maxRetries: 1, timeout: 90_000 });
    return {
      name: 'anthropic',
      model,
      available: true,
      async generate(req) {
        try {
          const response = await client.beta.messages.create({
            model,
            max_tokens: MAX_TOKENS,
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            output_config: { effort: 'low' },
            system: req.system,
            messages: req.messages,
          });
          if (response.stop_reason === 'refusal') throw new ProviderError('The model declined to answer this message. Try rephrasing the buyer message.', 'refused');
          const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('').trim();
          if (!text) throw new ProviderError('The model returned an empty reply. Try again.');
          return { text, model: response.model };
        } catch (err) {
          throw toProviderError(err);
        }
      },
    };
  }
  if (config.kind === 'openai') {
    const found = await findApiKey(home, 'openai');
    if (!found) return unavailable('openai', model, 'The AI model is set up to use the OpenAI API, but no API key is stored on this computer. An engineer needs to run the one-time setup.');
    return {
      name: 'openai',
      model,
      available: true,
      generate: (req) => generateWithOpenAI(found.key, model, req),
    };
  }
  if (config.kind === 'claude-cli') {
    const bin = findClaudeCli(config.claudeBin);
    if (!bin) return unavailable('claude-cli', model, 'The AI model is set up to use Claude Code on this computer, but the Claude Code command was not found. An engineer needs to run the one-time setup.');
    return {
      name: 'claude-cli',
      model,
      available: true,
      generate: (req) => generateWithCli(bin, model, home, req),
    };
  }
  return unavailable('none', model, 'No AI model is connected on this computer yet, so tests cannot run. An engineer needs to run the one-time setup (see START_HERE.md).');
}

/** @param {string} name @param {string} model @param {string} reason @returns {Provider} */
function unavailable(name, model, reason) {
  return {
    name,
    model,
    available: false,
    reason,
    async generate() {
      throw new ProviderError(reason, 'unavailable');
    },
  };
}

/** @param {unknown} err */
function toProviderError(err) {
  if (err instanceof ProviderError) return err;
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError('The stored API key was rejected by Anthropic. An engineer needs to update it.', 'unavailable');
  }
  if (err instanceof Anthropic.RateLimitError) return new ProviderError('The AI model is busy (rate limited). Wait a minute and press Test Again.');
  if (err instanceof Anthropic.BadRequestError) return new ProviderError(`The AI model rejected the request: ${err.message}`);
  if (err instanceof Anthropic.APIConnectionError) return new ProviderError('Could not reach the AI model. Check the internet connection and press Test Again.');
  if (err instanceof Anthropic.APIError) return new ProviderError(`The AI model had a problem (${err.status ?? 'no status'}). Press Test Again in a moment.`);
  return new ProviderError(`The AI model had a problem: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * The OpenAI Chat Completions API over plain fetch, so the training tools keep their single
 * dependency (test/isolation.test.mjs). The system prompt is a system message rather than being
 * glued onto the buyer's words, so the simulator rules keep their own turn.
 * @param {string} key @param {string} model @param {ChatRequest} req
 * @returns {Promise<ChatResult>}
 */
async function generateWithOpenAI(key, model, req) {
  const base = (process.env.OPENAI_BASE_URL || OPENAI_BASE_URL).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  /** @type {Response} */
  let res;
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      // `max_tokens` is deprecated and rejected by reasoning models; the cap also covers reasoning
      // tokens, so it is what stops a runaway reply. `reasoning_effort` is flat on this endpoint.
      body: JSON.stringify({
        model,
        max_completion_tokens: MAX_TOKENS,
        reasoning_effort: 'low',
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      }),
      signal: controller.signal,
    });
  } catch (err) {
    throw new ProviderError('Could not reach the AI model. Check the internet connection and press Test Again.', 'unavailable');
  } finally {
    clearTimeout(timer);
  }

  /** @type {any} */
  let body = {};
  try { body = await res.json(); } catch { /* an error status with no JSON body */ }

  if (!res.ok) {
    const detail = typeof body?.error?.message === 'string' ? body.error.message : '';
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError('The stored API key was rejected by OpenAI. An engineer needs to update it.', 'unavailable');
    }
    if (res.status === 429) throw new ProviderError('The AI model is busy (rate limited). Wait a minute and press Test Again.');
    if (res.status === 400) throw new ProviderError(`The AI model rejected the request: ${detail || 'bad request'}`);
    throw new ProviderError(`The AI model had a problem (${res.status}). Press Test Again in a moment.`);
  }

  const choice = body?.choices?.[0];
  if (choice?.finish_reason === 'content_filter') {
    throw new ProviderError('The model declined to answer this message. Try rephrasing the buyer message.', 'refused');
  }
  const text = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
  if (!text) throw new ProviderError('The model returned an empty reply. Try again.');
  return { text, model: typeof body?.model === 'string' ? body.model : model };
}

/**
 * @param {string} bin @param {string} model @param {string} home @param {ChatRequest} req
 * @returns {Promise<ChatResult>}
 */
async function generateWithCli(bin, model, home, req) {
  // An empty folder as the working directory, so no project CLAUDE.md or settings load.
  const cwd = path.join(home, 'tmp', 'model-cwd');
  fs.mkdirSync(cwd, { recursive: true });
  const sysFile = path.join(home, 'tmp', `system-${crypto.randomUUID()}.txt`);
  fs.writeFileSync(sysFile, req.system, { mode: 0o600 });
  const args = [
    '-p',
    '--output-format', 'json',
    '--no-session-persistence',
    '--tools', '',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', '',
    '--system-prompt-file', sysFile,
    '--model', model,
  ];
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd, env: cliEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new ProviderError('The AI model took too long to answer. Press Test Again.'));
      }, CLI_TIMEOUT_MS);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(new ProviderError(`Could not start Claude Code: ${e.message}`, 'unavailable')); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      child.stdin.end(cliPrompt(req.messages));
    });
    /** @type {any} */
    let parsed = null;
    try { parsed = JSON.parse(out.stdout); } catch { /* handled below */ }
    if (!parsed || typeof parsed !== 'object') {
      const detail = (out.stderr || out.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300);
      throw new ProviderError(`Claude Code did not answer (exit ${out.code}). ${detail}`);
    }
    if (parsed.is_error) {
      const text = String(parsed.result ?? parsed.subtype ?? 'unknown error');
      if (/log ?in|auth|credential|token/i.test(text)) throw new ProviderError('Claude Code on this computer is not signed in. An engineer needs to sign it in once.', 'unavailable');
      if (/limit/i.test(text)) throw new ProviderError(`The Claude plan's usage limit was reached: ${text.slice(0, 200)}`);
      throw new ProviderError(`The AI model had a problem: ${text.slice(0, 300)}`);
    }
    if (parsed.stop_reason === 'refusal') throw new ProviderError('The model declined to answer this message. Try rephrasing the buyer message.', 'refused');
    const text = String(parsed.result ?? '').trim();
    if (!text) throw new ProviderError('The model returned an empty reply. Try again.');
    const used = parsed.modelUsage && typeof parsed.modelUsage === 'object' ? Object.keys(parsed.modelUsage)[0] : null;
    return { text, model: used || model };
  } finally {
    fs.rm(sysFile, { force: true }, () => {});
  }
}
