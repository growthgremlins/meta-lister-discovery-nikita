// The reply-draft provider contract, version 1 (task ai-2-reply-provider-contract). How the platform asks a reply AI
// for a draft answer to a buyer. ai-1 (contracts.ts, service.ts) is the other direction: the calls the AI makes.
//
// A draft is only ever returned to the caller: nothing here sends, queues or stores a reply. The training dashboard
// (D28) is training only. The one production user is the conversation runtime (task ai-5-conversation-runtime,
// src/cloud/assistant/runtime/), off unless META_LISTER_REPLY_PROVIDER=model; test/cloud.reply-provider.test.ts checks
// that nothing else imports this module. See docs/specs/REPLY_PROVIDER_CONTRACT.md and docs/specs/AI_RUNTIME.md.
//
// Providers: 'none' (the default, always NOT_CONFIGURED so a caller can only mark the conversation for a person),
// 'fake' (deterministic, tests only), 'http' (off unless META_LISTER_REPLY_PROVIDER=http plus its URL and token
// file are set) and 'model' (the runtime's own model provider, built in runtime/provider.ts). Each makes at most one
// request per draft: no retry.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { isLoopbackHost } from '../../shared/http.js';
import { silentLogger, type Logger } from '../../shared/log.js';
import { AssistantPrincipalSchema, type AssistantPrincipal } from './contracts.js';

export const REPLY_PROVIDER_CONTRACT_VERSION = 1 as const;

/** Caps. The message and draft caps follow the training dashboard's buyer-message limit (2,000 characters). */
export const REPLY_LIMITS = Object.freeze({
  maxMessages: 50,
  maxMessageChars: 2_000,
  maxDraftChars: 2_000,
  maxVehicleFacts: 30,
  maxFactChars: 300,
  maxRequestBytes: 256 * 1024,
  defaultResponseBytes: 64 * 1024,
  maxResponseBytes: 1024 * 1024,
  defaultTimeoutMs: 15_000,
  maxTimeoutMs: 60_000,
});

/**
 * What the buyer is asking about, a closed list. One per starter category of the training dashboard
 * (the training tool's starter category list), in the same order; "Free conversation" is not a category and has no intent.
 */
export const REPLY_INTENTS = [
  'vehicle_availability',
  'price_objection',
  'financing',
  'trade_in',
  'vehicle_details',
  'appointment_request',
  'general',
] as const;
export type ReplyIntent = (typeof REPLY_INTENTS)[number];

/**
 * What the dealership lets the reply AI do in a draft. 'answer_questions' is the plain reply; 'ask_contact_info' lets
 * the draft ask for a phone or email; 'suggest_booking' lets the response carry a booking suggestion. None of them
 * performs anything: the caller decides what happens with a draft.
 */
export const REPLY_ACTIONS = ['answer_questions', 'ask_contact_info', 'suggest_booking'] as const;
export type ReplyAction = (typeof REPLY_ACTIONS)[number];

const Id = z.string().min(1).max(100);
const Version = z.literal(REPLY_PROVIDER_CONTRACT_VERSION);
const ZonedTime = z.string().max(64).datetime({ offset: true });

const VehicleSchema = z
  .object({
    vehicleId: Id,
    title: z.string().trim().min(1).max(200),
    year: z.number().int().min(1900).max(2100),
    make: z.string().trim().min(1).max(60),
    model: z.string().trim().min(1).max(60),
    trim: z.string().trim().max(60).optional(),
    /** Whole-dollar cents, as in ai-1's AssistantVehicle; null when the dealership has not priced it. */
    priceCents: z.number().int().min(0).nullable(),
    mileage: z.number().int().min(0).nullable(),
    status: z.enum(['IN_STOCK', 'SOLD']),
    /** Short facts from the vehicle sheet ("Exterior: Magnetic Gray"), like the training dashboard's facts list. */
    facts: z.array(z.string().trim().min(1).max(REPLY_LIMITS.maxFactChars)).max(REPLY_LIMITS.maxVehicleFacts).default([]),
  })
  .strict();

