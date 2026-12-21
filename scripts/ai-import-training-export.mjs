#!/usr/bin/env node
// Reviewed import of one training export into a DRAFT assistant configuration version (task ai-6-training-import,
// owner decision D38). Trainer D's training tool writes the export ("./training export --out <file>.json"); this script
// reads that one file, checks it strictly, maps its category instructions and approved examples onto a new DRAFT
// version of the production configuration (ai-4, docs/specs/ASSISTANT_CONFIG.md), and prints a review diff against the
// version that is ACTIVE now. It NEVER activates: activation stays the separate
// "meta-lister-admin assistant-config activate ... --approver Trainer D" step, which the cloud refuses for a training
// import without an approver. This script lives outside src/ and loads nothing from src/ or from the training app,
// so the training isolation test (ai-training/test/isolation.test.mjs) holds. It talks to the cloud only through the
// admin API, with META_LISTER_ADMIN_TOKEN. See docs/ops/AI_TRAINING_IMPORT.md.
//
// Exit codes: 0 ok, 1 the cloud refused or could not be reached, 2 usage or a refused file, 3 this file was imported
// into this scope before (nothing created).
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';

const USAGE = `Usage:
  node scripts/ai-import-training-export.mjs --file <export.json> --check [--json]
      checks the file only (no cloud, no token)
  node scripts/ai-import-training-export.mjs --file <export.json> (--global | --dealership <dealership_id>) [--cloud <url>] [--json]
      creates a DRAFT version from the export and prints the review diff against the ACTIVE version

The cloud address comes from --cloud or META_LISTER_CLOUD_URL; the token from META_LISTER_ADMIN_TOKEN.
This command never activates anything. Exit codes: 0 ok, 1 cloud refused or unreachable, 2 usage or refused file,
3 already imported.`;

// The export written by the training tool (ai-training/app/cli.mjs "export"). Every field is required; nothing else
// is allowed anywhere in the file.
const FORMAT = 'dreidas-ai-training-export';
const VERSION = 1;
const STATUS = 'TRAINING ONLY — reviewed experiments, not approved production policy';
const TOP_KEYS = ['format', 'version', 'exportedAt', 'status', 'categories'];
const CATEGORY_KEYS = ['id', 'name', 'goal', 'instructions', 'instructionsVersion', 'examples', 'referenceDocuments'];
const EXAMPLE_KEYS = ['buyer', 'reply', 'kind', 'note'];
const EXAMPLE_KINDS = ['approved', 'rewrite'];

// Limits: the training tool's own (ai-training/app/lib/store.mjs LIMITS) where they are tighter, the production
// configuration's (src/cloud/assistant/config/schema.ts CONFIG_LIMITS) where those are. Copied, never imported.
const LIMITS = Object.freeze({
  fileBytes: 2 * 1024 * 1024,
  categories: 50,
  categoryName: 60,
  goal: 1_000,
  instructions: 20_000, // also the production limit for the whole merged instructions
  examplesPerCategory: 200, // production maxExamplesPerSet
  buyer: 2_000, // production maxMessageChars
  reply: 2_000, // production maxDraftChars (the training tool allows 4000)
  note: 1_000,
  referenceDocuments: 200,
  documentTitle: 120,
  exampleSets: 20, // production maxExampleSets
});

/** Category id: the training tool's slug (lowercase letters, digits, -), so "training-<id>" is a valid set name. */
const CATEGORY_ID = /^[a-z0-9][a-z0-9-]{0,50}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Starter category ids of the training tool (ai-training/app/lib/seed.mjs) and the reply intent each one is about. */
const INTENT_OF = Object.freeze({
  'free-conversation': 'general',
  'vehicle-availability': 'vehicle_availability',
  'price-objections': 'price_objection',
  'financing-questions': 'financing',
  'trade-in-questions': 'trade_in',
  'vehicle-details': 'vehicle_details',
  'appointment-requests': 'appointment_request',
  'general-buyer-questions': 'general',
});

