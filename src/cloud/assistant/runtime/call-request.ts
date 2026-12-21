// A buyer who asks the dealership to call (#408 item 12). The request is put on record in the audit log, and the Leads
// page lists it under "Needs action" (listNeedsAction in ghl/after-booking.ts) until a person marks it as called. The
// conversation is not paused: the assistant keeps answering. Neither the message nor a phone number is recorded or logged.
import type { Cloud, StaffPrincipal } from '../../context.js';
import { assertTenantAccess, audit, notFound } from '../../services/util.js';

export const CALL_REQUESTED = 'ASSISTANT_CALL_REQUESTED';
export const CALL_REQUEST_DONE = 'ASSISTANT_CALL_REQUEST_DONE';

/** What may follow "call me" when it asks for a call; "Call me Mike" gives a name. */
const AFTER_CALL =
  '(?=\\s*(?:$|[.,!?;:)@/&-]|\\(?\\+?\\d|(?:back|please|pls|plz|now|asap|today|tonight|tomorrow|tmrw|later|soon|any\\s?time|when\\w*|if|at|on|in|about|after|before|around|between|with|regarding|re|to|for|or|and|so|this|first|instead|directly|right|my|mon\\w*|tue\\w*|wed\\w*|thu\\w*|fri\\w*|sat\\w*|sun\\w*)\\b))';
/** "call" that ends what is said. */
const ENDS = '(?=\\s*(?:$|[.,!?]))';
const ASKS = [
  `\\b(?:call|phone|ring)\\s+(?:me|us)${AFTER_CALL}`,
  '\\bcall\\s*(?:or|and|/|&)\\s*text\\s+(?:me|us)\\b',
  // "Call my cell", "call 972-555-0143"; not "I'll call 972-555-0143" or "call my cell provider".
  `(?<!\\bi(?:'?ll|\\s+(?:will|can|could|should|(?:need|have|want)\\s+to))?\\s+(?:just\\s+)?)\\bcall\\s+(?:my\\s+(?:(?:cell|mobile)(?:\\s+(?:phone|number))?|phone(?:\\s+number)?|number)${AFTER_CALL}|(?:any\\s?time|asap)\\b|\\(?\\+?\\d{3})`,
  // "Can you call?", "Just call", "972-555-0143 call", "Would you mind calling me?".
  `\\b(?:can|could|will|would)\\s+(?:you|u|they)\\s+(?:please\\s+)?call${ENDS}`,
  `(?:^|[.,;:!?\\n])\\s*just\\s+call${ENDS}`,
  `\\d{3}[\\s.-]?\\d{4}\\s+call${ENDS}`,
  '\\bmind\\s+(?:calling\\s+(?:me|us)|giving\\s+(?:me|us)\\s+a\\s+call)\\b',
  '\\b(?:give|gimme)\\s*(?:(?:me|us)\\s+)?a\\s+(?:quick\\s+|phone\\s+)?(?:call|ring|buzz)\\b',
  '\\b(?:want|need|get|like|love|prefer|request|expecting|waiting\\s+(?:for|on))\\s+(?:a|the|your)\\s+(?:quick\\s+|phone\\s+)?call(?:\\s?back)?\\b',
  `\\b(?:some(?:one|body)|any(?:one|body)|sales\\s?(?:man|person|rep|woman)|manager)\\s+(?:to\\s+|please\\s+|can\\s+|could\\s+)?call${ENDS}`,
  '\\b(?:talk|speak)\\b[^.?!\\n]{0,40}\\b(?:on|over|by)\\s+(?:the\\s+)?phone\\b',
  // Spanish: "llámame", "márcame", "¿me pueden llamar?", "que me llamen", "me llaman por favor". "Me llamo Juan" and "Me
  // llaman Pepe" give a name.
  '(?<!\\p{L})m[aá]r(?:ca|que|quen)(?:me|nos)(?!\\p{L})',
  '(?<!\\p{L})(?:me|nos)\\s+llaman?\\s+(?:por\\s+favor|al?\\s+\\(?\\+?\\d)',
  '(?<!\\p{L})ll[aá]m[ae]n?(?:me|nos)(?!\\p{L})',
  '(?<!\\p{L})(?:me|nos)\\s+(?:puede[ns]?|podr[ií]a[ns]?)\\s+(?:\\p{L}+\\s+)?llamar(?!\\p{L})',
  '(?<!\\p{L})(?:puede[ns]?|podr[ií]a[ns]?)\\s+llamar(?:me|nos)(?!\\p{L})',
  '(?<!\\p{L})que\\s+(?:me|nos)\\s+llame[ns]?(?!\\p{L})',
].map((p) => new RegExp(p, 'iu'));
/** Before the request in its own clause, it is refused, about the past, or somebody's name ("they call me Mike"). */
const NO_CALL = /\b(?:don'?t|do\s+not|never|no\s+need|stop|didn'?t|did|doesn'?t|wouldn'?t|rather\s+not|not(?=\s+(?:to\s+)?$)|(?<!\b(?:can|could|will|would)\s+)they|everyone|people|friends)\b|(?<!\p{L})no(?!\p{L})/iu;
const CLAUSE = /[.,;:!?¿¡\n]+|\b(?:but|so|and|just|please|pero|por\s+favor)\b/iu;

