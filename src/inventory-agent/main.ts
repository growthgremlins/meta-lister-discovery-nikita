import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../shared/log.js';
import { InventoryAgent } from './agent.js';
import { AgentCloudClient } from './cloud.js';
import { ConfigError, loadConfig, type AgentConfig } from './config.js';
import { PageFetcher } from './fetcher.js';
import { loadOrCreateAgentKey, PUBLIC_KEY_FILE, type AgentKey } from './identity.js';
import { readMachineAvailableMib, readTreeResidentMib } from './memory.js';
import { readReleaseVersion } from './version.js';
import { startPrivateXvfb } from './xvfb.js';

// The box's inventory agent (meta-lister-inventory.service): a page fetcher for the cloud and nothing more
// (docs/ops/INVENTORY_BOX_COLLECTION.md, contract src/shared/inventory-protocol.ts).
//   node dist/inventory-agent/main.js
// Env: META_LISTER_INVENTORY_CLOUD_URL, META_LISTER_INVENTORY_DEVICE_ID (both required),
//   META_LISTER_INVENTORY_CA_FILE (the pilot cloud's private CA, trusted beside the public roots),
//   META_LISTER_INVENTORY_STATE_DIR (default /var/lib/meta-lister-inventory),
//   META_LISTER_INVENTORY_MIN_AVAILABLE_MIB (default 1500), META_LISTER_INVENTORY_DISPLAY (else a private Xvfb),
//   META_LISTER_INVENTORY_HEADLESS_FOR_TESTS=1 (tests only).
// Exit codes: 0 after a stop signal, 2 for a settings problem (the unit does not restart on 2), 1 for anything else.
const logger = createLogger({ svc: 'inventory-agent' });

let config: AgentConfig;
let extraCaPem: string | undefined;
let key: AgentKey;
try {
  config = loadConfig(process.env);
  if (config.caFile) {
    try {
      extraCaPem = readFileSync(config.caFile, 'utf8');
    } catch {
      throw new ConfigError(`META_LISTER_INVENTORY_CA_FILE cannot be read: ${config.caFile}`);
    }
    if (!extraCaPem.includes('-----BEGIN CERTIFICATE-----')) throw new ConfigError(`META_LISTER_INVENTORY_CA_FILE holds no PEM certificate: ${config.caFile}`);
  }
  try {
    key = loadOrCreateAgentKey(config.stateDir);
  } catch (err) {
    throw new ConfigError(`the agent key in ${config.stateDir} cannot be used: ${err instanceof Error ? err.message : String(err)}`);
  }
} catch (err) {
  console.error(`Refusing to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

// dist/inventory-agent/main.js (or src/inventory-agent/main.ts) sits two folders below the release root.
const version = readReleaseVersion(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
if (key.created) logger.log('info', 'inventory agent key created', { public_key_file: path.join(config.stateDir, PUBLIC_KEY_FILE) });
if (config.headlessForTests) logger.log('warn', 'META_LISTER_INVENTORY_HEADLESS_FOR_TESTS=1: the browser runs headless, for tests only', {});

const stateDir = config.stateDir;
const fetcher = new PageFetcher({
  headless: config.headlessForTests,
  ...(config.display ? { display: config.display } : {}),
  startDisplay: () => startPrivateXvfb({ authDir: path.join(stateDir, 'x11') }),
  minAvailableMib: config.minAvailableMib,
  logger: logger.child({ part: 'fetcher' }),
});
const agent = new InventoryAgent({
  cloud: new AgentCloudClient({ cloudUrl: config.cloudUrl, deviceId: config.deviceId, sign: key.sign, ...(extraCaPem ? { extraCaPem } : {}) }),
  fetcher,
  version,
  logger: logger.child({ device_id: config.deviceId }),
  readMemoryMib: readTreeResidentMib,
  readMachineAvailableMib,
});

let stopping = false;
const stop = async (code: number) => {
  if (stopping) return;
  stopping = true;
  // Whatever hangs, the process is gone within a few seconds (the unit's stop timeout never has to kill it).
  setTimeout(() => process.exit(code), 8000).unref();
  try {
    await agent.stop();
    await fetcher.close();
  } catch {
    // leaving anyway
  }
  process.exit(code);
};

// One line, then a non-zero exit so systemd starts a fresh process.
const fatal = (err: unknown) => {
  logger.log('error', 'inventory agent failed', { error: (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 300) });
  void stop(1);
};
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
// The agent alone shuts its browser down (Playwright's own signal handlers are off), so every stop signal comes here.
process.on('SIGINT', () => {
  logger.log('info', 'inventory agent stopping');
  void stop(0);
});
process.on('SIGTERM', () => {
  logger.log('info', 'inventory agent stopping');
  void stop(0);
});
process.on('SIGHUP', () => {
  logger.log('info', 'inventory agent stopping');
  void stop(0);
});
process.on('message', (msg) => {
  if ((msg as { cmd?: string } | undefined)?.cmd === 'stop') void stop(0);
});

agent.start();
logger.log('info', 'inventory agent running', { device_id: config.deviceId, cloud: config.cloudUrl, state_dir: config.stateDir, version, instance_id: agent.instanceId, min_available_mib: config.minAvailableMib });
