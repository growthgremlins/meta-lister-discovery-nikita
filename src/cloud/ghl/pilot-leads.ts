// The GHL platform wall and its one pilot opening (task ghl-14; owner decisions D38, D40; gates P3, P7).
//
// Before ghl-14 only a lead of a testmarket account ever reached GHL. One cloud setting, read once at start and off
// unless set, opens the wall for the Facebook pilot and nothing else:
//
//   META_LISTER_GHL_PILOT_LEADS=enabled   admit a lead whose account is a facebook_marketplace account on the pil-4a
//                                         pilot list (since D47: its Facebook posting switch is on in the
//                                         dashboard, facebook-posting.ts), READY, and of the lead's own tenant and
//                                         dealership
//   absent, empty or "disabled"           the wall as before: testmarket only
//   any other value                       a warning at start (naming the setting, never the value), and off
//
// Every other non-testmarket lead is refused exactly as before (PLATFORM_NOT_TESTMARKET, PLATFORM_REFUSED). What stays
// walled whatever the setting says: the sandbox-link wall (gateway.ts: a lead goes only to a sandbox link in TESTMARKET
// mode, a production link takes no lead), the link's write mode, D33 (the link's own calendar only), and every real
// calendar (gate P7). The assistant's own real-customer switch (D31, assistant/principal.ts) is separate and stays as
// it is. SIMULATED on the fake GHL until the owner approves a live run.
import type { Cloud } from '../context.js';
import type { Db } from '../db/db.js';
import { facebookPostingOnSql } from '../services/facebook-posting.js';
import { PILOT_PLATFORM } from '../services/pilot-gate.js';

export const GHL_PILOT_LEADS_SETTING = 'META_LISTER_GHL_PILOT_LEADS';

/** The setting's value: on only for the exact word "enabled". A problem names the setting, never echoes the value. */
export function parseGhlPilotLeadsSetting(raw: string | undefined): { enabled: boolean } | { problem: string } {
  const value = raw?.trim() ?? '';
  if (value === '' || value === 'disabled') return { enabled: false };
  if (value === 'enabled') return { enabled: true };
  return { problem: `${GHL_PILOT_LEADS_SETTING} must be "enabled" or "disabled"` };
}

/** The account facts the wall reads: the lead's own account, joined on the lead's tenant and dealership. */
export interface WallAccount {
  platform: string;
  account_id: string;
  account_status: string;
  /** The account's Facebook posting switch (D47), read with the account by the same query. */
  facebook_posting: boolean;
}

/**
 * Which door of the wall admits the lead: 'testmarket' as always, 'pilot' only with the setting on for a listed,
 * READY Facebook pilot account, otherwise null (refused). Callers load the account through the lead's own tenant and
 * dealership, so an account of another tenant or dealership never reaches here.
 */
export function platformWallAdmits(cloud: Cloud, account: WallAccount): 'testmarket' | 'pilot' | null {
  if (account.platform === 'testmarket') return 'testmarket';
  if (cloud.ghl?.pilotLeads !== true) return null;
  if (account.platform !== PILOT_PLATFORM || account.account_status !== 'READY') return null;
  return account.facebook_posting === true ? 'pilot' : null;
}

/** The runner's copy of the wall, read fresh before every send: the lead's account in the operation's tenant and dealership. */
export async function leadPassesPlatformWall(cloud: Cloud, db: Db, op: { lead_id: string | null; tenant_id: string; dealership_id: string }): Promise<boolean> {
  if (!op.lead_id) return false;
  const row = await db.one<WallAccount>(
    `SELECT a.platform, a.account_id, a.status AS account_status, ${facebookPostingOnSql('a')} AS facebook_posting
       FROM leads l JOIN accounts a ON a.account_id = l.account_id AND a.tenant_id = l.tenant_id AND a.dealership_id = l.dealership_id
      WHERE l.lead_id = $1 AND l.tenant_id = $2 AND l.dealership_id = $3`,
    [op.lead_id, op.tenant_id, op.dealership_id],
  );
  return row ? platformWallAdmits(cloud, row) !== null : false;
}