const MessageSchema = z
  .object({
    from: z.enum(['buyer', 'dealer']),
    text: z.string().min(1).max(REPLY_LIMITS.maxMessageChars),
    at: ZonedTime,
  })
  .strict();

const ConversationSchema = z
  .array(MessageSchema)
  .min(1)
  .max(REPLY_LIMITS.maxMessages)
  .refine((c) => c.at(-1)?.from === 'buyer', { message: 'the last message must be from the buyer' })
  .refine((c) => c.every((m, i) => i === 0 || Date.parse(m.at) >= Date.parse(c[i - 1]!.at)), { message: 'messages must be in time order' });

const ActionsSchema = z
  .array(z.enum(REPLY_ACTIONS))
  .min(1)
  .max(REPLY_ACTIONS.length)
  .refine((a) => new Set(a).size === a.length, { message: 'allowed actions must not repeat' });

const inputShape = {
  contractVersion: Version,
  /** The lead the conversation belongs to (ai-1's leadId). */
  leadId: Id,
  vehicle: VehicleSchema.nullable(),
  conversation: ConversationSchema,
  allowedActions: ActionsSchema,
  correlationId: z.string().trim().min(1).max(120),
};

/** What a caller supplies. Never a tenant or dealership id: those come from the principal (strict: refused here). */
export const ReplyDraftInputSchema = z.object(inputShape).strict();
export type ReplyDraftInput = z.input<typeof ReplyDraftInputSchema>;

/** What a provider receives (the http provider's POST body): the input plus the principal's scope. */
export const ReplyDraftRequestSchema = z.object({ ...inputShape, tenantId: Id, dealershipId: Id }).strict();
export type ReplyDraftRequest = z.infer<typeof ReplyDraftRequestSchema>;

/** A booking the AI suggests. It names ai-1's `book` call; the provider never books. The caller decides. */
const BookingSuggestionSchema = z.object({ call: z.literal('book'), slotStart: ZonedTime }).strict();

export const ReplyDraftResponseSchema = z
  .object({
    contractVersion: Version,
    /** Must echo the request's correlationId. */
    correlationId: z.string().trim().min(1).max(120),
    /** The draft. Empty only when needsHuman is true. */
    draftText: z.string().max(REPLY_LIMITS.maxDraftChars),
    intent: z.enum(REPLY_INTENTS),
    bookingSuggestion: BookingSuggestionSchema.optional(),
    confidence: z.number().min(0).max(1),
    provider: z.string().trim().min(1).max(60),
    model: z.string().trim().min(1).max(120),
    /** The AI asks for a person to handle this conversation. */
    needsHuman: z.boolean(),
  })
  .strict()
  .refine((r) => r.needsHuman || r.draftText.trim() !== '', { message: 'an empty draft must ask for a person' });
export type ReplyDraftResponse = z.infer<typeof ReplyDraftResponseSchema>;

// ---- results ----

export type ReplyProviderErrorCode =
  | 'NOT_CONFIGURED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_REQUEST'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'UNAUTHORIZED'
  | 'PROVIDER_ERROR'
  | 'RESPONSE_TOO_LARGE'
  | 'BAD_RESPONSE'
  | 'INVALID_RESPONSE'
  // #489: the cloud's daily AI spending cap refused the model call before any request (runtime/spend.ts).
  | 'AI_DAILY_LIMIT'
  | 'AI_PRICE_MISSING';

export interface ReplyProviderError {
  ok: false;
  /** The message is plain English and never holds the token, the URL, the conversation or the service's answer. */
  error: { code: ReplyProviderErrorCode; message: string };
  /** Always true: without a draft, the only thing a caller may do is mark the conversation for a person. */
  needsHuman: true;
}

