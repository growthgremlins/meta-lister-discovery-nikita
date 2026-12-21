// @ts-check
// The one shared training state: categories, instruction versions, test conversations,
// feedback and reference documents, in a single SQLite file in the training home.
// The dashboard server and the Training Coach command both open this file; SQLite's WAL mode
// and busy timeout let them write safely at the same time.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { STARTER_CATEGORIES, FREE_CONVERSATION } from './seed.mjs';

export const SCHEMA_VERSION = 1;

/**
 * How many corrections Trainer D has to save before the dashboard offers to look for patterns again.
 * Below this there is nothing to see: a pattern needs at least two corrections behind it, and
 * nagging him after every rewrite would train him to ignore the notice.
 */
export const PATTERN_NUDGE = 3;
const PATTERNS_LOOKED_AT = 'patterns_looked_at_corrections';

/** Limits that keep stored text and prompts bounded. */
export const LIMITS = Object.freeze({
  categoryName: 60,
  goal: 1000,
  instructions: 20_000,
  note: 500,
  buyerMessage: 2_000,
  reply: 4_000,
  reason: 1_000,
  documentText: 200_000,
  documentTitle: 120,
});

export class TrainingError extends Error {
  /**
   * @param {string} message plain-English message safe to show Trainer D
   * @param {number} [status]
   * @param {string} [code]
   */
  constructor(message, status = 400, code = 'bad_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  goal TEXT NOT NULL DEFAULT '',
  active_version_id INTEGER,
  draft_version_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS instruction_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id TEXT NOT NULL REFERENCES categories(id),
  text TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('starter', 'dashboard', 'coach')),
  created_at TEXT NOT NULL,
  discarded_at TEXT
);
CREATE TABLE IF NOT EXISTS tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id TEXT NOT NULL REFERENCES categories(id),
  vehicle_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  test_id INTEGER NOT NULL REFERENCES tests(id),
  seq INTEGER NOT NULL,
  buyer_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (test_id, seq)
);
CREATE TABLE IF NOT EXISTS replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id INTEGER NOT NULL REFERENCES turns(id),
  attempt INTEGER NOT NULL,
  text TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  instructions_version_id INTEGER,
  used_draft INTEGER NOT NULL DEFAULT 0,
  guidance_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (turn_id, attempt)
);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reply_id INTEGER UNIQUE REFERENCES replies(id),
  category_id TEXT NOT NULL REFERENCES categories(id),
  rating TEXT CHECK (rating IN ('up', 'down')),
  reason TEXT NOT NULL DEFAULT '',
  corrected_text TEXT,
  buyer_text TEXT NOT NULL,
  context_json TEXT NOT NULL,
  original_text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('dashboard', 'coach')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  retired_at TEXT
);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id TEXT REFERENCES categories(id),
  title TEXT NOT NULL,
  file_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  use_in_tests INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL CHECK (source IN ('dashboard', 'coach')),
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE TABLE IF NOT EXISTS patterns (
  id INTEGER PRIMARY KEY,
  found_at TEXT NOT NULL,
  category_id TEXT,
  summary TEXT NOT NULL,
  suggested_rule TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new'
);
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('dashboard', 'coach', 'setup')),
  action TEXT NOT NULL,
  category_id TEXT,
  summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_by_category ON feedback (category_id, retired_at);
CREATE INDEX IF NOT EXISTS tests_by_category ON tests (category_id, id);
`;

/** @param {unknown} value @param {string} label @param {number} max @param {{allowEmpty?: boolean}} [opts] */
function cleanText(value, label, max, opts = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new TrainingError(`${label} must be text.`);
  // Drop control characters except newlines and tabs; normalise line endings.
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!opts.allowEmpty && !text) throw new TrainingError(`${label} can't be empty.`);
  if (text.length > max) throw new TrainingError(`${label} is too long (${text.length} characters; the limit is ${max}).`);
  return text;
}

/** @param {string} name */
export function slugify(name) {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'category';
}

const now = () => new Date().toISOString();