const SET_PREFIX = 'training-';
const BLOCK_START = '=== Training instructions by category (from a reviewed training export; the next import replaces this block) ===';
const BLOCK_END = '=== End of training instructions ===';
const CONFIG_PATH = '/v1/admin/assistant-config';

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

const refused = (where, why) => new CliError(`refused: ${where}: ${why}. Nothing was imported.`, 2);

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Exactly these keys: an unknown one is refused (so nothing unexpected travels into production), a missing one too. */
function exactKeys(obj, keys, where) {
  if (!isObject(obj)) throw refused(where, 'must be a JSON object');
  for (const k of Object.keys(obj)) if (!keys.includes(k)) throw refused(where, `unknown field ${JSON.stringify(k).slice(0, 80)}`);
  for (const k of keys) if (!Object.hasOwn(obj, k)) throw refused(where, `missing field ${k}`);
}

function text(value, where, max, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw refused(where, 'must be text');
  if (!allowEmpty && value.trim() === '') throw refused(where, 'must not be empty');
  if (value.length > max) throw refused(where, `at most ${max} characters (it has ${value.length})`);
  return value;
}

/** Reads and checks one export file. Returns the parsed export and the sha256 of its exact bytes. */
function readExport(file) {
  let bytes;
  try {
    const size = statSync(file).size;
    if (size > LIMITS.fileBytes) throw new CliError(`refused: the file ${file} is larger than ${LIMITS.fileBytes} bytes. Nothing was imported.`, 2);
    bytes = readFileSync(file);
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`cannot read the file ${file}: ${err.code ?? 'read failed'}`, 2);
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let data;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new CliError(`refused: the file ${file} is not JSON in UTF-8. Nothing was imported.`, 2);
  }
  exactKeys(data, TOP_KEYS, 'the export');
  if (data.format !== FORMAT) throw refused('format', `must be "${FORMAT}"`);
  if (data.version !== VERSION) throw refused('version', `must be ${VERSION}; this script reads only version ${VERSION} exports`);
  if (data.status !== STATUS) throw refused('status', 'must be the training tool\'s TRAINING ONLY line, unchanged');
  if (typeof data.exportedAt !== 'string' || !ISO_DATE.test(data.exportedAt) || Number.isNaN(Date.parse(data.exportedAt))) {
    throw refused('exportedAt', 'must be the export time, like 2026-11-19T10:00:00.000Z');
  }
  if (!Array.isArray(data.categories) || data.categories.length === 0) throw refused('categories', 'must be a list with at least one category');
  if (data.categories.length > LIMITS.categories) throw refused('categories', `at most ${LIMITS.categories}`);
  const ids = new Set();
  data.categories.forEach((c, i) => {
    const at = `categories[${i}]`;
    exactKeys(c, CATEGORY_KEYS, at);
    if (typeof c.id !== 'string' || !CATEGORY_ID.test(c.id)) throw refused(`${at}.id`, 'must be the training tool\'s category id (lowercase letters, digits and -)');
    if (ids.has(c.id)) throw refused(`${at}.id`, `"${c.id}" repeats an earlier category`);
    ids.add(c.id);
    text(c.name, `${at}.name`, LIMITS.categoryName);
    text(c.goal, `${at}.goal`, LIMITS.goal, { allowEmpty: true });
    text(c.instructions, `${at}.instructions`, LIMITS.instructions, { allowEmpty: true });
    if (c.instructionsVersion !== null && !(Number.isInteger(c.instructionsVersion) && c.instructionsVersion > 0)) {
      throw refused(`${at}.instructionsVersion`, 'must be a positive whole number or null');
    }
    if (!Array.isArray(c.examples)) throw refused(`${at}.examples`, 'must be a list');
    if (c.examples.length > LIMITS.examplesPerCategory) throw refused(`${at}.examples`, `at most ${LIMITS.examplesPerCategory} per category (it has ${c.examples.length})`);
    c.examples.forEach((e, j) => {
      const ex = `${at}.examples[${j}]`;
      exactKeys(e, EXAMPLE_KEYS, ex);
      text(e.buyer, `${ex}.buyer`, LIMITS.buyer);
      text(e.reply, `${ex}.reply`, LIMITS.reply);
      if (!EXAMPLE_KINDS.includes(e.kind)) throw refused(`${ex}.kind`, `must be one of ${EXAMPLE_KINDS.join(', ')}`);
      text(e.note, `${ex}.note`, LIMITS.note, { allowEmpty: true });
    });
    if (!Array.isArray(c.referenceDocuments) || c.referenceDocuments.length > LIMITS.referenceDocuments) {
      throw refused(`${at}.referenceDocuments`, `must be a list of at most ${LIMITS.referenceDocuments} titles`);
    }
    c.referenceDocuments.forEach((d, k) => text(d, `${at}.referenceDocuments[${k}]`, LIMITS.documentTitle));
  });
  return { data, sha256 };
}