/** A draft, returned to the caller only. Nothing sends, queues or stores it. */
export type ReplyDraftResult = { ok: true; draft: ReplyDraftResponse } | ReplyProviderError;

export interface ReplyProvider {
  readonly name: 'none' | 'fake' | 'http' | 'model';
  /** Asks for one draft. Never throws for a bad input or a failed service; answers a typed error instead. */
  draft(principal: AssistantPrincipal, input: unknown): Promise<ReplyDraftResult>;
}

export const fail = (code: ReplyProviderErrorCode, message: string): ReplyProviderError => ({ ok: false, error: { code, message }, needsHuman: true });

/** Checks the principal and the input, and adds the principal's tenant and dealership. */
export function buildReplyDraftRequest(principal: AssistantPrincipal, input: unknown): { ok: true; request: ReplyDraftRequest } | ReplyProviderError {
  const p = AssistantPrincipalSchema.safeParse(principal);
  if (!p.success) return fail('INVALID_REQUEST', 'The caller principal is not valid.');
  const version = input !== null && typeof input === 'object' ? (input as Record<string, unknown>)['contractVersion'] : undefined;
  if (version !== REPLY_PROVIDER_CONTRACT_VERSION) return fail('UNSUPPORTED_VERSION', `contractVersion must be ${REPLY_PROVIDER_CONTRACT_VERSION}.`);
  const i = ReplyDraftInputSchema.safeParse(input);
  if (!i.success) return fail('INVALID_REQUEST', `The draft request is not valid: ${issuePaths(i.error)}.`);
  return { ok: true, request: { ...i.data, tenantId: p.data.tenantId, dealershipId: p.data.dealershipId } };
}

/** Field paths only, never the values (a value could be buyer text or a secret pasted in the wrong place). */
export function issuePaths(error: z.ZodError): string {
  return [...new Set(error.issues.map((i) => i.path.join('.') || '(root)'))].slice(0, 5).join(', ');
}

/** Checks a provider's answer against the schema and against the request it answers. */
export function checkResponse(request: ReplyDraftRequest, answer: unknown): ReplyDraftResult {
  const r = ReplyDraftResponseSchema.safeParse(answer);
  if (!r.success) return fail('INVALID_RESPONSE', `The reply service's answer does not match the contract: ${issuePaths(r.error)}.`);
  if (r.data.correlationId !== request.correlationId) return fail('INVALID_RESPONSE', "The reply service's answer is for another request.");
  if (r.data.bookingSuggestion && !request.allowedActions.includes('suggest_booking')) {
    return fail('INVALID_RESPONSE', "The reply service suggested a booking the dealership does not allow.");
  }
  return { ok: true, draft: r.data };
}

// ---- none (the default) ----

export function createNoneReplyProvider(): ReplyProvider {
  return {
    name: 'none',
    async draft() {
      return fail('NOT_CONFIGURED', 'No reply AI is configured. Mark the conversation for a person.');
    },
  };
}

// ---- fake (tests only) ----

export interface FakeReplyProviderOptions {
  /** A scripted answer instead of the built-in one; it goes through the same response checks. */
  answer?: (request: ReplyDraftRequest) => unknown;
}

const FAKE_RULES: [RegExp, ReplyIntent][] = [
  [/financ|credit|payment|monthly|loan|apr\b/i, 'financing'],
  [/trade[- ]?in|trade my|trading/i, 'trade_in'],
  [/test drive|come (in|by|see)|appointment|visit|schedule/i, 'appointment_request'],
  [/price|lowest|discount|deal|best you can|\$\d/i, 'price_objection'],
  [/available|still (for sale|there)|sold/i, 'vehicle_availability'],
  [/mile|feature|condition|history|accident|engine|color|colour|tires/i, 'vehicle_details'],
];

export function inTestRun(): boolean {
  return Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test';
}