export class TrainingStore {
  /**
   * @param {string} file path of training.db
   * @param {{seed?: boolean}} [opts]
   */
  constructor(file, opts = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.db = new DatabaseSync(file);
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
      this.db.exec(SCHEMA);
    } catch (err) {
      throw new TrainingError(
        `The training data file could not be opened (${file}): ${err instanceof Error ? err.message : String(err)}. Nothing was changed. Ask an engineer to check the file.`,
        500,
        'storage_unavailable',
      );
    }
    const version = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!version) {
      this.db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    } else if (Number(version.value) > SCHEMA_VERSION) {
      throw new TrainingError('This training data was saved by a newer version of the training tools. Update the repository first.', 500, 'storage_newer');
    }
    if (opts.seed !== false) {
      this.seedIfEmpty();
      // Not part of seedIfEmpty: a training home set up before Free conversation existed has
      // categories already, so seeding would skip it and leave Trainer D without it.
      this.ensureFreeConversation();
    }
  }

  close() {
    this.db.close();
  }

  /**
   * Runs fn inside one transaction; a failure leaves the data unchanged.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      if (err instanceof TrainingError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new TrainingError(`Couldn't save the change; nothing was changed. (${message})`, 500, 'storage_failed');
    }
  }

  seedIfEmpty() {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM categories').get();
    if (row && Number(row.n) > 0) return;
    this.tx(() => {
      for (const c of STARTER_CATEGORIES) {
        this.#insertCategory(c.name, c.goal, c.instructions, 'starter', 'setup');
      }
    });
  }

  /** Adds the reserved Free conversation category when it is missing. Safe to call every open. */
  ensureFreeConversation() {
    if (this.db.prepare('SELECT 1 FROM categories WHERE id = ?').get(FREE_CONVERSATION.id)) return;
    this.tx(() => {
      this.#insertCategory(FREE_CONVERSATION.name, FREE_CONVERSATION.goal, FREE_CONVERSATION.instructions, 'starter', 'setup', FREE_CONVERSATION.id);
    });
  }

  // ---------- patterns ----------

  /** Every correction Trainer D has saved, newest first: what the pattern finder reads. */
  listCorrections() {
    return this.listFeedback(null).filter((f) => f.correctedText);
  }

  /**
   * Replaces the standing suggestions with a fresh look, and remembers how many corrections
   * existed at the time so the nudge knows when it is worth looking again.
   * @param {{summary: string, suggestedRule: string, categoryId: string|null, evidence: number[]}[]} patterns
   * @param {number} correctionCount
   */
  savePatterns(patterns, correctionCount) {
    this.tx(() => {
      this.db.prepare("DELETE FROM patterns WHERE status = 'new'").run();
      const at = now();
      for (const p of patterns) {
        this.db
          .prepare('INSERT INTO patterns (found_at, category_id, summary, suggested_rule, evidence_json, status) VALUES (?, ?, ?, ?, ?, ?)')
          .run(at, p.categoryId, p.summary, p.suggestedRule, JSON.stringify(p.evidence), 'new');
      }
      this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(PATTERNS_LOOKED_AT, String(correctionCount));
    });
  }

  /**
   * The suggestions currently on offer. A suggestion is only as good as the corrections behind it:
   * retiring one is Trainer D taking that teaching back, so a retired rewrite stops being cited and a
   * suggestion left with no live evidence stops being offered. The same rule `parsePatterns`
   * applies when the model answers, applied again as the training changes underneath it.
   */
  listPatterns() {
    const live = new Set(this.listFeedback(null).map((f) => f.id));
    return this.db
      .prepare("SELECT * FROM patterns WHERE status = 'new' ORDER BY id")
      .all()
      .map((r) => ({
        id: Number(r.id),
        foundAt: String(r.found_at),
        categoryId: r.category_id === null ? null : String(r.category_id),
        summary: String(r.summary),
        suggestedRule: String(r.suggested_rule),
        evidence: /** @type {number[]} */ (JSON.parse(String(r.evidence_json))).filter((id) => live.has(id)),
      }))
      .filter((p) => p.evidence.length > 0);
  }

  /** @param {number} id @param {'dashboard'|'coach'} actor */
  dismissPattern(id, actor) {
    const row = this.db.prepare("SELECT summary FROM patterns WHERE id = ? AND status = 'new'").get(id);
    if (!row) throw new TrainingError('That suggestion is no longer on offer.', 404, 'no_pattern');
    this.tx(() => {
      this.db.prepare("UPDATE patterns SET status = 'dismissed' WHERE id = ?").run(id);
      this.#log(actor, 'pattern_dismissed', null, `Dismissed the suggestion "${String(row.summary)}"`);
    });
  }

  /** @param {number} id */
  getPattern(id) {
    const row = this.db.prepare("SELECT * FROM patterns WHERE id = ? AND status = 'new'").get(id);
    if (!row) throw new TrainingError('That suggestion is no longer on offer.', 404, 'no_pattern');
    return {
      id: Number(row.id),
      categoryId: row.category_id === null ? null : String(row.category_id),
      summary: String(row.summary),
      suggestedRule: String(row.suggested_rule),
      evidence: /** @type {number[]} */ (JSON.parse(String(row.evidence_json))),
    };
  }

  /** @param {number} id @param {'dashboard'|'coach'} actor */
  markPatternApplied(id, actor) {
    const p = this.getPattern(id);
    this.tx(() => {
      this.db.prepare("UPDATE patterns SET status = 'applied' WHERE id = ?").run(id);
      this.#log(actor, 'pattern_applied', p.categoryId, `Tried the suggestion "${p.summary}" as a draft`);
    });
  }

  /** Whether there is enough new material to be worth looking for patterns again. */
  patternsStatus() {
    const corrections = this.listCorrections().length;
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(PATTERNS_LOOKED_AT);
    const lookedAt = row ? Number(row.value) : 0;
    return {
      corrections,
      lookedAtCorrections: Number.isFinite(lookedAt) ? lookedAt : 0,
      worthLooking: corrections >= PATTERN_NUDGE && corrections - (Number.isFinite(lookedAt) ? lookedAt : 0) >= PATTERN_NUDGE,
    };
  }

  /** @param {string} actor @param {string} action @param {string|null} categoryId @param {string} summary */
  #log(actor, action, categoryId, summary) {
    this.db.prepare('INSERT INTO changes (at, actor, action, category_id, summary) VALUES (?, ?, ?, ?, ?)').run(now(), actor, action, categoryId, summary);
  }

  /** @param {string} name @param {string} goal @param {string} instructions @param {'starter'|'dashboard'|'coach'} source @param {'dashboard'|'coach'|'setup'} actor @param {string} [forcedId] a reserved id, which must be the same on every computer */
  #insertCategory(name, goal, instructions, source, actor, forcedId) {
    let id = forcedId ?? slugify(name);
    if (!forcedId) for (let n = 2; this.db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id); n++) id = `${slugify(name)}-${n}`;
    const at = now();
    this.db.prepare('INSERT INTO categories (id, name, goal, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, name, goal, at, at);
    const v = this.db
      .prepare('INSERT INTO instruction_versions (category_id, text, note, source, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, instructions, source === 'starter' ? 'Starter example, not final sales policy' : 'Created with the category', source, at);
    this.db.prepare('UPDATE categories SET active_version_id = ? WHERE id = ?').run(Number(v.lastInsertRowid), id);
    this.#log(actor, 'category_created', id, `Created category "${name}"`);
    return id;
  }

  // ---------- categories ----------

  listCategories() {
    return this.db
      .prepare(
        `SELECT c.id, c.name, c.goal, c.draft_version_id IS NOT NULL AS has_draft, c.updated_at,
           (SELECT COUNT(*) FROM feedback f WHERE f.category_id = c.id AND f.retired_at IS NULL) AS feedback_count
         FROM categories c ORDER BY (c.id = 'free-conversation') DESC, c.rowid`,
      )
      .all()
      .map((r) => ({ id: String(r.id), name: String(r.name), goal: String(r.goal), hasDraft: Boolean(r.has_draft), updatedAt: String(r.updated_at), feedbackCount: Number(r.feedback_count) }));
  }

  /**
   * Finds a category by id, exact name, or a unique partial name ("price" -> Price Objections).
   * @param {string} ref
   */
  resolveCategory(ref) {
    const text = String(ref ?? '').trim();
    if (!text) throw new TrainingError('Say which category.');
    const exact = this.db.prepare('SELECT id FROM categories WHERE id = ? OR name = ? COLLATE NOCASE').get(text, text);
    if (exact) return String(exact.id);
    const needle = text.toLowerCase();
    const matches = this.listCategories().filter((c) => c.name.toLowerCase().includes(needle) || c.id.includes(slugify(text)));
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) throw new TrainingError(`"${text}" matches more than one category: ${matches.map((m) => m.name).join(', ')}.`, 404, 'ambiguous_category');
    throw new TrainingError(`There is no category called "${text}".`, 404, 'no_category');
  }

  /** @param {string} id */
  getCategory(id) {
    const c = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
    if (!c) throw new TrainingError('That category no longer exists.', 404, 'no_category');
    const active = c.active_version_id ? this.getVersion(Number(c.active_version_id)) : null;
    const draft = c.draft_version_id ? this.getVersion(Number(c.draft_version_id)) : null;
    const counts = this.db
      .prepare(
        `SELECT
           SUM(rating = 'up' AND corrected_text IS NULL) AS approved,
           SUM(corrected_text IS NOT NULL) AS corrected,
           SUM(rating = 'down' AND corrected_text IS NULL) AS disliked,
           SUM(rating = 'down' AND corrected_text IS NULL AND reason = '') AS disliked_no_reason
         FROM feedback WHERE category_id = ? AND retired_at IS NULL`,
      )
      .get(id);
    return {
      id: String(c.id),
      name: String(c.name),
      goal: String(c.goal),
      createdAt: String(c.created_at),
      updatedAt: String(c.updated_at),
      active,
      draft,
      counts: {
        approved: Number(counts?.approved ?? 0),
        corrected: Number(counts?.corrected ?? 0),
        disliked: Number(counts?.disliked ?? 0),
        dislikedWithoutReason: Number(counts?.disliked_no_reason ?? 0),
      },
      documents: this.listDocuments(id),
    };
  }

  /** @param {number} versionId */
  getVersion(versionId) {
    const v = this.db.prepare('SELECT * FROM instruction_versions WHERE id = ?').get(versionId);
    if (!v) return null;
    return { id: Number(v.id), categoryId: String(v.category_id), text: String(v.text), note: String(v.note), source: String(v.source), createdAt: String(v.created_at), discardedAt: v.discarded_at ? String(v.discarded_at) : null };
  }

  /** @param {{name: unknown, goal?: unknown}} input @param {'dashboard'|'coach'} actor */
  createCategory(input, actor) {
    const name = cleanText(input.name, 'The category name', LIMITS.categoryName);
    const goal = cleanText(input.goal, 'The goal', LIMITS.goal, { allowEmpty: true });
    return this.tx(() => {
      if (this.db.prepare('SELECT 1 FROM categories WHERE name = ? COLLATE NOCASE').get(name)) {
        throw new TrainingError(`A category called "${name}" already exists.`, 409, 'duplicate_category');
      }
      const instructions = goal ? `What we want the AI to accomplish here: ${goal}` : '';
      return this.#insertCategory(name, goal, instructions, actor, actor);
    });
  }

  /** @param {string} id @param {{name?: unknown, goal?: unknown}} input @param {'dashboard'|'coach'} actor */
  updateCategory(id, input, actor) {
    return this.tx(() => {
      const c = this.getCategory(id);
      const name = input.name === undefined ? c.name : cleanText(input.name, 'The category name', LIMITS.categoryName);
      const goal = input.goal === undefined ? c.goal : cleanText(input.goal, 'The goal', LIMITS.goal, { allowEmpty: true });
      const clash = this.db.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE AND id != ?').get(name, id);
      if (clash) throw new TrainingError(`A category called "${name}" already exists.`, 409, 'duplicate_category');
      this.db.prepare('UPDATE categories SET name = ?, goal = ?, updated_at = ? WHERE id = ?').run(name, goal, now(), id);
      this.#log(actor, 'category_updated', id, name !== c.name ? `Renamed "${c.name}" to "${name}"` : `Updated the goal of "${name}"`);
    });
  }

  /**
   * Saves new permanent instructions for one category (an explicit, approved change).
   * expectedVersionId: the permanent version the edit started from; a newer one refuses the save.
   * @param {string} id @param {{text: unknown, note?: unknown, expectedVersionId?: number}} input @param {'dashboard'|'coach'} actor
   */
  setActiveInstructions(id, input, actor) {
    const text = cleanText(input.text, 'The instructions', LIMITS.instructions, { allowEmpty: true });
    const note = cleanText(input.note, 'The note', LIMITS.note, { allowEmpty: true });
    return this.tx(() => {
      const c = this.getCategory(id);
      if (input.expectedVersionId !== undefined && input.expectedVersionId !== (c.active?.id ?? null)) {
        throw new TrainingError(`The instructions for "${c.name}" changed while you were editing (the Training Coach or another window saved a newer version). Copy your text, then reload the page and apply it to the current version.`, 409, 'stale_instructions');
      }
      const v = this.db.prepare('INSERT INTO instruction_versions (category_id, text, note, source, created_at) VALUES (?, ?, ?, ?, ?)').run(id, text, note, actor, now());
      this.db.prepare('UPDATE categories SET active_version_id = ?, updated_at = ? WHERE id = ?').run(Number(v.lastInsertRowid), now(), id);
      this.#log(actor, 'instructions_saved', id, `Saved new permanent instructions for "${c.name}"${note ? `: ${note}` : ''}`);
      return Number(v.lastInsertRowid);
    });
  }

  /**
   * Saves draft (experiment) instructions; the dashboard tests them until they are kept or discarded.
   * @param {string} id @param {{text: unknown, note?: unknown}} input @param {'dashboard'|'coach'} actor
   */
  setDraftInstructions(id, input, actor) {
    const text = cleanText(input.text, 'The draft instructions', LIMITS.instructions);
    const note = cleanText(input.note, 'The note', LIMITS.note, { allowEmpty: true });
    return this.tx(() => {
      const c = this.getCategory(id);
      if (c.draft) this.db.prepare('UPDATE instruction_versions SET discarded_at = ? WHERE id = ?').run(now(), c.draft.id);
      const v = this.db.prepare('INSERT INTO instruction_versions (category_id, text, note, source, created_at) VALUES (?, ?, ?, ?, ?)').run(id, text, note, actor, now());
      this.db.prepare('UPDATE categories SET draft_version_id = ?, updated_at = ? WHERE id = ?').run(Number(v.lastInsertRowid), now(), id);
      this.#log(actor, 'draft_saved', id, `Loaded draft instructions for "${c.name}" to test${note ? `: ${note}` : ''}`);
      return Number(v.lastInsertRowid);
    });
  }

  /** @param {string} id @param {'dashboard'|'coach'} actor */
  promoteDraft(id, actor) {
    return this.tx(() => {
      const c = this.getCategory(id);
      if (!c.draft) throw new TrainingError(`"${c.name}" has no draft to keep.`, 409, 'no_draft');
      this.db.prepare('UPDATE categories SET active_version_id = ?, draft_version_id = NULL, updated_at = ? WHERE id = ?').run(c.draft.id, now(), id);
      this.#log(actor, 'draft_kept', id, `Made the draft the permanent instructions for "${c.name}"`);
      return c.draft.id;
    });
  }

  /** @param {string} id @param {'dashboard'|'coach'} actor */
  discardDraft(id, actor) {
    return this.tx(() => {
      const c = this.getCategory(id);
      if (!c.draft) throw new TrainingError(`"${c.name}" has no draft to discard.`, 409, 'no_draft');
      this.db.prepare('UPDATE instruction_versions SET discarded_at = ? WHERE id = ?').run(now(), c.draft.id);
      this.db.prepare('UPDATE categories SET draft_version_id = NULL, updated_at = ? WHERE id = ?').run(now(), id);
      this.#log(actor, 'draft_discarded', id, `Discarded the draft instructions for "${c.name}"`);
    });
  }

  /** @param {string} id */
  instructionHistory(id) {
    const c = this.getCategory(id);
    return this.db
      .prepare('SELECT id FROM instruction_versions WHERE category_id = ? ORDER BY id')
      .all(id)
      .map((r) => {
        const v = /** @type {NonNullable<ReturnType<TrainingStore['getVersion']>>} */ (this.getVersion(Number(r.id)));
        return { ...v, state: v.id === c.active?.id ? 'permanent' : v.id === c.draft?.id ? 'draft' : v.discardedAt ? 'discarded draft' : 'earlier' };
      });
  }

  // ---------- tests (conversations) ----------

  /** @param {string} categoryId @param {string} vehicleId */
  createTest(categoryId, vehicleId) {
    return this.tx(() => {
      this.getCategory(categoryId);
      const r = this.db.prepare('INSERT INTO tests (category_id, vehicle_id, created_at) VALUES (?, ?, ?)').run(categoryId, vehicleId, now());
      return Number(r.lastInsertRowid);
    });
  }

  /** @param {string} categoryId */
  latestTestId(categoryId) {
    const r = this.db.prepare('SELECT id FROM tests WHERE category_id = ? ORDER BY id DESC LIMIT 1').get(categoryId);
    return r ? Number(r.id) : null;
  }

  /** @param {number} testId */
  getTest(testId) {
    const t = this.db.prepare('SELECT * FROM tests WHERE id = ?').get(testId);
    if (!t) throw new TrainingError('That test no longer exists.', 404, 'no_test');
    const turns = this.db.prepare('SELECT * FROM turns WHERE test_id = ? ORDER BY seq').all(testId).map((turn) => {
      const replies = this.db
        .prepare(
          `SELECT r.*, f.id AS f_id, f.rating, f.reason, f.corrected_text, f.retired_at, f.updated_at AS f_updated
           FROM replies r LEFT JOIN feedback f ON f.reply_id = r.id WHERE r.turn_id = ? ORDER BY r.attempt`,
        )
        .all(Number(turn.id))
        .map((r) => ({
          id: Number(r.id),
          attempt: Number(r.attempt),
          text: String(r.text),
          provider: String(r.provider),
          model: String(r.model),
          instructionsVersionId: r.instructions_version_id === null ? null : Number(r.instructions_version_id),
          usedDraft: Boolean(r.used_draft),
          guidance: JSON.parse(String(r.guidance_json)),
          createdAt: String(r.created_at),
          feedback: r.f_id === null || r.retired_at !== null
            ? null
            : { id: Number(r.f_id), rating: r.rating === null ? null : String(r.rating), reason: String(r.reason ?? ''), correctedText: r.corrected_text === null ? null : String(r.corrected_text), updatedAt: String(r.f_updated) },
        }));
      return { id: Number(turn.id), seq: Number(turn.seq), buyerText: String(turn.buyer_text), createdAt: String(turn.created_at), replies };
    });
    return { id: Number(t.id), categoryId: String(t.category_id), vehicleId: String(t.vehicle_id), createdAt: String(t.created_at), turns };
  }

  /** @param {number} testId @param {unknown} text */
  addTurn(testId, text) {
    const buyerText = cleanText(text, 'The buyer message', LIMITS.buyerMessage);
    return this.tx(() => {
      this.getTest(testId);
      const last = this.db.prepare('SELECT MAX(seq) AS s FROM turns WHERE test_id = ?').get(testId);
      const seq = Number(last?.s ?? 0) + 1;
      const r = this.db.prepare('INSERT INTO turns (test_id, seq, buyer_text, created_at) VALUES (?, ?, ?, ?)').run(testId, seq, buyerText, now());
      return Number(r.lastInsertRowid);
    });
  }

  /**
   * @param {number} turnId
   * @param {{text: string, provider: string, model: string, instructionsVersionId: number|null, usedDraft: boolean, guidance: object}} reply
   */
  addReply(turnId, reply) {
    const text = cleanText(reply.text, 'The AI reply', LIMITS.reply * 4);
    return this.tx(() => {
      const last = this.db.prepare('SELECT MAX(attempt) AS a FROM replies WHERE turn_id = ?').get(turnId);
      const attempt = Number(last?.a ?? 0) + 1;
      const r = this.db
        .prepare('INSERT INTO replies (turn_id, attempt, text, provider, model, instructions_version_id, used_draft, guidance_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(turnId, attempt, text, reply.provider, reply.model, reply.instructionsVersionId, reply.usedDraft ? 1 : 0, JSON.stringify(reply.guidance), now());
      return Number(r.lastInsertRowid);
    });
  }

  /**
   * The conversation as the model should see it: buyer turns, and for each answered turn the
   * reply Trainer D kept (his rewrite when he made one, otherwise the newest attempt).
   * @param {ReturnType<TrainingStore['getTest']>} test
   * @param {number} [uptoSeq] include turns with seq <= uptoSeq
   */
  static conversation(test, uptoSeq = Infinity) {
    /** @type {{role: 'buyer'|'salesperson', text: string}[]} */
    const out = [];
    for (const turn of test.turns) {
      if (turn.seq > uptoSeq) break;
      out.push({ role: 'buyer', text: turn.buyerText });
      const latest = turn.replies[turn.replies.length - 1];
      if (latest) out.push({ role: 'salesperson', text: latest.feedback?.correctedText ?? latest.text });
    }
    return out;
  }

  // ---------- feedback ----------

  /** @param {number} replyId */
  #replyContext(replyId) {
    const r = this.db
      .prepare('SELECT r.id, r.text, t.seq, t.buyer_text, t.test_id, s.category_id FROM replies r JOIN turns t ON t.id = r.turn_id JOIN tests s ON s.id = t.test_id WHERE r.id = ?')
      .get(replyId);
    if (!r) throw new TrainingError('That reply no longer exists.', 404, 'no_reply');
    const test = this.getTest(Number(r.test_id));
    const context = TrainingStore.conversation(test, Number(r.seq) - 1).slice(-6);
    return { originalText: String(r.text), buyerText: String(r.buyer_text), categoryId: String(r.category_id), context };
  }

  /**
   * Thumbs up / thumbs down / rewrite for one AI reply. Fields left undefined keep their value;
   * rating null clears the thumb.
   * @param {number} replyId
   * @param {{rating?: 'up'|'down'|null, reason?: unknown, correctedText?: unknown}} input
   * @param {'dashboard'|'coach'} actor
   */
  saveFeedback(replyId, input, actor) {
    if (input.rating !== undefined && input.rating !== null && input.rating !== 'up' && input.rating !== 'down') {
      throw new TrainingError('A rating is thumbs up or thumbs down.');
    }
    const reason = input.reason === undefined ? undefined : cleanText(input.reason, 'The reason', LIMITS.reason, { allowEmpty: true });
    const corrected = input.correctedText === undefined ? undefined : input.correctedText === null ? null : cleanText(input.correctedText, 'Your rewrite', LIMITS.reply);
    return this.tx(() => {
      const ctx = this.#replyContext(replyId);
      const existing = this.db.prepare('SELECT * FROM feedback WHERE reply_id = ?').get(replyId);
      const at = now();
      const category = this.getCategory(ctx.categoryId);
      if (!existing) {
        const r = this.db
          .prepare(
            `INSERT INTO feedback (reply_id, category_id, rating, reason, corrected_text, buyer_text, context_json, original_text, source, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(replyId, ctx.categoryId, input.rating ?? null, reason ?? '', corrected ?? null, ctx.buyerText, JSON.stringify(ctx.context), ctx.originalText, actor, at, at);
        const id = Number(r.lastInsertRowid);
        this.#log(actor, 'feedback_saved', ctx.categoryId, describeFeedback(id, category.name, input.rating ?? null, corrected ?? null, reason ?? ''));
        return id;
      }
      const rating = input.rating === undefined ? existing.rating : input.rating;
      // A reason explains a thumbs-down; switching to thumbs-up drops it, unless it explains a rewrite.
      const nextReason = reason === undefined ? (input.rating === 'up' && !existing.corrected_text && !corrected ? '' : String(existing.reason)) : reason;
      const nextCorrected = corrected === undefined ? existing.corrected_text : corrected;
      this.db
        .prepare('UPDATE feedback SET rating = ?, reason = ?, corrected_text = ?, updated_at = ?, retired_at = NULL WHERE id = ?')
        .run(rating ?? null, nextReason, nextCorrected ?? null, at, Number(existing.id));
      this.#log(actor, 'feedback_saved', ctx.categoryId, describeFeedback(Number(existing.id), category.name, /** @type {any} */ (rating), /** @type {any} */ (nextCorrected), nextReason));
      return Number(existing.id);
    });
  }

  /**
   * An approved example written outside a test (for example, one Trainer D dictates to the Coach).
   * @param {string} categoryId @param {{buyer: unknown, reply: unknown, note?: unknown}} input @param {'dashboard'|'coach'} actor
   */
  addExample(categoryId, input, actor) {
    const buyer = cleanText(input.buyer, 'The buyer message', LIMITS.buyerMessage);
    const reply = cleanText(input.reply, 'The reply', LIMITS.reply);
    const note = cleanText(input.note, 'The note', LIMITS.reason, { allowEmpty: true });
    return this.tx(() => {
      const c = this.getCategory(categoryId);
      const at = now();
      const r = this.db
        .prepare(
          `INSERT INTO feedback (reply_id, category_id, rating, reason, corrected_text, buyer_text, context_json, original_text, source, created_at, updated_at)
           VALUES (NULL, ?, 'up', ?, NULL, ?, '[]', ?, ?, ?, ?)`,
        )
        .run(categoryId, note, buyer, reply, actor, at, at);
      this.#log(actor, 'example_added', categoryId, `Added approved example #${Number(r.lastInsertRowid)} to "${c.name}"`);
      return Number(r.lastInsertRowid);
    });
  }

  /** @param {number} feedbackId @param {boolean} retired @param {'dashboard'|'coach'} actor */
  setFeedbackRetired(feedbackId, retired, actor) {
    return this.tx(() => {
      const f = this.db.prepare('SELECT category_id FROM feedback WHERE id = ?').get(feedbackId);
      if (!f) throw new TrainingError(`There is no saved feedback #${feedbackId}.`, 404, 'no_feedback');
      this.db.prepare('UPDATE feedback SET retired_at = ?, updated_at = ? WHERE id = ?').run(retired ? now() : null, now(), feedbackId);
      const c = this.getCategory(String(f.category_id));
      this.#log(actor, retired ? 'feedback_retired' : 'feedback_restored', c.id, `${retired ? 'Stopped using' : 'Started using again'} feedback #${feedbackId} in "${c.name}"`);
    });
  }

  /**
   * @param {string | null} categoryId one category, or null for every category (one shared pool)
   * @param {{includeRetired?: boolean, limit?: number}} [opts]
   */
  listFeedback(categoryId, opts = {}) {
    // A null/undefined category means every category: one shared pool of corrections (D29).
    const everywhere = categoryId === null || categoryId === undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM feedback WHERE ${everywhere ? '1 = 1' : 'category_id = ?'} ${opts.includeRetired ? '' : 'AND retired_at IS NULL'} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      )
      .all(...(everywhere ? [] : [categoryId]), opts.limit ?? 500);
    return rows.map((f) => ({
      id: Number(f.id),
      replyId: f.reply_id === null ? null : Number(f.reply_id),
      categoryId: String(f.category_id),
      rating: f.rating === null ? null : /** @type {'up'|'down'} */ (String(f.rating)),
      reason: String(f.reason),
      correctedText: f.corrected_text === null ? null : String(f.corrected_text),
      buyerText: String(f.buyer_text),
      context: /** @type {{role: string, text: string}[]} */ (JSON.parse(String(f.context_json))),
      originalText: String(f.original_text),
      source: String(f.source),
      createdAt: String(f.created_at),
      updatedAt: String(f.updated_at),
      retiredAt: f.retired_at === null ? null : String(f.retired_at),
    }));
  }

  // ---------- documents ----------

  /**
   * @param {{categoryId: string|null, title: unknown, fileName: string, kind: string, text: string}} input
   * @param {'dashboard'|'coach'} actor
   */
  addDocument(input, actor) {
    const title = cleanText(input.title, 'The document title', LIMITS.documentTitle);
    const text = cleanText(input.text, 'The document', LIMITS.documentText);
    return this.tx(() => {
      const label = input.categoryId ? `"${this.getCategory(input.categoryId).name}"` : 'all categories';
      const r = this.db
        .prepare('INSERT INTO documents (category_id, title, file_name, kind, text, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(input.categoryId, title, input.fileName.slice(0, 200), input.kind, text, actor, now());
      this.#log(actor, 'document_added', input.categoryId, `Added reference document "${title}" for ${label}`);
      return Number(r.lastInsertRowid);
    });
  }

  /** @param {string|null} [categoryId] documents that apply to this category (its own plus "all categories") */
  listDocuments(categoryId) {
    const rows = categoryId === undefined
      ? this.db.prepare('SELECT id, category_id, title, file_name, kind, length(text) AS chars, use_in_tests, created_at FROM documents WHERE removed_at IS NULL ORDER BY id').all()
      : this.db
          .prepare('SELECT id, category_id, title, file_name, kind, length(text) AS chars, use_in_tests, created_at FROM documents WHERE removed_at IS NULL AND (category_id = ? OR category_id IS NULL) ORDER BY id')
          .all(categoryId);
    return rows.map((d) => ({ id: Number(d.id), categoryId: d.category_id === null ? null : String(d.category_id), title: String(d.title), fileName: String(d.file_name), kind: String(d.kind), chars: Number(d.chars), useInTests: Boolean(d.use_in_tests), createdAt: String(d.created_at) }));
  }

  /** @param {number} id */
  getDocument(id) {
    const d = this.db.prepare('SELECT * FROM documents WHERE id = ? AND removed_at IS NULL').get(id);
    if (!d) throw new TrainingError(`There is no reference document #${id}.`, 404, 'no_document');
    return { id: Number(d.id), categoryId: d.category_id === null ? null : String(d.category_id), title: String(d.title), fileName: String(d.file_name), kind: String(d.kind), text: String(d.text), useInTests: Boolean(d.use_in_tests) };
  }

  /** @param {number} id @param {boolean} use @param {'dashboard'|'coach'} actor */
  setDocumentUse(id, use, actor) {
    return this.tx(() => {
      const d = this.getDocument(id);
      this.db.prepare('UPDATE documents SET use_in_tests = ? WHERE id = ?').run(use ? 1 : 0, id);
      this.#log(actor, 'document_updated', d.categoryId, `${use ? 'Tests now use' : 'Tests no longer use'} reference document "${d.title}"`);
    });
  }

  /** @param {number} id @param {'dashboard'|'coach'} actor */
  restoreDocument(id, actor) {
    return this.tx(() => {
      const d = this.db.prepare('SELECT id, category_id, title FROM documents WHERE id = ? AND removed_at IS NOT NULL').get(id);
      if (!d) throw new TrainingError(`There is no removed reference document #${id}.`, 404, 'no_document');
      this.db.prepare('UPDATE documents SET removed_at = NULL WHERE id = ?').run(id);
      this.#log(actor, 'document_restored', d.category_id === null ? null : String(d.category_id), `Restored reference document "${String(d.title)}"`);
    });
  }

  /** @param {number} id @param {'dashboard'|'coach'} actor */
  removeDocument(id, actor) {
    return this.tx(() => {
      const d = this.getDocument(id);
      this.db.prepare('UPDATE documents SET removed_at = ? WHERE id = ?').run(now(), id);
      this.#log(actor, 'document_removed', d.categoryId, `Removed reference document "${d.title}"`);
    });
  }

  // ---------- change log ----------

  latestChangeId() {
    const r = this.db.prepare('SELECT MAX(id) AS id FROM changes').get();
    return Number(r?.id ?? 0);
  }

  /** @param {{since?: number, limit?: number}} [opts] */
  listChanges(opts = {}) {
    return this.db
      .prepare('SELECT * FROM changes WHERE id > ? ORDER BY id DESC LIMIT ?')
      .all(opts.since ?? 0, opts.limit ?? 50)
      .map((c) => ({ id: Number(c.id), at: String(c.at), actor: String(c.actor), action: String(c.action), categoryId: c.category_id === null ? null : String(c.category_id), summary: String(c.summary) }));
  }
}

/** @param {number} id @param {string} name @param {'up'|'down'|null} rating @param {string|null} corrected @param {string} reason */
function describeFeedback(id, name, rating, corrected, reason) {
  return `Feedback #${id}: ${describeRating(name, rating, corrected, reason)}`;
}

/** @param {string} name @param {'up'|'down'|null} rating @param {string|null} corrected @param {string} reason */
function describeRating(name, rating, corrected, reason) {
  if (corrected) return `Saved a rewritten reply in "${name}"${reason ? ` (why: ${reason.slice(0, 80)})` : ''}`;
  if (rating === 'up') return `Approved a reply in "${name}"`;
  if (rating === 'down') return `Marked a reply as not good in "${name}"${reason ? ` (why: ${reason.slice(0, 80)})` : ' (no reason given)'}`;
  return `Cleared the rating on a reply in "${name}"`;
}
