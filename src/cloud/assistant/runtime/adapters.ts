// Model adapters of the conversation runtime (task ai-5-conversation-runtime, D38): Anthropic's Messages API and
// OpenAI's Chat Completions API over plain fetch. No SDK, no new dependency. One request per draft and no retry: a
// failed call answers a typed error and the conversation pauses. The key is read from the credential file the active
// configuration names, on every call, and never appears in a log line, an error or a result.
// #489: each call tells call.report whether a request was sent and the token usage the provider reported, for the daily
// spending cap (spend.ts); the adapter itself counts nothing.
import { join } from 'node:path';
import { silentLogger, type Logger } from '../../../shared/log.js';
import { readCapped, readToken, REPLY_LIMITS, urlProblem } from '../reply-provider.js';

export const MODEL_APIS = ['anthropic', 'openai'] as const;
export type ModelApi = (typeof MODEL_APIS)[number];

/** The Anthropic API version header this adapter speaks. */
export const ANTHROPIC_VERSION = '2026-10-21';

const DEFAULT_BASE_URL: Record<ModelApi, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com',
};

export interface ModelTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ModelCall {
  model: string;
  system: string;
  messages: ModelTurn[];
  maxTokens: number;
  /** Sent to OpenAI only: the Anthropic API version used here refuses sampling settings. */
  temperature?: number;
  timeoutMs: number;
  /** The credential file's name (from the active configuration), inside the adapter's credential folder. */
  credentialFile?: string;
  // Ids for the log line only.
  correlationId?: string;
  tenantId?: string;
  dealershipId?: string;
  /**
   * #489: told once per call whether a request was sent and the usage the provider reported (null when unknown), for
   * the daily spending cap (spend.ts). Never the text. Not part of the request.
   */
  report?: (report: ModelCallReport) => void;
}

/** The tokens the provider reported for one call. Output includes reasoning (OpenAI) or thinking (Anthropic). */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  /** Of outputTokens, the hidden reasoning tokens, when the provider says. */
  reasoningTokens?: number;
}

export interface ModelCallReport {
  /** False only when the call ended before any request left (no key, a bad timeout). */
  requested: boolean;
  usage: ModelUsage | null;
}

export type ModelErrorCode =
  | 'NOT_CONFIGURED'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'UNAUTHORIZED'
  | 'PROVIDER_ERROR'
  | 'RESPONSE_TOO_LARGE'
  | 'BAD_RESPONSE'
  | 'REFUSED'
  | 'TRUNCATED'
  // #489: refused by the daily spending cap before any request (spend.ts).
  | 'AI_DAILY_LIMIT'
  | 'AI_PRICE_MISSING';

export type ModelResult = { ok: true; text: string } | { ok: false; code: ModelErrorCode; message: string };

export interface ModelAdapter {
  readonly api: ModelApi;
  /** One request. Never throws; never retries. */
  complete(call: ModelCall): Promise<ModelResult>;
}

export interface ModelAdapterOptions {
  api: ModelApi;
  /** https:// only; plain http only to a loopback address when allowLoopbackHttp (tests with the fake model). */
  baseUrl?: string;
  /** The folder that holds the credential files. A configuration names a file in it, never a path. */
  credentialDir: string;
  allowLoopbackHttp?: boolean;
  /** 1 byte to 1 MiB, default 64 KiB. */
  maxResponseBytes?: number;
  logger?: Logger;
}

/** The output token cap of one draft: enough for the JSON answer around a reply of maxDraftChars characters. */
export function maxTokensFor(maxDraftChars: number): number {
  return Math.min(2048, 256 + Math.ceil(maxDraftChars / 2));
}

/**
 * #374 (live 2026-12-09 00:50Z): OpenAI's max_completion_tokens counts a reasoning model's hidden reasoning as well as
 * the answer. With maxDraftChars 600 the answer's cap is 556 tokens, and gpt-6-luna spent it before the answer on a
 * long chat: TRUNCATED, and the buyer's conversation paused. The OpenAI request gets this much on top of the answer's
 * cap; the draft is still held to maxDraftChars when it is checked, and a model that does not reason uses no more.
 */