/** The training block of the instructions: one section per category that has permanent instructions, in export order. */
function trainingBlock(categories) {
  const sections = categories
    .filter((c) => c.instructions.trim() !== '')
    .map((c) => [`## ${c.name}`, ...(c.goal.trim() ? [`Goal: ${c.goal.trim()}`] : []), c.instructions.trim()].join('\n'));
  return sections.length ? [BLOCK_START, '', sections.join('\n\n'), '', BLOCK_END].join('\n') : '';
}

/** The base instructions with their training block replaced (or the block added after a blank line). */
function mergeInstructions(base, block) {
  const start = base.indexOf(BLOCK_START);
  const end = start >= 0 ? base.indexOf(BLOCK_END, start) : -1;
  const before = start >= 0 && end >= 0 ? base.slice(0, start) : base;
  const after = start >= 0 && end >= 0 ? base.slice(end + BLOCK_END.length) : '';
  return [before.trimEnd(), block, after.trim()].filter((s) => s !== '').join('\n\n');
}

/** One example set per category with examples. Example notes stay in the training workspace (no production field). */
function trainingSets(categories) {
  return categories
    .filter((c) => c.examples.length > 0)
    .map((c) => ({
      name: `${SET_PREFIX}${c.id}`,
      examples: c.examples.map((e, i) => ({
        id: `ex-${i + 1}`,
        intent: INTENT_OF[c.id] ?? 'general',
        conversation: [{ from: 'buyer', text: e.buyer }],
        reply: e.reply,
      })),
    }));
}

function counts(data) {
  const cats = data.categories;
  return {
    categories: cats.length,
    categories_with_instructions: cats.filter((c) => c.instructions.trim() !== '').length,
    examples: cats.reduce((n, c) => n + c.examples.length, 0),
    example_sets: cats.filter((c) => c.examples.length > 0).length,
    custom_categories_as_general: cats.filter((c) => c.examples.length > 0 && !Object.hasOwn(INTENT_OF, c.id)).map((c) => c.id),
    reference_documents_not_imported: cats.reduce((n, c) => n + c.referenceDocuments.length, 0),
  };
}

/** The draft content: the ACTIVE version's settings and replays unchanged, its instructions and sets with the training parts replaced. */
function draftContent(base, data) {
  const instructions = mergeInstructions(base.instructions ?? '', trainingBlock(data.categories));
  if (instructions.length > LIMITS.instructions) {
    throw refused('categories[*].instructions', `together with the active instructions they make ${instructions.length} characters; the production limit is ${LIMITS.instructions}`);
  }
  const exampleSets = [...(base.exampleSets ?? []).filter((s) => !s.name.startsWith(SET_PREFIX)), ...trainingSets(data.categories)];
  if (exampleSets.length > LIMITS.exampleSets) {
    throw refused('categories[*].examples', `this would make ${exampleSets.length} example sets; the production limit is ${LIMITS.exampleSets}`);
  }
  return { instructions, settings: base.settings ?? {}, exampleSets, replays: base.replays ?? [] };
}

