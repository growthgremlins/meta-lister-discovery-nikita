import path from 'node:path';

/*
 * Settings of the box's inventory agent, all from the environment (the systemd unit passes an EnvironmentFile).
 * A missing or malformed setting is a ConfigError: the entry point prints it and exits 2, which the unit treats as
 * "do not restart in a loop", the same convention as the worker's "Refusing to start".
 */

export class ConfigError extends Error {}

export interface AgentConfig {
  cloudUrl: string;
  deviceId: string;
  /** PEM file of the pilot cloud's private CA, trusted in addition to the public roots. */
  caFile?: string;
  stateDir: string;
  /** The browser is not started while the machine's MemAvailable is below this. */
  minAvailableMib: number;
  /** An X display the unit provides. Without it the agent starts its own private Xvfb. */
  display?: string;
  /** Tests only (Windows and CI have no display): run the browser headless. */
  headlessForTests: boolean;
}

export const DEFAULT_STATE_DIR = '/var/lib/meta-lister-inventory';
export const DEFAULT_MIN_AVAILABLE_MIB = 1500;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = (env[name] ?? '').trim();
  if (!value) throw new ConfigError(`${name} is not set`);
  return value;
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = (env[name] ?? '').trim();
  return value || undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv): AgentConfig {
  const cloudUrl = required(env, 'META_LISTER_INVENTORY_CLOUD_URL');
  let parsed: URL;
  try {
    parsed = new URL(cloudUrl);
  } catch {
    throw new ConfigError('META_LISTER_INVENTORY_CLOUD_URL is not a URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new ConfigError('META_LISTER_INVENTORY_CLOUD_URL must start with https:// or http://');
  if (parsed.username || parsed.password) throw new ConfigError('META_LISTER_INVENTORY_CLOUD_URL must not carry a user name or password');

  const deviceId = required(env, 'META_LISTER_INVENTORY_DEVICE_ID');
  if (deviceId.length > 100) throw new ConfigError('META_LISTER_INVENTORY_DEVICE_ID is longer than 100 characters');

  const floorText = optional(env, 'META_LISTER_INVENTORY_MIN_AVAILABLE_MIB');
  const minAvailableMib = floorText === undefined ? DEFAULT_MIN_AVAILABLE_MIB : Number(floorText);
  if (!Number.isFinite(minAvailableMib) || minAvailableMib < 0) throw new ConfigError('META_LISTER_INVENTORY_MIN_AVAILABLE_MIB must be a number of MiB, 0 or more');

  const display = optional(env, 'META_LISTER_INVENTORY_DISPLAY');
  if (display !== undefined && !/^:\d{1,5}(\.\d{1,3})?$/.test(display)) throw new ConfigError('META_LISTER_INVENTORY_DISPLAY must look like :99');

  const caFile = optional(env, 'META_LISTER_INVENTORY_CA_FILE');
  return {
    cloudUrl,
    deviceId,
    ...(caFile ? { caFile } : {}),
    stateDir: path.resolve(optional(env, 'META_LISTER_INVENTORY_STATE_DIR') ?? DEFAULT_STATE_DIR),
    minAvailableMib,
    ...(display ? { display } : {}),
    headlessForTests: env['META_LISTER_INVENTORY_HEADLESS_FOR_TESTS'] === '1',
  };
}
