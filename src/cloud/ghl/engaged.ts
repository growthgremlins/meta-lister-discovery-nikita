// PROVISIONAL: the ENGAGED trigger (task ghl-2). It is configurable per link (auto_sync_trigger: NONE or ENGAGED) and
// its rule may change once real conversations show what "engaged" should mean. Today a lead is engaged when its
// thread has a buyer message (IN) later than our first reply (OUT). The sweep only reads leads and messages; it sends
// nothing itself, and it calls requestLeadSync, so every rule of the lead boundary applies (the platform wall,
// TESTMARKET mode on a sandbox link, NEEDS_REVIEW refused, missing facts or configuration reported).
import type { Cloud } from '../context.js';
import { requestLeadSync } from './contracts.js';

/** A message's time: its ISO sent_at (text) when it looks like one, else when the cloud observed it; never a failing cast. */
const at = (m: string): string => `CASE WHEN ${m}.sent_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(Z|[+-][0-9:]+)$' THEN ${m}.sent_at::timestamptz ELSE ${m}.observed_at END`;

/** Leads looked at per sweep. */
const BATCH = 50;

export const ENGAGED_RULE = 'a buyer IN message after the first OUT reply on the lead thread (provisional)';

/** Requests the sync of each newly engaged lead on links with auto_sync_trigger ENGAGED; returns the number queued. */
export async function runEngagedSweep(cloud: Cloud): Promise<number> {
  if (!cloud.ghl) return 0;
  const leads = await cloud.db.query<{ lead_id: string; tenant_id: string; dealership_id: string }>(
    `SELECT l.lead_id, l.tenant_id, l.dealership_id
       FROM ghl_location_links k
       JOIN leads l ON l.tenant_id = k.tenant_id AND l.dealership_id = k.dealership_id
       JOIN accounts a ON a.account_id = l.account_id AND a.dealership_id = l.dealership_id AND a.platform = 'testmarket'
       LEFT JOIN ghl_lead_sync s ON s.lead_id = l.lead_id AND s.link_id = k.link_id
      WHERE k.state = 'ACTIVE' AND k.auto_sync_trigger = 'ENGAGED' AND k.write_mode = 'TESTMARKET' AND k.environment = 'sandbox'
        AND l.status <> 'NEEDS_REVIEW'
        AND (s.lead_id IS NULL OR NOT (s.details ? 'engaged_trigger_at'))
        AND EXISTS (
          SELECT 1 FROM messages i
           WHERE i.dealership_id = l.dealership_id AND i.account_id = l.account_id AND i.external_thread_id = l.external_thread_id
             AND i.direction = 'IN'
             AND ${at('i')} > (
               SELECT MIN(${at('o')}) FROM messages o
                WHERE o.dealership_id = l.dealership_id AND o.account_id = l.account_id
                  AND o.external_thread_id = l.external_thread_id AND o.direction = 'OUT'))
      ORDER BY l.lead_id
      LIMIT ${BATCH}`,
  );
  let queued = 0;
  for (const l of leads) {
    try {
      const r = await requestLeadSync(cloud, { type: 'system', id: 'ghl-engaged-sweep' }, {
        tenantId: l.tenant_id,
        dealershipId: l.dealership_id,
        leadId: l.lead_id,
        trigger: 'ENGAGED',
        requestId: `engaged-${l.lead_id}`,
      });
      if (r.status === 'QUEUED' || r.status === 'SYNCED') queued++;
    } catch {
      // One lead's failure (a 404 after a concurrent change, say) never stops the sweep; the next tick tries again.
    }
  }
  return queued;
}
