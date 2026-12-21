// The 'model' reply provider (task ai-5-conversation-runtime). It implements the ai-3 reply-provider contract on top of
// a model adapter: it checks the request, builds the prompt from the effective configuration and the verified grounding,
// makes one model call and checks the answer against the contract. It drafts only: it never books, sends or stores.
import { z } from 'zod';
import { silentLogger, type Logger } from '../../../shared/log.js';
import type { EffectiveConfig } from '../config/index.js';
import type { AssistantPrincipal } from '../contracts.js';
import {
  buildReplyDraftRequest,
  checkResponse,
  fail,
  REPLY_INTENTS,
  REPLY_PROVIDER_CONTRACT_VERSION,
  type ReplyProvider,
  type ReplyProviderErrorCode,
} from '../reply-provider.js';
import { maxTokensFor, type ModelAdapter, type ModelErrorCode } from './adapters.js';
import { buildPrompt, MODEL_PAUSES, type Grounding } from './prompt.js';

/** What one draft call did, for the runtime's audit and the replay transcript. Never holds the key. */
export interface DraftTrace {
  promptSha256: string;
  system: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  pause?: (typeof MODEL_PAUSES)[number];
  bookSlotStart?: string;
  /** The buyer's name as the model read it from the conversation (#361); the runtime keeps it only when a buyer wrote it. */
  buyerName?: string;
  adapterCode?: ModelErrorCode;
}

export interface ModelReplyProviderOptions {
  config: EffectiveConfig;
  adapter: ModelAdapter;
  grounding: Grounding;
  onTrace?: (trace: DraftTrace) => void;
  logger?: Logger;
}

/** The JSON object the prompt asks the model for. Unknown intents and odd confidences are tolerated, nothing else. */
const ModelAnswerSchema = z.object({
  reply: z.string().default(''),
  intent: z.enum(REPLY_INTENTS).catch('general'),
  bookSlotStart: z.string().min(1).max(64).optional().nullable(),
  pause: z.enum(MODEL_PAUSES).optional().nullable(),
  /** #361: the buyer's own name when they wrote it; anything unusable is dropped, never a reason to refuse the answer. */
  buyerName: z.string().trim().min(1).max(100).optional().nullable().catch(undefined),
  confidence: z.number().min(0).max(1).catch(0.5).default(0.5),
});

/** The model's JSON object: code fences dropped, the first `{` to the last `}`. Null when there is none. */
export function parseModelAnswer(text: string): z.infer<typeof ModelAnswerSchema> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const parsed = ModelAnswerSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const ADAPTER_TO_PROVIDER: Record<ModelErrorCode, ReplyProviderErrorCode> = {
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  TIMEOUT: 'TIMEOUT',
  UNAVAILABLE: 'UNAVAILABLE',
  UNAUTHORIZED: 'UNAUTHORIZED',
  PROVIDER_ERROR: 'PROVIDER_ERROR',
  RESPONSE_TOO_LARGE: 'RESPONSE_TOO_LARGE',
  BAD_RESPONSE: 'BAD_RESPONSE',
  REFUSED: 'PROVIDER_ERROR',
  TRUNCATED: 'PROVIDER_ERROR',
  AI_DAILY_LIMIT: 'AI_DAILY_LIMIT',
  AI_PRICE_MISSING: 'AI_PRICE_MISSING',
};

export function createModelReplyProvider(opts: ModelReplyProviderOptions): ReplyProvider {
  const { config, adapter, grounding } = opts;
  const logger = (opts.logger ?? silentLogger).child({ component: 'ai-runtime' });
  return {
    name: 'model',
    async draft(principal: AssistantPrincipal, input: unknown) {
      const built = buildReplyDraftRequest(principal, input);
      if (!built.ok) return built;
      const request = built.request;
      // The configuration is one dealership's: it never drafts for another tenant or dealership.
      if (request.tenantId !== config.tenantId || request.dealershipId !== config.dealershipId) {
        return fail('INVALID_REQUEST', 'The configuration belongs to another dealership.');
      }
      if (config.settings.provider !== 'http') return fail('NOT_CONFIGURED', 'The active configuration turns the reply AI off.');

      const prompt = buildPrompt({ config, grounding, conversation: request.conversation.map((m) => ({ from: m.from, text: m.text })) });
      const trace: DraftTrace = { promptSha256: prompt.sha256, system: prompt.system, messages: prompt.messages };
      const report = () => opts.onTrace?.(trace);

      const result = await adapter.complete({
        model: config.settings.model,
        system: prompt.system,
        messages: prompt.messages,
        maxTokens: maxTokensFor(config.settings.maxDraftChars),
        ...(config.settings.temperature === undefined ? {} : { temperature: config.settings.temperature }),
        timeoutMs: config.settings.timeoutMs,
        ...(config.settings.credentialFile ? { credentialFile: config.settings.credentialFile } : {}),
        correlationId: request.correlationId,
        tenantId: request.tenantId,
        dealershipId: request.dealershipId,
      });
      if (!result.ok) {
        trace.adapterCode = result.code;
        report();
        return fail(ADAPTER_TO_PROVIDER[result.code], result.message);
      }

      const answer = parseModelAnswer(result.text);
      if (!answer) {
        report();
        logger.log('warn', 'model answer unusable', { correlationId: request.correlationId, outcome: 'BAD_RESPONSE' });
        return fail('BAD_RESPONSE', "The model's answer is not the JSON object the prompt asks for.");
      }
      if (answer.pause) trace.pause = answer.pause;
      if (answer.bookSlotStart) trace.bookSlotStart = answer.bookSlotStart;
      if (answer.buyerName) trace.buyerName = answer.buyerName;
      report();

      const suggest = answer.bookSlotStart && !answer.pause && request.allowedActions.includes('suggest_booking');
      return checkResponse(request, {
        contractVersion: REPLY_PROVIDER_CONTRACT_VERSION,
        correlationId: request.correlationId,
        draftText: answer.reply.trim(),
        intent: answer.intent,
        ...(suggest ? { bookingSuggestion: { call: 'book', slotStart: answer.bookSlotStart } } : {}),
        confidence: answer.confidence,
        provider: 'model',
        model: config.settings.model,
        needsHuman: Boolean(answer.pause),
      });
    },
  };
}
