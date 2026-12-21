// The duplicate-photo check (owner decision D67, 2026-12-04). Seen on the Pilot Dealer inventory: a vehicle's first photo
// is the dealer's promotional picture made from its second photo, so with a new background both come out as the same
// picture. The cloud asks a vision model one yes-or-no question about the first two photos of a vehicle that has a
// background setting: do they show the same shot of the vehicle? Yes: the second is left out of the listing
// (vehicles.omit_photo_indexes = [2]) and only the first gets the background. No: nothing is left out.
//
// Off unless META_LISTER_PHOTO_DUPLICATE_CHECK=enabled. It uses the operator AI fallback's key and model settings
// (operator-assist.ts). One vehicle per tick, each pair of photos once (photo_check_key); a model failure changes
// nothing and that vehicle is not asked again until the cloud restarts. The key is sent only to the model.
// #489: each question passes the cloud's daily AI spending cap first (assistant/runtime/spend.ts). Refused at the cap,
// nothing is asked or changed and the check pauses until the next UTC day.
import { join } from 'node:path';
import type { Cloud } from '../context.js';
import { silentLogger, type Logger } from '../../shared/log.js';
import { openaiUsage, type ModelUsage } from '../assistant/runtime/adapters.js';
import { inputTokensMax, meterModelCall, modelSpendDay, type SpendRefusalCode } from '../assistant/runtime/spend.js';
import { ASSIST_DEFAULT_CREDENTIAL_FILE, ASSIST_DEFAULT_MODEL, readAnswer, readKey, type OperatorAssistOptions } from './operator-assist.js';
import { audit } from './util.js';

export const PHOTO_DUPLICATE_CHECK_SETTING = 'META_LISTER_PHOTO_DUPLICATE_CHECK';
const TIMEOUT_MS = 45_000;
const MAX_ANSWER_BYTES = 100_000;
/** A photo larger than this is not sent to the model (the pair is then recorded as not the same). */
const MAX_PHOTO_BYTES = 4_000_000;
/** The answer's token cap, reasoning included. */
const MAX_COMPLETION_TOKENS = 2000;
const USER_TEXT = 'Photo 1, then photo 2.';

export const SAME_SHOT_SYSTEM = `You compare two photos from one vehicle listing. Decide whether they show the SAME SHOT of the vehicle: the same vehicle seen from the same side and angle at the same framing, so that a buyer would see the same picture twice. A different background, a pasted-in background, banners, text, logos, borders, a small crop or a different size do NOT make them different shots. A clearly different angle (for example front three-quarter and side, or front and rear), an interior, or a close-up of a detail IS a different shot. Answer with one JSON object and nothing else: {"same_shot": true} or {"same_shot": false}.`;

