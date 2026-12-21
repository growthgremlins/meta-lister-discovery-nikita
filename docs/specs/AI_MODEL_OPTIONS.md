# Production model options for the buyer-conversation runtime

**Status: comparison only (task ai-3-model-options, 2026-11-18). No model is chosen, wired or called. No API call was
made and no key was used to write this page. Every figure below was read on a vendor's own page on 2026-11-18; a claim
not found on such a page is marked UNVERIFIED. Prices and limits change: re-read the pages before the owner decides.**

The owner asked for a grounded comparison before committing to a model (D38). Model-independent work does not wait
for it: the runtime sits behind the reply-draft contract (`docs/specs/REPLY_PROVIDER_CONTRACT.md`), so the model is a
setting of that provider, not a design choice baked into the cloud.

Scope: Anthropic's current Claude lineup, OpenAI's `gpt-6.1-terra` (the model Trainer D's training dashboard uses, D28)
and its current siblings. No third provider is added: two vendors already give a primary and an independent fallback,
and a third would add a key, a data processor and a review with no pilot need.

## Sources (all read 2026-11-18)

| # | Page | URL |
|---|---|---|
| A1 | Anthropic, Models overview | https://platform.claude.com/docs/en/about-claude/models/overview |
| A2 | Anthropic, Pricing | https://platform.claude.com/docs/en/about-claude/pricing |
| A3 | Anthropic, Rate limits | https://platform.claude.com/docs/en/api/rate-limits |
| A4 | Anthropic, Prompt caching | https://platform.claude.com/docs/en/build-with-claude/prompt-caching |
| A5 | Anthropic, Data residency | https://platform.claude.com/docs/en/manage-claude/data-residency |
| A6 | Anthropic, API and data retention | https://platform.claude.com/docs/en/manage-claude/api-and-data-retention |
| A7 | Anthropic, Structured outputs | https://platform.claude.com/docs/en/build-with-claude/structured-outputs |
| A8 | Anthropic Privacy Center, "How long do you store my organization's data?" (last updated July 1, 2026) | https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data |
| O1 | OpenAI, GPT-6.1 Terra model page | https://developers.openai.com/api/docs/models/gpt-6.1-terra |
| O2 | OpenAI, Pricing (`platform.openai.com/docs/pricing` redirects here) | https://developers.openai.com/api/docs/pricing |
| O3 | OpenAI, Models | https://developers.openai.com/api/docs/models |
| O4 | OpenAI, Data controls in the OpenAI platform (no page date shown) | https://developers.openai.com/api/docs/guides/your-data |
| O5 | OpenAI, Rate limits | https://developers.openai.com/api/docs/guides/rate-limits |
| O6 | OpenAI, Prompt caching | https://developers.openai.com/api/docs/guides/prompt-caching |
| O7 | OpenAI, Data residency | https://developers.openai.com/api/docs/guides/data-residency |

Method note: the pages were read through a fetch tool that converts them to text and answers questions about them.
Prices and limits were taken from the page tables; where the tool summarized rather than quoted, the figure should be
rechecked on the page before money depends on it.

## The models

### Anthropic (A1, A2)

All current models take text and image input, support tool use, a 1M-token context window and 128K max output (A1).
Model ids are pinned snapshots, including the dateless ids (A1).

| Model | API id | Input $/MTok | Output $/MTok | Cache write 5 min / 1 h | Cache hit | Latency class (A1) | Retirement not sooner than (A1) |
|---|---|---|---|---|---|---|---|
| Claude Fable 5.2 | `claude-fable-5-2` | 8 | 40 | 10 / 16 | 0.20 | Moderate | Nov 9, 2027 |
| Claude Opus 5.5 | `claude-opus-5-5` | 4 | 20 | 5 / 8 | 0.20 | Moderate | Sep 22, 2027 |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | 2 | 10 | 2.50 / 4 | 0.10 | Fast | Sep 28, 2027 |
| Claude Haiku 5.5 (prompts up to 100,000 tokens) | `claude-haiku-5-5` | 0.10 | 0.50 | 0.125 / 0.20 | 0.01 | Fastest | Oct 7, 2027 |

- Haiku 5.5 costs more for prompts over 100,000 tokens ($0.50 in, $2.50 out); a buyer turn is far below that (A2).
- Batch API requests are 50% off (A1). Not useful here: a buyer reply is interactive.
- Thinking: Opus 5.5 and Fable 5.2 think adaptively and always; Sonnet 5.5 and Haiku 5.5 think adaptively (A1). For
  Sonnet 5.5 the Models API reports that turning thinking off (`disabled`) is not supported, while `between_tools`
  is (A1). Whether thinking tokens are billed as output tokens was not confirmed on the pages read: UNVERIFIED (it is
  the usual practice). The cost table below counts 200 visible output tokens and no thinking.
- Tool use adds a hidden system prompt of 286 tokens on Opus 5.5, Sonnet 5.5 and Haiku 5.5 (A2). Left out of the
  table (it adds under 5%).
- Tokenizer: Claude 4.7 and later produce "approximately 30% more tokens for the same text" than earlier Claude
  models (A2). How that compares with OpenAI's tokenizer is UNVERIFIED; the same text may count differently per vendor.
- Limited-access and older models (Mythos, Fable 5.1, Opus 5, Sonnet 5, 4.x) are listed on A1/A2 and left out.

### OpenAI (O1, O2, O3)

| Model | API id | Input $/MTok | Cached input | Output $/MTok | Description (O3) |
|---|---|---|---|---|---|
| GPT-6.2 Astra | `gpt-6.2-astra` | 8.00 | 0.40 | 40.00 | flagship, "for complex reasoning and coding" |
| GPT-6.2 Sol | `gpt-6.2-sol` | 2.00 | 0.10 | 10.00 | everyday workhorse, capability and cost balanced |
| **GPT-6.1 Terra** (D28) | `gpt-6.1-terra` | 1.00 | 0.05 | 5.00 | "A fast, efficient model for visual reasoning, precise computer use, and clear, natural writing" (O1) |
| GPT-6 Luna | `gpt-6-luna` | 0.10 | 0.01 | 0.50 | "most efficient", for focused, high-volume work |

- Prices are Standard, short context (up to 272K input tokens); longer prompts cost more (O2).
- `gpt-6.1-terra` (O1): only the snapshot `gpt-6.1-terra` is listed; context 1,050,000 tokens (max input 922,000);
  max output 128,000; knowledge cutoff Jun 1, 2026; reasoning effort `none`, `low`, `medium` (default), `high`,
  `xhigh`, `max`. Cache writes $1.25/MTok (30-minute) and $2.50/MTok (12-hour). Batch and Flex are 50% cheaper
  ($0.50 in, $2.50 out); Fast (the old Priority tier) is $2.00 in, $10.00 out (O2).
- Latency class: OpenAI's pages show no speed rating (O1, O3). Terra's description says "fast"; that is vendor copy,
  not a measurement. UNVERIFIED.
- Reasoning `none` is available on Terra and Luna, not on Astra or Sol (lowest is `low`) (O3).
- Older siblings (`gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-astra`, `gpt-5.6-*`) are on O2 and left out.

## Cost per buyer conversation turn

Token assumptions (from the brief), per turn:

- **4,000 tokens** of instructions and vehicle facts (the stable prefix that can be cached),
- **2,000 tokens** of conversation history (counted as uncached input, a conservative choice),
- **200 tokens** out (the reply draft; no thinking or reasoning tokens counted).

Columns:

- **No cache**: all 6,000 input tokens at the base input price.
- **Cache hit**: the 4,000-token prefix is read from the cache; history at base price.
- **Cache write**: the turn that writes the cache. Anthropic: 4,000 tokens at the 5-minute write price plus history at
  base. OpenAI: caching is automatic for GPT-5.6 and later and writes cost 1.25x for the 30-minute lifetime (O6), so a
  cold OpenAI turn is shown as all 6,000 input tokens at 1.25x. Exactly which tokens OpenAI bills as written on an
  automatic cache is UNVERIFIED; this column is an upper bound.

| Model | No cache | Cache hit | Cache write |
|---|---|---|---|
| Claude Fable 5.2 | $0.0560 | $0.0248 | $0.0640 |
| Claude Opus 5.5 | $0.0280 | $0.0128 | $0.0320 |
| Claude Sonnet 5.5 | $0.0140 | $0.0064 | $0.0160 |
| Claude Haiku 5.5 | $0.0007 | $0.00034 | $0.0008 |
| GPT-6.2 Astra | $0.0560 | $0.0256 | $0.0680 (write price assumed 1.25x, UNVERIFIED on O2) |
| GPT-6.2 Sol | $0.0140 | $0.0064 | $0.0170 (write price assumed 1.25x, UNVERIFIED on O2) |
| **GPT-6.1 Terra** | $0.0070 | $0.0032 | $0.0085 |
| GPT-6 Luna | $0.0007 | $0.00034 | $0.00085 (write price assumed 1.25x, UNVERIFIED on O2) |

Worked example, Sonnet 5.5 cache hit: 4,000 x $0.10 + 2,000 x $2 + 200 x $10, per million = $0.0004 + $0.0040 +
$0.0020 = $0.0064.

When the cache helps: the minimum cacheable prefix is 512 tokens on Opus 5.5, Sonnet 5.5 and Haiku 5.5 (A4) and
1,024 tokens on OpenAI GPT-5.6 and later (O6), so the 4,000-token prefix qualifies on both. The Anthropic cache lives
5 minutes by default (refreshed on each hit) or 1 hour at a 2x write (A4); OpenAI's lives at least 30 minutes by default
or 12 hours at 2.5x, Responses API only (O6). Buyers answer minutes or hours apart, so many turns will be cold. Budget
on the "no cache" or "cache write" column and treat caching as a saving, not a plan. A dealership-wide instruction
block shared across conversations is the part most likely to hit.

Scale: at 1,000 turns a month, Terra is about $3 to $9 and Sonnet 5.5 about $6 to $16. At pilot volume the model price
does not decide the choice; quality, data handling and the D28 transfer do.

US data handling adds 10% on either vendor (see below).

## Capabilities that matter for the runtime

| | Anthropic Claude (current) | OpenAI `gpt-6.1-terra` |
|---|---|---|
| Structured output | Structured outputs stable on the Claude API: `output_config.format` with a JSON schema, and strict tool use (`strict: true`); all current models listed (A7). First use of a schema adds grammar-compile latency; compiled grammars are cached 24 h from last use (A7) | Structured outputs, function calling and streaming supported (O1). The model page also says tool calling requires the Responses API (O1); how that squares with function calling on Chat Completions is UNVERIFIED |
| Endpoints | Messages API | Chat Completions, Responses, Batch (O1). The training app calls Chat Completions (`ai-training/app/lib/provider.mjs`) |
| Turning reasoning down | Sonnet 5.5 cannot turn thinking off; `between_tools` and effort steer it (A1) | `reasoning: none` available (O1) |

The reply contract returns one JSON draft, so strict structured output is enough; no agent tools are needed.

## Data retention, training and zero retention

**Anthropic** (A6, A8):

- Training: "Retained data is never used for model training without your express permission" (A6).
- Retention: the API docs say "Conversation content (your prompts and Claude's outputs) is not retained by default",
  except Covered Models (A6). The Privacy Center says Anthropic "automatically delete[s] inputs and outputs on our
  backend within 30 days of receipt or generation" (A8). The two pages differ; plan for up to 30 days until Anthropic
  confirms which applies.
- Covered Models: Fable 5.2, Mythos 5.2, Fable 5.1, Mythos 5.1, Fable 5 and Mythos 5 require 30-day retention and are
  not available under zero data retention unless Anthropic expressly authorizes it (A6). Opus 5.5, Sonnet 5.5 and
  Haiku 5.5 are not Covered Models.
- Flagged content: kept up to 2 years even under ZDR (A6, A8).
- Zero data retention (ZDR): by arrangement only; "contact the Anthropic sales team", enabled per organization (A6).
  The Messages API, prompt caching and structured outputs (qualified: only the schema is cached, up to 24 h) are ZDR
  eligible; the Batch API is not (29-day retention) (A6).

**OpenAI** (O4):

- Training: "data sent to the OpenAI API is not used to train or improve OpenAI models" unless you opt in (O4).
- Abuse-monitoring logs: kept "up to 30 days" by default (O4).
- Responses API: "a 30 day Application State retention period by default, or when the store parameter is set to true"
  (O4). The runtime should send `store: false`.
- ZDR and Modified Abuse Monitoring: "subject to prior approval by OpenAI and acceptance of additional requirements",
  through sales (O4). Prompt caching is compatible with ZDR (O6); it may keep encrypted key/value tensors as
  application state up to 24 hours (O4).

Neither vendor gives zero retention to a new self-serve account. For the pilot (synthetic data first, then real buyer
messages of one dealership) the defaults are workable; whether real buyer messages need ZDR before the autonomous
pilot is an owner question (see the end).

## Rate limits for a new account

**Anthropic** (A3): new organizations "may start in the Evaluation tier, with limits below the standard limits"; the
Evaluation tier's numbers are not published: UNVERIFIED. The entry tier after that is Start: Opus 5.5, Sonnet 5.5 and
Haiku 5.5 each 4,000 requests per minute, 2,000,000 input tokens per minute (cached reads do not count) and 400,000
output tokens per minute; monthly spend cap $500 (Build $1,000; Scale $200,000). What moves an organization between
tiers is described only as usage history and account standing: the exact thresholds are UNVERIFIED. A sharp jump in
usage can also hit a ramp limit (429 `ramp_limit_exceeded`).

**OpenAI** (O5, O1): tiers Free ($100/month, allowed geography), Build ($5 total credit purchases, $500/month),
Launch ($100, $5,000/month), Grow ($500, $200,000/month). Terra at Build: 5,000 requests per minute, 1,000,000 tokens
per minute. Which tier a new paying account starts in is not stated: UNVERIFIED (Build appears to need only the $5
purchase).

A pilot dealership sends a few hundred turns a day at most, so these limits are not a constraint. The spend caps are
the useful control: set a low monthly limit in each console. A 429 from either vendor is a known "not sent" outcome for
a draft (nothing reaches a buyer); the runtime still must not retry blindly.

## Regional and US data handling

- **Anthropic** (A5, A2): `inference_geo: "us"` per request (or as a workspace default) keeps inference on US
  infrastructure; default `"global"` may run anywhere. Self-serve, no sales contact. Price 1.1x on all token categories
  for Claude 4.6 and later. Workspace geo (data at rest) is `"us"`, the only option today. The response reports where
  inference ran (`usage.inference_geo`), so a test can check it.
- **OpenAI** (O7, O2): US (`us.api.openai.com`) and Europe processing and storage; eligibility needs a sales contact;
  enabled per project and fixed at creation; 10% uplift for models released on or after March 5, 2026. GPT-6.1 Terra is
  listed for US and EU. Where a default (non-residency) OpenAI request is processed is UNVERIFIED.

## D28 caveat

D28 makes `gpt-6.1-terra` the training dashboard's model, and records the caveat: **the instructions, rewrites and
examples Trainer D tunes and approves are tuned against `gpt-6.1-terra`, so they may not transfer unchanged to a different
production model.** Any model other than Terra needs the approved examples re-run against it, and Trainer D's review of
the results, before it answers a buyer. Even Terra is only the same model if the production prompt is assembled the
same way as the training prompt; the export/import into versioned production configuration (D38) must keep that
shape. D28 isolation stays: nothing in `src/` imports the training app.

## Recommendation for the pilot

**Primary: OpenAI `gpt-6.1-terra`**, through the reply-draft provider, with `store: false`, reasoning `none` or
`low`, strict JSON schema output, and a low monthly spend limit.

- It is the model Trainer D's approvals are tuned against, so it carries the least D28 transfer risk.
- Only Haiku 5.5 and GPT-6 Luna are cheaper; Terra costs $0.003 to $0.009 a turn and is described for "clear, natural writing" (vendor
  claim, UNVERIFIED for this use).
- Not training on API data by default; US processing is available through sales if the owner requires it.

**Fallback: Anthropic `claude-sonnet-5-5`**, behind the same contract, switched by a setting.

- A different vendor, so an OpenAI outage, account problem or policy change does not stop replies.
- "Fast" latency class (A1), stable structured outputs (A7), self-serve US-only inference (A5), not a Covered Model.
- About twice Terra's price; still about $0.006 to $0.016 a turn.
- Before it answers a buyer, Trainer D's approved examples must be re-run on it and reviewed (D28 caveat).

Not recommended for buyer replies: Fable 5.2, Opus 5.5 and GPT-6.2 Astra (4x to 8x the price, "Moderate" latency on
Anthropic, Fable is a Covered Model with mandatory 30-day retention); Haiku 5.5 and GPT-6 Luna are candidates for cheap
side tasks (classifying a message, spotting a sold-vehicle question), not for the sales reply itself. Neither of the
latter was compared on reply quality: UNVERIFIED.

Nothing here is evidence of reply quality. The choice should be confirmed by an offline evaluation: the same set of
approved examples run against Terra and Sonnet 5.5, scored by Trainer D. That is SIMULATED evidence at best and needs keys.

## What the owner must provide

1. **An OpenAI API key** for a separate production project (not the training key in the Mac Keychain), saved in a file
   outside the repo and loaded into the cloud only through the credential service, the same way as the GHL token
   (D32): never in chat, Git, a ticket or a log.
2. **An Anthropic API key** for the fallback, handled the same way. Without it the fallback stays switched off.
3. A monthly spend limit set in each vendor's console.
4. Decisions only the owner can make:
   - Are real buyer messages allowed to go to the vendor under default retention (up to 30 days), or must ZDR (both
     vendors: sales contact) be in place first?
   - Is US-only processing required? (Anthropic: a request setting, +10%. OpenAI: sales contact, +10%.)
   - Trainer D's sign-off on the production instructions (D38), and, if the fallback is ever used for buyers, on its
     re-run examples.
