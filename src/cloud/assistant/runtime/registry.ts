// Where the conversation runtime comes from (task ai-5-conversation-runtime). It is on only with
// META_LISTER_REPLY_PROVIDER=model; with the setting absent (or none/http) nothing here runs and inbox.ts keeps
// today's deterministic reply. Settings:
//   META_LISTER_MODEL_API             anthropic | openai (required)
//   META_LISTER_MODEL_CREDENTIAL_DIR  the folder holding the key files a configuration names (required)
//   META_LISTER_MODEL_BASE_URL        optional; https only (plain http to loopback only inside a test run)
// The model, timeout, size limit and credential file name come from each dealership's active configuration (ai-4).
// The inbox (src/cloud/services/inbox.ts) reads these from the cloud process environment on its first ingest. Without a
// logger given, the lines go to stdout as JSON lines like the rest of the cloud ({"svc":"cloud"}), never a key.
// #489: while the cloud has a daily spending cap (spend.ts), every runtime handed out here has its adapter metered.
import { createLogger, type Logger } from '../../../shared/log.js';
import type { Cloud } from '../../context.js';
import { createNoneReplyProvider, inTestRun, type ReplyProvider } from '../reply-provider.js';
import { createModelAdapter, MODEL_APIS, type ModelApi } from './adapters.js';
import type { ConversationRuntime } from './conversation.js';
import { meteredAdapter, modelSpendFor } from './spend.js';

export interface ModelSettings {
  api: ModelApi;
  credentialDir: string;
  baseUrl?: string;
}

type Env = Record<string, string | undefined>;

/** Whether the model runtime is selected. */
export function modelSelected(env: Env): boolean {
  return (env['META_LISTER_REPLY_PROVIDER'] ?? '').trim() === 'model';
}

/** The model settings, or an Error naming the missing or bad setting (never a value). */
export function modelSettingsFromEnv(env: Env): ModelSettings {
  const api = (env['META_LISTER_MODEL_API'] ?? '').trim();
  if (!(MODEL_APIS as readonly string[]).includes(api)) throw new Error('META_LISTER_REPLY_PROVIDER=model needs META_LISTER_MODEL_API=anthropic or openai.');
  const credentialDir = (env['META_LISTER_MODEL_CREDENTIAL_DIR'] ?? '').trim();
  if (!credentialDir) throw new Error('META_LISTER_REPLY_PROVIDER=model needs META_LISTER_MODEL_CREDENTIAL_DIR.');
  const baseUrl = (env['META_LISTER_MODEL_BASE_URL'] ?? '').trim();
  return { api: api as ModelApi, credentialDir, ...(baseUrl ? { baseUrl } : {}) };
}

/** Builds the runtime from the settings; throws on a bad setting. */
export function runtimeFromEnv(env: Env, opts: { logger?: Logger } = {}): ConversationRuntime {
  const s = modelSettingsFromEnv(env);
  const logger = opts.logger ?? defaultLogger();
  const adapter = createModelAdapter({ api: s.api, credentialDir: s.credentialDir, ...(s.baseUrl ? { baseUrl: s.baseUrl } : {}), allowLoopbackHttp: inTestRun(), logger });
  return { adapter, logger };
}

/** The cloud's stdout JSON-lines logger, as main.ts builds it. */
const defaultLogger = (): Logger => createLogger({ svc: 'cloud' });

const attached = new WeakMap<Cloud, ConversationRuntime | null>();

/** Tests (and a future main.ts wiring) attach a runtime to one cloud; null detaches it. */
export function attachConversationRuntime(cloud: Cloud, runtime: ConversationRuntime | null): void {
  if (runtime === null) attached.delete(cloud);
  else attached.set(cloud, runtime);
}

/**
 * The runtime for this cloud, or null when the model is not selected. A bad setting logs one error (its message
 * names the setting only) and answers null, so the inbox keeps today's reply instead of failing ingest.
 */
export function conversationRuntimeFor(cloud: Cloud, env: Env = process.env, opts: { logger?: Logger } = {}): ConversationRuntime | null {
  if (!modelSelected(env)) return null;
  const known = attached.get(cloud);
  if (known !== undefined) return metered(cloud, known);
  try {
    const runtime = runtimeFromEnv(env, opts);
    attached.set(cloud, runtime);
    return metered(cloud, runtime);
  } catch (err) {
    (opts.logger ?? defaultLogger()).log('error', 'model runtime not started', { outcome: 'BAD_SETTINGS', reason: err instanceof Error ? err.message : 'unknown' });
    attached.set(cloud, null);
    return null;
  }
}

/** #489: the runtime with the daily spending cap in front of its adapter; unchanged when no cap is set. */
function metered(cloud: Cloud, runtime: ConversationRuntime | null): ConversationRuntime | null {
  return runtime && modelSpendFor(cloud) ? { ...runtime, adapter: meteredAdapter(cloud, runtime.adapter) } : runtime;
}

/**
 * The factory replyProviderFromEnv takes for 'model'. The model provider needs a dealership's configuration and the
 * verified grounding, so it is built per conversation (conversation.ts); outside a conversation this answers the none
 * provider after checking the settings, so a bad setting still fails at start-up.
 */
export function modelReplyProviderFactory(env: Env): ReplyProvider {
  modelSettingsFromEnv(env);
  return { ...createNoneReplyProvider(), name: 'model' };
}