/** A deterministic provider for tests. It refuses to exist outside a test run; no setting selects it. */
export function createFakeReplyProvider(opts: FakeReplyProviderOptions = {}): ReplyProvider {
  if (!inTestRun()) throw new Error('The fake reply provider is for tests only.');
  return {
    name: 'fake',
    async draft(principal, input) {
      const built = buildReplyDraftRequest(principal, input);
      if (!built.ok) return built;
      const request = built.request;
      if (opts.answer) return checkResponse(request, opts.answer(request));
      const last = request.conversation.at(-1)!.text;
      const intent = FAKE_RULES.find(([re]) => re.test(last))?.[1] ?? 'general';
      return checkResponse(request, {
        contractVersion: REPLY_PROVIDER_CONTRACT_VERSION,
        correlationId: request.correlationId,
        draftText: `[FAKE DRAFT, not for sending] intent ${intent}${request.vehicle ? ` about ${request.vehicle.title}` : ''}.`,
        intent,
        confidence: 0.5,
        provider: 'fake',
        model: 'fake-deterministic-1',
        needsHuman: false,
      });
    },
  };
}

// ---- http ----

export interface HttpReplyProviderOptions {
  /** https:// only (plain http only to a loopback address when allowLoopbackHttp, for tests). */
  url: string;
  /** A file whose first line is the bearer token. Read on every call, so a rotated token is picked up. */
  tokenFile: string;
  /** 1 to 60,000 ms, default 15,000. Covers the whole call, the answer's body included. */
  timeoutMs?: number;
  /** 1 to 1 MiB, default 64 KiB. */
  maxResponseBytes?: number;
  /** Plain http to a loopback address (tests with a local stub). Never for a real service. */
  allowLoopbackHttp?: boolean;
  logger?: Logger;
}

export function urlProblem(raw: string, allowLoopbackHttp: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return 'must be an https:// address';
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:' && !(allowLoopbackHttp && isLoopbackHost(host))) return 'must be an https:// address (plain http is refused)';
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must be an https:// address';
  if (url.username || url.password) return 'must be an address without a user name or password';
  return null;
}

/** The token from its file, or null. Only visible ASCII without spaces fits in a bearer header. */
export function readToken(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const token = text.split(/\r?\n/)[0]?.trim() ?? '';
  return /^[\x21-\x7e]{1,4096}$/.test(token) ? token : null;
}

