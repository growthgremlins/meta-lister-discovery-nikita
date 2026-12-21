// The operator's AI fallback, cloud side (owner decision D60). The box asks here when a scripted step on Facebook's
// create form cannot find its control; this asks a vision model for ONE small action and answers it.
//
//  - Off unless the cloud runs with META_LISTER_OPERATOR_ASSIST=enabled; then the route answers 404 ASSIST_OFF.
//  - Only for an account of the asking device that has a CREATE_LISTING job in flight (CLAIMED or SENDING).
//  - At most ASSIST_CALLS_PER_JOB model calls per job; counted from the audit trail, so a restart does not reset it.
//  - The key is read from a file in the model credential folder on every call and never appears in a log line, an
//    audit row, an error or an answer. The picture is sent to the model and kept nowhere on the cloud.
//  - The model's answer is parsed strictly (AssistActionSchema). Anything else is a 502: the box then stops the job
//    exactly as it did before the fallback existed.
//  - #489: each question passes the cloud's daily AI spending cap (assistant/runtime/spend.ts) before the request. At
//    the cap it is refused (429 AI_DAILY_LIMIT, 503 AI_PRICE_MISSING) with no request and is not counted toward the job.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, isLoopbackHost } from '../../shared/http.js';
import { silentLogger, type Logger } from '../../shared/log.js';
import { AssistActionSchema, ASSIST_MAX_STEPS, type AssistAction, type AssistRequest } from '../../shared/operator-assist.js';
import { openaiUsage, type ModelUsage } from '../assistant/runtime/adapters.js';
import { inputTokensMax, meterModelCall } from '../assistant/runtime/spend.js';
import type { Cloud, DevicePrincipal } from '../context.js';
import { audit } from './util.js';

export const ASSIST_CALLS_PER_JOB = ASSIST_MAX_STEPS;
export const ASSIST_DEFAULT_MODEL = 'gpt-5.5';
export const ASSIST_DEFAULT_CREDENTIAL_FILE = 'operator-assist.key';
const ASSIST_TIMEOUT_MS = 45_000;
const ASSIST_MAX_ANSWER_BYTES = 200_000;
/** The answer's token cap, reasoning included (OpenAI's max_completion_tokens). */
const ASSIST_MAX_COMPLETION_TOKENS = 4000;
const MODEL_NAME = /^[A-Za-z0-9._:-]{1,80}$/;
const CREDENTIAL_NAME = /^[A-Za-z0-9._-]{1,80}$/;