/** The buyer asks the dealership to call: not a number sent to book a visit, a name, or a call that is refused. */
export function asksForCall(text: string): boolean {
  const said = text.replace(/[‘’]/g, "'");
  return ASKS.some((re) => {
    const found = re.exec(said);
    return found !== null && !NO_CALL.test(said.slice(0, found.index).split(CLAUSE).at(-1) ?? '');
  });
}

/**
 * Puts a call asked for in the buyer's unanswered messages on record, once: not while an earlier request is open, and
 * not for a message already recorded (a draft made again after staff called).
 */
export async function recordCallRequest(
  cloud: Cloud,
  scope: { tenantId: string; dealershipId: string; leadId: string },
  actorId: string,
  thread: readonly { id: string; from: 'buyer' | 'dealer'; text: string }[],
): Promise<void> {
  const unanswered = thread.slice(thread.findLastIndex((m) => m.from === 'dealer') + 1);
  const asked = unanswered.findLast((m) => asksForCall(m.text));
  if (!asked) return;
  const known = await cloud.db.one(
    `SELECT 1 AS x FROM audit_events e WHERE e.tenant_id = $1 AND e.target = $2 AND e.action = '${CALL_REQUESTED}'
       AND (e.data->>'message_id' = $3 OR NOT EXISTS (SELECT 1 FROM audit_events d
             WHERE d.tenant_id = e.tenant_id AND d.target = e.target AND d.action = '${CALL_REQUEST_DONE}' AND d.at >= e.at)) LIMIT 1`,
    [scope.tenantId, scope.leadId, asked.id],
  );
  if (known) return;
  await audit(cloud.db, {
    tenantId: scope.tenantId,
    actorType: 'system',
    actorId,
    action: CALL_REQUESTED,
    target: scope.leadId,
    data: { dealership_id: scope.dealershipId, message_id: asked.id },
  });
}

/** Mark as called: takes the lead's call request off the needs-action list. A later request is listed again. */
export async function markCalled(cloud: Cloud, staff: StaffPrincipal, leadId: string): Promise<void> {
  const lead = await cloud.db.one<{ tenant_id: string; dealership_id: string }>('SELECT tenant_id, dealership_id FROM leads WHERE lead_id = $1', [leadId]);
  if (!lead) throw notFound('NO_SUCH_LEAD');
  assertTenantAccess(staff, lead.tenant_id);
  await audit(cloud.db, { tenantId: lead.tenant_id, actorType: 'staff', actorId: staff.userId, action: CALL_REQUEST_DONE, target: leadId, data: { dealership_id: lead.dealership_id } });
}
