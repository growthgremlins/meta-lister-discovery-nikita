import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * #374 (live 2026-12-08, Pilot Dealer): the pop-up chat box is 250 px tall and draws only part of a long conversation. At its
 * bottom it shows the newest messages without the start; moved to its top it shows the start and drops the newest. A
 * message's hashed id counts from the start of the conversation (messageIdFor), so a chat read in part could not be
 * given ids, and long chats were left out (no reply) or read short (the buyer's newest messages missed).
 *
 * The box therefore remembers each conversation it has read in full: per message, in order, a fingerprint of its
 * direction and text, its id and its direction. Never its text. A later read of the box's bottom (the newest messages)
 * is placed onto what is remembered; where it fits in exactly one way, with at least MIN_OVERLAP messages in common, the
 * newest messages get the same ids a read from the start would give them. Where it does not fit, the chat is left out
 * as before: nothing is guessed.
 */

/** One remembered message: fingerprint, the id it was reported under, direction. */
export interface Remembered {
  fp: string;
  id: string;
  d: 'IN' | 'OUT';
}

export interface ChatMemory {
  /** The chat as last read in full or placed, oldest first; null when this box never read it in full. */
  get(threadId: string): Remembered[] | null;
  set(threadId: string, messages: Remembered[]): void;
}

/** Messages in common the newest messages must have with what is remembered before they are placed (3 since the
 * 6bd73d5 review: two alike, a preset question and a like answer, could hide messages between the two views). */
export const MIN_OVERLAP = 3;
/** A conversation longer than this is not remembered (its newest messages are then left out once they move on). */
export const MAX_REMEMBERED = 2_000;
/** The conversations one account's file keeps, the most recently read first. */
const MAX_THREADS = 1_000;

/** The fingerprint of one message of one conversation: direction and text, hashed. Equal exactly when both are. */
export function fingerprint(threadId: string, direction: 'IN' | 'OUT', text: string): string {
  return createHash('sha256').update(JSON.stringify(['fb-chat-fp-v1', threadId, direction, text])).digest('hex').slice(0, 32);
}

/**
 * Where the newest messages `window` (oldest first, ending with the conversation's newest message) start inside the
 * remembered conversation `known`: the index j with known[j..] equal to the start of window, at least MIN_OVERLAP
 * messages in common, and the window reaching past or to the end of known. null when no j fits or more than one does.
 */
export function placeWindow(known: readonly string[], window: readonly string[]): number | null {
  let found: number | null = null;
  const n = known.length;
  for (let j = Math.max(0, n - window.length); j <= n - MIN_OVERLAP; j++) {
    let same = true;
    for (let k = j; k < n && same; k++) same = known[k] === window[k - j];
    if (!same) continue;
    if (found !== null) return null; // two places fit: which messages are new is not known
    found = j;
  }
  return found;
}

/** For tests and for a box without a data folder: remembered while the process runs. */
export function memoryChatMemory(): ChatMemory {
  const threads = new Map<string, Remembered[]>();
  return {
    get: (threadId) => threads.get(threadId)?.map((m) => ({ ...m })) ?? null,
    set: (threadId, messages) => {
      if (messages.length > MAX_REMEMBERED) return;
      threads.set(threadId, messages.map((m) => ({ ...m })));
    },
  };
}

type Stored = { v: 1; threads: Record<string, { at: string; m: [string, string, 'IN' | 'OUT'][] }> };

const ID_RE = /^fb[hm]:[0-9A-Za-z._:$-]{1,160}$/;
const FP_RE = /^[0-9a-f]{32}$/;

function load(file: string): Stored {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null || (raw as { v?: unknown }).v !== 1) return { v: 1, threads: {} };
    const threads = (raw as { threads?: unknown }).threads;
    if (typeof threads !== 'object' || threads === null) return { v: 1, threads: {} };
    const out: Stored = { v: 1, threads: {} };
    for (const [id, t] of Object.entries(threads as Record<string, unknown>)) {
      if (typeof t !== 'object' || t === null) continue;
      const { at, m } = t as { at?: unknown; m?: unknown };
      if (typeof at !== 'string' || !Array.isArray(m)) continue;
      // Anything malformed drops that conversation only: it is then read as never read in full.
      if (!m.every((e) => Array.isArray(e) && e.length === 3 && FP_RE.test(String(e[0])) && ID_RE.test(String(e[1])) && (e[2] === 'IN' || e[2] === 'OUT'))) continue;
      out.threads[id] = { at, m: m as [string, string, 'IN' | 'OUT'][] };
    }
    return out;
  } catch {
    return { v: 1, threads: {} }; // no file yet, or unreadable: nothing remembered
  }
}

/**
 * One account's memory in one file (0600, its folder 0700), written whole to a temporary file and renamed over the old
 * one, so a stop mid-write leaves the old file. Read once, then kept in the process; one worker per box writes it.
 */
export function fileChatMemory(file: string): ChatMemory {
  let cache: Stored | null = null;
  const state = () => (cache ??= load(file));
  return {
    get(threadId) {
      const t = state().threads[threadId];
      return t ? t.m.map(([fp, id, d]) => ({ fp, id, d })) : null;
    },
    set(threadId, messages) {
      if (messages.length > MAX_REMEMBERED) return;
      const s = state();
      s.threads[threadId] = { at: new Date().toISOString(), m: messages.map((m) => [m.fp, m.id, m.d]) };
      const ids = Object.keys(s.threads);
      if (ids.length > MAX_THREADS) {
        ids.sort((a, b) => s.threads[b]!.at.localeCompare(s.threads[a]!.at));
        for (const old of ids.slice(MAX_THREADS)) delete s.threads[old];
      }
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, file);
      } catch {
        // Not written: this process still remembers it; after a restart the chat is read as never read in full.
      }
    },
  };
}

/** The file of one account's memory under the worker's data folder. */
export function chatMemoryFile(dataDir: string, accountId: string): string {
  return path.join(dataDir, 'chat-memory', `${accountId.replace(/[^0-9A-Za-z_-]/g, '_')}.json`);
}
