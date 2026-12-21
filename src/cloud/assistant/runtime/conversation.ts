// One conversation turn of the runtime (task ai-5-conversation-runtime, D38). Given a buyer's latest message, it reads
// the verified grounding through the conversation principal (lead, vehicle, real free times), records contact details
// the buyer wrote, asks the 'model' reply provider for one draft, checks the draft against the facts and books only
// after the buyer clearly agreed to one listed time. It never sends: the caller (inbox.ts) queues the reply through the
// ordinary SEND_REPLY path. Runs outside any database transaction (the model and GHL calls are HTTP).
//
// The booking order (#361, owner directive 2026-12-06): the buyer agrees to one of the offered calendar times; when no
// phone is on file, nothing is booked yet: the slot and the agreeing message are held on the lead (booking-hold.ts) and
// the reply says the time back and asks for the full name and cell number. The turn that brings the phone (with the name,
// or after one more ask for it the thread's Facebook display name) makes the GHL contact within the turn, reads the held
// slot again, books it and verifies it, and the reply confirms that exact time. A phone given with the agreement books in
// that turn. A held time no longer free is dropped and two other times offered; an invalid phone is asked for once more.
//
// Results:
//   fallback - no model configuration for this dealership: the caller keeps today's deterministic reply.
//   skip     - nothing to answer (the message to answer is the dealership's, or not stored).
//   paused   - a check, the model or the booking failed: the lead is NEEDS_REVIEW with the reason; nothing is sent.
//   draft    - the reply to send (booked holds the appointment when the runtime booked one).
import { visitTimes } from './visit-times.js';
import { silentLogger, type Logger } from '../../../shared/log.js';
import type { Cloud } from '../../context.js';
import type { GhlRunner } from '../../ghl/runner.js';
import type { GhlSlot } from '../../ghl/contracts.js';
import { audit } from '../../services/util.js';
import { resolveAssistantConfig, type EffectiveConfig } from '../config/index.js';
import { INVENTORY_MAX_LIMIT, type AssistantVehicle } from '../contracts.js';
import { loadDealershipFields } from '../dealership-fields.js';
import { openConversationPrincipal, type ConversationBinding, type ConversationPrincipal } from '../principal.js';
import { REPLY_LIMITS, REPLY_PROVIDER_CONTRACT_VERSION, type ReplyDraftInput } from '../reply-provider.js';
import type { ModelAdapter } from './adapters.js';
import { clearHold, countAsk, heldBookingState, readHold, setHold, standingVisit, type BookingHold } from './booking-hold.js';
import { recordCallRequest } from './call-request.js';
import { acceptsTime, asksBack, asksForName, asksForNumber, checkDraft, claimsBooking, clausesNaming, firstFailure, leavesOpen, movesFrom, namesDayAndTime, namesOtherTime, namesPerson, namesSlot, namesWholeSlot, onlyContact, onlyOffers, onlyPicks, pickedSlot, statedSlot, timesIn, turnsDown } from './checks.js';
import { isAttachmentLabel } from '../../../shared/inbox-text.js';
import { pauseConversation } from './pause.js';
import { EMAIL, PHONE, phoneIn } from './phone.js';
import { listedPriceCents, resolveInstructions, type BookingStep, type Grounding, type ListedVehicle, type PromptTurn } from './prompt.js';
import { createModelReplyProvider, type DraftTrace } from './provider.js';

export { phoneIn, toE164 } from './phone.js';

export interface ConversationRuntime {
  adapter: ModelAdapter;
  runner?: GhlRunner;
  now?: () => number;
  logger?: Logger;
}

export type TurnResult =
  | { kind: 'fallback'; reason: string }
  | { kind: 'skip'; reason: string }
  | { kind: 'paused'; reason: string }
  /** Review mode only (dsh-reply-review, D53): no draft, the conversation is not paused; a person answers on the page. */
  | { kind: 'refused'; reason: string }
  | { kind: 'draft'; text: string; intent: string; promptSha256: string; configSha256: string; booked?: { appointmentId: string; slotStart: string }; proposal?: BookingProposal };

/**
 * A booking proposal (#482, review with the account's review_booking switch on): the buyer agreed to this listed time and
 * a phone is known, so the draft confirms it, but nothing is booked, held or written: a person books it with Book and
 * send (reply-drafts.ts). contactMessageId is the buyer message the phone was read from (null when the lead has one on
 * file); the phone itself is read again from that message at Book time, never carried here.
 */
export interface BookingProposal {
  slot: GhlSlot;
  timezone: string;
  agreementMessageId: string;
  contactMessageId: string | null;
  buyerName: string | null;
}

/** How many free times the prompt lists. */
export const MAX_SLOTS_IN_PROMPT = 6;
/** Our own booking of a held time that stands or is not settled yet (it fills the time on the calendar or may): not gone. */
const OWN_BOOKING_STATES = new Set(['REQUESTED', 'BOOKING', 'UNKNOWN', 'BOOKED']);