async function api(base, token, method, path, body) {
  const headers = { accept: 'application/json', authorization: `Bearer ${token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  } catch (err) {
    const why = err?.cause?.code ?? err?.name ?? 'failed';
    if (method === 'POST') {
      // The request may have reached the cloud: the outcome is UNKNOWN. Never resend blindly; a rerun first reads
      // the versions and finds this file's sha256 if the draft exists.
      throw new CliError(`the answer from the cloud was lost (${why}): the draft may or may not exist. Run the same command again: it checks for this file first and never makes a second draft.`);
    }
    throw new CliError(`cannot reach the cloud at ${base}: ${why}`);
  }
  const raw = await res.text();
  let json = null;
  try {
    json = raw ? JSON.parse(raw) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) throw new CliError(`${method} ${path} failed: ${res.status} ${json?.error ?? ''}${json?.message ? ` (${json.message})` : ''}`.trim());
  return json;
}

function lines(diff) {
  const out = [];
  out.push('  Instructions:');
  if (diff.instructions.length === 0) out.push('    unchanged');
  for (const c of diff.instructions) out.push(`    ${c.op} ${c.line}`);
  out.push(`  Settings: ${diff.settings.length ? diff.settings.map((s) => s.key).join(', ') : 'unchanged'}`);
  for (const [label, l] of [['Example sets', diff.exampleSets], ['Replays', diff.replays]]) {
    const fmt = (xs) => (xs.length ? xs.join(', ') : 'none');
    out.push(`  ${label}: added: ${fmt(l.added)}; removed: ${fmt(l.removed)}; changed: ${fmt(l.changed)}`);
  }
  return out;
}

function summary(file, sha256, data, c) {
  return [
    `Training export ${file}`,
    `  sha256:      ${sha256}`,
    `  exported at: ${data.exportedAt}`,
    `  status:      ${data.status}`,
    `  ${c.categories} categories (${c.categories_with_instructions} with instructions), ${c.examples} examples in ${c.example_sets} example sets`,
    ...(c.custom_categories_as_general.length ? [`  Custom categories, their examples tagged "general": ${c.custom_categories_as_general.join(', ')}`] : []),
    `  Reference document titles are not imported (${c.reference_documents_not_imported}); documents stay in the training workspace. Example notes are not imported.`,
  ];
}

async function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        file: { type: 'string' },
        global: { type: 'boolean' },
        dealership: { type: 'string' },
        cloud: { type: 'string' },
        check: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    throw new CliError(`${err.message}\n\n${USAGE}`, 2);
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const file = values.file?.trim();
  if (!file) throw new CliError(`missing --file\n\n${USAGE}`, 2);
  if (!values.check) {
    if (values.global && values.dealership !== undefined) throw new CliError('give --global or --dealership, not both', 2);
    if (!values.global && !values.dealership?.trim()) throw new CliError(`give --global or --dealership <dealership_id>\n\n${USAGE}`, 2);
  }

  const { data, sha256 } = readExport(file);
  const c = counts(data);
  if (values.check) {
    process.stdout.write(values.json ? `${JSON.stringify({ ok: true, file_sha256: sha256, exported_at: data.exportedAt, counts: c }, null, 2)}\n` : `${summary(file, sha256, data, c).join('\n')}\nThe file passes the checks. Nothing was sent to the cloud.\n`);
    return 0;
  }

  const token = process.env.META_LISTER_ADMIN_TOKEN;
  if (!token) throw new CliError('set META_LISTER_ADMIN_TOKEN first (it comes from "meta-lister-admin login")', 2);
  const cloud = (values.cloud ?? process.env.META_LISTER_CLOUD_URL ?? '').replace(/\/+$/, '');
  if (!cloud) throw new CliError('give the cloud address with --cloud or META_LISTER_CLOUD_URL', 2);
  const dealershipId = values.global ? null : values.dealership.trim();
  const query = dealershipId ? `?dealership_id=${encodeURIComponent(dealershipId)}` : '';
  const call = (method, path, body) => api(cloud, token, method, path, body);

  // 1. The same file (same bytes) already imported into this scope? Then nothing is created.
  const { versions } = await call('GET', `${CONFIG_PATH}/versions${query}`);
  const marker = `sha256=${sha256}`;
  const earlier = versions.find((v) => typeof v.source_ref === 'string' && v.source_ref.split(' ').includes(marker));
  if (earlier) {
    throw new CliError(`already imported: this file (sha256 ${sha256}) is version ${earlier.version_number} (${earlier.version_id}, ${earlier.state}). Nothing was created.`, 3);
  }

  // 2. The base: the ACTIVE version of the scope. A global import needs one (its settings); an override may start empty.
  const activeRef = versions.find((v) => v.state === 'ACTIVE');
  if (!activeRef && !dealershipId) {
    throw new CliError('no global version is active yet: an engineer creates and activates the first one (assistant-config create-draft), then this import can build on it. Nothing was created.');
  }
  const active = activeRef ? await call('GET', `${CONFIG_PATH}/versions/${encodeURIComponent(activeRef.version_id)}`) : null;
  const content = draftContent(active?.content ?? {}, data);

  // 3. The DRAFT. Never activated here.
  const sourceRef = `training-export ${marker} exported=${data.exportedAt}`;
  const draft = await call('POST', `${CONFIG_PATH}/versions`, {
    dealership_id: dealershipId,
    source: 'TRAINING_IMPORT',
    source_ref: sourceRef,
    ...(active ? { based_on_version_id: active.version_id } : {}),
    content,
  });

  // 4. The review diff against the ACTIVE version (the cloud's own diff), or everything as new.
  const diff = active
    ? await call('GET', `${CONFIG_PATH}/versions/${encodeURIComponent(active.version_id)}/diff?to=${encodeURIComponent(draft.version_id)}`)
    : {
        from: null,
        to: draft.version_id,
        same: false,
        instructions: content.instructions.split('\n').map((line) => ({ op: '+', line })),
        settings: [],
        exampleSets: { added: content.exampleSets.map((s) => s.name), removed: [], changed: [] },
        replays: { added: [], removed: [], changed: [] },
      };

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          version_id: draft.version_id,
          version_number: draft.version_number,
          scope: draft.scope,
          dealership_id: draft.dealership_id,
          state: draft.state,
          source: draft.source,
          source_ref: draft.source_ref,
          based_on_version_id: draft.based_on_version_id,
          content_sha256: draft.content_sha256,
          file_sha256: sha256,
          exported_at: data.exportedAt,
          counts: c,
          diff,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  const scopeName = dealershipId ? `dealership ${dealershipId} override` : 'global';
  const out = [
    ...summary(file, sha256, data, c),
    '',
    `Draft created: ${draft.version_id} (${scopeName} version ${draft.version_number}), state ${draft.state}, source ${draft.source}`,
    `  source_ref: ${draft.source_ref}`,
    '',
    active ? `Review diff against the ACTIVE version ${active.version_id} (version ${active.version_number}):` : `No active ${scopeName} yet: everything below is new.`,
    ...lines(diff),
    '',
    'This draft is NOT active. Trainer D reviews this diff; only with his approval an engineer activates it:',
    `  node ops/tools/meta-lister-admin.mjs assistant-config activate --id ${draft.version_id} --note "<review note>" --approver Trainer D`,
  ];
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`${err instanceof CliError ? err.message : `unexpected error: ${err?.stack ?? err}`}\n`);
    process.exitCode = err instanceof CliError ? err.exitCode : 1;
  },
);