/** Reads the body up to a byte cap. Returns null when the cap is passed. */
export async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createHttpReplyProvider(opts: HttpReplyProviderOptions): ReplyProvider {
  const problem = urlProblem(opts.url, opts.allowLoopbackHttp === true);
  if (problem) throw new Error(`The reply service address ${problem}.`);
  const timeoutMs = opts.timeoutMs ?? REPLY_LIMITS.defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > REPLY_LIMITS.maxTimeoutMs) throw new Error(`The reply timeout must be 1 to ${REPLY_LIMITS.maxTimeoutMs} ms.`);
  const maxBytes = opts.maxResponseBytes ?? REPLY_LIMITS.defaultResponseBytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > REPLY_LIMITS.maxResponseBytes) throw new Error(`The reply size limit must be 1 to ${REPLY_LIMITS.maxResponseBytes} bytes.`);
  const url = opts.url.trim();
  const logger = (opts.logger ?? silentLogger).child({ component: 'reply-provider', provider: 'http' });

  return {
    name: 'http',
    async draft(principal, input) {
      const built = buildReplyDraftRequest(principal, input);
      if (!built.ok) return built;
      const request = built.request;
      const started = Date.now();
      // Ids and the outcome only: never the token, the address, the conversation or the service's answer.
      const done = (result: ReplyDraftResult, status?: number): ReplyDraftResult => {
        const fields = {
          correlationId: request.correlationId,
          tenantId: request.tenantId,
          dealershipId: request.dealershipId,
          outcome: result.ok ? 'OK' : result.error.code,
          httpStatus: status,
          ms: Date.now() - started,
        };
        logger.log(result.ok ? 'info' : 'warn', 'reply draft', fields);
        return result;
      };

      const token = readToken(opts.tokenFile);
      if (!token) return done(fail('NOT_CONFIGURED', 'The reply service token file is missing, empty or not a single token.'));
      const body = JSON.stringify(request);
      if (Buffer.byteLength(body) > REPLY_LIMITS.maxRequestBytes) return done(fail('INVALID_REQUEST', 'The draft request is too large.'));

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status: number | undefined;
      try {
        // One POST, no retry: after a send-like error the caller marks the conversation for a person.
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
          body,
          redirect: 'manual',
          signal: controller.signal,
        });
        status = res.status;
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => undefined);
          return done(fail('UNAUTHORIZED', 'The reply service refused the token.'), status);
        }
        if (res.status < 200 || res.status > 299) {
          await res.body?.cancel().catch(() => undefined);
          return done(fail('PROVIDER_ERROR', `The reply service answered HTTP ${res.status}.`), status);
        }
        const text = await readCapped(res, maxBytes);
        if (text === null) return done(fail('RESPONSE_TOO_LARGE', `The reply service's answer is over ${maxBytes} bytes.`), status);
        let answer: unknown;
        try {
          answer = JSON.parse(text);
        } catch {
          return done(fail('BAD_RESPONSE', "The reply service's answer is not JSON."), status);
        }
        return done(checkResponse(request, answer), status);
      } catch {
        // The error's own message is never used: it could name the address or a header.
        if (controller.signal.aborted) return done(fail('TIMEOUT', `The reply service did not answer within ${timeoutMs} ms.`), status);
        return done(fail('UNAVAILABLE', 'The reply service could not be reached.'), status);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ---- settings ----

/**
 * The provider the settings select. Absent or 'none': the none provider (today's behaviour). 'http' needs
 * META_LISTER_REPLY_PROVIDER_URL and META_LISTER_REPLY_PROVIDER_TOKEN_FILE (and takes an optional
 * META_LISTER_REPLY_PROVIDER_TIMEOUT_MS). 'model' needs the runtime's factory (opts.model, from runtime/registry.ts):
 * the model provider is built per conversation from the dealership's configuration. 'fake' and anything else are refused.
 */
export function replyProviderFromEnv(
  env: Record<string, string | undefined>,
  opts: { logger?: Logger; model?: (env: Record<string, string | undefined>) => ReplyProvider } = {},
): ReplyProvider {
  const kind = (env['META_LISTER_REPLY_PROVIDER'] ?? '').trim();
  if (kind === '' || kind === 'none') return createNoneReplyProvider();
  if (kind === 'fake') throw new Error('META_LISTER_REPLY_PROVIDER=fake is refused: the fake reply provider is for tests only.');
  if (kind === 'model') {
    if (!opts.model) throw new Error('META_LISTER_REPLY_PROVIDER=model is built by the conversation runtime (src/cloud/assistant/runtime/registry.ts).');
    return opts.model(env);
  }
  if (kind !== 'http') throw new Error('META_LISTER_REPLY_PROVIDER must be none, http or model.');
  const url = env['META_LISTER_REPLY_PROVIDER_URL']?.trim();
  if (!url) throw new Error('META_LISTER_REPLY_PROVIDER=http needs META_LISTER_REPLY_PROVIDER_URL.');
  const tokenFile = env['META_LISTER_REPLY_PROVIDER_TOKEN_FILE']?.trim();
  if (!tokenFile) throw new Error('META_LISTER_REPLY_PROVIDER=http needs META_LISTER_REPLY_PROVIDER_TOKEN_FILE.');
  const rawTimeout = env['META_LISTER_REPLY_PROVIDER_TIMEOUT_MS']?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : undefined;
  return createHttpReplyProvider({ url, tokenFile, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(opts.logger ? { logger: opts.logger } : {}) });
}
