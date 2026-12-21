// The GHL runtime of one cloud process (task ghl-1): the client, the shared limiter and the token key. It exists only
// when META_LISTER_GHL_ENABLED=1 and the key file is readable; without it the cloud behaves exactly as before (link
// configuration still works, every GHL call answers GHL_NOT_ENABLED).
//
//   META_LISTER_GHL_ENABLED=1         turn the integration on
//   META_LISTER_GHL_KEY_FILE          32 random bytes in base64: the AES-256-GCM key for stored tokens (never in the DB)
//   META_LISTER_GHL_SIMULATOR_URL     tests and local runs only: a loopback base URL (the fake GHL server)
//   META_LISTER_GHL_PILOT_LEADS       "enabled": admit leads of the listed, READY Facebook pilot accounts through the
//                                     platform wall (task ghl-14, pilot-leads.ts); absent or "disabled": testmarket only
import type { LookupFunction } from 'node:net';
import type { Db } from '../db/db.js';
import type { Logger } from '../../shared/log.js';
import { GhlClient, type GhlClientOptions } from './client.js';
import { loadGhlKeyFile, type GhlKey } from './crypto.js';
import { GHL_PILOT_LEADS_SETTING, parseGhlPilotLeadsSetting } from './pilot-leads.js';
import { RateLimiter } from './rate-limiter.js';

/** SIMULATED: the client talks to a loopback simulator. LIVE_GHL: the real GHL host. */
export type GhlTarget = 'SIMULATED' | 'LIVE_GHL';

export const ASSISTANT_REAL_WRITES_SETTING = 'META_LISTER_ASSISTANT_REAL_CUSTOMER_WRITES';

export interface GhlRuntime {
  client: GhlClient;
  limiter: RateLimiter;
  key: GhlKey;
  target: GhlTarget;
  logger?: Logger;
  /** META_LISTER_GHL_PILOT_LEADS=enabled at start (ghl-14). Absent or false: the platform wall admits testmarket leads only. */
  pilotLeads?: boolean;
  /**
   * META_LISTER_ASSISTANT_REAL_CUSTOMER_WRITES=enabled at start (owner decision D66, 2026-12-04): the conversation
   * assistant may write to GHL (contact, stage, booking) for a lead the platform wall admits. Absent or false: testmarket
   * leads only, as before (D31).
   */
  assistantRealWrites?: boolean;
}

export interface CreateGhlOptions {
  key: GhlKey;
  /** A loopback URL of a simulator; anything else is refused by the client. Absent: the real GHL host. */
  simulatorBaseUrl?: string;
  lookup?: LookupFunction;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: Logger;
  /** Admit listed, READY Facebook pilot leads through the platform wall (pilot-leads.ts). Default off. */
  pilotLeads?: boolean;
  /** See GhlRuntime.assistantRealWrites. Default off. */
  assistantRealWrites?: boolean;
  client?: Omit<GhlClientOptions, 'simulatorBaseUrl' | 'limiter' | 'lookup' | 'sleep' | 'now'>;
}

export function createGhl(db: Db, options: CreateGhlOptions): GhlRuntime {
  const limiter = new RateLimiter(db, options.now);
  const client = new GhlClient({
    ...options.client,
    ...(options.simulatorBaseUrl !== undefined ? { simulatorBaseUrl: options.simulatorBaseUrl } : {}),
    ...(options.lookup ? { lookup: options.lookup } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.now ? { now: options.now } : {}),
    limiter,
  });
  return {
    client,
    limiter,
    key: options.key,
    target: client.live ? 'LIVE_GHL' : 'SIMULATED',
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.pilotLeads !== undefined ? { pilotLeads: options.pilotLeads } : {}),
    ...(options.assistantRealWrites !== undefined ? { assistantRealWrites: options.assistantRealWrites } : {}),
  };
}

/**
 * The runtime from the process settings, or undefined. GHL stays off unless META_LISTER_GHL_ENABLED=1; a missing or
 * bad key file, or a simulator URL that is not loopback, is a warning and keeps GHL off. A bad
 * META_LISTER_GHL_PILOT_LEADS value is a warning (naming the setting, not the value) and keeps pilot leads off. It never throws.
 */
export function ghlFromEnv(env: NodeJS.ProcessEnv, db: Db, logger: Logger): GhlRuntime | undefined {
  if (env['META_LISTER_GHL_ENABLED'] !== '1') return undefined;
  let key: GhlKey;
  try {
    key = loadGhlKeyFile(env['META_LISTER_GHL_KEY_FILE']);
  } catch (err) {
    logger.log('warn', 'GHL stays disabled: no usable token key', { reason: (err as Error).message });
    return undefined;
  }
  const simulator = env['META_LISTER_GHL_SIMULATOR_URL']?.trim();
  const pilot = parseGhlPilotLeadsSetting(env[GHL_PILOT_LEADS_SETTING]);
  if ('problem' in pilot) logger.log('warn', 'GHL pilot leads stay off: the setting is not understood', { reason: pilot.problem });
  const pilotLeads = 'enabled' in pilot && pilot.enabled;
  // D66: on only for the exact word "enabled"; anything else is off.
  const assistantRealWrites = env[ASSISTANT_REAL_WRITES_SETTING]?.trim() === 'enabled';
  try {
    const runtime = createGhl(db, { key, logger, pilotLeads, assistantRealWrites, ...(simulator ? { simulatorBaseUrl: simulator } : {}) });
    logger.log('info', 'GHL integration enabled', { target: runtime.target, key_id: key.keyId, pilot_leads: pilotLeads ? 'on' : 'off', assistant_real_writes: assistantRealWrites ? 'on' : 'off' });
    return runtime;
  } catch (err) {
    logger.log('warn', 'GHL stays disabled: the simulator URL is refused', { reason: (err as Error).message });
    return undefined;
  }
}