export const OPENAI_REASONING_HEADROOM = 4096;

/** The output token cap the request carries: the answer's cap, plus the reasoning headroom on OpenAI (#374, #489). */
export function outputTokensMax(api: ModelApi, maxTokens: number): number {
  return api === 'openai' ? maxTokens + OPENAI_REASONING_HEADROOM : maxTokens;
}

/** The same rule as the configuration's credential file name: a plain name, never a path. */
const CREDENTIAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function createModelAdapter(opts: ModelAdapterOptions): ModelAdapter {
  if (!(MODEL_APIS as readonly string[]).includes(opts.api)) throw new Error('The model API must be anthropic or openai.');
  const base = (opts.baseUrl ?? DEFAULT_BASE_URL[opts.api]).trim().replace(/\/+$/, '');
  const problem = urlProblem(base, opts.allowLoopbackHttp === true);
  if (problem) throw new Error(`The model API address ${problem}.`);
  if (!opts.credentialDir || opts.credentialDir.trim() === '') throw new Error('The model credential folder is required.');
  const maxBytes = opts.maxResponseBytes ?? REPLY_LIMITS.defaultResponseBytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > REPLY_LIMITS.maxResponseBytes) throw new Error(`The model answer size limit must be 1 to ${REPLY_LIMITS.maxResponseBytes} bytes.`);
  const api = opts.api;
  const url = api === 'anthropic' ? `${base}/v1/messages` : `${base}/v1/chat/completions`;
  const logger = (opts.logger ?? silentLogger).child({ component: 'ai-runtime', adapter: api });

  return {
    api,
    async complete(call) {
      const started = Date.now();
      let requested = false;
      let usage: ModelUsage | null = null;
      // Ids and the outcome only: never the key, the address, the prompt or the model's answer.
      const done = (result: ModelResult, httpStatus?: number): ModelResult => {
        call.report?.({ requested, usage });
        logger.log(result.ok ? 'info' : 'warn', 'model call', {
          correlationId: call.correlationId,
          tenantId: call.tenantId,
          dealershipId: call.dealershipId,
          model: call.model,
          outcome: result.ok ? 'OK' : result.code,
          httpStatus,
          ms: Date.now() - started,
        });
        return result;
      };
      const failed = (code: ModelErrorCode, message: string, httpStatus?: number) => done({ ok: false, code, message }, httpStatus);

      const name = call.credentialFile;
      if (!name || !CREDENTIAL_NAME.test(name) || name.includes('..')) return failed('NOT_CONFIGURED', 'The configuration names no usable model credential file.');
      const key = readToken(join(opts.credentialDir, name));
      if (!key) return failed('NOT_CONFIGURED', 'The model credential file is missing, empty or not a single key.');
      if (!Number.isInteger(call.timeoutMs) || call.timeoutMs < 1 || call.timeoutMs > REPLY_LIMITS.maxTimeoutMs) return failed('NOT_CONFIGURED', 'The model timeout is out of range.');

      const headers: Record<string, string> =
        api === 'anthropic'
          ? { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION }
          : { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${key}` };
      const body =
        api === 'anthropic'
          ? { model: call.model, max_tokens: call.maxTokens, system: call.system, messages: call.messages }
          : {
              model: call.model,
              max_completion_tokens: outputTokensMax('openai', call.maxTokens),
              messages: [{ role: 'system', content: call.system }, ...call.messages],
              ...(call.temperature === undefined ? {} : { temperature: call.temperature }),
            };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), call.timeoutMs);
      let status: number | undefined;
      try {
        // One request, no retry: after any failure the conversation pauses with the reason.
        requested = true;
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: controller.signal });
        status = res.status;
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => undefined);
          return failed('UNAUTHORIZED', 'The model API refused the key.', status);
        }
        if (res.status < 200 || res.status > 299) {
          await res.body?.cancel().catch(() => undefined);
          return failed('PROVIDER_ERROR', `The model API answered HTTP ${res.status}.`, status);
        }
        const text = await readCapped(res, maxBytes);
        if (text === null) return failed('RESPONSE_TOO_LARGE', `The model API's answer is over ${maxBytes} bytes.`, status);
        let answer: unknown;
        try {
          answer = JSON.parse(text);
        } catch {
          return failed('BAD_RESPONSE', "The model API's answer is not JSON.", status);
        }
        usage = api === 'anthropic' ? anthropicUsage(answer) : openaiUsage(answer);
        const parsed = api === 'anthropic' ? anthropicText(answer) : openaiText(answer);
        return parsed.ok ? done(parsed, status) : failed(parsed.code, parsed.message, status);
      } catch {
        // The error's own message is never used: it could name the address or a header.
        if (controller.signal.aborted) return failed('TIMEOUT', `The model API did not answer within ${call.timeoutMs} ms.`, status);
        return failed('UNAVAILABLE', 'The model API could not be reached.', status);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

type Parsed = { ok: true; text: string } | { ok: false; code: ModelErrorCode; message: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const tokenCount = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000_000 ? v : null);

/** Anthropic's reported usage: input (cache writes and reads included, though no request here asks for caching) and output. */
export function anthropicUsage(answer: unknown): ModelUsage | null {
  const u = isObject(answer) ? answer['usage'] : undefined;
  if (!isObject(u)) return null;
  const input = tokenCount(u['input_tokens']);
  const output = tokenCount(u['output_tokens']);
  if (input === null || output === null) return null;
  return { inputTokens: input + (tokenCount(u['cache_creation_input_tokens']) ?? 0) + (tokenCount(u['cache_read_input_tokens']) ?? 0), outputTokens: output };
}

/** OpenAI Chat Completions' reported usage: completion_tokens include the reasoning tokens. */
export function openaiUsage(answer: unknown): ModelUsage | null {
  const u = isObject(answer) ? answer['usage'] : undefined;
  if (!isObject(u)) return null;
  const input = tokenCount(u['prompt_tokens']);
  const output = tokenCount(u['completion_tokens']);
  if (input === null || output === null) return null;
  const details = u['completion_tokens_details'];
  const reasoning = isObject(details) ? tokenCount(details['reasoning_tokens']) : null;
  return { inputTokens: input, outputTokens: output, ...(reasoning === null ? {} : { reasoningTokens: reasoning }) };
}

function anthropicText(answer: unknown): Parsed {
  if (!isObject(answer) || !Array.isArray(answer['content'])) return { ok: false, code: 'BAD_RESPONSE', message: "The model API's answer has no content." };
  const stop = answer['stop_reason'];
  if (stop === 'refusal') return { ok: false, code: 'REFUSED', message: 'The model declined to answer.' };
  if (stop === 'max_tokens') return { ok: false, code: 'TRUNCATED', message: "The model's answer was cut off at the token cap." };
  const text = answer['content']
    .filter((b): b is Record<string, unknown> => isObject(b) && b['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => b['text'] as string)
    .join('');
  return text.trim() === '' ? { ok: false, code: 'BAD_RESPONSE', message: "The model's answer has no text." } : { ok: true, text };
}

function openaiText(answer: unknown): Parsed {
  const choice = isObject(answer) && Array.isArray(answer['choices']) ? answer['choices'][0] : undefined;
  const message = isObject(choice) ? choice['message'] : undefined;
  if (!isObject(choice) || !isObject(message)) return { ok: false, code: 'BAD_RESPONSE', message: "The model API's answer has no choice." };
  if (typeof message['refusal'] === 'string' && message['refusal'] !== '') return { ok: false, code: 'REFUSED', message: 'The model declined to answer.' };
  if (choice['finish_reason'] === 'length') return { ok: false, code: 'TRUNCATED', message: "The model's answer was cut off at the token cap." };
  const text = typeof message['content'] === 'string' ? message['content'] : '';
  return text.trim() === '' ? { ok: false, code: 'BAD_RESPONSE', message: "The model's answer has no text." } : { ok: true, text };
}
