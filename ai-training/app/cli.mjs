// @ts-check
// `training` — the command the Dreidas AI Training Coach (Claude Code) uses to read and change
// the shared training state. It is the Coach's only write path: the workspace settings deny file
// edits, so every change goes through the same checks and history as the dashboard.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_ID, loadConfig, saveConfig, dbPath, trainingHome, homeId } from './lib/home.mjs';
import { TrainingStore, TrainingError } from './lib/store.mjs';
import { createProvider, storeApiKey, findClaudeCli, ProviderError, DEFAULT_MODEL, DEFAULT_OPENAI_MODEL } from './lib/provider.mjs';
import { guidanceFor } from './lib/service.mjs';
import { extractDocument } from './lib/documents.mjs';
import { TEST_VEHICLES } from './lib/vehicles.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ACTOR = 'coach';

const HELP = `Dreidas AI Training — commands for the Training Coach

Reading
  status                                 what is set up, categories, latest changes
  categories                             list categories
  show <category>                        instructions (permanent and draft), goal, counts, documents
  feedback <category> [--limit N] [--all]  saved thumbs, reasons and Trainer D's rewrites (--all includes removed ones)
  history <category>                     every version of the category's instructions
  changes [--limit N]                    latest saved changes from the dashboard and the Coach
  documents [<category>]                 reference documents
  document <id>                          the text of one reference document
  prompt <category> "<buyer message>" [--active]   the exact guidance a test would send the model

Changing (only after Trainer D asks or agrees; see CLAUDE.md)
  create-category --name "<name>" [--goal "<what it should accomplish>"]
  update-category <category> [--name "<new name>"] [--goal "<goal>"]
  set-draft <category> --note "<why>"    load draft instructions to test (text on standard input)
  keep-draft <category>                  make the draft the permanent instructions
  discard-draft <category>               drop the draft
  set-instructions <category> --note "<why>"   replace the permanent instructions (text on standard input)
  add-example <category> --buyer "<message>" [--note "<why>"]   an approved reply (reply text on standard input)
  retire-feedback <id> / restore-feedback <id>   stop or resume using one saved feedback item
  add-document (<category> | --all) --file <path> [--title "<title>"]   .txt .md .docx .pdf
  add-document (<category> | --all) --title "<title>"   document text on standard input
  remove-document <id> / restore-document <id> / use-document <id> on|off

Testing
  try <category> "<buyer message>" [--active] [--vehicle <id>]   one model reply, not saved
  dashboard [--stop]                     open the AI Training Dashboard (starts it if needed)
  export [--out <file>]                  permanent instructions and approved examples as JSON (no drafts)

Engineer only
  patterns                                  what keeps coming up in Trainer D's rewrites
  provider status | provider set anthropic|openai [--model <id>] (API key on standard input)
  provider set claude-cli [--bin <path>] [--model <id>] | provider set none
`;

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string|true>} */
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[name] = next; i++; } else flags[name] = true;
    } else positional.push(a);
  }
  return { positional, flags };
}

