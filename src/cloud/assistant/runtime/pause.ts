// Pausing a conversation (task ai-5-conversation-runtime). When a draft fails a check, the model asks for a pause, or a
// booking or model call fails, the runtime sends nothing and marks the lead NEEDS_REVIEW with the reason in the audit
// log. A paused lead gets no automatic reply (inbox.ts skips NEEDS_REVIEW leads) until staff resume it.
import { HttpError } from '../../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../../context.js';
import { assertTenantAccess, audit, notFound } from '../../services/util.js';

export interface PauseInput {
  tenantId: string;
  dealershipId: string;
  leadId: string;
  /** A short code: a check name, MODEL_<code>, BOOKING_<code> or RUNTIME_ERROR. Never buyer text or a secret. */
  reason: string;
  configSha256?: string;
}

/** Marks the lead NEEDS_REVIEW and records why. False when the lead is not this dealership's. */
export async function pauseConversation(cloud: Cloud, input: PauseInput): Promise<boolean> {
  return cloud.db.tx(async (tx) => {
    const lead = await tx.one('SELECT lead_id, status FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND dealership_id = $3 FOR UPDATE', [
      input.leadId,
      input.tenantId,
      input.dealershipId,
    ]);
    if (!lead) return false;
    await tx.query("UPDATE leads SET status = 'NEEDS_REVIEW', updated_at = now() WHERE lead_id = $1", [input.leadId]);
    await audit(tx, {
      tenantId: input.tenantId,
      actorType: 'system',
      actorId: `assistant:ai:conv:${input.leadId}`,
      action: 'ASSISTANT_CONVERSATION_PAUSED',
      target: input.leadId,
      data: { reason: input.reason.slice(0, 80), dealership_id: input.dealershipId, config_sha256: input.configSha256 ?? null, previous_status: lead['status'] },
    });
    return true;
  });
}

/** Staff resume a paused conversation: the lead gets its status from before the pause back. 404 across tenants. */
export async function resumeConversation(cloud: Cloud, staff: StaffPrincipal, leadId: string): Promise<{ leadId: string; status: string }> {
  return cloud.db.tx(async (tx) => {
    const lead = await tx.one('SELECT lead_id, tenant_id, dealership_id, status FROM leads WHERE lead_id = $1 FOR UPDATE', [leadId]);
    if (!lead) throw notFound('NO_SUCH_LEAD');
    assertTenantAccess(staff, lead['tenant_id']);
    const last = await tx.one(
      `SELECT action, data FROM audit_events WHERE tenant_id = $1 AND target = $2
         AND action IN ('ASSISTANT_CONVERSATION_PAUSED', 'ASSISTANT_CONVERSATION_RESUMED')
       ORDER BY at DESC, audit_id DESC LIMIT 1`,
      [lead['tenant_id'], leadId],
    );
    if (!last || last['action'] !== 'ASSISTANT_CONVERSATION_PAUSED' || lead['status'] !== 'NEEDS_REVIEW') throw new HttpError(409, 'NOT_PAUSED');
    const previous = (last['data'] as { previous_status?: unknown }).previous_status;
    const status = previous === 'NEW' || previous === 'REPLIED' || previous === 'NEEDS_REVIEW' ? previous : 'NEW';
    await tx.query('UPDATE leads SET status = $2, updated_at = now() WHERE lead_id = $1', [leadId, status]);
    await audit(tx, {
      tenantId: lead['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ASSISTANT_CONVERSATION_RESUMED',
      target: leadId,
      data: { dealership_id: lead['dealership_id'], status },
    });
    return { leadId, status };
  });
}
