// @ts-check
// Where the shared training state lives on this computer, and the small local config file.
// The training home is outside the Git checkout on purpose: training data, uploads and the
// dashboard key can never be committed by accident, and every checkout or worktree of the
// repository on this computer sees the same data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const APP_ID = 'dreidas-ai-training';
export const DEFAULT_PORT = 4477;
/** The provider kinds this build understands; anything else is left alone in the file. */
export const PROVIDER_KINDS = ['none', 'anthropic', 'openai', 'claude-cli'];

/** @returns {string} absolute path of the training home folder */
export function trainingHome() {
  const override = process.env.DREIDAS_TRAINING_HOME;
  if (override && override.trim()) return path.resolve(override.trim());
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'DreidasAITraining');
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'DreidasAITraining');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(xdg, 'dreidas-ai-training');
}

/**
 * Creates the training home and its folders (private to this user where the OS supports it).
 * @param {string} [home]
 */
export function ensureHome(home = trainingHome()) {
  for (const dir of [home, path.join(home, 'logs'), path.join(home, 'tmp'), path.join(home, 'secrets')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return home;
}

/**
 * @typedef {object} LocalConfig
 * @property {string} dashboardKey   random key that lets this computer's browser open the dashboard
 * @property {number} port           local port of the dashboard
 * @property {ProviderConfig} provider
 */
/**
 * @typedef {object} ProviderConfig
 * @property {'none'|'anthropic'|'openai'|'claude-cli'} kind
 * @property {string} [model]
 * @property {string} [claudeBin]    path of the Claude Code CLI (claude-cli provider)
 */

/** @param {string} home */
function configPath(home) {
  return path.join(home, 'config.json');
}

/**
 * Reads config.json, creating it with a fresh dashboard key the first time.
 * @param {string} [home]
 * @returns {LocalConfig}
 */
export function loadConfig(home = trainingHome()) {
  ensureHome(home);
  const file = configPath(home);
  /** @type {any} */
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`The training settings file is damaged: ${file}. An engineer can delete it and run setup again; training data is kept separately.`);
    }
  }
  let changed = false;
  if (typeof raw.dashboardKey !== 'string' || raw.dashboardKey.length < 32) {
    raw.dashboardKey = crypto.randomBytes(24).toString('hex');
    changed = true;
  }
  if (!Number.isInteger(raw.port) || raw.port < 1024 || raw.port > 65535) {
    raw.port = DEFAULT_PORT;
    changed = true;
  }
  if (!raw.provider || typeof raw.provider !== 'object' || typeof raw.provider.kind !== 'string') {
    // Nothing usable there at all, so fill it in like the key and the port.
    raw.provider = { kind: 'none' };
    changed = true;
  }
  if (changed) saveConfig(raw, home);
  if (!PROVIDER_KINDS.includes(raw.provider.kind)) {
    // A kind this build does not know: an older process (a dashboard still running from before a
    // pull) reading a config a newer one wrote. It cannot use it, but it must not write the file
    // back either, or it silently undoes the newer setup. Seen for real on 2026-11-11.
    return { ...raw, provider: { kind: 'none' } };
  }
  return raw;
}

/**
 * @param {LocalConfig} config
 * @param {string} [home]
 */
export function saveConfig(config, home = trainingHome()) {
  ensureHome(home);
  const file = configPath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A short id for a training home, so a dashboard can say which data it serves without showing the path. @param {string} [home] */
export function homeId(home = trainingHome()) {
  return crypto.createHash('sha256').update(path.resolve(home).toLowerCase()).digest('hex').slice(0, 16);
}

/** @param {string} [home] */
export function dbPath(home = trainingHome()) {
  return path.join(home, 'training.db');
}