/** @param {Record<string, string|true>} flags @param {string} name */
function flag(flags, name) {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

/** @param {string} iso */
function when(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

/** @param {string} text @param {string} [prefix] */
function indent(text, prefix = '    ') {
  return text.split('\n').map((l) => prefix + l).join('\n');
}

/** @param {string[]} argv */
export async function main(argv) {
  if (argv[0] && argv[0].startsWith('-') && argv[0] !== '--help') {
    throw new TrainingError('Put the command first, for example: training show "Price Objections". Run "training help" for the list.');
  }
  const { positional, flags } = parseArgs(argv);
  const [cmd, ...rest] = positional;
  if (!cmd || cmd === 'help' || flags.help) return void console.log(HELP);
  const home = trainingHome();
  // Engineer-only: the model connection and the dashboard key are never handled from a Claude session.
  if (process.env.CLAUDECODE && (cmd === 'provider' || flags['print-url'])) {
    throw new TrainingError('That is an engineer command. Run it in Terminal, not from the Training Coach.');
  }

  if (cmd === 'provider') return providerCommand(home, rest, flags);
  if (cmd === 'dashboard') return dashboardCommand(home, flags);

  const store = new TrainingStore(dbPath(home));
  try {
    const cat = () => store.resolveCategory(rest[0] ?? '');
    switch (cmd) {
      case 'status': {
        const config = loadConfig(home);
        const provider = await createProvider(config.provider, home);
        console.log(`Training data: ${home}`);
        console.log(`AI model for tests: ${provider.available ? `ready (${provider.name}, ${provider.model})` : `NOT AVAILABLE — ${provider.reason}`}`);
        console.log(`Dashboard: http://127.0.0.1:${config.port} (${(await dashboardRunning(config.port, home)) ? 'running' : 'not running; use "training dashboard"'})`);
        console.log('\nCategories:');
        for (const c of store.listCategories()) console.log(`  - ${c.name} [${c.id}]${c.hasDraft ? ' (draft being tested)' : ''} — ${c.feedbackCount} feedback item(s)`);
        console.log('\nLatest changes:');
        for (const ch of store.listChanges({ limit: 8 })) console.log(`  ${when(ch.at)} · ${ch.actor} · ${ch.summary}`);
        return;
      }
      case 'categories':
        for (const c of store.listCategories()) console.log(`${c.name} [${c.id}]${c.hasDraft ? ' (draft)' : ''}${c.goal ? ` — ${c.goal}` : ''}`);
        return;
      case 'show': {
        const c = store.getCategory(cat());
        console.log(`${c.name} [${c.id}]`);
        console.log(`Goal: ${c.goal || '(none)'}`);
        console.log(`\nPermanent instructions (version ${c.active?.id}, ${c.active?.source}, ${c.active ? when(c.active.createdAt) : ''}${c.active?.note ? `, note: ${c.active.note}` : ''}):`);
        console.log(indent(c.active?.text || '(empty)'));
        if (c.draft) {
          console.log(`\nDRAFT being tested in the dashboard (version ${c.draft.id}, ${c.draft.source}, ${when(c.draft.createdAt)}${c.draft.note ? `, note: ${c.draft.note}` : ''}):`);
          console.log(indent(c.draft.text));
        } else console.log('\nNo draft.');
        console.log(`\nFeedback in use: ${c.counts.corrected} rewrite(s), ${c.counts.approved} approved, ${c.counts.disliked} disliked (${c.counts.dislikedWithoutReason} without a reason, which tests do not use).`);
        console.log(`Reference documents: ${c.documents.length ? c.documents.map((d) => `#${d.id} "${d.title}"${d.categoryId ? '' : ' (all categories)'}${d.useInTests ? '' : ' (not used in tests)'}`).join(', ') : 'none'}`);
        return;
      }
      case 'feedback': {
        const id = cat();
        const items = store.listFeedback(id, { includeRetired: Boolean(flags.all), limit: Number(flag(flags, 'limit') ?? 50) });
        if (!items.length) return void console.log('No saved feedback for this category yet.');
        for (const f of items) {
          const label = f.correctedText ? 'REWRITE' : f.rating === 'up' ? 'APPROVED' : f.rating === 'down' ? 'DISLIKED' : 'NO RATING';
          console.log(`#${f.id} ${label}${f.retiredAt ? ' (removed from use)' : ''} · ${when(f.updatedAt)} · from ${f.source}`);
          if (f.context.length) console.log(indent(f.context.map((l) => `${l.role === 'buyer' ? 'Buyer' : 'Salesperson'}: ${l.text}`).join('\n'), '    (earlier) '));
          console.log(`    Buyer: ${f.buyerText}`);
          console.log(`    ${f.source === 'coach' && !f.replyId ? 'Approved reply' : 'AI reply'}: ${f.originalText}`);
          if (f.correctedText) console.log(`    Trainer D's rewrite: ${f.correctedText}`);
          if (f.reason) console.log(`    Why: ${f.reason}`);
          console.log('');
        }
        return;
      }
      case 'history':
        for (const v of store.instructionHistory(cat())) {
          console.log(`Version ${v.id} · ${v.state} · ${v.source} · ${when(v.createdAt)}${v.note ? ` · ${v.note}` : ''}`);
          console.log(indent(v.text || '(empty)'));
          console.log('');
        }
        return;
      case 'patterns': {
        const status = store.patternsStatus();
        const found = store.listPatterns();
        if (!found.length) {
          console.log(status.corrections < 2
            ? `Nothing to notice yet: ${status.corrections} rewrite(s) saved. Trainer D needs to rewrite a few replies first.`
            : status.worthLooking
              ? `No suggestions standing. ${status.corrections} rewrites saved, ${status.corrections - status.lookedAtCorrections} of them new since the dashboard last looked — ask Trainer D to press "Look for patterns" there.`
              : `No suggestions standing (${status.corrections} rewrites saved, nothing new since the dashboard last looked).`);
          return;
        }
        console.log(`${found.length} suggestion(s) from Trainer D's rewrites:\n`);
        for (const pat of found) {
          console.log(`#${pat.id} ${pat.summary}`);
          console.log(`   For: ${pat.categoryId ? store.getCategory(pat.categoryId).name : 'every conversation'} · from ${pat.evidence.length} rewrite(s)`);
          console.log(indent(`Suggested rule: ${pat.suggestedRule}`));
          console.log('');
        }
        return;
      }
      case 'changes':
        for (const ch of store.listChanges({ limit: Number(flag(flags, 'limit') ?? 20) })) console.log(`${when(ch.at)} · ${ch.actor} · ${ch.summary}`);
        return;
      case 'documents': {
        const docs = rest[0] ? store.listDocuments(cat()) : store.listDocuments();
        if (!docs.length) return void console.log('No reference documents.');
        for (const d of docs) console.log(`#${d.id} "${d.title}" (${d.kind}, ${d.chars} characters) — ${d.categoryId ?? 'all categories'}${d.useInTests ? '' : ' — not used in tests'}`);
        return;
      }
      case 'document': {
        const d = store.getDocument(Number(rest[0]));
        console.log(`#${d.id} "${d.title}" (${d.kind}) — reference material, not instructions\n`);
        console.log(d.text);
        return;
      }
      case 'prompt': {
        const id = cat();
        const buyer = rest[1];
        if (!buyer) throw new TrainingError('Give the buyer message in quotes.');
        const g = guidanceFor(store, id, flag(flags, 'vehicle') ?? TEST_VEHICLES[0].id, [{ role: 'buyer', text: buyer }], !flags.active);
        console.log(g.system);
        console.log(`\n--- buyer message ---\n${buyer}`);
        return;
      }
      case 'create-category': {
        const id = store.createCategory({ name: flag(flags, 'name'), goal: flag(flags, 'goal') }, ACTOR);
        console.log(`Created "${store.getCategory(id).name}" [${id}]. It is now in the dashboard's category list.`);
        return;
      }
      case 'update-category': {
        const id = cat();
        store.updateCategory(id, { name: flag(flags, 'name'), goal: flag(flags, 'goal') }, ACTOR);
        console.log(`Updated "${store.getCategory(id).name}".`);
        return;
      }
      case 'set-draft': {
        const id = cat();
        const text = await readStdin();
        const v = store.setDraftInstructions(id, { text, note: flag(flags, 'note') }, ACTOR);
        console.log(`Loaded draft instructions (version ${v}) for "${store.getCategory(id).name}". The dashboard now tests the draft; press Test Again there to try it. The permanent instructions are unchanged.`);
        return;
      }
      case 'keep-draft': {
        const id = cat();
        store.promoteDraft(id, ACTOR);
        console.log(`The draft is now the permanent instructions for "${store.getCategory(id).name}".`);
        return;
      }
      case 'discard-draft': {
        const id = cat();
        store.discardDraft(id, ACTOR);
        console.log(`Discarded the draft for "${store.getCategory(id).name}". Tests use the permanent instructions again.`);
        return;
      }
      case 'set-instructions': {
        const id = cat();
        const text = await readStdin();
        if (!text.trim()) throw new TrainingError('No instructions were given on standard input.');
        const v = store.setActiveInstructions(id, { text, note: flag(flags, 'note') }, ACTOR);
        console.log(`Saved new permanent instructions (version ${v}) for "${store.getCategory(id).name}". Earlier versions stay in the history.`);
        return;
      }
      case 'add-example': {
        const id = cat();
        const reply = await readStdin();
        const fid = store.addExample(id, { buyer: flag(flags, 'buyer'), reply, note: flag(flags, 'note') }, ACTOR);
        console.log(`Saved approved example #${fid} in "${store.getCategory(id).name}".`);
        return;
      }
      case 'retire-feedback':
      case 'restore-feedback':
        store.setFeedbackRetired(Number(rest[0]), cmd === 'retire-feedback', ACTOR);
        console.log(cmd === 'retire-feedback' ? `Feedback #${rest[0]} is kept in the history but no longer used in tests.` : `Feedback #${rest[0]} is used in tests again.`);
        return;
      case 'add-document': {
        const categoryId = flags.all ? null : cat();
        const file = flag(flags, 'file');
        let doc;
        let fileName;
        if (file) {
          const stat = fs.statSync(file, { throwIfNoEntry: false });
          if (!stat || !stat.isFile()) throw new TrainingError(`There is no file at ${file}.`);
          fileName = path.basename(file);
          doc = extractDocument(fileName, fs.readFileSync(file));
        } else {
          const text = await readStdin();
          const title = flag(flags, 'title') ?? 'Pasted reference';
          fileName = `${title}.txt`;
          doc = extractDocument(fileName, Buffer.from(text, 'utf8'));
        }
        const id = store.addDocument({ categoryId, title: flag(flags, 'title') ?? doc.title, fileName, kind: file ? doc.kind : 'pasted', text: doc.text }, ACTOR);
        console.log(`Saved reference document #${id} (${doc.text.length} characters) for ${categoryId ? `"${store.getCategory(categoryId).name}"` : 'all categories'}. Tests see it as background material, not as instructions.`);
        return;
      }
      case 'remove-document':
        store.removeDocument(Number(rest[0]), ACTOR);
        console.log(`Removed reference document #${rest[0]}. It can be restored with restore-document ${rest[0]}.`);
        return;
      case 'restore-document':
        store.restoreDocument(Number(rest[0]), ACTOR);
        console.log(`Restored reference document #${rest[0]}.`);
        return;
      case 'use-document':
        store.setDocumentUse(Number(rest[0]), rest[1] !== 'off', ACTOR);
        console.log(`Reference document #${rest[0]} is ${rest[1] === 'off' ? 'no longer' : 'now'} used in tests.`);
        return;
      case 'try': {
        const id = cat();
        const buyer = rest[1];
        if (!buyer) throw new TrainingError('Give the buyer message in quotes.');
        const provider = await createProvider(loadConfig(home).provider, home);
        if (!provider.available) throw new ProviderError(provider.reason ?? 'The AI model is not available.', 'unavailable');
        const g = guidanceFor(store, id, flag(flags, 'vehicle') ?? TEST_VEHICLES[0].id, [{ role: 'buyer', text: buyer }], !flags.active);
        const result = await provider.generate({ system: g.system, messages: g.messages });
        console.log(`[${store.getCategory(id).name} · ${g.summary.usedDraft ? 'DRAFT' : 'permanent'} instructions · ${g.summary.corrections.length} rewrite(s), ${g.summary.approved.length} approved, ${g.summary.disliked.length} disliked, ${g.summary.documents.length} document(s) · ${result.model} · not saved]`);
        console.log(result.text);
        return;
      }
      case 'export': {
        const data = {
          format: 'dreidas-ai-training-export',
          version: 1,
          exportedAt: new Date().toISOString(),
          status: 'TRAINING ONLY — reviewed experiments, not approved production policy',
          categories: store.listCategories().map((c) => {
            const full = store.getCategory(c.id);
            return {
              id: c.id,
              name: c.name,
              goal: c.goal,
              instructions: full.active?.text ?? '',
              instructionsVersion: full.active?.id ?? null,
              examples: store.listFeedback(c.id).filter((f) => f.correctedText || f.rating === 'up').map((f) => ({ buyer: f.buyerText, reply: f.correctedText ?? f.originalText, kind: f.correctedText ? 'rewrite' : 'approved', note: f.reason })),
              referenceDocuments: full.documents.map((d) => d.title),
            };
          }),
        };
        const out = flag(flags, 'out');
        if (out) {
          if (!/\.json$/i.test(out)) throw new TrainingError('The export file name must end in .json.');
          try {
            fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
          } catch (err) {
            if (/** @type {any} */ (err).code === 'EEXIST') throw new TrainingError(`${out} already exists; choose a new file name (exports never overwrite a file).`);
            throw err;
          }
          console.log(`Wrote ${out}. Review it before sharing or committing; it contains Trainer D's examples.`);
        } else console.log(JSON.stringify(data, null, 2));
        return;
      }
      default:
        throw new TrainingError(`Unknown command "${cmd}". Run "training help".`);
    }
  } finally {
    store.close();
  }
}

/** The pid of the dashboard on this port that serves this training home, or null. @param {number} port @param {string} home */
async function ownDashboard(port, home) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    const j = /** @type {any} */ (await r.json());
    return j && j.app === APP_ID && j.homeId === homeId(home) ? Number(j.pid) : null;
  } catch {
    return null;
  }
}

/** @param {number} port @param {string} home */
async function dashboardRunning(port, home) {
  return (await ownDashboard(port, home)) !== null;
}

/** @param {string} home @param {Record<string, string|true>} flags */
async function dashboardCommand(home, flags) {
  const config = loadConfig(home);
  if (flags.stop) {
    const pid = await ownDashboard(config.port, home);
    if (pid) {
      process.kill(pid);
      console.log('Stopped the dashboard.');
    } else console.log('The dashboard was not running.');
    return;
  }
  if (!(await dashboardRunning(config.port, home))) {
    if (await portTaken(config.port)) {
      config.port = await freePort();
      saveConfig(config, home);
    }
    const log = fs.openSync(path.join(home, 'logs', 'dashboard.log'), 'a');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(HERE, 'server.mjs'), '--port', String(config.port)], {
      detached: true,
      stdio: ['ignore', log, log],
      windowsHide: true,
      env: { ...process.env, DREIDAS_TRAINING_HOME: home },
    });
    child.unref();
    const deadline = Date.now() + 15_000;
    while (!(await dashboardRunning(config.port, home))) {
      if (Date.now() > deadline) throw new TrainingError(`The dashboard did not start. See ${path.join(home, 'logs', 'dashboard.log')}.`, 500, 'dashboard_failed');
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const url = `http://127.0.0.1:${config.port}/?key=${config.dashboardKey}`;
  if (flags['print-url']) return void console.log(url);
  if (!flags['no-open']) openBrowser(url);
  console.log(`The AI Training Dashboard is open in the browser (http://127.0.0.1:${config.port}). It keeps running in the background until the computer restarts.`);
}

/** @param {number} port */
async function portTaken(port) {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(true));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(false)));
  });
}