/** The model's answer: exactly {"same_shot": boolean}, or null. */
export function parseSameShot(text: string): boolean | null {
  let v: unknown;
  try {
    v = JSON.parse(text.trim());
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const keys = Object.keys(v);
  const same = (v as { same_shot?: unknown }).same_shot;
  return keys.length === 1 && typeof same === 'boolean' ? same : null;
}

/**
 * What a package leaves out and edits, from the stored columns: the stored omit list applies only while every photo it
 * names is not the only edited one. With nothing left to edit the omit list is dropped (photos are left out in the
 * Store's picker, which opens only with a background edit).
 */
export function appliedOmit(bgIndexes: readonly number[], storedOmit: unknown): { bg: number[]; omit: number[] } {
  const omit = Array.isArray(storedOmit) && storedOmit.every((n) => Number.isInteger(n) && n >= 1 && n <= 20) ? [...new Set(storedOmit as number[])].sort((a, b) => a - b).slice(0, 4) : [];
  const bg = bgIndexes.filter((n) => !omit.includes(n));
  return omit.length === 0 || bg.length === 0 ? { bg: [...bgIndexes], omit: [] } : { bg, omit };
}

export interface PhotoDuplicateChecker {
  /** One tick: at most one vehicle. Resolves to what happened (for tests and the log). */
  runOnce(): Promise<'none' | 'same' | 'different' | 'failed'>;
  close(): Promise<void>;
}

export function startPhotoDuplicateChecker(options: { cloud: Cloud; model: OperatorAssistOptions; tickMs?: number; logger?: Logger }): PhotoDuplicateChecker {
  const { cloud } = options;
  const logger = (options.logger ?? silentLogger).child({ component: 'photo-duplicates' });
  const base = (options.model.baseUrl ?? 'https://api.openai.com').trim().replace(/\/+$/, '');
  const model = options.model.model ?? ASSIST_DEFAULT_MODEL;
  const keyFile = join(options.model.credentialDir, options.model.credentialFile ?? ASSIST_DEFAULT_CREDENTIAL_FILE);
  const doFetch = options.model.fetchImpl ?? fetch;
  /** Vehicles whose check failed since the start: not asked again by this process. */
  const failed = new Set<string>();
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  /** #489: the UTC day the spending cap refused a question; no vehicle is asked again that day. */
  let pausedDay: string | null = null;

  type Photo = { content_type: string; bytes: Buffer };
  async function ask(v: { vehicleId: string; tenantId: string; dealershipId: string }, a: Photo, b: Photo): Promise<boolean | null | SpendRefusalCode> {
    const key = readKey(keyFile);
    if (!key) return null;
    const image = (p: Photo) => ({ type: 'image_url', image_url: { url: `data:${p.content_type};base64,${p.bytes.toString('base64')}`, detail: 'low' } });
    const sent = (result: boolean | null, outcome: string, usage: ModelUsage | null = null) => ({ result, requested: true, usage, outcome });
    const metered = await meterModelCall<boolean | null>(
      cloud,
      {
        feature: 'PHOTO_CHECK',
        api: 'openai',
        model,
        tenantId: v.tenantId,
        dealershipId: v.dealershipId,
        correlationId: v.vehicleId,
        inputTokensMax: inputTokensMax([SAME_SHOT_SYSTEM, USER_TEXT], 2),
        outputTokensMax: MAX_COMPLETION_TOKENS,
      },
      async () => {
        let res: Response;
        try {
          res = await doFetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
            body: JSON.stringify({
              model,
              max_completion_tokens: MAX_COMPLETION_TOKENS,
              response_format: { type: 'json_object' },
              messages: [
                { role: 'system', content: SAME_SHOT_SYSTEM },
                { role: 'user', content: [{ type: 'text', text: USER_TEXT }, image(a), image(b)] },
              ],
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch {
          return sent(null, 'UNAVAILABLE');
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return sent(null, `HTTP_${res.status}`);
        }
        const raw = await readAnswer(res, MAX_ANSWER_BYTES);
        try {
          const answer = JSON.parse(raw ?? '') as { choices?: { message?: { content?: unknown } }[] };
          const content = answer.choices?.[0]?.message?.content;
          const same = typeof content === 'string' ? parseSameShot(content) : null;
          return sent(same, same === null ? 'BAD_ANSWER' : 'OK', openaiUsage(answer));
        } catch {
          return sent(null, 'BAD_ANSWER');
        }
      },
    );
    return metered.ok ? metered.result : metered.code;
  }

  async function tick(): Promise<'none' | 'same' | 'different' | 'failed'> {
    if (closed) return 'none';
    if (pausedDay !== null && pausedDay === modelSpendDay(cloud)) return 'none';
    // The next vehicle with a background setting whose first two current photos were not compared yet.
    const row = await cloud.db.one(
      `SELECT v.vehicle_id, v.tenant_id, v.dealership_id, p1.sha256 AS s1, p2.sha256 AS s2, p1.content_type AS c1, p2.content_type AS c2,
              octet_length(p1.bytes) AS n1, octet_length(p2.bytes) AS n2
         FROM vehicles v
         JOIN vehicle_photos p1 ON p1.vehicle_id = v.vehicle_id AND p1.position = 0 AND p1.retired_at IS NULL
         JOIN vehicle_photos p2 ON p2.vehicle_id = v.vehicle_id AND p2.position = 1 AND p2.retired_at IS NULL
        WHERE v.bg_scene IS NOT NULL AND v.status = 'IN_STOCK'
          AND v.photo_check_key IS DISTINCT FROM (p1.sha256 || ':' || p2.sha256)
          AND NOT (v.vehicle_id = ANY($1::text[]))
        ORDER BY v.updated_at DESC, v.vehicle_id
        LIMIT 1`,
      [[...failed]],
    );
    if (!row) return 'none';
    const vehicleId = String(row['vehicle_id']);
    const key = `${row['s1']}:${row['s2']}`;
    let same: boolean | null;
    if (row['s1'] === row['s2']) same = true;
    else if (Number(row['n1']) > MAX_PHOTO_BYTES || Number(row['n2']) > MAX_PHOTO_BYTES) same = false;
    else {
      const photos = await cloud.db.query(
        'SELECT position, content_type, bytes FROM vehicle_photos WHERE vehicle_id = $1 AND position IN (0, 1) AND retired_at IS NULL ORDER BY position',
        [vehicleId],
      );
      if (photos.length !== 2) return 'none';
      const started = Date.now();
      const answer = await ask(
        { vehicleId, tenantId: String(row['tenant_id']), dealershipId: String(row['dealership_id']) },
        { content_type: String(photos[0]!['content_type']), bytes: Buffer.from(photos[0]!['bytes'] as Uint8Array) },
        { content_type: String(photos[1]!['content_type']), bytes: Buffer.from(photos[1]!['bytes'] as Uint8Array) },
      );
      if (answer === 'AI_DAILY_LIMIT' || answer === 'AI_PRICE_MISSING') {
        pausedDay = modelSpendDay(cloud);
        logger.log('warn', 'photo duplicate check paused', { vehicleId, model, outcome: answer, day: pausedDay });
        return 'failed';
      }
      same = answer;
      logger.log(same === null ? 'warn' : 'info', 'photo duplicate check', { vehicleId, model, outcome: same === null ? 'FAILED' : same ? 'SAME_SHOT' : 'DIFFERENT', ms: Date.now() - started });
    }
    if (same === null) {
      failed.add(vehicleId);
      return 'failed';
    }
    await cloud.db.tx(async (tx) => {
      // Only while the same two photos are still the current ones.
      const updated = await tx.one(
        `UPDATE vehicles v SET omit_photo_indexes = $2::jsonb, photo_check_key = $3
          WHERE v.vehicle_id = $1
            AND EXISTS (SELECT 1 FROM vehicle_photos p WHERE p.vehicle_id = v.vehicle_id AND p.position = 0 AND p.retired_at IS NULL AND p.sha256 = $4)
            AND EXISTS (SELECT 1 FROM vehicle_photos p WHERE p.vehicle_id = v.vehicle_id AND p.position = 1 AND p.retired_at IS NULL AND p.sha256 = $5)
          RETURNING v.vehicle_id`,
        [vehicleId, same ? JSON.stringify([2]) : null, key, row['s1'], row['s2']],
      );
      if (updated) {
        await audit(tx, { tenantId: String(row['tenant_id']), actorType: 'system', actorId: 'photo-duplicates', action: 'VEHICLE_PHOTO_DUPLICATE_CHECKED', target: vehicleId, data: { same_shot: same, omit_photo_indexes: same ? [2] : null } });
      }
    });
    return same ? 'same' : 'different';
  }

  const runOnce = () => {
    const next = chain.then(tick).catch((err: unknown) => {
      logger.log('warn', 'photo duplicate check failed', { error: err instanceof Error ? err.name : 'unknown' });
      return 'failed' as const;
    });
    chain = next;
    return next;
  };
  const tickMs = options.tickMs ?? 5_000;
  const timer = tickMs > 0 ? setInterval(() => void runOnce(), tickMs) : undefined;
  timer?.unref();
  return {
    runOnce,
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await chain.catch(() => undefined);
    },
  };
}
