import type { Cloud } from '../context.js';
import type { Row } from '../db/db.js';
import { keepGoingUnknownWatchCard, pauseAccountFromUnknownWatchCard } from '../services/unknown-watch.js';
import type { DashboardKit } from './kit.js';
import { redirect } from '../../shared/http.js';
import { adminPath } from './layout.js';
import { JOB_KIND_WORDS, wordFor } from './words.js';

/*
 * #369 / D88: an unknown-watch card on the dealership overview ("Needs you"). It never pauses anything by itself: the
 * admin presses "Pause this account" (the existing account pause) or "Keep going" (closes the card). Tenant-checked in
 * the service (404 outside the tenant, 409 when the card is already closed).
 */

/** Why the card is there, in dealership words (unknown_watch_cards.reason). */
export const UNKNOWN_WATCH_REASON_WORDS: Readonly<Record<string, string>> = {
  CANNOT_CHECK: "Meta Lister can't check this kind of action on Facebook",
  CHECK_CANNOT_RUN: "Meta Lister can't look right now and tries again by itself",
  CHECK_NOT_CONFIRMED: "Meta Lister looked several times and couldn't confirm it",
};

export const unknownWatchCardPath = (cardId: string, action: 'keep-going' | 'pause-account') => adminPath('unknown-watch', 'cards', cardId, action);

type Car = { year?: unknown; make?: unknown; model?: unknown } | undefined;
const carText = (car: Car): string | null => {
  const words = [car?.year, car?.make, car?.model].filter((w) => w !== undefined && w !== null && String(w).trim() !== '');
  return words.length === 0 ? null : words.map(String).join(' ');
};

/** What the box did not confirm: "Create listing: 2021 Toyota Camry", "Send reply: to Jane Buyer", or the kind alone. */
export function unknownWatchWhat(card: Row): string {
  const kind = wordFor(JOB_KIND_WORDS, card['job_kind']);
  const payload = (card['job_payload'] ?? {}) as { listing?: Car; vehicle?: Car; vin?: unknown };
  const car = carText(payload.listing) ?? carText(payload.vehicle) ?? (payload.vin ? `VIN ${String(payload.vin)}` : null);
  if (car) return `${kind}: ${car}`;
  if (card['buyer_handle']) return `${kind}: to ${String(card['buyer_handle'])}`;
  return kind;
}

export function registerUnknownWatchActions(kit: DashboardKit, cloud: Cloud): void {
  const back = (card: Row) => `/admin/overview?dealership=${encodeURIComponent(String(card['dealership_id']))}`;
  kit.action('/admin/unknown-watch/cards/:cardId/keep-going', async (ctx, s) => {
    redirect(ctx.res, back(await keepGoingUnknownWatchCard(cloud, s.staff, ctx.params['cardId']!)));
  });
  kit.action('/admin/unknown-watch/cards/:cardId/pause-account', async (ctx, s) => {
    redirect(ctx.res, back((await pauseAccountFromUnknownWatchCard(cloud, s.staff, ctx.params['cardId']!)).card));
  });
}