async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

/** @param {string} url */
function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, /** @type {string[]} */ (args), { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* the URL is printed anyway */ }
}

/** @param {string} home @param {string[]} rest @param {Record<string, string|true>} flags */
async function providerCommand(home, rest, flags) {
  const config = loadConfig(home);
  const [sub, kind] = rest;
  if (!sub || sub === 'status') {
    const p = await createProvider(config.provider, home);
    console.log(`Provider: ${config.provider.kind}${config.provider.model ? ` (model ${config.provider.model})` : ''}`);
    console.log(p.available ? `Ready: ${p.name}, model ${p.model}` : `Not available: ${p.reason}`);
    return;
  }
  if (sub !== 'set') throw new TrainingError('Use "provider status" or "provider set <anthropic|openai|claude-cli|none>".');
  const model = flag(flags, 'model');
  if (kind === 'none') config.provider = { kind: 'none' };
  else if (kind === 'anthropic' || kind === 'openai') {
    const key = (await readStdin()).trim();
    if (key) console.log(`Stored the API key in the ${await storeApiKey(home, key, kind)}.`);
    config.provider = { kind, model: model ?? (kind === 'openai' ? DEFAULT_OPENAI_MODEL : DEFAULT_MODEL) };
  } else if (kind === 'claude-cli') {
    const bin = flag(flags, 'bin') ?? findClaudeCli() ?? undefined;
    if (!bin) throw new TrainingError('Could not find the Claude Code command. Install it, or pass --bin <path>.');
    if (!/^claude(\.exe)?$/i.test(path.basename(bin)) || !fs.existsSync(bin)) throw new TrainingError(`--bin must point to the Claude Code command (claude), not ${bin}.`);
    config.provider = { kind: 'claude-cli', claudeBin: bin, model: model ?? DEFAULT_MODEL };
  } else throw new TrainingError('Choose a provider: anthropic, openai, claude-cli or none.');
  saveConfig(config, home);
  const p = await createProvider(config.provider, home);
  console.log(p.available ? `Tests now use ${p.name} (${p.model}).` : `Saved, but not available yet: ${p.reason}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`The training tools need Node.js 22.13 or newer (this is ${process.versions.node}). Run the setup again.`);
    process.exit(1);
  }
  main(process.argv.slice(2)).catch((err) => {
    if (err instanceof TrainingError || err instanceof ProviderError) console.error(`Error: ${err.message}`);
    else console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