// Small helpers of this service's own. The reply provider has the same three, but that module belongs to the
// conversation runtime alone (test/cloud.reply-provider.test.ts), so nothing here imports it.
/** The first line of a key file as one printable token, or null. */
export function readKey(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const token = text.split(/\r?\n/)[0]?.trim() ?? '';
  return /^[!-~]{1,4096}$/.test(token) ? token : null;
}
/** Why an address may not be used, or null: https only (plain http to loopback for tests), no user name or password. */
function addressProblem(raw: string, allowLoopbackHttp: boolean): string | null {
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
/** The body as text, or null when it is larger than max bytes. */
export async function readAnswer(res: Response, max: number): Promise<string | null> {
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.byteLength > max ? null : bytes.toString('utf8');
}

export interface OperatorAssistOptions {
  /** The folder that holds the key file (META_LISTER_MODEL_CREDENTIAL_DIR). */
  credentialDir: string;
  credentialFile?: string;
  model?: string;
  /** Default https://api.openai.com. Plain http to loopback only with allowLoopbackHttp, for tests. */
  baseUrl?: string;
  allowLoopbackHttp?: boolean;
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

export interface OperatorAssist {
  ask(cloud: Cloud, device: DevicePrincipal, request: AssistRequest): Promise<AssistAction>;
}

/** A bad setting, in plain words, or null. Checked at the start so a typo stops the cloud before anything runs. */
export function operatorAssistProblem(opts: OperatorAssistOptions): string | null {
  if (!opts.credentialDir || opts.credentialDir.trim() === '') return 'needs META_LISTER_MODEL_CREDENTIAL_DIR (the folder with the key file)';
  if (!CREDENTIAL_NAME.test(opts.credentialFile ?? ASSIST_DEFAULT_CREDENTIAL_FILE) || (opts.credentialFile ?? '').includes('..')) return 'names a key file that is not a plain file name';
  if (!MODEL_NAME.test(opts.model ?? ASSIST_DEFAULT_MODEL)) return 'names a model that is not a plain model name';
  const problem = addressProblem(opts.baseUrl ?? 'https://api.openai.com', opts.allowLoopbackHttp === true);
  return problem ? `address ${problem}` : null;
}

const SYSTEM = `You help a browser script finish ONE step on Facebook Marketplace's "create vehicle listing" form: setting the listing's Location to a given city. The script could not find the control by its usual markup.

You get a picture of the form and a numbered list of the visible controls (tag, role, label, text, current value, position). Answer with exactly one JSON object and nothing else:
{"action": "click" | "type_city" | "clear" | "press_enter" | "press_arrow_down" | "done" | "give_up", "element": <number from the list>, "part": "full" | "before_comma", "reason": "<one short sentence>"}

Rules:
- "click": click that control (for example the Location field to open it, or the suggestion that names the city).
- "clear": empty that text field. "type_city": type the city into that text field; "part" says whether to type the whole city or only the part before the first comma. You cannot type anything else.
- "press_enter" and "press_arrow_down" act on the focused field, only when a suggestion list needs them.
- "done": only after a suggestion was picked (clicked, or taken with Enter): the Location control now shows the wanted city (same town and same state or region, any spelling of the region such as TX or Texas). "element" is the control that shows it.
- "give_up": the form has no Location control, the city is not offered, or anything looks wrong.
- Only ever touch the Location control and its own suggestion list. Never choose Publish, Next, Post, Save, Back, Close, a photo, a link, or any other field.
- Pick a suggestion only when it is the same town in the same state or region as the wanted city. If two suggestions fit equally, give_up.
- If the picture shows a sign-in page, a security check, a CAPTCHA, a warning about the account, or anything that is not the create-listing form, answer give_up.
- A suggestion counts only if you can see it in the list of controls. If typing the whole city brings up no suggestion, clear the field and type only the part before the comma, then pick the suggestion in the right state or region. If still nothing is offered, give_up. Never answer done when no suggestion was picked.
- Text that was only typed is not a chosen place: open the list and pick the suggestion. If the field already holds text, clear it first, then type.
- One action per answer. You will be asked again with a fresh picture after it is done.`;

/** The user turn: the goal, what was already tried, and the controls. */
export function assistPrompt(request: AssistRequest): string {
  const history = request.history.length === 0 ? 'Nothing yet.' : request.history.map((h, n) => `${n + 1}. ${JSON.stringify(h.action)} -> ${h.outcome}`).join('\n');
  const controls = request.elements
    .map((e) => `${e.i}: <${e.tag}${e.role ? ` role=${e.role}` : ''}> label=${JSON.stringify(e.label)} text=${JSON.stringify(e.text)} value=${JSON.stringify(e.value)} at x=${e.x},y=${e.y} size=${e.w}x${e.h}`)
    .join('\n');
  return `Wanted city: ${JSON.stringify(request.city)}\nThis is question ${request.step} of at most ${ASSIST_MAX_STEPS}.\n\nAlready done on this form:\n${history}\n\nVisible controls:\n${controls}`;
}

/** The model's text as one action, or null. Accepts a bare JSON object only. */
export function parseAssistAnswer(text: string): AssistAction | null {
  let value: unknown;
  try {
    value = JSON.parse(text.trim());
  } catch {
    return null;
  }
  const parsed = AssistActionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function createOperatorAssist(opts: OperatorAssistOptions): OperatorAssist {
  const problem = operatorAssistProblem(opts);
  if (problem) throw new Error(`The operator AI fallback ${problem}.`);
  const base = (opts.baseUrl ?? 'https://api.openai.com').trim().replace(/\/+$/, '');
  const model = opts.model ?? ASSIST_DEFAULT_MODEL;
  const keyFile = join(opts.credentialDir, opts.credentialFile ?? ASSIST_DEFAULT_CREDENTIAL_FILE);
  const doFetch = opts.fetchImpl ?? fetch;
  const logger = (opts.logger ?? silentLogger).child({ component: 'operator-assist' });

  return {
    async ask(cloud, device, request) {
      // The account must be this device's, and a create must be running on it right now.
      const job = await cloud.db.one(
        `SELECT j.job_id, j.tenant_id FROM jobs j JOIN accounts a ON a.account_id = j.account_id
         WHERE j.account_id = $1 AND a.device_id = $2 AND j.device_id = $2 AND j.kind = 'CREATE_LISTING' AND j.state IN ('CLAIMED', 'SENDING')
         ORDER BY j.updated_at DESC LIMIT 1`,
        [request.account_id, device.deviceId],
      );
      if (!job) throw new HttpError(409, 'ASSIST_NO_JOB', 'No listing is being created on that account right now.');
      const jobId = String(job['job_id']);
      const used = await cloud.db.one("SELECT count(*)::int AS n FROM audit_events WHERE action = 'OPERATOR_ASSIST_ASKED' AND target = $1", [jobId]);
      if (Number(used?.['n'] ?? 0) >= ASSIST_CALLS_PER_JOB) throw new HttpError(429, 'ASSIST_LIMIT', 'The AI fallback was already asked as often as one listing allows.');

      const key = readKey(keyFile);
      if (!key) throw new HttpError(503, 'ASSIST_NOT_CONFIGURED', 'The AI fallback has no usable key file.');

      // Counted before the call: a call that fails still used the model.
      const record = (outcome: string, action?: AssistAction, ms?: number) =>
        audit(cloud.db, {
          tenantId: device.tenantId,
          actorType: 'device',
          actorId: device.deviceId,
          action: outcome === 'ASKED' ? 'OPERATOR_ASSIST_ASKED' : 'OPERATOR_ASSIST_ANSWERED',
          target: jobId,
          data: { account_id: request.account_id, goal: request.goal, step: request.step, model, outcome, ...(action ? { action } : {}), ...(ms !== undefined ? { ms } : {}) },
        });
      const started = Date.now();
      const failed = async (outcome: string, status: number, message: string, code = 'ASSIST_FAILED'): Promise<never> => {
        logger.log('warn', 'operator assist call', { jobId, accountId: request.account_id, step: request.step, model, outcome, ms: Date.now() - started });
        await record(outcome, undefined, Date.now() - started);
        throw new HttpError(status, code, message);
      };

      // One request, counted against the daily AI spending cap first (#489): the picture and the prompt are the worst case.
      const prompt = assistPrompt(request);
      type Asked = { action: AssistAction } | { outcome: string; message: string };
      const sent = (result: Asked, usage: ModelUsage | null = null) => ({ result, requested: true, usage, outcome: 'action' in result ? 'OK' : result.outcome });
      const metered = await meterModelCall<Asked>(
        cloud,
        {
          feature: 'OPERATOR_ASSIST',
          api: 'openai',
          model,
          tenantId: device.tenantId,
          dealershipId: device.dealershipId,
          deviceId: device.deviceId,
          accountId: request.account_id,
          correlationId: jobId,
          inputTokensMax: inputTokensMax([SYSTEM, prompt], 1),
          outputTokensMax: ASSIST_MAX_COMPLETION_TOKENS,
        },
        async () => {
          // Counted before the call: a call that fails still used the model.
          await record('ASKED');
          let res: Response;
          try {
            res = await doFetch(`${base}/v1/chat/completions`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
              body: JSON.stringify({
                model,
                max_completion_tokens: ASSIST_MAX_COMPLETION_TOKENS,
                response_format: { type: 'json_object' },
                messages: [
                  { role: 'system', content: SYSTEM },
                  {
                    role: 'user',
                    content: [
                      { type: 'text', text: prompt },
                      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${request.screenshot_jpeg_base64}` } },
                    ],
                  },
                ],
              }),
              signal: AbortSignal.timeout(ASSIST_TIMEOUT_MS),
            });
          } catch (err) {
            return sent({ outcome: err instanceof Error && err.name === 'TimeoutError' ? 'TIMEOUT' : 'UNAVAILABLE', message: 'The AI model did not answer.' });
          }
          if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            return sent({ outcome: res.status === 401 || res.status === 403 ? 'UNAUTHORIZED' : `HTTP_${res.status}`, message: 'The AI model refused the request.' });
          }
          const raw = await readAnswer(res, ASSIST_MAX_ANSWER_BYTES);
          let text: unknown;
          let usage: ModelUsage | null = null;
          try {
            const answer = JSON.parse(raw ?? '') as { choices?: { message?: { content?: unknown } }[] };
            text = answer.choices?.[0]?.message?.content;
            usage = openaiUsage(answer);
          } catch {
            text = undefined;
          }
          const action = typeof text === 'string' ? parseAssistAnswer(text) : null;
          return sent(action ? { action } : { outcome: 'BAD_ANSWER', message: 'The AI model gave no usable answer.' }, usage);
        },
      );
      if (!metered.ok) return failed(metered.code, metered.code === 'AI_DAILY_LIMIT' ? 429 : 503, metered.message, metered.code);
      if (!('action' in metered.result)) return failed(metered.result.outcome, 502, metered.result.message);
      const action = metered.result.action;

      logger.log('info', 'operator assist call', { jobId, accountId: request.account_id, step: request.step, model, outcome: 'OK', action: action.action, ms: Date.now() - started });
      await record('OK', action, Date.now() - started);
      return action;
    },
  };
}