const AFFIRM = /\b(?:yes|yeah|yep|yup|sure|ok(?:ay)?|works|perfect|great|sounds good|let'?s do|book (?:it|me|that)|i'?ll take|i'?ll be there|see you|deal|please do|(?:is|that'?s) (?:fine|good))\b|(?<!\p{L})(?:sí|claro|perfecto|est[aá] bien|me (?:funciona|sirve|queda bien)|de acuerdo)(?!\p{L})/iu;
/** #408: beside a pick of one time, it agrees to that time ("Actually Thursday at 1pm is better"). */
const BETTER = /\b(?:is|would be|works|sounds|looks)\s+(?:much\s+|way\s+|a\s+lot\s+|even\s+)?better\b|\bbetter\s+for\s+(?:me|us)\b/i;
const NEGATE = /\b(?:no|not|nope|can'?t|cannot|won'?t|don'?t|doesn'?t|isn'?t|instead|maybe|later)\b/i;
/** Refuses a time only in the clause that names it: "10 is too early, 1pm works" still picks 1 PM. */
const REFUSES_TIME = /\b(?:couldn'?t|wouldn'?t|unable|might|busy|too (?:early|late|soon)|(?:get|gets|got|am|i'm) off|off work|(?:he|she|wife|husband|son|daughter|mom|dad) works)\b|(?<!\p{L})(?:tal vez|quiz[aá]s?|muy (?:temprano|tarde)|ocupad[oa]|salgo|trabajo)(?!\p{L})/iu;
/** The buyer still has to check: never taken as agreement unless the model read it so. */
/** #408: a sentence that hedges about the name the dealership asked for ("I think it's on my profile"), not about the visit. */
const HEDGES_NAME = /[^.!?\n]*\b(?:probably|possibly|hopefully|i think)\b[^.!?\n]*\b(?:name|profile|facebook|fb|messenger|account)\b[^.!?\n]*/gi;
const HEDGES = /\blet me (?:check|ask|see|talk|think|get back)|\b(?:i'll|i will|i have to|i need to|gotta|got to) (?:\w+ )?(?:check|ask|see if|talk|think|let you know(?! if (?:i'm|i am|anything|something))|get back)|\b(?:probably|possibly|hopefully|i think)\b(?![^.!?\n]*\blate\b)|(?:^|[.,!;]\s*|\b(?:i|we)\s+(?:\w+\s+)?)(?:might|may)\s+(?:come|stop|swing|make|go|try|be able)\b/i;
/** Phones type a curly apostrophe ("can’t"); the words above are written with a straight one. */
const straight = (text: string) => text.replace(/[‘’ʼ´`]/g, "'");
/** The listed times a dealership message names. */
const namedIn = (message: string | null, listed: GhlSlot[]) => (message ? listed.filter((s) => namesSlot(message, s)) : []);
/** A visit time (no calendar) read like a listed time. */
const asSlot = (v: { display: string }): GhlSlot => ({ slotId: v.display, start: v.display, end: v.display, display: v.display });
/** The reply asks for a day or time: nothing is settled. */
const DAY_ASKED = /\b(?:what|which|when)\b[^.!?\n]*\b(?:days?|times?|works?|come|good|best|better)\b[^.!?\n]*\?/i;

// ---- questions (#554, D101): one never agrees to a time, with or without its question mark ----

/** Words a question may follow in the same sentence: a greeting, a yes, a connecting word. */
const LEAD = String.raw`(?:hi|hello|hey|yes|yeah|yep|yup|sure|ok|okay|thanks|thank\s+you|great|perfect|good|cool|awesome|fine|works|me|us|and|but|or|so|also|well|then|please|sorry|actually|wait)`;
const OPENING = String.raw`(?:^|[,;:(]|\b${LEAD}\b)[\s,¿-]*`;
/** A day, a month or an hour as the subject of a question; whole words, so "Will Martin" is a name. */
const WHEN = String.raw`(?:\d[\d:]*\s*(?:[ap]\.?m)?|(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?(?=\s+\d)|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
/** The word order of a question: "is Thursday at 1 ok", "does that work", "how about 1", "can I", "are you". */
const ASKS = new RegExp(
  [
    String.raw`${OPENING}(?:(?:can|could|would|will|should|shall|is|are|was|were|does|did|has)\s+(?:i|we|you|u|ya|y'?all|me|it|that|this|these|those|they|he|she|there|anyone|someone|the|my|our|your|any|a|an|around|about|coming|${WHEN})|(?:do|have|may|am|r)\s+(?:i|we|you|u|ya|y'?all|they))\b`,
    // At the start of a sentence no statement opens like this, whatever follows ("is around 1 ok").
    String.raw`^\W*(?:${LEAD}\W+)*(?:is|are|does|did|was|were)\b`,
    String.raw`${OPENING}(?:what(?!\s+(?:works|i|we)\b)|which(?!\s+(?:is|works)\b)|where|why|who|how|(?:how|what|when|where)'?s|when\s+(?:can|could|would|will|should|is|are|do|does)|any\s+(?:chance|way)|(?:possible|ok(?:ay)?|cool|fine|alright)\s+to(?!\s+(?:text|call|message|contact|reach)))\b`,
    String.raw`\b(?:ok(?:ay)?|cool|fine|alright|good)\s+to\s+(?:come|stop|swing|drop|bring)\b`,
    String.raw`\b(?:works?|good|ok(?:ay)?|fine|cool|alright)\s+(?:(?:for|with|by)\s+(?:you|u|ya|y'?all)|on\s+your)\b`,
    String.raw`\b(?:works?|ok(?:ay)?|good|fine)[\s,]+(?:right|correct|huh|wdyt|or\s+(?:nah|no|not))\b`,
    String.raw`^\W*(?:${LEAD}\W+)*(?:(?:you|u|ya)\s+(?:free|ok(?:ay)?|good|around|open|available|there|sure)|want\s+me)\b`,
    String.raw`(?<!\b(?:i|we|you|they|he|she|it|that)\s)\b(?:(?:can|could|should|shall|would|will|may|am|are|do|did|have)\s+(?:i|we|you|u|ya|y'?all)|(?:is|does|did|would|will|was)\s+(?:it|that))\b`,
    String.raw`^\W*(?:(?:hola|y|o|pero)\W+)*(?:(?:hay|tienen|tienes?)(?!\p{L})|est[aá]n?\s+(?:abiert|disponible)|est[aá]\s+bien\s+(?:el|a\s+las?|para|si|${WHEN}|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?!\p{L}))`,
  ].join('|'),
  'iu',
);
/** Spanish asks in the order of a statement: "Puedo ir el jueves" is a question unless a "sí" or "yo" comes before it. */
const SPANISH_CAN = /(?<!\p{L})(?:puedo|podemos|podr[ií]a(?:mos)?|se\s+puede|puede\s+ser)(?!\p{L})/iu;
const SPANISH_SAYS = /(?<!\p{L})(?:s[ií]|yo|nosotros|claro|perfecto|de\s+acuerdo|funciona|sirve|queda\s+bien)(?!\p{L})/iu;
const asks = (sentence: string): boolean => {
  if (sentence.includes('?') || ASKS.test(sentence)) return true;
  const can = SPANISH_CAN.exec(sentence);
  return can !== null && !SPANISH_SAYS.test(sentence.slice(0, can.index));
};
/** Stands in for a period of "p.m." that ends no sentence. */
const NO_END = '\uE000';
/** After "1 p.m.": the message ends, a line ends, or a new sentence starts ("Can I ..."; not "CAN I", not "Is ok"). */
const NEW_SENTENCE = /^[^\S\n]*(?:$|\n|[¿¡]|(?!(?:Is|Works?|Ok(?:ay)?|Good|Fine|Great|Perfect)\b)(?:I\b|\p{Lu}\p{Ll}))/u;
/** The sentences of a message. The periods of "a.m." and "p.m." end one only when a new one clearly starts after them. */
const sentencesIn = (said: string) => {
  const masked = said.replace(/(?<=\d\s?)([ap])(\.?)(\s?m)(\.?)(?!\p{L})/giu, (all: string, half: string, dot: string, m: string, last: string, at: number) =>
    half + (dot && NO_END) + m + (last && (NEW_SENTENCE.test(said.slice(at + all.length)) ? last : NO_END)),
  );
  return (masked.match(/[^.!?\n]*[.!?\n]+|[^.!?\n]+/g) ?? []).map((s) => s.replaceAll(NO_END, '.'));
};
/** A question or a refusal never agrees to a time. */
const declines = (said: string) => sentencesIn(said).some(asks) || NEGATE.test(said);
/** "If the price is right" is no agreement; "let me know if anything changes" and "I'll text you if I'm late" are courtesies. */
const ONLY_IF = /\b(?:if|unless|whether|as\s+long\s+as|provided|assuming|depend(?:s|ing)|once\s+(?:i|you|we|it|the|my))\b|(?<!\p{L})si\s+(?:el\s+precio|baja|hay)/iu;
const COURTESY_IF = /\b(?:know|call|text|message|tell)\b[^.!?\n,]*\bif\s+(?:(?:anything|something|plans?|i'?m|i\s+am|we'?re|we\s+are|you\s+(?:need|want|have))\b|(?:that|it|this)\s+changes\b)[^.!?\n]*/gi;
/** A question that may be about the visit or a call, or names a number: it stays a question. */
const ABOUT_VISIT = /\d|\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b(?:today|tonight|tomorrow|morning|afternoon|evening|noon|time|day|week|weekend|then|earlier|later|sooner|instead|works?|ok(?:ay)?|good|fine|better|open|close|still|available|come|there|call|text|phone|hold|book|cancel)\b|(?<!\p{L})(?:hora|d[ií]a|hoy|mañana|bien|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?!\p{L})/iu;
/** Beside a safe topic, words that could still move the visit or decide whether the buyer comes; ABOUT_VISIT has the rest. */
const CHANGES_PLAN =
  /\b(?:re-?schedul\w*|mov(?:e|ing)|chang\w*|switch\w*|push|swap|another|different|late|early|soon|whenever|before|after|next|until|wait|month|hours?|appointment|swing|(?:stop|drop)\s+(?:by|in)|visit|possible|(?:you|be)\s+free|busy|sold|gone|reserved|ready|here|(?<!\ba\s)lot|around(?!\s+the\b)|deliver\w*|ship\w*|pric\w+|negotiab\w*|discount\w*|lower|cheaper|less|offers?|deal|matter|worth|how\s+far|(?:a|the|long)\s+drive|back|to\s+(?:me|my)|(?:you|u|ya|y'?all|your\s+\w+)(?:\s+(?!(?:i|me|we|us|to|what)\b)[a-z']+){0,4}\s+(?:bring|(?:send|drive)\s+(?:me\s+|us\s+)?(?:it|(?:the|that|this|your)\s+(?:car|truck|vehicle|suv|van|sedan)))|(?:my|our)\s+address|meet|any(?:one|body)|some(?:one|body|where)|calendar|schedule|driv(?:e|ing)\s+(?:it|the\s+(?:car|truck))\s+(?:over|to|by(?!\s+myself\b)|out\s+to)|at\s+(?:my|our)|where\s+(?:i|we)(?:'m|'re)?|(?:wife|husband|spouse|girlfriend|boyfriend|son|daughter|dad|mom|family|friend|mechanic)\s+go|(?:send|take|bring|get|show\s+me)\s+(?:it|(?:the|that|this|your)\s+(?:car|truck|vehicle|suv|van|sedan))\s+(?:to|at|with|and)|send\s+my|(?:when|once|while|as\s+soon\s+as)\s+(?:i|we))\b|(?<!\p{L})(?:ir|venir|pasar|llegar|tarde|temprano|antes|despu[eé]s|luego|otr[oa]s?|cambi\w+|mover\w*|abiert\w+|abren|cierran?|disponibles?|todav[ií]a|a[uú]n|vendid\w+|precio|negociable|descuento|llam\w+|semana|horario|cita|funciona|sirve|a\s+mi\s+direcci[oó]n|l[oa]\s+pueden?|pueden?\s+(?:\p{L}+\s+){0,4}(?:traer|llevar|mandar|enviar)\s+(?:el|la)\s+(?:carro|auto|coche|camioneta|troca))(?!\p{L})/iu;
/** "When I come in" beside what the buyer wants to do then; not "does it matter when I come in". */
const AT_VISIT =
  /(?<!\b(?:matter|know|me|say|decide|choose|pick|change|is)\s)\b(?:when|once|while|as\s+soon\s+as)\s+(?:i|we)(?:\s+(?:get|come|arrive|am|are)|'m|'re)(?:\s+(?:in|by|over|there|here|down|out))*(?=\s*(?:[^\w\s]|$)|\s+(?:can|could|will|would|should|do)\b)/iu;
/**
 * What a question may be about and leave the visit alone: what happens there (a test drive, the paperwork, what to
 * bring), the car and its papers, a trade-in, how to pay, the address. Any other topic may change the plan ("Can I think
 * about it?"), so it keeps the time from being held.
 */
const SAFE_TOPIC =
  /\b(?:vin|history|carfax|autocheck|reports?|records?|title|registration|test\s*-?\s*driv\w+|test\s+it|driv(?:e|ing)\s+it|look\w*\s+(?:at|under|over|inside)|see\s+(?:it|the|under|inside)|check\s+(?:it|the|its|under|over)|inspect\w*|mechanic|start\s+it|engine|transmission|brakes?|tires?|miles|mileage|odometer|owners?|accidents?|wrecks?|damage|rust|dents?|scratch\w*|colou?r|interior|exterior|leather|seats?|sunroof|camera|carplay|bluetooth|trim|mpg|clean|salvage|rebuilt|maintenance|warranty|photos?|pictures?|pics?|paperwork|papers?|documents?|sign|fill\s+out|application|apply|licen[sc]e|insurance|bring|(?:do|should|will)\s+(?:i|we)\s+need(?!\s+to)|keys?|pay|cash|deposit|financ\w*|credit|trad(?:e|es|ing)(?:-?ins?)?|apprais\w*|ask\s+for|address|directions|located|parking)\b|(?<!\p{L})(?:millas|millaje|due[nñ]os?|t[ií]tulo|historial|manejarl[oa]|probarl[oa]|accidentes?|llantas|motor|color|papeles|documentos|licencia|aseguranza|financ\w*|cr[eé]dito|efectivo|fotos?|direcci[oó]n|ubicad[oa]s?|qu[eé]\s+(?:debo|necesito|tengo\s+que)\s+(?:traer|llevar))(?!\p{L})/iu;
/** Words that make the question decide whether the buyer comes ("is the title clean, if not forget it?"). */
const DECIDES = /\b(?:otherwise|or\s+else|first|keep|save|forget|pass|let\s+you\s+know|(?:you'?d|you\s+(?:would|will)|(?:would|will)\s+you)\s+take|least|lowest|best|bottom)\b/i;
/**
 * The other words a harmless question may hold (#560). A word that is on no list ("by two", "in Dallas", "on my lunch
 * break") may name another time or place, so it keeps the question a question. Never add a number in words ("one", "una"),
 * a time, a place, "when" or "other" here. A preposition stands only in a phrase that names no place ("look at", "on the
 * car", "to bring"): "at", "in", "by", "to", "en" alone would let "at my address" and "in LA" through.
 */
const PLAIN_WORDS = new RegExp(
  String.raw`(?<![\p{L}'])(?:${[
    // Phrases first: their words alone would say too much.
    String.raw`(?:send|give|show|tell|get)\s+us|through\s+(?:my|our)\s+(?:own\s+)?(?:bank|credit\s+union|lender)|on\s+the\s+(?:highway|freeway|road|car|truck|vehicle)|(?:on|in|with)\s+it|in\s+(?:any|an)\s+(?:accidents?|wrecks?)|trade\s+in|in\s+cash|en\s+efectivo|by\s+myself|(?:go|look)\s+over|link\s+to|pay\s*stubs?|cashier'?s\s+check|cuando\s+(?:llegue|lleguemos|vaya|vayamos)`,
    String.raw`to(?=\s+(?:bring|test|see|look|check|do|sign|pay|get|make|fill|apply|finance|trade|show|send|know|have|use|drive|start|inspect|ask)(?!\p{L})|\s*(?:[^\w\s]|$))`,
    SAFE_TOPIC.source,
    String.raw`(?:the|this|that|your)\s+(?:(?:toyota|honda|ford|chevy|chevrolet|nissan|hyundai|kia|jeep|ram|gmc|dodge|mazda|subaru|lexus|bmw|mercedes|audi|volkswagen|vw)(?:\s+(?:camry|corolla|prius|tundra|tacoma|sienna|highlander|sequoia|civic|accord|altima|silverado|sierra|mustang|explorer|wrangler|cherokee))?|camry|corolla|prius|tundra|tacoma|sienna|highlander|sequoia|civic|accord|altima|silverado|sierra|mustang|explorer|wrangler|cherokee)`,
    "(?:it|that|what|who|where|how)'?s|i'?m|i'?d|i'?ll|you'?re|we'?re|y'?all",
    'a|an|the|this|that|these|those|it|its|i|me|my|myself|we|our|you|your|u|ya|guys',
    'can|could|will|would|should|do|does|did|is|are|was|were|has|have|had|be|been|get|got|need|needs|want|take|takes|go|see|look|check|send|show|give|tell|know|make|run|use|put|test|accept',
    'what|which|who|where|how|many|much|long|kind|type|any|anything|else|all|some|more|ever|also|too|just|still|same|and|or|with|of|for|about|out',
    'car|truck|vehicle|suv|van|sedan|new|used|bad|major|big|little|previous|own|full|personal|valid|proof|income|id|passport|card|debit|check|checks|loan|zelle|ballpark|estimate|quote|payments?|mechanics|value|key|set|hood|original|body|frame|oil|heated|backup|apple|android|spare|service|copy|link|number|report',
    'wife|husband|spouse|girlfriend|boyfriend|son|daughter|dad|mom|kids|family|friend',
    'hi|hello|hey|please|pls|thanks|thank\\s+you',
    'el|la|los|las|lo|le|les|de|del|al|y|o|con|para|por\\s+favor|gracias|hola|mi|su|sus|se|es|son|est[aá]n?|tienen?|aceptan?|hay|ha|tenido|cu[aá]l|cu[aá]les|cu[aá]nt[oa]s?|qu[eé]|d[oó]nde|c[oó]mo|qui[eé]n|puedo|podemos|puede|pueden|debo|necesito|necesita|tengo\\s+que|traer|llevar|ver|verl[oa]|manejar|probar|mandar|enviar|pagar|carro|auto|coche|camioneta|troca|limpi[oa]|alg[uú]n|esposa|esposo',
  ].join('|')})(?![\p{L}'])`,
  'giu',
);
/** A question that leaves the time and the visit as they are: a safe topic, no word that moves the visit, no unknown word. */
const harmless = (question: string): boolean => {
  const rest = question.replace(AT_VISIT, ' ');
  if (!SAFE_TOPIC.test(rest) || [ABOUT_VISIT, CHANGES_PLAN, DECIDES, NEGATE, ONLY_IF, HEDGES].some((re) => re.test(rest))) return false;
  return !/[\p{L}\d]/u.test(rest.replace(PLAIN_WORDS, ' '));
};
/** A dealership message that says yes without naming a listed time ("Yes, that works", "Sure, come on in"). */
const SAYS_YES =
  /^\W*(?:yes|yeah|yep|yup|sure|absolutely|certainly|definitely|of\s+course|perfect|great|awesome|sounds\s+good|ok(?:ay)?|no\s+problem|you\s+can|come\s+on|s[ií]|claro|perfecto)(?!\p{L})|\b(?:(?:that|it|this|[ap]\.?m\.?)\s+works|(?:that|this)\s+is\s+(?:fine|good|perfect))\b/iu;
/** The message without its separate harmless questions ("Thursday at 1 works. Can I test drive it when I come in?"). */
const besideQuestions = (said: string) => sentencesIn(said).map((s) => (asks(s) && harmless(s) ? ' ' : s)).join('');
/**
 * The buyer's "today" and "tomorrow" written as dates in the dealership's time zone, so they are read like any other date.
 * Left as they are (and then never a pick) when the message was not sent today. "Thanks for your help today" is no date.
 */
export function withDates(text: string, sentAt: string, now: number, timezone: string): string {
  const ymd = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  const sent = Date.parse(sentAt);
  const noThanks = text.replace(/\b(?:thanks?|help|talk(?:ing|ed)?)\b[^.,!?\n]*\btoday\b/gi, (m) => m.slice(0, -'today'.length));
  if (!Number.isFinite(sent) || ymd(sent) !== ymd(now)) return noThanks;
  const day = (plus: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(Date.parse(`${ymd(now)}T12:00:00Z`) + plus * 86_400_000);
  const spanishDay = /(?<!\p{L})(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)(?!\p{L})/iu.test(noThanks);
  return noThanks
    .replace(/\b(?:tomorrow|tmrw?|tmw|2morrow)\b/gi, day(1))
    .replace(/\b(?:today|tonight|this (?:morning|afternoon|evening))\b|(?<!\p{L})hoy(?!\p{L})/giu, day(0))
    .replace(/(?<!\p{L}|la\s)mañana(?!\p{L})/giu, (m) => (spanishDay ? m : day(1)));
}

/**
 * The newest dealership message that offered a time, or null: one that names a listed time, or a day and time that is gone
 * by now (an older offer is then not read in its place). The opening hours are no offer, also when a free time starts on
 * one of them (#408).
 */
export const offerIn = (thread: { from: 'buyer' | 'dealer'; text: string }[], listed: GhlSlot[], hours: string | null): string | null =>
  [...thread].reverse().find((m) => m.from === 'dealer' && ((namedIn(m.text, listed).length > 0 && !onlyHours(m.text, hours)) || namesDayAndTime(m.text, hours)))?.text ?? null;

/**
 * Whether a dealership message gives only the opening hours on file ("Monday to Saturday, 9:00 AM to 7:00 PM"): every
 * time it names is one of them, a closing time among them (the second time of each pair; no free time starts then).
 */
function onlyHours(text: string, hours: string | null): boolean {
  const onFile = timesIn(hours ?? '').map((t) => t.minutes);
  const said = timesIn(text).map((t) => t.minutes);
  return said.length > 0 && said.every((m) => onFile.includes(m)) && said.some((m) => onFile.some((o, i) => o === m && i % 2 === 1));
}

/**
 * How many days before the cloud first saw a message it was sent, read from a sent time that is no full date (#408):
 * Facebook shows "8:31 PM", "Wed 8:31 PM" or "Yesterday at 8:31 PM", and a box that was offline reports the message
 * hours later. A clock time later than the time it was seen is the day before; a weekday is that weekday. 0 when the text
 * says nothing against the day it was seen.
 */
export function daysBeforeSeen(sentText: string | null, seenMs: number, timezone: string): number {
  if (!sentText) return 0;
  if (/\b(?:yesterday|ayer)\b/i.test(sentText)) return 1;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(seenMs);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const day = /\b(sun|mon|tue|wed|thu|fri|sat)/i.exec(sentText)?.[1]?.toLowerCase();
  if (day) return (days.indexOf(part('weekday').toLowerCase()) - days.indexOf(day) + 7) % 7;
  const clock = /\b(\d{1,2}):(\d{2})\s*(?:([ap])\.?\s*m\b)?/i.exec(sentText);
  if (!clock) return 0;
  const half = clock[3]?.toLowerCase();
  const hour = half ? (Number(clock[1]) % 12) + (half === 'p' ? 12 : 0) : Number(clock[1]);
  // Five minutes for clocks that differ.
  return hour * 60 + Number(clock[2]) > Number(part('hour')) * 60 + Number(part('minute')) + 5 ? 1 : 0;
}

/**
 * Whether the buyer's latest message clearly agrees to this one free time: no refusal, condition or question (one in a
 * sentence of its own that leaves the visit as it is does not count, #554), and either a pick of
 * exactly this time (#406, pickedSlot: "Thursday at 1", "1pm works") or a plain yes when it was the only free time the
 * dealership's previous message offered. A pick needs an agreeing word, unless the dealership just offered that time and
 * the message holds nothing but the pick (onlyPicks). lastOffer: the newest dealership message that offered a time (offerIn),
 * when the previous one only asked about them ("Does one of those times work?"); a pick is read against it, a plain yes is not.
 */
export function agreesTo(latestBuyer: string, previousDealer: string | null, slot: GhlSlot, offered: GhlSlot[], lastOffer: string | null = previousDealer): boolean {
  const said = besideQuestions(straight(latestBuyer));
  if (declines(said) || ONLY_IF.test(said.replace(COURTESY_IF, ' '))) return false;
  const affirms = AFFIRM.test(said);
  const onOffer = namedIn(lastOffer, offered);
  if (pickedSlot(said, onOffer, offered)?.start === slot.start) {
    const naming = clausesNaming(said, slot);
    return !naming.some((c) => REFUSES_TIME.test(c)) && (affirms || naming.some((c) => BETTER.test(c)) || (onOffer.some((s) => s.start === slot.start) && onlyPicks(said)));
  }
  const named = namedIn(previousDealer, offered);
  return affirms && named[0]?.start === slot.start && named.length === 1 && !namesOtherTime(said, slot);
}

/**
 * The dealership says that it calls: a number sent then is for the call. "What is the best number to reach you?" only
 * asks for the number (#408).
 */
const CALLS_YOU = /\b(?:call|text)\s+you\b|(?<!\b(?:number|cell|phone|way)\s+to\s+)\b(?:reach|contact)\s+you\b|\bgive\s+you\s+a\s+call\b/i;
/**
 * The dealership says that it holds the time. "Get you" and "get it" count only before "booked", "down", "set",
 * "scheduled" or "locked in" (#408): "so I can get you the Carfax" holds nothing.
 */
const HOLDS_IT =
  /\b(?:hold|book|reserve|save|schedule|lock|confirm\w*|(?:put|set)\s+(?:you|it|that|this)|get\s+(?:you|it|that|this)\s+(?:all\s+)?(?:booked|down|set|scheduled|locked\s+in))\b|(?<!\p{L})(?:apart|reserv|agend)\p{L}+/iu;

/** Words that make another sentence beside the number a condition or a second thought ("If the price is right"). */
const CONDITION = /\b(?:if|unless|before|after|when|until|only|first|wait|stop|cancel|but|though)\b/i;
/**
 * The sentences of a buyer's message that hold the contact details (#408). A sentence without them is left out when it
 * says nothing about the visit ("I have a trade-in"); one that does, refuses, hedges or sets a condition stays in.
 */
function contactPart(said: string, name: string | null): string {
  const holds = (s: string) => PHONE.test(s) || EMAIL.test(s) || (name !== null && namesPerson(s, name));
  return said
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => holds(s) || ABOUT_VISIT.test(s) || NEGATE.test(s) || HEDGES.test(s) || CONDITION.test(s))
    .join(' ');
}

/**
 * The free time the buyer's phone number agrees to (#406): the dealership's previous message stated exactly one listed
 * time and asked for the number to hold it (not to call), and the buyer sent one without a question about the visit, a
 * refusal or another time.
 */
function slotOfNumberSent(latestBuyer: string, previousDealer: string | null, listed: GhlSlot[]): GhlSlot | null {
  if (!previousDealer || !asksForNumber(previousDealer) || leavesOpen(previousDealer) || declines(besideQuestions(straight(latestBuyer)))) return null;
  if (CALLS_YOU.test(previousDealer) && !HOLDS_IT.test(previousDealer)) return null;
  const slot = statedSlot(previousDealer, listed);
  return slot && !namesOtherTime(latestBuyer, slot) ? slot : null;
}

interface MessageRow {
  message_id: string;
  external_message_id: string | null;
  direction: 'IN' | 'OUT';
  body: string | null;
  sent_at: string | null;
  observed_at: string | Date;
}

/**
 * The thread's newest messages in time order (sent_at is text: parsed here, observed_at when it does not parse). With a
 * target, that message is always loaded and placed last, because it is the one the reply answers (see TurnOptions): the
 * device reported it last, so when its stored sent time sorts before another message, it takes the thread's newest time
 * (the reply contract needs the messages in time order and the buyer's message last). sentText: the stored sent time when
 * it does not parse ("8:31 PM"), with seenMs, the time the cloud first saw the message (daysBeforeSeen, #408).
 */
async function loadThread(
  cloud: Cloud,
  b: ConversationBinding,
  target: string | null,
): Promise<{ id: string; externalId: string | null; from: 'buyer' | 'dealer'; text: string; at: string; sentText: string | null; seenMs: number }[]> {
  const rows = await cloud.db.query<MessageRow>(
    `SELECT message_id, external_message_id, direction, body, sent_at, observed_at FROM messages
      WHERE tenant_id = $1 AND dealership_id = $2 AND account_id = $3 AND external_thread_id = $4
      ORDER BY COALESCE(external_message_id = $5::text, false) DESC, observed_at DESC, message_id DESC LIMIT ${REPLY_LIMITS.maxMessages}`,
    [b.tenantId, b.dealershipId, b.accountId, b.externalThreadId, target],
  );
  const timed = rows.map((r) => {
    const sent = r.sent_at ? Date.parse(r.sent_at) : NaN;
    const ms = Number.isFinite(sent) ? sent : new Date(r.observed_at).getTime();
    return { r, ms };
  });
  const isTarget = (r: MessageRow) => target !== null && r.external_message_id === target;
  timed.sort((a, b2) => Number(isTarget(a.r)) - Number(isTarget(b2.r)) || a.ms - b2.ms || (a.r.message_id < b2.r.message_id ? -1 : a.r.message_id > b2.r.message_id ? 1 : 0));
  const last = timed.at(-1);
  if (last && isTarget(last.r)) last.ms = Math.max(...timed.map((t) => t.ms));
  return timed
    .map(({ r, ms }) => ({
      id: r.message_id,
      externalId: r.external_message_id,
      from: r.direction === 'IN' ? ('buyer' as const) : ('dealer' as const),
      text: (r.body ?? '').trim().slice(0, REPLY_LIMITS.maxMessageChars),
      at: new Date(ms).toISOString(),
      sentText: r.sent_at && !Number.isFinite(Date.parse(r.sent_at)) ? r.sent_at : null,
      seenMs: new Date(r.observed_at).getTime(),
    }))
    .filter((m) => m.text !== '' && !isAttachmentLabel(m.text));
}

function contractVehicle(v: AssistantVehicle): NonNullable<ReplyDraftInput['vehicle']> {
  return {
    vehicleId: v.vehicleId,
    title: v.title.slice(0, 200),
    year: v.year,
    make: v.make.slice(0, 60),
    model: v.model.slice(0, 60),
    ...(v.trim ? { trim: v.trim.slice(0, 60) } : {}),
    priceCents: Number.isInteger(v.priceCents) && v.priceCents > 0 ? v.priceCents : null,
    mileage: v.mileage !== null && Number.isInteger(v.mileage) && v.mileage >= 0 ? v.mileage : null,
    status: v.status,
    facts: [],
  };
}

/** Lowercase words separated by single spaces, padded, so a phrase can be found as whole words. */
const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/**
 * The listing the buyer asked about as Facebook shows it, for a review draft with no vehicle of ours (task ai-8):
 * the title and price the inbox report stored on the lead. Then the title is matched to the dealership's IN_STOCK
 * vehicles: its year, make and model as whole words, and its listed price in whole dollars when both prices are known.
 * Exactly one match gives that vehicle (its verified facts ground the draft; the lead itself is not changed). Anything
 * else gives the listing as shown, unverified. Null when no title is on file.
 */
async function listedGrounding(cloud: Cloud, p: ConversationPrincipal): Promise<{ vehicle: AssistantVehicle } | { listed: ListedVehicle } | null> {
  const { tenantId, dealershipId, leadId } = p.scope;
  const row = await cloud.db.one<{ listed_title: string | null; listed_price_cents: number | null }>(
    'SELECT listed_title, listed_price_cents FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND dealership_id = $3',
    [leadId, tenantId, dealershipId],
  );
  const title = row?.listed_title?.trim();
  if (!title) return null;
  const listed: ListedVehicle = { title, priceCents: listedPriceCents({ title, priceCents: row!.listed_price_cents === null ? null : Number(row!.listed_price_cents) }) };
  const year = Number(title.match(/\b(?:19|20)\d{2}\b/)?.[0]);
  if (!Number.isInteger(year)) return { listed };
  const found = await p.lookupInventory({ contractVersion: 1, filter: { yearMin: year, yearMax: year }, limit: INVENTORY_MAX_LIMIT });
  if (!found.ok || found.truncated) return { listed };
  const t = words(title);
  const dollars = (cents: number) => Math.round(cents / 100);
  const matches = found.vehicles.filter(
    (v) =>
      v.status === 'IN_STOCK' &&
      v.year === year &&
      words(v.make).trim() !== '' &&
      words(v.model).trim() !== '' &&
      t.includes(words(v.make)) &&
      t.includes(words(v.model)) &&
      (listed.priceCents === null || !(Number.isInteger(v.priceCents) && v.priceCents > 0) || dollars(v.priceCents) === dollars(listed.priceCents)),
  );
  return matches.length === 1 ? { vehicle: matches[0]! } : { listed };
}

/** A person's name: letters, spaces, apostrophes, dots and hyphens; no digits, no address. */
const NAME = /^\p{L}[\p{L}'’. -]{0,98}[\p{L}.]$/u;

/**
 * The buyer's name the model read (#361), only when a buyer message of this thread holds it as whole words (case aside):
 * a name the buyer never wrote is never stored.
 */
export function buyerNameFrom(model: string | undefined, thread: { from: 'buyer' | 'dealer'; text: string }[]): string | null {
  const name = model?.trim().replace(/\s+/g, ' ');
  if (!name || !NAME.test(name)) return null;
  return thread.some((m) => m.from === 'buyer' && namesPerson(m.text, name)) ? name : null;
}

interface CaptureFacts {
  /** The phone and the buyer message it came from (the provenance of the facts). */
  phone?: { e164: string; messageId: string };
  email?: string;
  displayName?: string;
  /** The message the request id names (the turn's buyer message). */
  messageId: string;
  /** Drive the contact create within the call (#361): a booking follows in this turn. */
  complete: boolean;
}

/** Contact details the buyer wrote, recorded through the facade. Facts never go out without the phone or the email. */
async function captureContact(cloud: Cloud, p: ConversationPrincipal, facts: CaptureFacts): Promise<void> {
  const { phone, email, displayName } = facts;
  if (!email && !phone) return;
  const result = await p.requestContactSync({
    contractVersion: 1,
    requestId: `ai-contact:${facts.messageId}`,
    contact: {
      ...(phone ? { phoneE164: phone.e164 } : {}),
      ...(email ? { email } : {}),
      ...(displayName ? { displayName } : {}),
      messageId: phone?.messageId ?? facts.messageId,
    },
    ...(facts.complete ? { complete: true } : {}),
  });
  // Field names and the outcome only: never the phone number or the email address.
  await audit(cloud.db, {
    tenantId: p.scope.tenantId,
    actorType: 'system',
    actorId: `assistant:ai:conv:${p.scope.leadId}`,
    action: 'ASSISTANT_CONTACT_CAPTURED',
    target: p.scope.leadId,
    data: {
      dealership_id: p.scope.dealershipId,
      message_id: facts.messageId,
      fields: [...(phone ? ['phone'] : []), ...(email ? ['email'] : []), ...(displayName ? ['name'] : [])],
      outcome: result.ok ? result.sync.status : result.error.code,
    },
  });
}

export interface TurnOptions {
  /**
   * The external id of the buyer message the reply answers: the one the SEND_REPLY operation key, its
   * in_reply_to_external_message_id and the inbox dedupe use. The draft, the agreement check, the contact capture, the
   * booking request and the audit then all use this message, even when its sent time sorts it before a newer one.
   * Without it, the newest message of the thread is answered.
   */
  inReplyToExternalMessageId?: string;
  /**
   * Review mode (dsh-reply-review, D53): the draft is shown to a person who sends, edits or skips it. Nothing is
   * booked or written to the CRM: the calendar is not read, no times are offered, no contact is captured, a draft that
   * names a time is refused (BOOKING_NOT_IN_REVIEW), and a failure returns `refused` without pausing the conversation.
   */
  review?: boolean;
  /**
   * With review: the account's review_booking switch is on (#482, D98). The calendar is read and real free times may be
   * offered (a read, no write). A buyer who agrees to one with a phone known (on file for the lead, or in one of the
   * buyer's messages) gets a draft with a `proposal` whose text names that slot's weekday, date and time; otherwise the
   * draft is an ordinary reply (one that says the time and asks for the name and cell). Still nothing is booked, held,
   * captured or written to the CRM in this turn.
   */
  reviewBooking?: boolean;
}

/** One turn: see the file header. Never throws for a model, GHL or check failure; those pause the conversation. */
export async function draftConversationReply(cloud: Cloud, runtime: ConversationRuntime, binding: ConversationBinding, opts: TurnOptions = {}): Promise<TurnResult> {
  const logger = (runtime.logger ?? silentLogger).child({ component: 'ai-runtime' });
  const resolved = await resolveAssistantConfig(cloud.db, { tenantId: binding.tenantId, dealershipId: binding.dealershipId });
  if (!resolved.ok) return { kind: 'fallback', reason: `CONFIG_${resolved.code}` };
  const config: EffectiveConfig = resolved.config;
  if (config.settings.provider !== 'http') return { kind: 'fallback', reason: 'CONFIG_PROVIDER_NONE' };

  let opened: Awaited<ReturnType<typeof openConversationPrincipal>>;
  try {
    opened = await openConversationPrincipal(cloud, binding, {
      ...(runtime.runner ? { runner: runtime.runner } : {}),
      ...(runtime.now ? { now: runtime.now } : {}),
      // D66 (owner, 2026-12-04): real buyers may go into GHL, only with the cloud setting on. The GHL walls still apply.
      ...(cloud.ghl?.assistantRealWrites === true ? { realCustomerWrites: true } : {}),
    });
  } catch {
    return { kind: 'fallback', reason: 'PRINCIPAL_UNAVAILABLE' };
  }
  if (!opened.ok) return { kind: 'fallback', reason: `PRINCIPAL_${opened.error.code}` };
  const p = opened.principal;
  const { tenantId, dealershipId, leadId } = p.scope;
  const review = opts.review === true;
  // #482: review that may offer real times and propose a booking (nothing is written either way).
  const proposing = review && opts.reviewBooking === true;
  const plainReview = review && !proposing;
  const pause = async (reason: string): Promise<TurnResult> => {
    if (review) {
      logger.log('info', 'review draft refused', { tenantId, dealershipId, leadId, outcome: reason });
      return { kind: 'refused', reason };
    }
    await pauseConversation(cloud, { tenantId, dealershipId, leadId, reason, configSha256: config.contentSha256 });
    logger.log('warn', 'conversation paused', { tenantId, dealershipId, leadId, outcome: reason });
    return { kind: 'paused', reason };
  };

  try {
    const lead = await p.lookupLead({ contractVersion: 1 });
    if (!lead.ok) return await pause('LEAD_LOOKUP_FAILED');

    const target = opts.inReplyToExternalMessageId ?? null;
    const thread = await loadThread(cloud, binding, target);
    const latest = thread.at(-1);
    if (!latest || latest.from !== 'buyer' || (target !== null && latest.externalId !== target)) return { kind: 'skip', reason: 'NO_BUYER_MESSAGE' };
    // #408: before the model call, so staff see the request whatever becomes of the reply.
    await recordCallRequest(cloud, p.scope, p.auditActor, thread);

    // Real free times only; when the calendar cannot be read, the prompt says none are available.
    const availability = plainReview ? null : await p.availability({ contractVersion: 1 });
    let timezone: string;
    let slots: GhlSlot[] = [];
    if (availability?.ok) {
      timezone = availability.timezone;
      slots = availability.slots.slice(0, MAX_SLOTS_IN_PROMPT);
    } else {
      const row = await cloud.db.one<{ timezone: string | null }>('SELECT timezone FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [dealershipId, tenantId]);
      timezone = row?.timezone ?? 'America/Chicago';
    }
    // #408: a sent time that is no full date ("8:31 PM") on a message the cloud first saw a day later: the day it was
    // written, so its "tomorrow" is not read from the day it was seen.
    const sentAt = new Date(Date.parse(latest.at) - daysBeforeSeen(latest.sentText, latest.seenMs, timezone) * 86_400_000).toISOString();

    // #361: the time held for the buyer, checked against the fresh free times: listed, it is offered to the model as the
    // agreed time (and kept among the prompt's times); no longer listed, the hold is dropped and other times are offered.
    // When the calendar cannot be read, the hold stays and nothing is booked this turn.
    let hold: BookingHold | null = review ? null : await readHold(cloud, p.scope);
    let heldSlot: GhlSlot | undefined;
    let slotGone = false;
    // The held time booked by an earlier turn whose booking ended UNKNOWN (or in flight) and has settled BOOKED since.
    let ownBooked: { slot: GhlSlot; appointmentId: string } | undefined;
    if (hold && availability?.ok) {
      const heldStart = hold.slotStart;
      heldSlot = availability.slots.find((s) => s.start === heldStart);
      if (!heldSlot && OWN_BOOKING_STATES.has((await heldBookingState(cloud, p.scope, hold.messageId)) ?? '')) {
        // Our own booking of the held time fills it, so it is not listed, but it is not gone. The booking ledger answers
        // (its replay reads an unknown outcome once): BOOKED and verified is confirmed below like any booking (the hold
        // is cleared once the reply passes the checks); anything else pauses as the booking turn did, the hold kept.
        const result = await p.book({ contractVersion: 1, slotStart: heldStart, requestId: `ai-book:${hold.messageId}`, agreement: { messageId: hold.messageId } });
        if (!result.ok) return await pause(`BOOKING_${result.error.code}`);
        if (result.status !== 'BOOKED' || result.verified !== true) return await pause('BOOKING_BOOKING_UNKNOWN');
        ownBooked = { slot: result.slot, appointmentId: result.appointmentId };
      } else if (!heldSlot) {
        // #408: the held time that is the buyer's own booked visit (staff booked it outside the chat) is not gone: the
        // booked-visit line names it, and the prompt does not also say that it is no longer free.
        const visit = await standingVisit(cloud, p.scope, (runtime.now ?? Date.now)());
        slotGone = !visit || new Date(visit.slot.start).getTime() !== new Date(heldStart).getTime();
        await clearHold(cloud, p.scope);
        await audit(cloud.db, { tenantId, actorType: 'system', actorId: p.auditActor, action: 'ASSISTANT_BOOKING_HOLD_DROPPED', target: leadId, data: { dealership_id: dealershipId, reason: 'SLOT_NOT_LISTED', message_id: hold.messageId } });
        hold = null;
      } else if (!slots.some((s) => s.start === heldStart)) {
        slots = [...slots.slice(0, MAX_SLOTS_IN_PROMPT - 1), heldSlot];
      }
    }

    // The buyer's cell number: the one in this message, or (with a held time and none on file) the newest one the buyer
    // wrote (one written before a time was held is on file already). It is sent to GHL only with the booking that follows, so the contact carries the name.
    const latestPhone = plainReview ? { phone: null, invalid: false } : phoneIn(latest.text);
    let pendingPhone: { e164: string; messageId: string } | null = latestPhone.phone ? { e164: latestPhone.phone, messageId: latest.id } : null;
    // #482: a proposal needs a phone known; it is read from the buyer's own messages (never stored by this turn).
    if (!pendingPhone && (hold || proposing) && !lead.contact.hasPhone) {
      for (const m of [...thread].reverse()) {
        const found = m.from === 'buyer' ? phoneIn(m.text).phone : null;
        if (found) {
          pendingPhone = { e164: found, messageId: m.id };
          break;
        }
      }
    }
    const phoneKnown = lead.contact.hasPhone || pendingPhone !== null;
    const emailNow = review || lead.contact.hasEmail ? undefined : latest.text.match(EMAIL)?.[0]?.toLowerCase();
    // An invalid number while a time is held is asked for again once; a second one is for staff.
    if (hold && heldSlot && !phoneKnown && latestPhone.invalid && hold.phoneAsks >= 1) return await pause('BOOKING_PHONE_INVALID');
    const booking: BookingStep | undefined = ownBooked
      ? { stage: 'confirm', held: ownBooked.slot }
      : slotGone
        ? { stage: 'slot_gone' }
        : hold && heldSlot
          ? !phoneKnown
            ? { stage: 'need_contact', held: heldSlot, phoneInvalid: latestPhone.invalid }
            : hold.nameAsks >= 1
              ? { stage: 'confirm', held: heldSlot }
              : { stage: 'need_name', held: heldSlot }
          : undefined;
    /** Today's capture on a turn that pauses before the booking step: the facts of this message, no name, nothing driven. */
    const captureOnPause = async () => {
      if (review || hold) return;
      await captureContact(cloud, p, { ...(pendingPhone && !lead.contact.hasPhone ? { phone: pendingPhone } : {}), ...(emailNow ? { email: emailNow } : {}), messageId: latest.id, complete: false });
    };

    // The dealership's own fields (ai-7, D52): the details block, the {{key}} placeholders and the stored hours.
    const fields = await loadDealershipFields(cloud.db, { tenantId, dealershipId });
    // Review of a conversation about the salesperson's own listing (ai-8): the inventory match or the listing as shown.
    const own = review && lead.vehicle === null ? await listedGrounding(cloud, p) : null;
    const vehicle = own && 'vehicle' in own ? own.vehicle : lead.vehicle;
    // No calendar time: times inside the opening hours may be suggested (never booked).
    const visit = slots.length === 0 ? visitTimes(fields['hours'] ?? null, timezone, (runtime.now ?? Date.now)()) : [];
    // The buyer's booked visit: the model is told about it, and the checks hold the reply to that exact time.
    const standing = plainReview || ownBooked ? null : await standingVisit(cloud, p.scope, (runtime.now ?? Date.now)());
    const grounding: Grounding = {
      vehicle,
      timezone,
      now: (runtime.now ?? Date.now)(),
      sentAt,
      hours: fields['hours'] ?? null,
      slots,
      ...(visit.length > 0 ? { visitTimes: visit } : {}),
      // A phone the buyer just wrote counts as on file: the reply may then confirm the booking this turn makes.
      contact: { hasPhone: phoneKnown, hasEmail: lead.contact.hasEmail || emailNow !== undefined },
      fields,
      ...(own && 'listed' in own ? { listed: own.listed } : {}),
      ...(booking ? { booking } : {}),
      ...(standing ? { bookedVisit: standing.slot } : {}),
    };
    let trace: DraftTrace | undefined;
    const provider = createModelReplyProvider({ config, adapter: runtime.adapter, grounding, logger, onTrace: (t) => (trace = t) });
    const conversation: PromptTurn[] = thread.map((m) => ({ from: m.from, text: m.text }));
    const answer = await provider.draft(
      { tenantId, dealershipId, actor: 'ai', ref: `conv:${leadId}` },
      {
        contractVersion: REPLY_PROVIDER_CONTRACT_VERSION,
        leadId,
        vehicle: vehicle ? contractVehicle(vehicle) : null,
        conversation: thread.map((m) => ({ from: m.from, text: m.text, at: m.at })),
        allowedActions: plainReview ? ['answer_questions', 'ask_contact_info'] : ['answer_questions', 'ask_contact_info', 'suggest_booking'],
        correlationId: `conv:${leadId}:${latest.id}`,
      },
    );
    if (!answer.ok) {
      await captureOnPause();
      return await pause(`MODEL_${answer.error.code}`);
    }
    if (answer.draft.needsHuman) {
      await captureOnPause();
      return await pause(trace?.pause === 'unsafe_request' ? 'MODEL_PAUSE_UNSAFE_REQUEST' : 'MODEL_PAUSE_UNVERIFIABLE_ACTION');
    }

    // Review offers no times and books nothing: a draft that names one is not shown.
    if (plainReview && trace?.bookSlotStart !== undefined) return await pause('BOOKING_NOT_IN_REVIEW');

    // Booking: only a listed time, and only after the buyer clearly agreed to it.
    const text = answer.draft.draftText;
    const suggested = answer.draft.bookingSuggestion?.slotStart;
    const previousDealer = [...thread].reverse().find((m) => m.from === 'dealer')?.text ?? null;
    const lastOffer = offerIn(thread, slots.length > 0 ? slots : visit.map(asSlot), grounding.hours);
    const said = straight(withDates(latest.text, sentAt, (runtime.now ?? Date.now)(), timezone));
    // A buyer who moves to another day or time has left the held one: the hold goes, and nothing is booked at it.
    const heldBefore = hold?.slotStart;
    const left = hold && heldSlot && movesFrom(said, heldSlot);
    if (left) {
      await clearHold(cloud, p.scope);
      await audit(cloud.db, { tenantId, actorType: 'system', actorId: p.auditActor, action: 'ASSISTANT_BOOKING_HOLD_DROPPED', target: leadId, data: { dealership_id: dealershipId, reason: 'BUYER_NAMED_ANOTHER_TIME', message_id: latest.id } });
      hold = null;
      heldSlot = undefined;
    }
    // #408: the buyer still has to check ("Let me talk to my wife first"). A hedge about the name that was asked for ("I
    // think it's on my profile") is none. With a time held, the hold goes: the buyer's next message does not book it.
    const unsure = HEDGES.test(hold && hold.nameAsks >= 1 ? said.replace(HEDGES_NAME, ' ') : said);
    const dropped = !left && unsure && hold !== null && heldSlot !== undefined;
    if (dropped) {
      await clearHold(cloud, p.scope);
      await audit(cloud.db, { tenantId, actorType: 'system', actorId: p.auditActor, action: 'ASSISTANT_BOOKING_HOLD_DROPPED', target: leadId, data: { dealership_id: dealershipId, reason: 'BUYER_NOT_SURE', message_id: latest.id } });
      hold = null;
      heldSlot = undefined;
    }
    // #406: the model often leaves bookSlotStart out of the turn that agrees. The runtime then takes the time itself, more
    // strictly than with the model's own reading: the reply states that one time, without turning it down or asking back,
    // and the buyer picked it, or said nothing but yes to it and the reply takes it. A time already held has its own steps.
    const stated = plainReview ? null : statedSlot(text, slots);
    const taken = stated && !turnsDown(text, stated) && !asksBack(text) ? stated : null;
    const takesIt = taken !== null && (claimsBooking(text) || acceptsTime(text, taken));
    // #408: a reply that promises a call and takes no time ("We will call you about Thursday at 1:00 PM") answers a number
    // that was sent for the call, unless the dealership's previous message said that it holds the time.
    const callsOnly = CALLS_YOU.test(text) && !takesIt && !(previousDealer !== null && HOLDS_IT.test(previousDealer));
    // With a time held, its own steps ask for the name and the phone; without one, the number itself may be the agreement.
    const byNumber = !hold && !left && !dropped && !ownBooked && !callsOnly && latestPhone.phone ? slotOfNumberSent(said, previousDealer, slots) : null;
    const agrees = (s: GhlSlot) => byNumber?.start === s.start || agreesTo(said, previousDealer, s, slots, lastOffer);
    let slot = suggested ? slots.find((s) => s.start === suggested) : undefined;
    let timeFrom: 'model' | 'runtime' = 'model';
    // #408: the model sometimes marks another listed time than the one its reply states ("You are booked for Thursday at
    // 1:00 PM." with 2:00 PM marked). The runtime then takes the stated time too, but only on the buyer's own pick of it:
    // a plain yes or a number alone is not enough against the model's mark. A marked time that is not listed stays a failure.
    const unmarked = trace?.bookSlotStart === undefined;
    const otherMarked = slot !== undefined && taken !== null && slot.start !== taken.start;
    if (!ownBooked && (unmarked || otherMarked) && taken && taken.start !== hold?.slotStart && !unsure && agrees(taken)) {
      const picked = pickedSlot(said, namedIn(lastOffer, slots), slots);
      const plainYes = () => onlyPicks(besideQuestions(said).replace(new RegExp(AFFIRM, 'giu'), ' ')) && (takesIt || (!phoneKnown && asksForNumber(text)));
      if (picked?.start === taken.start || (unmarked && (byNumber || plainYes()))) {
        slot = taken;
        timeFrom = 'runtime';
      }
    }
    const agreedNow = slot !== undefined && agrees(slot);
    // The held time said again ("Thursday at 1, 972-555-0143") is no new agreement while the phone or the name is asked for.
    const repeatsHold = agreedNow && slot?.start === hold?.slotStart && (!phoneKnown || (asksForName(text) && !claimsBooking(text)));
    // The reply takes another time than the held one ("Friday works. What is your cell number so I can hold it?").
    const takesOther = heldBefore !== undefined && taken !== null && taken.start !== heldBefore && (takesIt || asksForNumber(text) || asksForName(text));
    const name = plainReview ? null : buyerNameFrom(trace?.buyerName, thread);
    // The dealership took this one time or said it holds it, the buyer sent the number with nothing else said, and the reply
    // says nothing against it ("Thank you, Mike."): the time goes the way of a held one, although the reply does not say it.
    const promised = byNumber && previousDealer && (HOLDS_IT.test(previousDealer) || acceptsTime(previousDealer, byNumber)) ? byNumber : null;
    const against = (s: GhlSlot) => turnsDown(text, s) || leavesOpen(text) || DAY_ASKED.test(text) || callsOnly || slots.some((o) => o.start !== s.start && namesSlot(text, o));
    const onlyNumber = () => onlyContact(contactPart(besideQuestions(said), name).replace(new RegExp(AFFIRM, 'giu'), ' '), name);
    const sentFor = promised && trace?.bookSlotStart === undefined && onlyNumber() && !against(promised) ? promised : null;

    // What this turn books (#361): a time agreed now when a phone is in (on file or in this message), or the held time
    // once the phone is in and the name is too (or was asked for once already). A time agreed now without a phone is
    // held; a held time with a phone but no name asks for the name once.
    let bookSlot: GhlSlot | undefined;
    let agreementId: string | undefined;
    let holdNow = false;
    let askName = false;
    // The held time already booked (ownBooked): nothing more is booked this turn.
    if (!ownBooked && agreedNow && slot && !repeatsHold) {
      if (phoneKnown) {
        bookSlot = slot;
        agreementId = hold && hold.slotStart === slot.start ? hold.messageId : latest.id;
      } else holdNow = true;
    } else if (hold && heldSlot && phoneKnown && !takesOther) {
      // A reply that takes the held time and asks for no name leaves nothing to wait for.
      const unasked = takesIt && taken?.start === heldSlot.start && !asksForName(text) && !declines(besideQuestions(said)) && !unsure;
      if (name || unasked || (hold.nameAsks >= 1 && !unsure)) {
        bookSlot = heldSlot;
        agreementId = hold.messageId;
      } else askName = hold.nameAsks === 0;
    } else if (sentFor) {
      if (name || !asksForName(text)) {
        bookSlot = sentFor;
        agreementId = latest.id;
      } else askName = true;
    }
    if (slot && !agreedNow && slot.start !== bookSlot?.start) {
      await audit(cloud.db, {
        tenantId,
        actorType: 'system',
        actorId: p.auditActor,
        action: 'ASSISTANT_BOOKING_REFUSED',
        target: leadId,
        data: { dealership_id: dealershipId, reason: 'NO_EXPLICIT_AGREEMENT', message_id: latest.id },
      });
    }

    // The checks run before anything is booked: a draft that fails them books nothing.
    const bookSlotStart = bookSlot?.start ?? ownBooked?.slot.start ?? trace?.bookSlotStart;
    // A booked time is not among the free times; the checks still read it to hold the reply to that exact time.
    const bookedSlot = ownBooked?.slot ?? standing?.slot;
    const checked = bookedSlot && !slots.some((s) => s.start === bookedSlot.start) ? { ...grounding, slots: [...slots, bookedSlot] } : grounding;
    const failed = firstFailure(
      checkDraft(text, {
        grounding: checked,
        instructions: resolveInstructions(config.instructions, fields),
        conversation,
        booked: bookSlot !== undefined || ownBooked !== undefined,
        ...(bookSlotStart !== undefined ? { bookSlotStart } : {}),
        ...(standing ? { standing: standing.slot.start } : {}),
        maxDraftChars: config.settings.maxDraftChars,
      }),
    );
    if (failed) {
      await captureOnPause();
      return await pause(failed.name);
    }
    // Whatever the buyer wrote (#554): with a phone in and nothing booked, a reply that takes a time ("Yes, Thursday at
    // 1:00 PM works") would leave a visit nobody knows of. Staff get the chat instead. So does one that grants the time the
    // buyer named in other words ("Yes, you can come in Thursday at 1:00 PM", "Yes, that works"), not one that only says
    // that it is open, offers times, asks back or promises a call. A reply that asks for the name goes out while a time is
    // held for it.
    const named = plainReview ? null : pickedSlot(said, namedIn(lastOffer, slots), slots);
    const wanted = named && !clausesNaming(said, named).some((c) => /\b(?:no|not|nope|can'?t|cannot|won'?t|don'?t|doesn'?t|isn'?t)\b/i.test(c) || REFUSES_TIME.test(c)) ? named : null;
    const saysYes = wanted !== null && namedIn(text, slots).length === 0 && SAYS_YES.test(text) && !turnsDown(text, wanted) && !leavesOpen(text.replace(/\blet\s+(?:me|us)\s+know\s+when\b[^.!?\n]*/gi, ' ')) && !DAY_ASKED.test(text);
    const grants = takesIt || (wanted !== null && !callsOnly && (taken?.start === wanted.start ? !onlyOffers(text, wanted) : saysYes));
    const granted = taken ?? wanted;
    const nameNext = asksForName(text) && (hold !== null || askName || takesOther);
    if (grants && phoneKnown && !bookSlot && !ownBooked && standing?.slot.start !== granted?.start && !nameNext) {
      await captureOnPause();
      return await pause('BOOKING_CLAIM_WITHOUT_BOOKING');
    }

    // A buyer who agrees to a suggested visit time (no calendar): nothing is booked, so it is put on record for staff.
    const agreedVisit = visit.find((v) => agreesTo(said, previousDealer, asSlot(v), visit.map(asSlot), lastOffer));
    if (agreedVisit) {
      await audit(cloud.db, {
        tenantId,
        actorType: 'system',
        actorId: p.auditActor,
        action: 'ASSISTANT_VISIT_AGREED',
        target: leadId,
        data: { dealership_id: dealershipId, visit_time: agreedVisit.display, message_id: latest.id, booked: false },
      });
    }

    if (!review) {
      const toHold = holdNow ? slot : askName && !hold ? sentFor : null;
      if (toHold) {
        await setHold(cloud, p.scope, toHold.start, latest.id);
        await audit(cloud.db, { tenantId, actorType: 'system', actorId: p.auditActor, action: 'ASSISTANT_BOOKING_HELD', target: leadId, data: { dealership_id: dealershipId, slot_start: toHold.start, message_id: latest.id, time_from: holdNow ? timeFrom : 'runtime' } });
      }
      // What the buyer sends next answers the reply that took another time, so the old hold goes. With the phone in and only
      // the name asked for, it moves.
      if (takesOther && taken && !ownBooked && !bookSlot && !holdNow) {
        askName = phoneKnown && asksForName(text);
        if (hold) {
          await clearHold(cloud, p.scope);
          await audit(cloud.db, { tenantId, actorType: 'system', actorId: p.auditActor, action: 'ASSISTANT_BOOKING_HOLD_DROPPED', target: leadId, data: { dealership_id: dealershipId, reason: 'REPLY_TOOK_ANOTHER_TIME', message_id: latest.id } });
        }
        if (askName) {
          await setHold(cloud, p.scope, taken.start, latest.id);
          await countAsk(cloud, p.scope, 'name');
          await audit(cloud.db, { tenantId, actorType: 'system', actorId: p.auditActor, action: 'ASSISTANT_BOOKING_HELD', target: leadId, data: { dealership_id: dealershipId, slot_start: taken.start, message_id: latest.id, time_from: 'runtime' } });
        }
      } else if (askName) await countAsk(cloud, p.scope, 'name');
      if (hold && heldSlot && !phoneKnown && latestPhone.invalid) await countAsk(cloud, p.scope, 'phone');
      // The buyer's facts: held back while the name is asked for (the contact is made once, with the name). With a
      // booking, the name is the buyer's own or, failing that, the thread's Facebook display name (a system record), and
      // the contact create is driven within this turn.
      const facts = { ...(pendingPhone && !lead.contact.hasPhone ? { phone: pendingPhone } : {}), ...(emailNow ? { email: emailNow } : {}) };
      const fallback = lead.lead.buyerHandle?.trim().slice(0, 200) || undefined;
      const displayName = name ?? (bookSlot ? fallback : undefined);
      if (!askName && (facts.phone || facts.email)) {
        await captureContact(cloud, p, { ...facts, ...(displayName ? { displayName } : {}), messageId: latest.id, complete: bookSlot !== undefined });
      } else if (bookSlot && lead.crm.status === 'QUEUED') {
        // The phone came on an earlier turn and its contact create is still waiting: drive it now.
        await p.requestContactSync({ contractVersion: 1, requestId: `ai-contact-complete:${agreementId}`, complete: true });
      }
    }

    let booked: { appointmentId: string; slotStart: string } | undefined;
    let proposal: BookingProposal | undefined;
    if (review && bookSlot && agreementId) {
      // #482: review proposes; a person books it with Book and send. The text must name the whole slot (requirement 1).
      if (!namesWholeSlot(text, bookSlot.start, timezone)) return await pause('PROPOSAL_TIME_NOT_NAMED');
      proposal = { slot: bookSlot, timezone, agreementMessageId: agreementId, contactMessageId: lead.contact.hasPhone ? null : (pendingPhone?.messageId ?? null), buyerName: name };
    } else if (ownBooked) {
      await clearHold(cloud, p.scope);
      booked = { appointmentId: ownBooked.appointmentId, slotStart: ownBooked.slot.start };
    } else if (bookSlot && agreementId) {
      const check = await p.checkSlot({ contractVersion: 1, slotStart: bookSlot.start });
      if (!check.ok || check.status !== 'AVAILABLE') {
        if (hold) await clearHold(cloud, p.scope);
        return await pause('BOOKING_SLOT_NOT_AVAILABLE');
      }
      // One booking request, no retry; an unknown outcome is settled by the booking ledger's own read. The request id and
      // the agreement are the agreeing buyer message's, so a replay books nothing new.
      const result = await p.book({ contractVersion: 1, slotStart: bookSlot.start, requestId: `ai-book:${agreementId}`, agreement: { messageId: agreementId } });
      if (!result.ok) return await pause(`BOOKING_${result.error.code}`);
      if (hold) await clearHold(cloud, p.scope);
      booked = { appointmentId: result.appointmentId, slotStart: bookSlot.start };
    } else if (standing?.requestId === `ai-book:${latest.id}`) {
      // The turn that booked, run again (a repeated report): the same appointment.
      booked = { appointmentId: standing.appointmentId, slotStart: standing.slot.start };
    }

    await audit(cloud.db, {
      tenantId,
      actorType: 'system',
      actorId: p.auditActor,
      action: 'ASSISTANT_REPLY_DRAFTED',
      target: leadId,
      data: {
        dealership_id: dealershipId,
        message_id: latest.id,
        config_sha256: config.contentSha256,
        prompt_sha256: trace?.promptSha256 ?? null,
        intent: answer.draft.intent,
        appointment_id: booked?.appointmentId ?? null,
        ...(proposal ? { proposal_slot_start: proposal.slot.start } : {}),
      },
    });
    return { kind: 'draft', text, intent: answer.draft.intent, promptSha256: trace?.promptSha256 ?? '', configSha256: config.contentSha256, ...(booked ? { booked } : {}), ...(proposal ? { proposal } : {}) };
  } catch {
    // The error itself is not logged: it could hold buyer text.
    return await pause('RUNTIME_ERROR');
  }
}
