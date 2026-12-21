import type { Cloud } from '../../src/cloud/context.js';
import { createStaffUser } from '../../src/cloud/services/tenancy.js';

/*
 * Test helper for the Facebook posting switch per account (task pil-db-facebook-posting-switch, owner decision D47).
 *
 * The switch replaced the cloud settings META_LISTER_PILOT_FACEBOOK_ACCOUNT(S); tests that used to set
 * `cloud.config.pilotFacebookAccountId(s)` set the switch in the database instead, with the same meaning: exactly the
 * listed accounts are on, every other account is off. It writes the rows directly, like a test fixture, without the
 * audit entry: the switch's own rules (platform_admin only, Facebook accounts only, audited) are tested through
 * setFacebookPosting in test/cloud.facebook-posting-switch.test.ts. An id that names no account is skipped (the
 * account does not exist, so nothing could be on for it), as an unknown id in the old list matched nothing.
 */

async function changedBy(cloud: Cloud): Promise<string> {
  const admin = await cloud.db.one<{ user_id: string }>("SELECT user_id FROM staff_users WHERE role = 'platform_admin' ORDER BY created_at, user_id LIMIT 1");
  if (admin) return admin.user_id;
  const user = await createStaffUser(cloud, { tenantId: null, email: 'facebook-posting-helper@dreidas.test', role: 'platform_admin', password: 'helper-pass-1' });
  return user.user_id;
}

/** Exactly these accounts have Facebook posting on, in this order (oldest change first); every other account is off. */
export async function setFacebookPostingList(cloud: Cloud, list: readonly string[]): Promise<void> {
  const accountIds = [...new Set(list)]; // an id named twice is on once, at its first place (as the old list matched it)
  const by = await changedBy(cloud);
  await cloud.db.tx(async (tx) => {
    await tx.query('UPDATE facebook_posting SET enabled = false, changed_by = $2, changed_at = now() WHERE enabled AND NOT (account_id = ANY($1::text[]))', [
      [...accountIds],
      by,
    ]);
    await tx.query(
      `INSERT INTO facebook_posting (account_id, tenant_id, dealership_id, enabled, changed_at, changed_by)
       SELECT a.account_id, a.tenant_id, a.dealership_id, true, now() + make_interval(secs => l.ord / 1000.0), $2
         FROM unnest($1::text[]) WITH ORDINALITY AS l(account_id, ord) JOIN accounts a ON a.account_id = l.account_id
       ON CONFLICT (account_id) DO UPDATE SET enabled = true, changed_at = EXCLUDED.changed_at, changed_by = EXCLUDED.changed_by`,
      [[...accountIds], by],
    );
  });
}

/** Switches Facebook posting on (true) or off (false) for one account, leaving every other account as it is. */
export async function setFacebookPostingFor(cloud: Cloud, accountId: string, on: boolean): Promise<void> {
  const by = await changedBy(cloud);
  await cloud.db.query(
    `INSERT INTO facebook_posting (account_id, tenant_id, dealership_id, enabled, changed_at, changed_by)
     SELECT a.account_id, a.tenant_id, a.dealership_id, $2, now(), $3 FROM accounts a WHERE a.account_id = $1
     ON CONFLICT (account_id) DO UPDATE SET enabled = EXCLUDED.enabled, changed_at = EXCLUDED.changed_at, changed_by = EXCLUDED.changed_by`,
    [accountId, on, by],
  );
}

/** The accounts whose Facebook posting is on, oldest change first (what the old list held). */
export async function facebookPostingList(cloud: Cloud): Promise<string[]> {
  const rows = await cloud.db.query<{ account_id: string }>('SELECT account_id FROM facebook_posting WHERE enabled ORDER BY changed_at, account_id');
  return rows.map((r) => r.account_id);
}
