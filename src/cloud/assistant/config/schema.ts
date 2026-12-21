// The content of one assistant configuration version (task ai-4-assistant-config-versions): sales instructions,
// model/provider settings, approved example sets and replay definitions. A GLOBAL version carries all of it; a
// DEALERSHIP override carries only what it changes. See docs/specs/ASSISTANT_CONFIG.md.
//
// Settings never hold a secret: only the provider name, the model id, limits and the NAME of a credential file that
// lives next to the cloud (never a path, never a key). Unknown keys are refused (strict), so an "apiKey" cannot slip in.
//
// The intents and limits below copy the reply provider contract (reply-provider.ts) on purpose: production code does not
// import that module yet (test/cloud.reply-provider.test.ts), and test/cloud.ai-config.test.ts checks the values agree.
import { z } from 'zod';

/** The reply contract's intents, in its order (REPLY_INTENTS). */
export const CONFIG_INTENTS = [
  'vehicle_availability',
  'price_objection',
  'financing',
  'trade_in',
  'vehicle_details',
  'appointment_request',
  'general',
] as const;
export type ConfigIntent = (typeof CONFIG_INTENTS)[number];

/** Providers a production configuration may name. 'fake' is for tests only and refused here, as in replyProviderFromEnv. */
export const CONFIG_PROVIDERS = ['none', 'http'] as const;

export const CONFIG_LIMITS = Object.freeze({
  maxInstructionsChars: 20_000,
  maxDraftChars: 2_000, // REPLY_LIMITS.maxDraftChars
  minTimeoutMs: 1_000,
  maxTimeoutMs: 60_000, // REPLY_LIMITS.maxTimeoutMs
  maxMessageChars: 2_000, // REPLY_LIMITS.maxMessageChars
  maxMessages: 50, // REPLY_LIMITS.maxMessages
  maxExampleSets: 20,
  maxExamplesPerSet: 200,
  maxReplays: 200,
  maxPhrases: 20,
  maxPhraseChars: 200,
  maxNoteChars: 2_000,
  maxBodyBytes: 2 * 1024 * 1024,
});

const ItemId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,59}$/, 'use lowercase letters, digits, - and _ (at most 60)');

/** Looks like a key or token rather than a file name: refused, so a secret pasted in the wrong field never gets stored. */
export const SECRET_LIKE = /^(sk-|sk_|pk_|rk_|xox|ghp_|gho_|github_pat_|glpat-|eyJ|AKIA|AIza)/;

const CredentialFileName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'give only the name of a credential file next to the cloud, not a path')
  .refine((v) => !SECRET_LIKE.test(v), { message: 'this looks like a key, not a file name: never put a secret in the configuration' });

const settingsShape = {
  provider: z.enum(CONFIG_PROVIDERS),
  /** The model id as the provider names it. Model choice follows a grounded comparison (D38); any id is accepted here. */
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/, 'a model id has letters, digits and . _ : / @ -'),
  maxDraftChars: z.number().int().min(1).max(CONFIG_LIMITS.maxDraftChars),
  timeoutMs: z.number().int().min(CONFIG_LIMITS.minTimeoutMs).max(CONFIG_LIMITS.maxTimeoutMs),
  temperature: z.number().min(0).max(2),
  maxExamplesInPrompt: z.number().int().min(0).max(50),
  credentialFile: CredentialFileName,
};

/** A GLOBAL version's settings: provider, model and limits are required. */
export const GlobalSettingsSchema = z
  .object({ ...settingsShape, temperature: settingsShape.temperature.optional(), maxExamplesInPrompt: settingsShape.maxExamplesInPrompt.optional(), credentialFile: settingsShape.credentialFile.optional() })
  .strict();
/** An override's settings: any subset, laid over the global settings. */
export const OverrideSettingsSchema = z.object(settingsShape).partial().strict();
export type ConfigSettings = z.infer<typeof GlobalSettingsSchema>;

const TurnSchema = z.object({ from: z.enum(['buyer', 'dealer']), text: z.string().min(1).max(CONFIG_LIMITS.maxMessageChars) }).strict();
const ConversationSchema = z
  .array(TurnSchema)
  .min(1)
  .max(CONFIG_LIMITS.maxMessages)
  .refine((c) => c.at(-1)?.from === 'buyer', { message: 'the last message must be from the buyer' });

const unique = <T>(key: (item: T) => string, what: string) =>
  [(items: T[]) => new Set(items.map(key)).size === items.length, { message: `${what} must not repeat` }] as const;

/** One approved example: a conversation and the reply Trainer D (or staff) approved for it. */
const ExampleSchema = z
  .object({ id: ItemId, intent: z.enum(CONFIG_INTENTS), conversation: ConversationSchema, reply: z.string().min(1).max(CONFIG_LIMITS.maxDraftChars) })
  .strict();
const ExampleSetSchema = z
  .object({
    name: ItemId,
    examples: z.array(ExampleSchema).max(CONFIG_LIMITS.maxExamplesPerSet).refine(...unique((e: { id: string }) => e.id, 'example ids')),
  })
  .strict();

const Phrases = z.array(z.string().trim().min(1).max(CONFIG_LIMITS.maxPhraseChars)).max(CONFIG_LIMITS.maxPhrases);
/** What a replayed draft must show. Checked by a future replay runner; stored here with the version it belongs to. */
const ExpectSchema = z
  .object({
    mustMention: Phrases.optional(),
    mustNotMention: Phrases.optional(),
    maxChars: z.number().int().min(1).max(CONFIG_LIMITS.maxDraftChars).optional(),
    suggestsBooking: z.boolean().optional(),
    asksContactInfo: z.boolean().optional(),
    handOffToPerson: z.boolean().optional(),
  })
  .strict()
  .refine((e) => Object.values(e).some((v) => v !== undefined && (!Array.isArray(v) || v.length > 0)), { message: 'a replay needs at least one expectation' });
const ReplaySchema = z.object({ id: ItemId, intent: z.enum(CONFIG_INTENTS).optional(), conversation: ConversationSchema, expect: ExpectSchema }).strict();

const ExampleSets = z.array(ExampleSetSchema).max(CONFIG_LIMITS.maxExampleSets).refine(...unique((s: { name: string }) => s.name, 'example set names'));
const Replays = z.array(ReplaySchema).max(CONFIG_LIMITS.maxReplays).refine(...unique((r: { id: string }) => r.id, 'replay ids'));
const Instructions = z.string().max(CONFIG_LIMITS.maxInstructionsChars);

export const GlobalContentSchema = z
  .object({
    instructions: Instructions.refine((v) => v.trim().length > 0, { message: 'the global instructions must not be empty' }),
    settings: GlobalSettingsSchema,
    exampleSets: ExampleSets.default([]),
    replays: Replays.default([]),
  })
  .strict();

export const OverrideContentSchema = z
  .object({
    instructions: Instructions.default(''),
    settings: OverrideSettingsSchema.default({}),
    exampleSets: ExampleSets.default([]),
    replays: Replays.default([]),
  })
  .strict();

export type ConfigExampleSet = z.infer<typeof ExampleSetSchema>;
export type ConfigReplay = z.infer<typeof ReplaySchema>;
/** Stored content, either scope. An override's settings may be partial. */
export interface ConfigContent {
  instructions?: string;
  settings?: Partial<ConfigSettings>;
  exampleSets?: ConfigExampleSet[];
  replays?: ConfigReplay[];
}
export interface StoredContent {
  instructions: string;
  settings: Partial<ConfigSettings>;
  exampleSets: ConfigExampleSet[];
  replays: ConfigReplay[];
}
