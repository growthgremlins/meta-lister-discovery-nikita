// The time a buyer agrees to is held, then booked (#406). Measured on the real model on 2026-12-09: it left
// bookSlotStart out of 9 of 10 agreeing turns, so nothing was held, and "You are all set" then passed the checks.
// Unit tests of what counts as a pick and as a claim, then whole turns on the fake GHL, the fake model and PGlite.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft } from '../src/cloud/assistant/config/index.js';
import { openConversationPrincipal } from '../src/cloud/assistant/principal.js';
import { createModelAdapter } from '../src/cloud/assistant/runtime/adapters.js';
import { checkDraft, firstFailure, movesFrom } from '../src/cloud/assistant/runtime/checks.js';
import { agreesTo, daysBeforeSeen, draftConversationReply, offerIn, withDates, type ConversationRuntime } from '../src/cloud/assistant/runtime/conversation.js';
import type { Grounding } from '../src/cloud/assistant/runtime/prompt.js';
import type { GhlSlot } from '../src/cloud/ghl/contracts.js';
import { setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Lead } from './tools/fake-ghl-crm.js';
import { startFakeModel, systemOf, type FakeModel } from './tools/fake-model.js';

const slot = (start: string, display: string): GhlSlot => ({ slotId: start, start, end: start, display });
const THU10 = slot('2026-12-10T10:00:00-06:00', 'Thursday, December 10 at 10:00 AM CST');
const THU13 = slot('2026-12-10T13:00:00-06:00', 'Thursday, December 10 at 1:00 PM CST');
const FRI10 = slot('2026-12-11T10:00:00-06:00', 'Friday, December 11 at 10:00 AM CST');
const FRI16 = slot('2026-12-11T16:00:00-06:00', 'Friday, December 11 at 4:00 PM CST');
const LISTED = [THU10, THU13, FRI10, FRI16];
const OFFER = 'Yes, it is still available. Would Thursday at 10:00 AM or 1:00 PM work to come look?';
const picks = (buyer: string, dealer: string | null = OFFER) => LISTED.filter((s) => agreesTo(buyer, dealer, s, LISTED)).map((s) => s.display.replace(/, December \d+ at| CST/g, ''));

/** #560: a pick, and beside it a question about another time or place; T is the offered time. Each booked T before. */
const MOVES_IT: [string][] = [
  ['T works. Can I see it by two?'],
  ['T works. Can I see it at half past two?'],
  ['T works. Can I see it right away?'],
  ['T works. Can I see it on my lunch break?'],
  ['T works. Can I see it in Dallas?'],
  ['T works. Can I look at it at the Dallas store?'],
  ['T works. Can I test drive it from home?'],
  ['T works. ¿Puedo manejarlo ahora?'],
  ['T works. ¿Puedo manejarlo en mi casa?'],
  ['T works. ¿Puedo manejarlo a las dos?'],
  ['T works. Can I test drive it at my address?'],
  ['T works. Can I see it in LA?'],
];

describe('which time a buyer picked (#406)', () => {
  it.each([
    ['Thursday at 1 works', 'Thursday 1:00 PM'],
    ['Thursday at 1:00 works', 'Thursday 1:00 PM'],
    ['thurs 1 works for me', 'Thursday 1:00 PM'],
    ['1pm works', 'Thursday 1:00 PM'],
    ['1 works', 'Thursday 1:00 PM'],
    ['10 works for me', 'Thursday 10:00 AM'],
    ['Thursday at 1', 'Thursday 1:00 PM'],
    ['1:00', 'Thursday 1:00 PM'],
    ['I can come Thursday at 10 am', 'Thursday 10:00 AM'],
    ['Ok Thursday the 10th at 1', 'Thursday 1:00 PM'],
    ['Ok Thursday at 1, my cell is 972-555-0143', 'Thursday 1:00 PM'],
    ['Friday at 4 works better', 'Friday 4:00 PM'],
    ['Yes 1pm Thursday', 'Thursday 1:00 PM'],
    ['I’ll be there Thursday at 1', 'Thursday 1:00 PM'],
    ['Let’s do 1', 'Thursday 1:00 PM'],
    ['Thursday at 1. Mike Reyes 972-555-0143', 'Thursday 1:00 PM'],
    ['Thursday, December 10 at 1:00 PM CST works', 'Thursday 1:00 PM'],
    // A refusal of something else in the same message (second review of PR #407).
    ['10 is too early, Thursday at 1pm works. John Smith 972-555-0143', 'Thursday 1:00 PM'],
    ['I get off at 12 so Thursday at 1pm works', 'Thursday 1:00 PM'],
    ['Thursday at 1pm works, I might bring my wife', 'Thursday 1:00 PM'],
    ['Busy in the morning but Thursday at 1pm works', 'Thursday 1:00 PM'],
  ])('%s -> %s', (buyer, expected) => expect(picks(buyer)).toEqual([expected]));

  it.each([
    ['Thursday after 1 works'],
    ['ok I work until 1'],
    ['Thursday at 1 or 4 works'],
    ['Ok Thursday the 17th at 1'],
    ['ok next Thursday at 1'],
    ['tomorrow at 1'],
    ['Thursday at 1 does not work'],
    ['Is Thursday at 1 ok?'],
    ['Thursday at 3 works'],
    ['3 works'],
    ['ok I have 1 kid'],
    ['ok so $1 down'],
    ['Thursday works'],
    ['Yes that works'],
    ['ok thanks'],
    ['972-555-0143'],
    // The same refusals with am/pm and an agreeing word (review of PR #407).
    ['Next Thursday at 1pm works, John Smith 972-555-0143'],
    ['Ok Thursday the 17th at 1pm'],
    ['Thursday after 1pm works'],
    ['Ok Thursday before 1pm'],
    ['Thursday at 10am or 1pm works'],
    ['Ok tomorrow, not Thursday at 1pm'],
    // A refusal is never a pick, with a straight, a curly or no apostrophe.
    ["I can't do Thursday at 1"],
    ['I can’t do Thursday at 1'],
    ['i cant do thursday at 1'],
    ['Thursday at 1 won’t work'],
    ['Thursday at 1pm doesn’t work, ok'],
    ['10 is too early'],
    ["I'm busy Thursday at 10"],
    ['I get off at 1'],
    ['ok I get off at 1'],
    ['ok I am busy Thursday at 1'],
    ['My wife works Thursday at 1'],
  ])('%s picks nothing', (buyer) => expect(picks(buyer)).toEqual([]));

  // #550: the buyer who brings a car (a trade-in) picks a time in these words.
  it.each([
    ['I can bring it in Thursday at 1:00 PM.'],
    ['I can bring the car Thursday at 1:00 PM'],
    ['I can bring it Thursday at 1'],
    ["I'll bring it in Thursday at 1"],
    ['I’ll bring my truck by Thursday at 1'],
    ['We can bring our trade-in Thursday at 1pm. Thank you'],
    ['Thursday at 1pm I will bring it in'],
  ])('%s -> the offered time', (buyer) => expect(picks(buyer)).toEqual(['Thursday 1:00 PM']));

  it.each([
    ["I can't bring it in Thursday at 1:00 PM"],
    ['I can’t bring the car Thursday at 1:00 PM'],
    ['I cant bring it in Thursday at 1:00 PM'],
    ["I won't bring it in Thursday at 1:00 PM"],
    ['I might bring it in Thursday at 1:00 PM'],
    ['I may bring it in Thursday at 1:00 PM'],
    ['Maybe I can bring it in Thursday at 1:00 PM'],
    ['I think I can bring it in Thursday at 1:00 PM'],
    ['If I can bring it in Thursday at 1:00 PM'],
    ['I can bring it in Thursday at 1:00 PM if the price is right'],
    ['Can I bring it in Thursday at 1:00 PM?'],
    // Phones leave the question mark out.
    ['Can I bring it in Thursday at 1:00 PM'],
    // Someone else brings a car: a delivery, or a person who has not agreed.
    ['Can you bring the car to me Thursday at 1:00 PM'],
    ['You can bring it to me Thursday at 1:00 PM'],
    ['Bring the car to me Thursday at 1:00 PM'],
    ['My wife can bring it in Thursday at 1:00 PM'],
    ['I can bring it in after 1:00 PM Thursday'],
    ['I can bring it in Thursday at 10:00 AM or 1:00 PM'],
    // Listed, but not offered: a pick of it needs an agreeing word, as before.
    ['I can bring it in Friday at 4:00 PM'],
    ['I can bring it in Thursday at 3:00 PM'],
  ])('%s picks nothing (#550)', (buyer) => expect(picks(buyer)).toEqual([]));

  // #554 (D101): a question never agrees, with or without its question mark. T is the offered Thursday at 1:00 PM.
  const asT = (words: string) => words.replace(/\bT\b/g, 'Thursday at 1:00 PM');
  it.each([
    ['Can I come in T'],
    ['Could we come by T'],
    ['Can we make it T'],
    ['Is T ok'],
    ['Does T work'],
    ['Would T be ok'],
    ['Hi, can I come in T'],
    ['T is that ok'],
    ['I can come T, is that ok'],
    ['T can I come'],
    ['How about T, ok'],
    ['ok if I come in T'],
    ['Let me know if T works'],
    ['I was wondering if T works'],
    // Mixed messages. "Yes" or "ok" before a question may only answer the last message, so the time is not settled.
    ['Yes, can I come in T'],
    ['Ok can I come T'],
    ['Yes. Can I come in T'],
    // The pick and the question in one sentence: not clear enough, the same as with the question mark.
    ['T works can I test drive it'],
    ['T works can I test drive it?'],
    ['T works, do you take trades'],
    ['T works, do you take trades?'],
    ['T works is the car still available'],
    // Spanish has no word order of its own for a question, so "Puedo ir T" may be one: it is read as a question.
    ['Puedo ir T'],
    ['¿Puedo ir T?'],
    ['Hola, podemos ir T'],
    ['Puedo ir T, está bien'],
  ])('"%s" is a question and picks nothing (#554)', (words) => expect(picks(asT(words))).toEqual([]));

  it.each([
    ['I can come T'],
    ['I can bring it in T'],
    ['T works'],
    ['T is ok'],
    ['T ok'],
    ['Ok T'],
    ['T is good for me'],
    ['Yes I can come in T'],
    ['Yes I can, I will be there T'],
    ['Can do T'],
    ['Will be there T, ok'],
    ['T works for me, let me know what to bring'],
    ["T works, I'll let you know if I'm running late"],
    ['T works, let me know if anything changes'],
    // In Spanish a "sí" or "yo" before it makes it a statement.
    ['Sí, puedo ir T'],
    ['Yo puedo ir T'],
    ['T me funciona'],
  ])('"%s" is a statement and picks the time (#554)', (words) => expect(picks(asT(words))).toEqual(['Thursday 1:00 PM']));

  // Case B: a separate sentence takes the time, and the question beside it is about the visit or about something else.
  it.each([
    ['T works. Can we check the VIN and history when I come in?'],
    ['T works. Can we check the VIN and history when I come in'],
    ['Can we check the VIN and history when I come in? T works.'],
    ['T works. Can I test drive it when I come in?'],
    ['T works. Can I test drive it?'],
    ['T works. Can my mechanic look at it when we get there?'],
    ['T works. Can we do the paperwork while I am there?'],
    ['T works. What should I bring?'],
    ['T works. What should I bring when I come in?'],
    ['T works. Do you take trades?'],
    ['T works. Do you take trades'],
    ['T works. When I come in can I test drive it?'],
    ['T works. Who do I ask for when I get there?'],
    ['T works. Where are you located?'],
    ['T works. Is the title clean?'],
    ['T works. Can I pay cash?'],
    ['I can come T. Can I test drive it when I come in?'],
    ['T me funciona. ¿Puedo manejarlo cuando llegue?'],
  ])('"%s" picks the time (#554)', (words) => expect(picks(asT(words))).toEqual(['Thursday 1:00 PM']));

  // The question could change the time, or whether the buyer comes.
  it.each([
    ['T works, but can I come later?'],
    ['T works. Or can I come Saturday?'],
    ['T works. Or can I come Saturday'],
    ['T works?'],
    ['T works. Are you open then?'],
    ['T works. Will it still be available then?'],
    ['T works. Will it be on the lot when I come in?'],
    ['T works. Will the car be ready when I get there?'],
    ['T works. Will it be sold when I come in?'],
    ['T works. Is it sold?'],
    ['T works. Does it matter when I come in?'],
    ['T works. Can you tell me when I come in?'],
    ['T works. Can I reschedule?'],
    ['T works. Could we move it?'],
    ['T works. What if I get there late?'],
    ['T works. Can I come when I get off?'],
    ['T works. Is there another time?'],
    ['T works. Is the price negotiable?'],
    ['T works. Can you deliver it?'],
    ['T works. Do I need an appointment?'],
    ['T works. What are your hours?'],
    ['T me funciona. ¿Puedo ir más tarde?'],
    ['T me funciona. ¿Está disponible todavía?'],
    // A topic that is not known to leave the visit alone.
    ['T works. Can I think about it?'],
    ['T works. Can I check with my wife?'],
    ['T works. Are you sure?'],
    ['T works. Right?'],
    ['T works. Would you take an offer?'],
    ['T works. Can you bring it to me?'],
    ['T works. Can we meet somewhere else?'],
    ['T works. Is it worth the drive?'],
    ['T works. Has anyone else looked at it?'],
    ['T works. Can I send my brother?'],
    ['T works. Can I test drive it when I come in Friday?'],
    ['T works. Can I test drive it when I get off work?'],
    // Only the question is left beside no pick.
    ['Can I test drive it when I come in?'],
    // A condition is no agreement (it was one before #554).
    ['T works if the price is right'],
    ['T works. If the price is right'],
    ['T works unless it sells'],
    ['T works as long as it has a clean title'],
    ['T works depending on the price'],
    ['T works once I sell mine'],
  ])('"%s" picks nothing (#554)', (words) => expect(picks(asT(words))).toEqual([]));

  // Third review of PR #557: the periods of "p.m." end no sentence, unless a new one clearly starts after them.
  const asPm = (words: string, pm: string) => words.replace(/\bT\b/g, `Thursday at 1 ${pm}`);
  it.each(
    ['p.m.', 'P.M.', 'pm.', 'p.m', 'p. m.'].flatMap((pm) =>
      [
        'T can I test drive it',
        'T can I test drive it?',
        'T, can I test drive it',
        'T can we do the paperwork',
        'T would I need insurance',
        'T will the title be clean',
        'Is T ok',
        'Can I come in T',
        'T is ok?',
        'T is that ok',
        'T works. Or can I come Saturday?',
      ].map((words) => [words, pm] as const),
    ),
  )('"%s" with T in "%s" picks nothing (review of PR #557)', (words, pm) => expect(picks(asPm(words, pm))).toEqual([]));

  it.each(
    ['p.m.', 'P.M.', 'pm.', 'p.m', 'p. m.'].flatMap((pm) =>
      ['T', 'T is ok', 'T Is ok', 'T is good', 'Yes, T is perfect for me', 'T is fine with me', 'T works', 'T Works for me', 'I can come T', 'T I will be there', 'T works. Can I test drive it when I come in?'].map((words) => [words, pm] as const),
    ),
  )('"%s" with T in "%s" picks the time (review of PR #557)', (words, pm) => expect(picks(asPm(words, pm))).toEqual(['Thursday 1:00 PM']));

  it.each([
    ['THURSDAY AT 1 P.M. CAN I TEST DRIVE IT', []],
    ['THURSDAY AT 1 P.M. IS OK', ['Thursday 1:00 PM']],
    // A new sentence after the time: the pick stands by itself, like "Thursday at 1. Can I test drive it?".
    ['Thursday at 1 p.m. Can I test drive it?', ['Thursday 1:00 PM']],
    ['Thursday at 1 p.m.\ncan I test drive it?', ['Thursday 1:00 PM']],
    ['Thursday at 1 p.m. ¿Puedo manejarlo?', ['Thursday 1:00 PM']],
  ])('"%s" -> %j (review of PR #557)', (buyer, expected) => expect(picks(buyer)).toEqual(expected));

  // A safe topic with a time or place in other words may still move the visit.
  it.each([
    ['T works. Can I see it now?'],
    ['T works. Can I see it right now?'],
    ['T works. Can I see it asap?'],
    ['T works. Can I see it in a bit?'],
    ['T works. Can I see it at two?'],
    ['T works. Can I test drive it at lunch?'],
    ['T works. Can I test drive it at my house?'],
    ['T works. Can I see it at your other location?'],
    ['T works. Can you drive it over?'],
    ['T works. Can you drive it to us?'],
  ])('"%s" picks nothing (review of PR #557)', (words) => expect(picks(asT(words))).toEqual([]));

  // #560: every word of the question must be known to leave the visit alone. A time or place in any other word may move it.
  it.each([
    ...MOVES_IT,
    ['T works. Can I see it immediately?'],
    ['T works. Can I see it at once?'],
    ['T works. Can I test drive it over lunch?'],
    ['T works. Can you drive it down?'],
    ['T works. ¿Puedo verlo y manejarlo ahorita?'],
    // Words on no list: a town, a misspelt day, a made-up time.
    ['T works. Can I see it in Plano?'],
    ['T works. Can I test drive it tmrrw?'],
    ['T works. Can I see it by noonish?'],
    ['T works. Can I see it when the kids are out of school?'],
    ['T works. Can my mechanic look at it at his shop?'],
    ['T works. Can I pay cash and have it dropped off?'],
    ['T works. ¿Puedo manejarlo en Plano?'],
    ['T works. Can I see it by one?'],
    ['T works. ¿Puedo manejarlo a la una?'],
    // The car goes to the buyer, or someone else comes.
    ['T works. Can you send the car with the paperwork?'],
    ['T works. Can I do the application and you send the car?'],
    ['T works. Can you take the truck to the address?'],
    ['T works. Can you show me the car at the address on my license?'],
    ['T works. Can I send my wife to look at it?'],
    ['T works. ¿Puede llevar el carro a mi dirección?'],
    ['T works. ¿Me lo puede traer con los papeles?'],
    // Safe words that name a place in this order (review of PR #561).
    ["T works. Can I see it where I'm located?"],
    ['T works. Can I see it at the address on my license?'],
    ['T works. Can you run it over to the address?'],
    ['T works. Can my wife go look at it?'],
    ['T works. Do I need to go in to sign the papers?'],
    ['T works. ¿Puedo manejarlo en mi dirección?'],
    // The car comes to the buyer, as buyers type it (second review of PR #561).
    ...['Can u bring it?', "Can y'all bring it?", 'Can you guys bring it?', 'Can you just bring it?', 'Could you please bring it?', 'Can u bring the truck?', "Can y'all send the truck, I'll pay cash?", 'Can you guys please send it with the papers?', 'Can you drive it out?', 'Can we make it my address?', 'What about my address?', '¿Lo puede traer con los papeles?', '¿Lo pueden llevar y pagar en efectivo?', '¿Lo puede llevar a la dirección?',
      // With other words in between (third review).
      '¿Me lo puede por favor traer con los papeles?', '¿Me lo puede manejar a la dirección?', '¿Lo puede por favor traer con los papeles?', '¿Puede por favor traer el carro con los papeles?', 'Can you also bring it?', 'Can your guys bring it?', 'Can your mechanic bring it?', 'Can you send me the car with the paperwork?', 'Can you still bring the car and the title?'].map((q) => [`T works. ${q}`]),
    // Every word is known, but not in this order.
    ['T works. Can I see it in there or do I need to go to the address?'],
    ['T works. Can I do the test drive there and not come?'],
  ])('"%s" picks nothing (#560)', (words) => expect(picks(asT(words))).toEqual([]));

  it('a place in front of a preposition is never harmless, whatever the place is (review of PR #561)', () => {
    const starts = ['Can I test drive it', 'Can I see it', 'Can we look at it', 'Can my mechanic look at it', 'Can we do the paperwork', 'Can you show me the car', 'Can I sign the papers', 'Can I get it inspected'];
    const places = ['my address', 'our address', 'the address', 'my mechanic', 'the mechanic', 'my bank', 'my', 'LA', 'MI', 'DE', 'AL', 'ID', 'ME', 'one', 'two'];
    const picked = starts.flatMap((start) => ['at', 'by', 'in', 'to', 'near', 'from', 'over at', 'over to', 'up in', 'up by', 'out by', 'out in'].flatMap((prep) => places.map((place) => asT(`T works. ${start} ${prep} ${place}?`)))).filter((words) => picks(words).length > 0);
    expect(picked).toEqual([]);
  });

  it.each([
    ['T works. Can I see the Carfax?'],
    ['T works. Can we check the VIN and go over the history when I come in?'],
    ['T works. Can I check it out?'],
    ['T works. Can you put me in touch with the finance guy? I have bad credit', []],
    ['T works. Can I pay in cash?'],
    ['T works. Can you guys send me the Carfax?'],
    ['T works. Can u send the VIN?'],
    ['T works. Should I bring the title?'],
    ['T works. What do you need me to bring?'],
    ['T works. Do you want me to bring my title?'],
    ['T works. Can you tell me what to bring?'],
    ['T works. ¿Me puede mandar el título?'],
    ['T works. Can I take it out for a test drive?'],
    ['T works. Can I pay with Zelle?'],
    ['T works. Is there any damage in the pictures?', []],
    ['T works. Can you send me a link to the application?'],
    ['T works. What do I need to bring to apply?'],
    ['T works. Do I need insurance to test drive it?'],
    ['T works. Can you send me the Carfax?'],
    ['T works. Can you send me pictures of the interior?'],
    ['T works. Does it have a clean title?'],
    ['T works. Has it been in any accidents?'],
    ['T works. How many miles are on it?'],
    ['T works. How many owners has it had?'],
    ['T works. Does it have leather seats and a camera?'],
    ['T works. Do I need to bring my license and insurance?'],
    ['T works. What documents do I need?'],
    ['T works. What do I need to bring for financing?'],
    ['T works. Can I bring my trade in?'],
    ['T works. Can my wife test drive it too?'],
    ['T works. Does it come with two keys?', []],
    ['T works. What is the address?'],
    ["T works. What's the address?"],
    ['T works. Can I get the VIN please?'],
    ['T works. Is it still under warranty?', []],
    ['T works. Can I finance it with bad credit?'],
    ['T works. Do you guys do financing?'],
    ['T works. What color is the interior?'],
    ['T works. Can I look under the hood?'],
    ['T works. Is the engine original?'],
    ['T works. Can I drive it by myself?'],
    ['T works. Can I drive it on the highway?'],
    ['T works. Can I test drive the Tacoma?'],
    ['T works. What address do I go to?'],
    // Safe to ask, but they stay questions: a word in them may also name a time or a place.
    ['T works. Can I see the Carfax now?', []],
    ['T works. Can I sign at home?', []],
    ['T works. Can I sign the papers there?', []],
    ['T works. ¿Dónde están ubicados?'],
    ['T works. ¿Aceptan efectivo?'],
    ['T works. ¿Qué documentos necesito?'],
    ['T works. ¿Tiene título limpio?'],
    ['T works. ¿Cuántas millas tiene?'],
    ['T works. ¿Cuál es la dirección?'],
  ] as [string, string[]?][])('"%s" leaves the pick as it is, or stays a question on purpose (#560)', (words, expected = ['Thursday 1:00 PM']) => expect(picks(asT(words))).toEqual(expected));

  // Review of PR #557: the time as buyers type it, and other words for "you" and "can I".
  it.each([
    ['Is 1pm ok'],
    ['Is 1pm Thursday ok'],
    ['Is 10 ok'],
    ['Is 10:00 ok'],
    ['Is 1 ok'],
    ['Would 1pm be ok'],
    ['Will Thursday at 1 be ok'],
    ['Do u think Thursday at 1 works'],
    ['Ok can u do Thursday at 1'],
    ['Ok can me and my wife come Thursday at 1'],
    ['Is coming Thursday at 1 ok'],
    ['Ok to come in Thursday at 1'],
    ['Thursday at 1 works for you'],
    ['Hows 1pm, ok'],
    ['You free at 1, ok'],
    ['U ok with 1pm'],
    ['1pm works right'],
    ['1pm works, correct'],
    ['1pm works wdyt'],
    ["Are y'all ok with Thursday at 1"],
    ['Do y’all think 1pm works'],
    ["Ok can y'all do 1pm"],
    ['R u ok with 1pm'],
    ['Is around 1 ok'],
    ['Would around 1pm be ok'],
    ['Is a 1pm visit ok'],
    ['Is Dec 10 at 1pm ok'],
    ['Thursday at 1 ok to come in'],
    ['Thursday at 1 works on your end'],
    // Spanish "Is Thursday at 1 ok" and "Ok, Thursday at 1" are the same words without their marks.
    ['Está bien el jueves a la 1'],
    // A condition, a refusal or a hedge inside the question beside the pick.
    ['Thursday at 1 works. Is the title clean, if not forget it?'],
    ["Thursday at 1 works. Can I test drive it first, if not I'll pass?"],
    ['Thursday at 1 works. Does it have a clean title otherwise I will pass'],
    ['Thursday at 1 works. Can I check and let you know?'],
    ["Thursday at 1 works. What's the least you'd take cash?"],
  ])('"%s" picks nothing (review of PR #557)', (words) => expect(picks(words)).toEqual([]));

  it.each([['Hayden Smith, Thursday at 1 works'], ['Will Martin. Thursday at 1 works'], ['1pm is ok'], ['1pm works for me'], ['Ok Thursday at 1, ok to text 972-555-0143'], ['Sí, está bien el jueves a la 1'], ['Está bien, el jueves a la 1'], ['Thursday at 1 works. Can I check the VIN?']])('"%s" picks the time (review of PR #557)', (words) =>
    expect(picks(words)).toEqual(['Thursday 1:00 PM']),
  );

  it('a harmless question beside a plain yes to the only time offered undoes nothing, and a question mark never does more than its word order (#554)', () => {
    const one = 'Would Thursday at 1:00 PM work?';
    expect(picks('Yes that works. Can I test drive it when I come in?', one)).toEqual(['Thursday 1:00 PM']);
    expect(picks('Yes. Can I come in later', one)).toEqual([]);
    expect(picks('Can I test drive it when I come in', one)).toEqual([]);
  });

  it('an hour alone counts only against the times just offered, and a time that was not offered needs an agreeing word', () => {
    expect(picks('1 works', null)).toEqual([]);
    expect(picks('4 works')).toEqual([]);
    expect(picks('Friday at 4')).toEqual([]);
  });

  it('Spanish weekdays are read, so an hour never lands on another day', () => {
    const oferta = 'Sí, todavía está disponible. ¿Le funciona el jueves a las 10:00 AM o a la 1:00 PM?';
    for (const offer of [OFFER, oferta]) {
      expect(picks('El jueves a las 10 está bien', offer)).toEqual(['Thursday 10:00 AM']);
      expect(picks('a la 1 está bien', offer)).toEqual(['Thursday 1:00 PM']);
      expect(picks('El viernes a las 10', offer)).toEqual([]);
      expect(picks('El miércoles a las 10 está bien', offer)).toEqual([]);
      expect(picks('El jueves después de la 1', offer)).toEqual([]);
      expect(picks('mañana a las 10', offer)).toEqual([]);
      expect(picks('El próximo jueves a las 10', offer)).toEqual([]);
      expect(picks('tmrw at 10', offer)).toEqual([]);
      expect(picks('El jueves 10 de diciembre', offer)).toEqual([]);
      expect(picks('El jueves 10 de diciembre a la 1', offer)).toEqual(['Thursday 1:00 PM']);
      expect(picks('El jueves a las 10 es muy temprano', offer)).toEqual([]);
    }
  });

  it('a yes to one offered time never books it when the buyer names another', () => {
    const one = 'Would Thursday at 1:00 PM work?';
    expect(picks('Yes that works', one)).toEqual(['Thursday 1:00 PM']);
    expect(picks('Ok but Saturday works better', one)).toEqual([]);
    expect(picks('Sure, after 5pm works', one)).toEqual([]);
    expect(picks('Ok tomorrow is better', one)).toEqual([]);
    expect(picks('Sure, tmrw works', one)).toEqual([]);
  });
});

describe('"today" and "tomorrow" are read as dates (#406)', () => {
  // Wednesday, December 9, 11:30 PM in Chicago: already Thursday in UTC.
  const now = Date.parse('2026-12-10T05:30:00Z');
  const on = (text: string, sentAt = '2026-12-10T05:29:00Z', dealer = OFFER) => picks(withDates(text, sentAt, now, 'America/Chicago'), dealer);

  it('the dealership\'s day decides, and another day is still refused', () => {
    expect(on('tomorrow at 1 works')).toEqual(['Thursday 1:00 PM']);
    expect(on('tmrw at 10')).toEqual(['Thursday 10:00 AM']);
    expect(on('mañana a la 1 está bien')).toEqual(['Thursday 1:00 PM']);
    expect(on('today at 1 works')).toEqual([]);
    expect(on('Ok tomorrow works', undefined, 'Would Thursday at 1:00 PM work?')).toEqual(['Thursday 1:00 PM']);
    expect(on('Ok tomorrow works', undefined, 'Would Friday at 10:00 AM work?')).toEqual([]);
  });

  it('a message from another day is never read this way', () => {
    expect(on('tomorrow at 1 works', '2026-12-09T05:00:00Z')).toEqual([]);
    expect(on('tomorrow at 1 works', 'Wed 11:29 PM')).toEqual([]);
  });
});

describe('a reply never says a visit is set when nothing is booked (#406)', () => {
  const grounding = (slots: GhlSlot[]): Grounding => ({ vehicle: null, timezone: 'America/Chicago', hours: 'Mon-Sat 8:30 AM to 9:00 PM', slots, contact: { hasPhone: true, hasEmail: false } });
  const failure = (text: string, booked = false, slots = LISTED) =>
    firstFailure(checkDraft(text, { grounding: grounding(slots), instructions: '', conversation: [], booked, ...(booked ? { bookSlotStart: THU13.start } : {}), maxDraftChars: 600 }))?.name ?? null;

  it.each([
    ['You are all set for Thursday, December 10 at 1:00 PM.'],
    ["You're set for Thursday at 1:00 PM."],
    ['You are good to go for Thursday at 1:00 PM.'],
    ['I have you down for Thursday at 1:00 PM.'],
    ["We've got you down for Thursday at 1:00 PM."],
    ['I put you on the calendar for Thursday at 1:00 PM.'],
    ['Thursday at 1:00 PM is locked in.'],
    ['Booked for Mike Reyes, Thursday at 1:00 PM.'],
    ["Thank you. It's set for Thursday at 1:00 PM."],
    ['Thank you. See you Thursday at 1:00 PM.'],
    ['Thank you Mike. We will see you then.'],
    ['Gracias. Su cita está confirmada.'],
    ['Listo, su visita quedó agendada.'],
    ['I have you scheduled for Thursday, December 10 at 1:00 PM.'],
    ['I have you confirmed for Thursday, December 10 at 1:00 PM.'],
    ['I scheduled you for Thursday, December 10 at 1:00 PM.'],
    ['Your visit on Thursday, December 10 at 1:00 PM is set.'],
    ['Looking forward to seeing you Thursday.'],
    ['Thank you Mike, you are all set.'],
    ['I have you down for Thursday at 1:00 PM, what is your full name?'],
    ['Mike Reyes, quedó agendado para el jueves 10 de diciembre a la 1:00 PM.'],
    ['Su visita está reservada para el jueves.'],
    ["You're all set!"],
    // A courtesy after the claim does not take it back (third review of PR #407).
    ['You are all set for Thursday, December 10 at 1:00 PM, let me know if anything changes.'],
    ['I have you down for Thursday at 1:00 PM, let me know if that changes.'],
    ['You are all set, let me know if anything changes.'],
    ['You are set for Thursday at 1:00 PM if your wife wants to come too.'],
    ['Listo, quedó agendado.'],
    ['Quedó reservado para mañana a la 1:00 PM.'],
    ['I was able to get you booked for Thursday at 1:00 PM.'],
    ['Gracias. Nos vemos el jueves.'],
    ['Le esperamos el jueves.'],
  ])('stopped: %s', (text) => expect(failure(text)).toBe('BOOKING_CLAIM_WITHOUT_BOOKING'));

  it.each([
    ['Sounds good. Thursday, December 10 at 1:00 PM works. What is your full name and cell number so I can hold it?'],
    ['Would Thursday at 10:00 AM or 1:00 PM work to come look?'],
    ['We would love to have you in. Can we see you Thursday at 10:00 AM or 1:00 PM?'],
    ['We have it here. Can you come Thursday at 1:00 PM?'],
    ['We are fully booked for Saturday. Can you come Thursday at 1:00 PM?'],
    ['Todavía no está confirmada. ¿Cuál es su número?'],
    // Not about a visit, or not yet (second review of PR #407).
    ['Just a valid license and you are good to go. Would Thursday at 10:00 AM or 1:00 PM work?'],
    ['If you have a license, you are all set. Would Thursday at 1:00 PM work?'],
    ['If you are set on white, we have it. Can you come Thursday at 1:00 PM?'],
    ['The price is locked in. It is set by our managers. Can you come Thursday at 1:00 PM?'],
    ['Once I have your cell number you are set for Thursday at 1:00 PM.'],
    ['Can I put you down for Thursday at 1:00 PM?'],
    ['No appointment is set yet. What is your cell number?'],
    ['Ese está apartado por otro cliente. ¿Puede venir el jueves a la 1:00 PM?'],
    ['El carro está programado para salir hoy.'],
    ['We are all set up for trade-ins. Can you come Thursday at 1:00 PM?'],
    ['Have you scheduled a test drive before?'],
    ['For Thursday, just bring your license and you are good to go. Does 10:00 AM or 1:00 PM work better?'],
    ['Thursday, December 10 at 1:00 PM works. What is your full name and cell number so I can get you booked for it?'],
    ['Thursday, December 10 at 1:00 PM works. What is your full name and cell number so I can put you down for it?'],
    ['Thursday, December 10 at 1:00 PM works. What is your full name and cell number so I can get it locked in?'],
    ['Thursday, December 10 at 1:00 PM works. Send me your name and cell number and I will put you down for it.'],
    ['Thursday, December 10 at 1:00 PM works. What is your cell number to get you booked for it?'],
    ['I can get you booked for Thursday, December 10 at 1:00 PM once I have your full name.'],
  ])('allowed: %s', (text) => expect(failure(text)).toBeNull());

  it('the same words are allowed when the time is booked, and "see you then" stays allowed without a calendar', () => {
    expect(failure('You are all set for Thursday, December 10 at 1:00 PM. See you then.', true)).toBeNull();
    expect(failure('Sounds good. See you then.', false, [])).toBeNull();
  });

  it('a promise without asking for anything is still a claim', () => {
    expect(failure('Sounds good. I will put you down for Thursday at 1:00 PM.')).toBe('BOOKING_CLAIM_WITHOUT_BOOKING');
  });

  it('a visit that stands from an earlier turn may be spoken of, only at its own time', () => {
    const standing = (text: string) =>
      firstFailure(checkDraft(text, { grounding: grounding(LISTED), instructions: '', conversation: [], booked: false, standing: THU13.start, maxDraftChars: 600 }))?.name ?? null;
    for (const t of ["You're welcome, John. See you Thursday!", 'See you then!', "You're all set.", 'You are booked for Thursday, December 10 at 1:00 PM.', 'See you tomorrow!', 'Would Friday at 10:00 AM work better?']) expect(standing(t), t).toBeNull();
    expect(standing('You are all set for Friday, December 11 at 10:00 AM.')).toBe('WRONG_BOOKED_TIME');
    expect(standing('See you Friday!')).toBe('WRONG_BOOKED_TIME');
  });
});

// ---- whole turns ----

let h: CrmHarness;
let fake: FakeModel;
let runtime: ConversationRuntime;
let seq = 0;
const accounts: string[] = [];

describe('wordings left open by the reviews of #407, read without a turn (#408)', () => {
  it('item 1: a pick that "is better" agrees to that time', () => {
    expect(picks('Actually Thursday at 1pm is better')).toEqual(['Thursday 1:00 PM']);
    expect(picks('Thursday at 1pm would be better for me')).toEqual(['Thursday 1:00 PM']);
    expect(picks('1pm is better')).toEqual(['Thursday 1:00 PM']);
    // Unchanged: a question, a refusal, a day without a listed time.
    expect(picks('Is Thursday at 1pm better?')).toEqual([]);
    expect(picks('Thursday at 1pm is not better')).toEqual([]);
    expect(picks('Friday is better')).toEqual([]);
    expect(picks('Thursday at 3 is better')).toEqual([]);
  });

  it('item 7: "buddy" speaks to the dealership; only "my buddy" is someone else', () => {
    expect(movesFrom("Sorry buddy, can't make it Thursday", THU13)).toBe(true);
    expect(movesFrom("Sorry friend, can't make it Thursday", THU13)).toBe(true);
    // Unchanged: somebody else cannot come.
    expect(movesFrom("Sorry my buddy is sick, can't make it Thursday", THU13)).toBe(false);
    expect(movesFrom("My wife is busy, can't come Thursday", THU13)).toBe(false);
    expect(movesFrom("She is busy, can't come Thursday", THU13)).toBe(false);
  });

  it('item 11: a sent time that cannot be from the day the cloud first saw the message is an earlier day', () => {
    const tz = 'America/Chicago';
    const seen = Date.parse('2026-12-10T15:05:00Z'); // Thursday, 9:05 AM in Chicago
    expect(daysBeforeSeen('8:31 PM', seen, tz)).toBe(1);
    expect(daysBeforeSeen('8:31 AM', seen, tz)).toBe(0);
    expect(daysBeforeSeen('9:07 AM', seen, tz)).toBe(0);
    expect(daysBeforeSeen('20:31', seen, tz)).toBe(1);
    expect(daysBeforeSeen('Wed 8:31 PM', seen, tz)).toBe(1);
    expect(daysBeforeSeen('Thu 8:31 AM', seen, tz)).toBe(0);
    expect(daysBeforeSeen('Monday 8:31 AM', seen, tz)).toBe(3);
    expect(daysBeforeSeen('Yesterday at 8:31 AM', seen, tz)).toBe(1);
    expect(daysBeforeSeen('just now', seen, tz)).toBe(0);
    expect(daysBeforeSeen(null, seen, tz)).toBe(0);
    // "Tomorrow at 1 works", written Wednesday 8:31 PM and first seen on Thursday: not Friday, and no pick of today's times.
    const sentAt = new Date(seen - daysBeforeSeen('8:31 PM', seen, tz) * 86_400_000).toISOString();
    expect(withDates('Tomorrow at 1 works', sentAt, seen, tz)).toBe('Tomorrow at 1 works');
    expect(withDates('Tomorrow at 1 works', new Date(seen).toISOString(), seen, tz)).toBe('Friday, December 11 at 1 works');
  });

  it('item 13: the opening hours are no offer, also when a free time starts on one of them', () => {
    const SAT9 = slot('2026-12-12T09:00:00-06:00', 'Saturday, December 12 at 9:00 AM CST');
    const hours = 'Monday to Saturday, 9:00 AM to 7:00 PM';
    const listed = [...LISTED, SAT9];
    const thread = [
      { from: 'dealer' as const, text: OFFER },
      { from: 'buyer' as const, text: 'What are your hours?' },
      { from: 'dealer' as const, text: `We are open ${hours}. Does one of those times work?` },
    ];
    expect(offerIn(thread, listed, hours)).toBe(OFFER);
    expect(agreesTo('1 works', thread[2]!.text, THU13, listed, offerIn(thread, listed, hours))).toBe(true);
    // Unchanged: a free time on an opening hour that is offered is an offer.
    const offer = 'I have Saturday at 9:00 AM. Does that work?';
    expect(offerIn([...thread, { from: 'dealer' as const, text: offer }], listed, hours)).toBe(offer);
    const two = 'I have Saturday at 9:00 AM or Thursday at 1:00 PM. Which one works?';
    expect(offerIn([...thread, { from: 'dealer' as const, text: two }], listed, hours)).toBe(two);
  });

  it('item 15: "put 10 down" is money, not ten o\'clock', () => {
    expect(picks('Ok I can put 10 down')).toEqual([]);
    expect(picks('ok 10 grand')).toEqual([]);
    // Unchanged.
    expect(picks('Ok 10 works')).toEqual(['Thursday 10:00 AM']);
    expect(picks('Ok put me down for 10')).toEqual(['Thursday 10:00 AM']);
  });
});

describe('the runtime holds and books the agreed time when the model leaves it out (#406)', () => {
  beforeAll(async () => {
    h = await openCrmHarness();
    fake = await startFakeModel();
    const credentialDir = join(process.env['TEMP'] ?? tmpdir(), `bk406-cred-${process.pid}-${Date.now()}`);
    mkdirSync(credentialDir, { recursive: true });
    writeFileSync(join(credentialDir, 'model.key'), 'sk-fake-406\n');
    runtime = { adapter: createModelAdapter({ api: 'anthropic', baseUrl: fake.baseUrl, credentialDir, allowLoopbackHttp: true }), runner: h.runner() };
    h.t.cloud.ghl!.pilotLeads = true;
    h.t.cloud.ghl!.assistantRealWrites = true;
    const g = await createConfigDraft(h.t.cloud, h.t.admin, {
      dealershipId: null,
      content: { instructions: 'Be short.', settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' }, exampleSets: [], replays: [] },
    });
    await activateConfigVersion(h.t.cloud, h.t.admin, g.version_id, { reviewNote: '#406 test configuration.' });
  });
  afterEach(() => expect(h.txCalls).toEqual([]));
  afterAll(async () => {
    await fake?.close();
    await h?.close();
  });

  const binding = (l: Lead) => ({ tenantId: l.tenantId, dealershipId: l.dealershipId, accountId: l.accountId, externalThreadId: l.threadId });
  const at = (n: number) => `2026-11-13T10:${String(n).padStart(2, '0')}:00Z`;
  const national = (e164: string) => `${e164.slice(2, 5)}-${e164.slice(5, 8)}-${e164.slice(8)}`;
  const said = (s: GhlSlot) => /^(\w+)\b.*?(\d{1,2}:\d{2}\s?[AP]M)/i.exec(s.display)!;
  const held = async (l: Lead) => (await h.db.one<{ s: string | null }>('SELECT booking_hold_slot_start AS s FROM leads WHERE lead_id = $1', [l.leadId]))!.s;
  const status = async (l: Lead) => (await h.db.one<{ status: string }>('SELECT status FROM leads WHERE lead_id = $1', [l.leadId]))!.status;
  const booked = async (l: Lead) => (await h.db.query<{ state: string }>('SELECT state FROM ghl_appointments WHERE lead_id = $1', [l.leadId])).map((r) => r.state);
  /** The buyer's message, the model's answer, the turn; a draft goes out as the dealership's message. */
  async function turn(l: Lead, n: number, buyer: string, model: Record<string, unknown>) {
    await h.message(l, 'IN', buyer, at(n));
    fake.answerJson({ intent: 'appointment_request', confidence: 0.9, ...model });
    const r = await draftConversationReply(h.t.cloud, runtime, binding(l));
    if (r.kind === 'draft') await h.message(l, 'OUT', r.text, at(n + 1));
    return r;
  }
  async function pilot(): Promise<{ lead: Lead; s1: GhlSlot; s2: GhlSlot }> {
    const d = await h.dealer();
    const link = await h.link(d, { loc: ALPHA });
    const cal = `cal406${String(++seq).padStart(3, '0')}`;
    h.fake.addCalendar(ALPHA, { id: cal, name: `Agreed time ${seq}` });
    await h.db.query('UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1', [
      link.link_id, cal, 'America/Chicago', JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
    ]);
    accounts.push(d.facebookAccountId);
    await setFacebookPostingList(h.t.cloud, accounts);
    const lead = await h.lead(d, { platform: 'facebook_marketplace', buyer: `Agreed Buyer ${seq}` });
    await setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, lead.accountId, { salesperson_name: 'Pat Seller', calendar_id: cal, ghl_user_id: 'usrPatSeller01', appointment_minutes: 60, notify_phone_e164: null, notify_consent: false });
    const p = await openConversationPrincipal(h.t.cloud, binding(lead), { runner: h.runner(), realCustomerWrites: true });
    if (!p.ok) throw new Error(JSON.stringify(p));
    const a = await p.principal.availability({ contractVersion: 1 });
    if (!a.ok) throw new Error(JSON.stringify(a));
    const [s1, s2] = a.slots;
    expect(await turn(lead, 1, 'Can I come see it this week?', { reply: `I have ${s1!.display} or ${s2!.display}. Which one works?` })).toMatchObject({ kind: 'draft' });
    return { lead, s1: s1!, s2: s2! };
  }
  const ask = (s: GhlSlot) => `${s.display} works. What is your full name and cell number so I can hold it?`;

  it('the prompt asks for bookSlotStart whether or not a phone is on file', async () => {
    const { lead } = await pilot();
    expect(await held(lead)).toBeNull();
    expect(systemOf(fake.requests.at(-1)!)).toContain('Set it in that same answer whether or not a phone is on file: the system holds the time with it.');
  });

  it('agreement without bookSlotStart: the time is held; name and phone book it', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time!.replace(/:00\s?[AP]M/i, '')} works`, { reply: ask(s2) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await booked(lead)).toEqual([]);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
    expect(await held(lead)).toBeNull();
  });

  it('agreement with the phone in the same message and no bookSlotStart: booked in that turn', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const r = await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it.each([
    ['offers the times again', (s1: GhlSlot, s2: GhlSlot) => `I have ${s1.display} or ${s2.display}. Which one works?`],
    ['asks about the time', (_: GhlSlot, s2: GhlSlot) => `Does ${s2.display} work? Send me your cell number.`],
    ['asks back', (_: GhlSlot, s2: GhlSlot) => `I have ${s2.display} listed. Does that work?`],
    ['only says if it works', (_: GhlSlot, s2: GhlSlot) => `Let me know if ${s2.display} works and send me your cell number.`],
  ])('nothing is held when the reply %s', async (_name, reply) => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `ok ${day} at ${time}`, { reply: reply(s1, s2) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
  });

  it('a phone sent in answer to "so I can hold it" is the agreement when no time was held', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    // A question is not a pick, so nothing is held; the buyer's number then answers the dealership's message.
    expect(await turn(lead, 3, `Can I come ${day} at ${time}?`, { reply: ask(s2) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, bookSlotStart: s2.start, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it('a phone sent without any time on the table books nothing, and a claim pauses the chat', async () => {
    const { lead, s2 } = await pilot();
    expect(await turn(lead, 3, `my cell is ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, bookSlotStart: s2.start })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
    expect(await status(lead)).toBe('NEEDS_REVIEW');
  });

  it('a held time still asks for the name once when only the phone came', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, `my cell is ${national(h.phone())}`, { reply: 'Thank you. What is your full name?', bookSlotStart: s2.start })).toMatchObject({ kind: 'draft', text: 'Thank you. What is your full name?' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBe(s2.start);
  });

  // ---- review of PR #407 ----

  it.each([
    ['with bookSlotStart', true],
    ['without it', false],
  ])('"next <day> at <time>" never books this week, %s', async (_name, field) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const r = await turn(lead, 3, `Next ${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith', ...(field ? { bookSlotStart: s2.start } : {}) });
    expect(r).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it.each([
    ['I have you scheduled for', (s: GhlSlot) => `I have you scheduled for ${s.display}.`],
    ['it works', (s: GhlSlot) => `Perfect, ${s.display} works.`],
    ['the time alone', (s: GhlSlot) => `${s.display}. Ask for Pat when you get here.`],
  ])('with a phone in and no bookSlotStart, the agreed time is booked however the reply says it: %s', async (_name, reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: reply(s2), buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it('a reply that turns the time down books nothing', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `Sorry, ${s2.display} is not open anymore. Which day works?`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  it('asking for the number "so I can get you booked for it" goes out and holds the time', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works`, { reply: `${s2.display} works. What is your full name and cell number so I can get you booked for it?` })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
  });

  it('a stock number is not a question for the buyer\'s number', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `Can I come ${day} at ${time}?`, { reply: `The stock number is on the window. ${s2.display} is open.` });
    expect(await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, bookSlotStart: s2.start, buyerName: 'John Smith' })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it('after the booking, a thank-you is answered and the chat does not pause', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith', bookSlotStart: s2.start });
    expect(await booked(lead)).toEqual(['BOOKED']);
    expect(await turn(lead, 5, 'Great, thank you', { reply: `You're welcome, John. See you ${day}!` })).toMatchObject({ kind: 'draft' });
    expect(await turn(lead, 7, 'What time was it again?', { reply: `You are booked for ${s2.display}.` })).toMatchObject({ kind: 'draft' });
    // A booking staff cancelled in GHL no longer stands.
    await h.db.query('UPDATE ghl_appointments SET changed_externally = true WHERE lead_id = $1', [lead.leadId]);
    expect(await turn(lead, 9, 'ok thanks', { reply: `See you ${day}!` })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
  });

  // Real model, 2026-12-09: the booked time is no longer a free time, so "What time was it again?" got "Sorry, I gave you
  // the wrong time" and a name sent after the booking got "Sorry, 10:00 AM is not available".
  it('after the booking the model is told which visit is booked, until staff cancel it', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const line = `Booked visit: the buyer has a visit booked for ${s2.display}.`;
    await turn(lead, 3, `${day} at ${time} works, ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, bookSlotStart: s2.start });
    expect(await booked(lead)).toEqual(['BOOKED']);
    expect(systemOf(fake.requests.at(-1)!)).not.toContain('Booked visit:');
    expect(await turn(lead, 5, 'John Smith', { reply: 'Thank you, John.' })).toMatchObject({ kind: 'draft' });
    const system = systemOf(fake.requests.at(-1)!);
    expect(system).toContain(line);
    expect(system).toMatch(/Never say that this time is wrong, taken or not available/);
    // The booked time is not offered as a free one.
    expect(system).not.toContain(`(bookSlotStart: ${s2.start})`);
    await h.db.query('UPDATE ghl_appointments SET changed_externally = true WHERE lead_id = $1', [lead.leadId]);
    await turn(lead, 7, 'ok', { reply: 'Thank you.' });
    expect(systemOf(fake.requests.at(-1)!)).not.toContain('Booked visit:');
  });

  it('a held time said again with the phone still asks for the name first', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `${day} at ${time}, ${national(h.phone())}`, { reply: 'Thank you. What is your full name?', bookSlotStart: s2.start })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 7, 'John Smith', { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('a buyer who moves away from the held time is not booked at it, then or later', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, `Next week is better, John Smith ${national(h.phone())}`, { reply: 'No worries. Which day works?', buyerName: 'John Smith' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
    expect(await turn(lead, 7, 'I will let you know', { reply: 'Sounds good.' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  // ---- second review of PR #407 ----

  /** The dealership states one time; the buyer's phone is on file or not. */
  async function oneTime(phone: boolean) {
    const { lead, s2 } = await pilot();
    if (phone) await turn(lead, 3, `my cell is ${national(h.phone())}`, { reply: 'Thank you.' });
    expect(await turn(lead, 5, 'Is the later one still open?', { reply: `Yes, ${s2.display} is open.` })).toMatchObject({ kind: 'draft' });
    return { lead, s2 };
  }

  it.each([
    ['Ok let me check with my wife', true],
    ['Ok let me check with my wife', false],
    ['Great, how many miles does it have', true],
  ])('"%s" is no yes to the time (phone on file: %s)', async (buyer, phone) => {
    const { lead, s2 } = await oneTime(phone);
    expect(await turn(lead, 7, buyer, { reply: `Sounds good. ${s2.display} is open, just let me know.` })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });

  it('a plain yes to the one time is taken without bookSlotStart', async () => {
    const { lead, s2 } = await oneTime(true);
    expect(await turn(lead, 7, 'Yes that works for me, thanks', { reply: `Perfect, ${s2.display} works.` })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    ['for the Rav 4'],
    ['for the 4 runner'],
    ['I will be there by then'],
    ['please text me today'],
  ])('a held time is booked when the buyer adds "%s"', async (extra) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `John Smith ${national(h.phone())}, ${extra}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('a name that reads like a weekday does not lose the held time', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `Sun Kim ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'Sun Kim' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('the hold goes even when the reply to a buyer who left that time pauses the chat', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `Can we do next week instead? John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });

  it.each([
    [(s: GhlSlot) => `Perfect, ${s.display} works. Don't forget your license.`],
    [(s: GhlSlot) => `Sorry for the wait. ${s.display} works.`],
    [(s: GhlSlot) => `${s.display} works. Let me know if you have a trade.`],
    [(s: GhlSlot) => `${s.display} works, don't forget your license.`],
  ])('"not", "sorry" or "if" about something else does not lose the agreed time (%#)', async (reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: reply(s2), buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  // ---- third review of PR #407 ----

  it.each([
    [(s: GhlSlot) => `You are all set for ${s.display}, let me know if anything changes.`],
    [(s: GhlSlot) => `Perfect, ${s.display} works. Do you have a trade-in?`],
    [(s: GhlSlot) => `Perfect, ${s.display} works. Are you paying cash or financing?`],
    [(s: GhlSlot) => `Perfect, ${s.display} works, text me if you are running late.`],
  ])('a courtesy or a question about something else does not lose the agreed time (%#)', async (reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: reply(s2), buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('"I\'ll let you know if I\'m running late" is no maybe', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works, I'll let you know if I'm running late. ${national(h.phone())}`, { reply: `Perfect, ${s2.display} works.` })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('the number still answers "so I can hold it" when the dealership also asked about a trade', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `Can I come ${day} at ${time}?`, { reply: `${ask(s2)} Do you have a trade-in?` });
    expect(await held(lead)).toBeNull();
    expect(await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    ['takes the time', (s: GhlSlot) => `Perfect, ${s.display} works.`],
    ['says it is set', (s: GhlSlot) => `You are all set for ${s.display}, let me know if anything changes.`],
  ])('a held time agreed again with the phone is booked when the reply %s and asks for no name', async (_name, reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, `Yes, ${national(h.phone())}`, { reply: reply(s2), bookSlotStart: s2.start })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    [(time: string) => `I can make it by ${time}.`],
    [() => "Can't wait to see the 4 runner!"],
    [() => "I can't talk today, just text me."],
    [() => "I can't come today, so that is perfect."],
    [(time: string, day: string) => `I can't come today, ${day} at ${time} is good.`],
    [() => 'My wife likes the white one better, we have 2 kids.'],
    [() => 'I move here on the 25th.'],
  ])('a buyer who is not moving keeps the held time (%#)', async (extra) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `${extra(time!, day!)} John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    ['Can we do next week instead?'],
    ["I can't make it, how about next week?"],
    ["I can't do that day. Next week works."],
    ['Can we make it next week?'],
    ['I need to reschedule to next week.'],
  ])('a buyer who moves leaves the held time: "%s"', async (move) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `${move} John Smith ${national(h.phone())}`, { reply: 'No worries. Which day works?', buyerName: 'John Smith' })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
    expect(await booked(lead)).toEqual([]);
  });

  // The real model ends the sentence right after "PM" (2026-12-09): that period ends the sentence, it is not part of "P.M.".
  const bare = (s: GhlSlot) => s.display.replace(/ [A-Z]{2,4}$/, '');

  it('a time at the end of its sentence is a statement: held from the pick, then booked', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(bare(s2)).toMatch(/[AP]M$/);
    await turn(lead, 3, `${day} at ${time} works`, { reply: `${bare(s2)}. What is your full name and cell number so I can hold it?` });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, `Mike Reyes ${national(h.phone())}`, { reply: `You are booked for ${bare(s2)}.`, buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('a time at the end of its sentence is a statement: the number that answers it books it', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `Can I come ${day} at ${time}?`, { reply: `${bare(s2)}. What is your full name and cell number so I can hold it?` });
    expect(await held(lead)).toBeNull();
    expect(await turn(lead, 5, `Mike Reyes ${national(h.phone())}`, { reply: `Thank you, Mike. ${bare(s2)} works.`, buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    [(s: GhlSlot) => `${bare(s)}?`],
    [(s: GhlSlot) => `${bare(s).replace(/ ([AP])M$/, ' $1.M.')} for you?`],
    [(s: GhlSlot) => `${bare(s)} works. Let me know if that works.`],
  ])('a time asked about is still no statement (%#)', async (reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works`, { reply: reply(s2) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
  });

  // ---- fourth review of PR #407 ----

  it.each([
    [(s: GhlSlot) => `Yes. What is your full name and cell number so I can hold ${bare(s)} for you?`],
    [(s: GhlSlot) => `Can I get your full name and cell number to hold ${bare(s)}?`],
    [(s: GhlSlot) => `${bare(s)} works, what is your full name and cell number?`],
  ])('a time inside the question for the number is named: the pick holds it, the number agrees to it (%#)', async (reply) => {
    const a = await pilot();
    const [, day, time] = said(a.s2);
    await turn(a.lead, 3, `${day} at ${time} works`, { reply: reply(a.s2) });
    expect(await held(a.lead)).toBe(a.s2.start);
    const b = await pilot();
    const [, day2, time2] = said(b.s2);
    await turn(b.lead, 3, `Can I come ${day2} at ${time2}?`, { reply: reply(b.s2) });
    expect(await held(b.lead)).toBeNull();
    expect(await turn(b.lead, 5, `John Smith ${national(h.phone())}`, { reply: `Thank you, John. ${bare(b.s2)} works.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: b.s2.start } });
  });

  it.each([
    [(s: GhlSlot) => `Does ${bare(s)} work, and what is your cell number?`],
    [(s: GhlSlot) => `What is your cell number, and do you want me to hold ${bare(s)}?`],
  ])('a question about the time stays one when it also asks for the number (%#)', async (reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: reply(s2) });
    expect(await held(lead)).toBeNull();
  });

  it('when the dealership offers to hold another time, the old hold goes and the number agrees to the new time', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, `Is ${day1} at ${time1} still open?`, { reply: ask(s1) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
    expect(await turn(lead, 7, `John Smith ${national(h.phone())}`, { reply: `You are booked for ${s1.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s1.start } });
  });

  it('a buyer who sends the number with the new time keeps it: the hold moves, and the name books the new time', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `Is ${day1} at ${time1} still open? My cell is ${national(h.phone())}`, { reply: `${s1.display} works. What is your full name?` })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s1.start);
    expect(await booked(lead)).toEqual([]);
    expect(await turn(lead, 7, 'John Smith', { reply: `You are booked for ${s1.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s1.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  // Found with the real model (2026-12-09): it marked the time, the question about trades undid it, and the number booked nothing.
  it('a separate question does not undo the agreement the model marked', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const reply = `Yes. Bring it with you and we will look at it. ${s2.display}. What is your full name and cell number so I can hold it?`;
    expect(await turn(lead, 3, `I'll be there ${day} at ${time}. Do you take trades?`, { reply, bookSlotStart: s2.start })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    const r = await turn(lead, 5, `Mike Reyes ${national(h.phone())}`, { reply: 'Thank you, Mike. I have your information.', buyerName: 'Mike Reyes' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    [(day: string, time: string) => `Does ${day} at ${time} work? Do you take trades?`],
    [(day: string, time: string) => `${day} at ${time} works. Or is Friday better for you?`],
    [(day: string, time: string) => `I can't do ${day} at ${time}. Do you take trades?`],
    [() => 'Do you take trades?'],
  ])('a question about the time, or no agreement beside the question, still holds nothing (%#)', async (buyer) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, buyer(day!, time!), { reply: `Yes we do. ${s2.display}. What is your full name and cell number so I can hold it?`, bookSlotStart: s2.start });
    expect(await held(lead)).toBeNull();
    expect(await booked(lead)).toEqual([]);
  });

  it('the number sent for the one time "so I can hold it" books it, also when the reply does not say the time again', async () => {
    const { lead, s2 } = await pilot();
    await turn(lead, 3, 'Do you take trades?', { reply: `Yes we do. ${ask(s2)}` });
    expect(await held(lead)).toBeNull();
    const r = await turn(lead, 5, `Mike Reyes ${national(h.phone())}`, { reply: 'Thank you, Mike. I have your information.', buyerName: 'Mike Reyes' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it('the same with the number first: the time is held, and the name books it', async () => {
    const { lead, s2 } = await pilot();
    await turn(lead, 3, 'Do you take trades?', { reply: `Yes we do. ${ask(s2)}` });
    expect(await turn(lead, 5, national(h.phone()), { reply: 'Thank you. What is your full name?' })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await booked(lead)).toEqual([]);
    expect(await turn(lead, 7, 'Mike Reyes', { reply: 'Thank you, Mike.', buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    ['the buyer still has to check', (p: string) => `${p}, let me check with my wife`, () => 'Thank you. I have your information.'],
    ['the reply turns the time down', (p: string) => p, (s2: GhlSlot) => `Sorry, ${s2.display} is not open anymore.`],
    ['the reply offers another time', (p: string) => p, (_: GhlSlot, s1: GhlSlot) => `Thank you. Can you come ${s1.display}?`],
    ['the reply asks for the day', (p: string) => p, () => 'Thank you. Which day works?'],
  ])('the number alone books nothing when %s', async (_name, buyer, reply) => {
    const { lead, s1, s2 } = await pilot();
    await turn(lead, 3, 'Do you take trades?', { reply: `Yes we do. ${ask(s2)}` });
    await turn(lead, 5, buyer(national(h.phone())), { reply: reply(s2, s1), buyerName: 'Mike Reyes' });
    expect(await held(lead)).toBeNull();
    expect(await booked(lead)).toEqual([]);
  });

  // Sixth review of PR #407.
  it.each([
    ['only the number', (p: string) => p],
    ['name and number, the name not marked', (p: string) => `Mike Reyes ${p}`],
    ['a lower-case name', (p: string) => `mike reyes ${p}`],
    ['the number first', (p: string) => `${p} Mike Reyes`],
    ['a name of four words', (p: string) => `Maria de la Cruz ${p}`],
    ['Spanish', (p: string) => `Mi nombre es Juan Perez ${p}`],
    ['an agreeing word', (p: string) => `Ok sounds good, ${p}`],
    ['a way to reach them', (p: string) => `You can text me at ${p}`],
    ['a separate question', (p: string) => `Mike Reyes ${p}. Do you take trades?`],
  ])('the number books the time when the reply asks for no name: %s', async (_name, buyer) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `Can I come ${day} at ${time}?`, { reply: ask(s2) });
    expect(await held(lead)).toBeNull();
    const r = await turn(lead, 5, buyer(national(h.phone())), { reply: 'Thank you. I have your information.' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it.each([
    ['asked for to call', (s2: GhlSlot) => `Yes, ${s2.display} is open. What is your cell number so we can call you?`, (p: string) => `John Smith ${p}`],
    ['asked for after a promised call', (s2: GhlSlot) => `Yes, ${s2.display} is open. We can call you first. What is your cell number?`, (p: string) => `John Smith ${p}`],
    ['asked for beside an open time', (s2: GhlSlot) => `Yes, ${s2.display} is open. What is your cell number?`, (p: string) => `John Smith ${p}`],
    ['sent with "I might come"', ask, (p: string) => `John Smith ${p}, I might come`],
    ['sent for a call first', ask, (p: string) => `John Smith ${p}. Call me first`],
    ['sent with the question for a call', ask, (p: string) => `John Smith ${p}. Can you call me?`],
  ])('a number %s books nothing', async (_name, reply, buyer) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `Is ${day} at ${time} open?`, { reply: reply(s2) });
    await turn(lead, 5, buyer(national(h.phone())), { reply: 'Thank you, John.', buyerName: 'John Smith' });
    expect(await held(lead)).toBeNull();
    expect(await booked(lead)).toEqual([]);
  });

  it.each([
    [(d: string, t: string, p: string) => `${d} at ${t} please, John Smith ${p}`],
    [(d: string, t: string, p: string) => `${d} at ${t} would be better, John Smith ${p}`],
  ])('a switched time that the reply takes is booked, or staff see the chat (%#)', async (buyer) => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await held(lead)).toBe(s2.start);
    const r = await turn(lead, 5, buyer(day1!, time1!, national(h.phone())), { reply: `Thank you, John. ${s1.display} works.`, buyerName: 'John Smith' });
    if (r.kind === 'draft') expect(r.booked?.slotStart).toBe(s1.start);
    else expect(r).toMatchObject({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
  });

  it.each([
    [(s: GhlSlot) => `I can hold ${s.display} for you. Please send me your full name and cell number.`],
    [(s: GhlSlot) => `${s.display} works. What is your full name and contact number?`],
    [(s: GhlSlot) => `${s.display} works. What is your full name and cell number so I can text you a confirmation?`],
  ])('other ways to ask for the number to hold the time count too (%#)', async (reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `Can I come ${day} at ${time}?`, { reply: reply(s2) });
    const r = await turn(lead, 5, `Mike Reyes - ${national(h.phone())} - mike${seq}@example.com`, { reply: 'Thank you, Mike. I have your information.' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('"my wife might come too" is no maybe', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const r = await turn(lead, 3, `${day} at ${time} works, my wife might come too. John Smith ${national(h.phone())}`, { reply: `Perfect, John. ${s2.display} works.` });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('"I\'ll probably be 10 minutes late" instead of the name still books the held time', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    await turn(lead, 5, national(h.phone()), { reply: 'Thank you. What is your full name?' });
    expect(await turn(lead, 7, "I'll probably be 10 minutes late", { reply: `No problem. You are booked for ${s2.display}.` })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('second thoughts after the name was asked for book nothing', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    await turn(lead, 5, national(h.phone()), { reply: 'Thank you. What is your full name?' });
    expect(await turn(lead, 7, 'Let me talk to my wife first', { reply: 'No problem.' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  it('opening hours in the reply do not move the held time', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    await turn(lead, 5, `When do you open? ${national(h.phone())}`, { reply: `We open ${s1.display}. What is your full name?` });
    expect(await held(lead)).toBe(s2.start);
  });

  it('the same when the number came a message earlier', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    await turn(lead, 5, `my cell is ${national(h.phone())}`, { reply: 'Thank you. What is your full name?' });
    expect(await turn(lead, 7, `Is ${day1} at ${time1} still open?`, { reply: `${s1.display} works. What is your full name?` })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s1.start);
    expect(await turn(lead, 9, 'John Smith', { reply: `You are booked for ${s1.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s1.start } });
  });

  it('a reply that only says another time is open keeps the hold', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `Is ${day1} at ${time1} open too?`, { reply: `Yes, ${s1.display} is open.` })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
  });

  it.each([
    [(day: string) => `Sorry, I can't make it ${day}`],
    [() => 'I can’t make it anymore, sorry'],
    [(day: string) => `cant do ${day}`],
    [(day: string) => `Sorry, can't make it ${day}`],
    [(day: string) => `I don't think I can make it ${day}`],
    [(day: string) => `I really can't make it ${day}, let me know if another day is open`],
    [() => 'My wife is sick and we can’t make it'],
    [(day: string) => `I'm sick and can't make it ${day}`],
    [(day: string) => `Something came up, can't make it ${day}`],
    [(day: string, time: string) => `I won't be there ${day} at ${time}`],
  ])('a buyer who calls the held time off is not booked at it (%#)', async (off) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    await turn(lead, 5, `my cell is ${national(h.phone())}`, { reply: 'Thank you. What is your full name?' });
    expect(await turn(lead, 7, off(day!, time!), { reply: 'No worries. Which day works?' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });

  it.each([
    ["I can't come with my wife, just me."],
    // Someone else cannot come, or the "if" stands earlier in the sentence (fifth review of PR #407).
    ["My wife can't make it, just me."],
    ["My wife is busy and can't come."],
    ["My buddy wanted to come but can't make it."],
    ["My wife can't come, she works Friday."],
    ["I'll call you if something comes up and I can't make it."],
    ["I'll call you if I can't make it."],
    ["I can't be there any earlier."],
    ["I can't do that price but I will look."],
  ])('"%s" does not call the held time off', async (extra) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `${extra} John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('a number sent while leaving the held time is no agreement to it', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await turn(lead, 5, `I need another day, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith' })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it('a booked buyer who asks to move and is told the new time works goes to staff', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith', bookSlotStart: s2.start });
    expect(await turn(lead, 5, `Can we do ${day1} at ${time1} instead?`, { reply: `Sure, ${s1.display} works.`, bookSlotStart: s1.start })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it.each([
    [(s: GhlSlot) => `Perfect, ${s.display} works. Which one do you want to see?`],
    [(s: GhlSlot) => `Perfect, ${s.display} works. Will you be coming with anyone?`],
    [(s: GhlSlot) => `Perfect, ${s.display} works, you don't have to bring anything.`],
  ])('the agreed time is kept beside another question or a "do not have to" (%#)', async (reply) => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: reply(s2), buyerName: 'John Smith' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  // Whatever wording the rules above miss: a reply that takes the time, with a phone in and nothing booked, never goes out.
  it('a reply that takes the time the model marked, with nothing booked, goes to staff', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const other = day === 'Monday' ? 'Tuesday' : 'Monday';
    expect(await turn(lead, 3, `${day} at ${time} works, ${other} is my day off. ${national(h.phone())}`, { reply: `Perfect, ${s2.display} works.`, bookSlotStart: s2.start })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
    expect(await status(lead)).toBe('NEEDS_REVIEW');
  });

  it('a yes in words the backup does not know goes to staff, not out', async () => {
    const { lead, s2 } = await oneTime(true);
    expect(await turn(lead, 7, 'Yes indeed my good friend', { reply: `Perfect, ${s2.display} works.` })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it.each([['Yes sir'], ['Ok cool'], ['That works, thank you so much']])('"%s" is a plain yes', async (yes) => {
    const { lead, s2 } = await oneTime(true);
    expect(await turn(lead, 7, yes, { reply: `Perfect, ${s2.display} works.` })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([
    ['offers it', (s: GhlSlot) => `${s.display} is open.`],
    ['asks whether it works', (s: GhlSlot) => `${s.display} works on our side. Does that work for you?`],
    ['leaves it open', (s: GhlSlot) => `${s.display} works if you want it.`],
  ])('with a phone on file, a reply that only %s still goes out', async (_name, reply) => {
    const { lead, s2 } = await oneTime(true);
    expect(await turn(lead, 7, 'What color is it?', { reply: reply(s2) })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  it('after the booking, "that time works" is no unbooked promise', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith', bookSlotStart: s2.start });
    expect(await turn(lead, 5, `Perfect, ${day} at ${time} works`, { reply: `Perfect, ${day} at ${time} works.` })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  // ---- #408, item 0 ----
  // Real model, 2026-12-09 (2 of 356 answers): the reply states the time the buyer picked ("You are booked for Thursday at
  // 1:00 PM.") and bookSlotStart names another hour. The buyer's own pick of the stated time then decides.

  const bookedAt = async (l: Lead) => (await h.db.query<{ s: string | Date }>('SELECT slot_start AS s FROM ghl_appointments WHERE lead_id = $1', [l.leadId])).map((r) => new Date(r.s).getTime());
  const heldFrom = async (l: Lead) =>
    (await h.db.query<{ data: Record<string, unknown> }>("SELECT data FROM audit_events WHERE target = $1 AND action = 'ASSISTANT_BOOKING_HELD' ORDER BY at, audit_id", [l.leadId])).map((r) => r.data['time_from']);

  it('the model marks another time than its reply states: the time the buyer picked and the reply states is booked', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const r = await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, bookSlotStart: s1.start, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
    expect(await status(lead)).not.toBe('NEEDS_REVIEW');
  });

  it('the same without a phone: the time the reply states is held, then booked', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2), bookSlotStart: s1.start })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await heldFrom(lead)).toEqual(['runtime']);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
  });

  it('reply and bookSlotStart name the same time: the time is taken from the model, as before', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    expect(await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2), bookSlotStart: s2.start })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await heldFrom(lead)).toEqual(['model']);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, bookSlotStart: s2.start, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
  });

  it('a reply that names no time books nothing, whatever time the model marked', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const r = await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: 'You are all set. Ask for Pat when you get here.', bookSlotStart: s1.start, buyerName: 'John Smith' });
    expect(r).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });

  it('the buyer picked the marked time and the reply states another: nothing is booked', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day1, time1] = said(s1);
    const r = await turn(lead, 3, `${day1} at ${time1} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, bookSlotStart: s1.start, buyerName: 'John Smith' });
    expect(r).toEqual({ kind: 'paused', reason: 'WRONG_BOOKED_TIME' });
    expect(await booked(lead)).toEqual([]);
  });

  it('a plain yes is no pick: with another time marked, the chat still goes to staff', async () => {
    const { lead, s1, s2 } = await pilot();
    await turn(lead, 3, `my cell is ${national(h.phone())}`, { reply: 'Thank you.' });
    expect(await turn(lead, 5, 'Is the later one still open?', { reply: `Yes, ${s2.display} is open.` })).toMatchObject({ kind: 'draft' });
    const r = await turn(lead, 7, 'Yes sir', { reply: `Perfect, ${s2.display} works.`, bookSlotStart: s1.start });
    expect(r).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it('a marked time that is not listed still pauses, although the buyer picked the stated one', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    const r = await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, bookSlotStart: '2030-01-01T03:00:00-06:00', buyerName: 'John Smith' });
    expect(r).toEqual({ kind: 'paused', reason: 'INVENTED_SLOT' });
    expect(await booked(lead)).toEqual([]);
  });

  // ---- #408, items 1, 3 to 6, 8 to 10, 14 and 16 ----

  /** A time held, the number in, the name asked for once. */
  async function heldWithPhone(): Promise<{ lead: Lead; s1: GhlSlot; s2: GhlSlot }> {
    const made = await pilot();
    const [, day, time] = said(made.s2);
    await turn(made.lead, 3, `${day} at ${time} works`, { reply: ask(made.s2) });
    await turn(made.lead, 5, national(h.phone()), { reply: 'Thank you. What is your full name?' });
    expect(await held(made.lead)).toBe(made.s2.start);
    return made;
  }
  /** The buyer only asked about the time, and the dealership's answer states it and asks for the number. */
  async function askedAbout(reply: (s2: GhlSlot) => string): Promise<{ lead: Lead; s1: GhlSlot; s2: GhlSlot }> {
    const made = await pilot();
    const [, day, time] = said(made.s2);
    expect(await turn(made.lead, 3, `Can I come ${day} at ${time}?`, { reply: reply(made.s2) })).toMatchObject({ kind: 'draft' });
    expect(await held(made.lead)).toBeNull();
    return made;
  }

  it.each([
    ['without bookSlotStart', false],
    ['with it', true],
  ])('item 1: a buyer who switches after sending the number is booked at the new time, %s', async (_name, field) => {
    const { lead, s1 } = await heldWithPhone();
    const [, day1, time1] = said(s1);
    const r = await turn(lead, 7, `Actually ${day1} at ${time1} is better`, { reply: `No problem. You are booked for ${s1.display}.`, ...(field ? { bookSlotStart: s1.start } : {}) });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s1.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s1.start).getTime()]);
    expect(await held(lead)).toBeNull();
  });

  it('item 3: "so I can get you the Carfax" holds no time, so the number alone books nothing', async () => {
    const { lead } = await askedAbout((s2) => `Yes, ${s2.display} is open. What is your cell number so I can get you the Carfax?`);
    expect(await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: 'Thank you, John.', buyerName: 'John Smith' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });

  it.each([
    ['without bookSlotStart', false],
    ['with it', true],
  ])('item 4: a reply that only promises a call about the time books nothing, %s', async (_name, field) => {
    const { lead, s2 } = await askedAbout((s) => `Yes, ${s.display} is open. What is your cell number?`);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `Thank you, John. We will call you about ${s2.display}.`, buyerName: 'John Smith', ...(field ? { bookSlotStart: s2.start } : {}) });
    expect(r).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });

  it('item 4, unchanged: a reply that says it is booked and that a text follows books the time', async () => {
    const { lead, s2 } = await askedAbout((s) => `Yes, ${s.display} is open. What is your cell number?`);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `Thank you, John. You are booked for ${s2.display}. We will text you a reminder.`, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([['I will text you a confirmation.'], ['We will call you shortly.']])('item 5: after "so I can hold it" and the number, "%s" still books the time', async (tail) => {
    const { lead, s2 } = await askedAbout(ask);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `Thank you, John. ${tail}`, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await booked(lead)).toEqual(['BOOKED']);
  });

  it('item 5, unchanged: a promised call after a message that held nothing books nothing', async () => {
    const { lead } = await askedAbout((s) => `Perfect, ${s.display} works. What is your cell number?`);
    await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: 'Thank you, John. We will call you shortly.', buyerName: 'John Smith' });
    expect(await booked(lead)).toEqual([]);
  });

  it('item 6: "the best number to reach you" asks for the number and promises no call', async () => {
    const { lead, s2 } = await askedAbout((s) => `${s.display} works. What is the best number to reach you?`);
    const r = await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, buyerName: 'John Smith' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('item 6, unchanged: "so we can reach you" beside the time is a call', async () => {
    const { lead, s2 } = await askedAbout((s) => `${s.display} is open. Send me your cell number and we will reach you.`);
    expect(await turn(lead, 5, `John Smith ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, buyerName: 'John Smith' })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it.each([["I think it's on my profile"], ['Probably the same as my Facebook name']])('item 8: "%s" in place of the name is no second thought: the held time is booked', async (buyer) => {
    const { lead, s2 } = await heldWithPhone();
    expect(await turn(lead, 7, buyer, { reply: `No problem. You are booked for ${s2.display}.` })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([['Let me talk to my wife first'], ['I think I can make it, I will let you know']])('item 9: after "%s" the held time is dropped, and the next message does not book it', async (buyer) => {
    const { lead } = await heldWithPhone();
    expect(await turn(lead, 7, buyer, { reply: 'No problem.' })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
    expect(await turn(lead, 9, 'John Smith', { reply: 'Thank you, John.', buyerName: 'John Smith' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  it('item 9: the same before the number came', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    await turn(lead, 3, `${day} at ${time} works`, { reply: ask(s2) });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, 'Let me check with my wife first', { reply: 'No problem.' })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
    expect(await turn(lead, 7, `John Smith ${national(h.phone())}`, { reply: 'Thank you, John.', buyerName: 'John Smith' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  it('item 10: another sentence beside the name and number does not undo the number sent', async () => {
    const { lead, s2 } = await askedAbout(ask);
    const r = await turn(lead, 5, `Mike Reyes ${national(h.phone())}. I have a trade-in`, { reply: 'Thank you, Mike.', buyerName: 'Mike Reyes' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([['If the price is right'], ['I want to see it first'], ['Call me before I drive out']])('item 10, unchanged: "%s" beside the number books nothing', async (tail) => {
    const { lead } = await askedAbout(ask);
    await turn(lead, 5, `Mike Reyes ${national(h.phone())}. ${tail}`, { reply: 'Thank you, Mike.', buyerName: 'Mike Reyes' });
    expect(await booked(lead)).toEqual([]);
  });

  it('item 14: rule 6 ties a new offer to the line that says the agreed time is no longer free', async () => {
    await pilot();
    const system = systemOf(fake.requests.at(-1)!);
    expect(system).toContain('offer no time unless the buyer asks for another or the agreed-time line above tells you to offer other times');
    expect(system).not.toContain('or the agreed time is gone');
    // Only that line says it, so a prompt without it never tells the model that a time is gone.
    expect(system).not.toContain('no longer free');
  });

  it('item 16: a held time that is the buyer\'s own booked visit is not called "no longer free"', async () => {
    const { lead, s2 } = await pilot();
    const [, day, time] = said(s2);
    // The visit is booked, then the same time is on hold from another message: as when staff book the held time outside the chat.
    await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith', bookSlotStart: s2.start });
    expect(await booked(lead)).toEqual(['BOOKED']);
    await h.db.query("UPDATE leads SET booking_hold_slot_start = $2, booking_hold_message_id = 'msg-held-before-staff-booked', booking_hold_at = now() WHERE lead_id = $1", [lead.leadId, s2.start]);
    expect(await turn(lead, 5, 'What time was it again?', { reply: `Your visit is ${s2.display}.` })).toMatchObject({ kind: 'draft' });
    const system = systemOf(fake.requests.at(-1)!);
    expect(system).toContain(`Booked visit: the buyer has a visit booked for ${s2.display}.`);
    expect(system).not.toContain('no longer free');
    expect(await held(lead)).toBeNull();
  });

  // Item 2 of #408 (a booked buyer wants another time) waits for an owner decision. Whatever the model marks, the visit on
  // the calendar stays the only one.
  it.each([
    ['the new time', 'new'],
    ['no time', 'none'],
    ['a third time', 'third'],
  ])('a booked buyer who picks another time, with %s marked: no second visit is booked', async (_name, mark) => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    const [, day1, time1] = said(s1);
    await turn(lead, 3, `${day} at ${time} works, John Smith ${national(h.phone())}`, { reply: `You are booked for ${s2.display}.`, buyerName: 'John Smith', bookSlotStart: s2.start });
    expect(await booked(lead)).toEqual(['BOOKED']);
    const p = await openConversationPrincipal(h.t.cloud, binding(lead), { runner: h.runner(), realCustomerWrites: true });
    if (!p.ok) throw new Error(JSON.stringify(p));
    const a = await p.principal.availability({ contractVersion: 1 });
    if (!a.ok) throw new Error(JSON.stringify(a));
    const third = a.slots.find((s) => s.start !== s1.start && s.start !== s2.start)!;
    const field = mark === 'new' ? { bookSlotStart: s1.start } : mark === 'third' ? { bookSlotStart: third.start } : {};
    const r = await turn(lead, 5, `${day1} at ${time1} works better`, { reply: `Sure, ${s1.display} works.`, ...field });
    // The booking facade refuses a second visit for the lead; the chat goes to staff.
    expect(r).toEqual({ kind: 'paused', reason: 'BOOKING_ALREADY_BOOKED' });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
  });

  // ---- #550: "I can bring it in <time>" is a pick like "I can come <time>" ----

  const MARKS: [string, boolean][] = [['without bookSlotStart', false], ['with it', true]];
  const mark = (s: GhlSlot, field: boolean) => (field ? { bookSlotStart: s.start } : {});

  it.each(
    MARKS.flatMap(([name, field]) =>
      [
        (s: GhlSlot) => `I can bring it in ${s.display}.`,
        (s: GhlSlot) => `I can bring the car ${s.display}.`,
        (s: GhlSlot) => `I'll bring it in ${said(s)[1]} at ${said(s)[2]}`,
        // The control: held before #550 too.
        (s: GhlSlot) => `I can come ${s.display}.`,
      ].map((buyer, i) => [i, name, field, buyer] as const),
    ),
  )('a plain pick (%i) holds the time, %s; the name, then the number, books it', async (_i, _name, field, buyer) => {
    const { lead, s2 } = await pilot();
    expect(await turn(lead, 3, buyer(s2), { reply: ask(s2), ...mark(s2, field) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await booked(lead)).toEqual([]);
    expect(await turn(lead, 5, 'Mike Reyes', { reply: 'Thank you, Mike. What is your cell number so I can hold it?', buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    const r = await turn(lead, 7, national(h.phone()), { reply: `You are all set for ${s2.display}.`, buyerName: 'Mike Reyes' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
    expect(await held(lead)).toBeNull();
  });

  it.each(
    MARKS.flatMap(([name, field]) =>
      [
        (s: GhlSlot) => `I can't bring it in ${s.display}.`,
        (s: GhlSlot) => `I might bring it in ${s.display}.`,
        (s: GhlSlot) => `Can I bring it in ${s.display}?`,
        (s: GhlSlot) => `Can I bring it in ${s.display}`,
        (s: GhlSlot) => `Can you bring the car to me ${s.display}`,
      ].map((buyer, i) => [i, name, field, buyer] as const),
    ),
  )('a refusal, a hedge, a question or a delivery (%i) holds nothing, %s', async (_i, _name, field, buyer) => {
    const { lead, s2 } = await pilot();
    await turn(lead, 3, buyer(s2), { reply: ask(s2), ...mark(s2, field) });
    expect(await held(lead)).toBeNull();
    expect(await booked(lead)).toEqual([]);
  });

  it.each(MARKS)('a free time that was not offered is not held from these words, %s', async (_name, field) => {
    const { lead, s1, s2 } = await pilot();
    const p = await openConversationPrincipal(h.t.cloud, binding(lead), { runner: h.runner(), realCustomerWrites: true });
    if (!p.ok) throw new Error(JSON.stringify(p));
    const a = await p.principal.availability({ contractVersion: 1 });
    if (!a.ok) throw new Error(JSON.stringify(a));
    const third = a.slots.find((s) => s.start !== s1.start && s.start !== s2.start)!;
    await turn(lead, 3, `I can bring it in ${third.display}.`, { reply: ask(third), ...mark(third, field) });
    expect(await held(lead)).toBeNull();
    expect(await booked(lead)).toEqual([]);
  });

  // Decided by Founder B, 2026-12-15 (D101, #554): a clear pick with a question only about what happens at the visit holds the
  // time. Until then this test pinned the opposite (#550): nothing held, and the chat with staff once the number was in.
  it.each(MARKS)('a pick with a question about the visit holds the time; the name, then the number, books it, %s', async (_name, field) => {
    const { lead, s2 } = await pilot();
    const buyer = `Thanks for being upfront. ${s2.display} works. Can we check the VIN and history when I come in?`;
    expect(await turn(lead, 3, buyer, { reply: `Yes, we can. ${ask(s2)}`, ...mark(s2, field) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await turn(lead, 5, 'Mike Reyes', { reply: 'Thank you, Mike. What is your cell number?', buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft' });
    const r = await turn(lead, 7, national(h.phone()), { reply: `You are all set for ${s2.display}.`, buyerName: 'Mike Reyes', ...mark(s2, field) });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
  });

  // ---- #554: a question beside the time, through whole turns. T is the second time the dealership offered. ----

  const TAKES = [
    'I can come T',
    'I can bring it in T',
    'T works',
    'T is ok',
    'T works. Can we check the VIN and history when I come in?',
    'T works. Can I test drive it when I come in?',
    'T works. Do you take trades?',
    'Sí, puedo ir T',
  ];
  const TAKES_NOT = [
    'Can I come in T',
    'Could we come by T',
    'Can we make it T',
    'Is T ok',
    'Can I come in T?',
    'Is T ok?',
    'Can I bring it in T',
    'Yes, can I come in T',
    'T works, but can I come later?',
    'T works. Or can I come Saturday?',
    'T works. Will it still be available then?',
    'T works. Are you open then?',
    'T works?',
    'Does T work?',
    'T works if the price is right',
    'Puedo ir T',
    '¿Puedo ir T?',
  ];
  const cases = (wordings: string[]) => wordings.flatMap((words) => MARKS.map(([name, field]) => [words, name, field] as const));
  const withTime = (words: string, s: GhlSlot) => words.replace(/\bT\b/g, s.display);
  /** The name and the number are on file before the times are talked about again. */
  async function onFile() {
    const made = await pilot();
    expect(await turn(made.lead, 3, `Mike Reyes, my cell is ${national(h.phone())}`, { reply: `Thank you, Mike. I have ${made.s1.display} or ${made.s2.display}. Which one works?`, buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft' });
    expect(await booked(made.lead)).toEqual([]);
    return made;
  }

  it.each(cases(TAKES))('no number on file: "%s" holds the time, and the name, then the number, books it, %s', async (words, _name, field) => {
    const { lead, s2 } = await pilot();
    expect(await turn(lead, 3, withTime(words, s2), { reply: ask(s2), ...mark(s2, field) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBe(s2.start);
    expect(await booked(lead)).toEqual([]);
    await turn(lead, 5, 'Mike Reyes', { reply: 'Thank you, Mike. What is your cell number so I can hold it?', buyerName: 'Mike Reyes' });
    const r = await turn(lead, 7, national(h.phone()), { reply: `You are all set for ${s2.display}.`, buyerName: 'Mike Reyes' });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
  });

  it.each(cases(TAKES_NOT))('no number on file: "%s" holds nothing, and staff get the chat after the name and the number, %s', async (words, _name, field) => {
    const { lead, s2 } = await pilot();
    expect(await turn(lead, 3, withTime(words, s2), { reply: ask(s2), ...mark(s2, field) })).toMatchObject({ kind: 'draft' });
    expect(await held(lead)).toBeNull();
    await turn(lead, 5, 'Mike Reyes', { reply: 'Thank you, Mike. What is your cell number?', buyerName: 'Mike Reyes' });
    expect(await held(lead)).toBeNull();
    const r = await turn(lead, 7, national(h.phone()), { reply: `You are all set for ${s2.display}.`, buyerName: 'Mike Reyes' });
    expect(r).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  const REPLIES: [string, (s: GhlSlot) => string][] = [['Yes, T works.', (s) => `Yes, ${s.display} works.`], ['You are booked for T.', (s) => `You are booked for ${s.display}.`]];
  const withReplies = (wordings: string[]) => cases(wordings).flatMap(([words, name, field]) => REPLIES.map(([label, reply]) => [words, label, name, field, reply] as const));

  it.each(withReplies(TAKES))('name and number on file: "%s" answered "%s" books the time, %s', async (words, _label, _name, field, reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime(words, s2), { reply: reply(s2), buyerName: 'Mike Reyes', ...mark(s2, field) })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
    expect(await bookedAt(lead)).toEqual([new Date(s2.start).getTime()]);
  });

  it.each(withReplies(MOVES_IT.map(([words]) => words)))('name and number on file: "%s" answered "%s" books nothing and goes to staff, %s (#560)', async (words, _label, _name, field, reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime(words, s2), { reply: reply(s2), buyerName: 'Mike Reyes', ...mark(s2, field) })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  // Third review of PR #557: the same with the time written "1:00 p.m.".
  const dotted = (s: GhlSlot) => s.display.replace(/\s?([AP])M\b.*$/, (_m, half: string) => ` ${half.toLowerCase()}.m.`);
  it.each(cases(['T is ok', 'T works']))('name and number on file: "%s" with the time in "p.m." books it, %s', async (words, _name, field) => {
    const { lead, s2 } = await onFile();
    expect(dotted(s2)).toMatch(/\d [ap]\.m\.$/);
    expect(await turn(lead, 5, words.replace('T', dotted(s2)), { reply: `Yes, ${s2.display} works.`, buyerName: 'Mike Reyes', ...mark(s2, field) })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });
  it.each(cases(['T can I test drive it', 'T can we do the paperwork?', 'Is T ok']))('name and number on file: "%s" with the time in "p.m." books nothing and goes to staff, %s', async (words, _name, field) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, words.replace('T', dotted(s2)), { reply: `Yes, ${s2.display} works.`, buyerName: 'Mike Reyes', ...mark(s2, field) })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  // Criterion 6: the buyer is never told that the time works with nothing booked and nobody alerted. The reply is not
  // sent, and staff get the chat.
  it.each(withReplies(TAKES_NOT))('name and number on file: "%s" answered "%s" books nothing and goes to staff, %s', async (words, _label, _name, field, reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime(words, s2), { reply: reply(s2), buyerName: 'Mike Reyes', ...mark(s2, field) })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
    expect(await status(lead)).toBe('NEEDS_REVIEW');
  });

  // The same in other words: the reply grants the time that the buyer asked for.
  it.each(
    ['Can I come in T', 'Does T work?'].flatMap((words) =>
      ['Yes, you can come in T.', 'Yes, T is good.', 'Sure, come by T.', 'Yes, T. Ask for Pat when you get here.', 'Yes, T works. What is your full name?'].map((reply) => [words, reply] as const),
    ),
  )('name and number on file: "%s" answered "%s" goes to staff', async (words, reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime(words, s2), { reply: withTime(reply, s2), buyerName: 'Mike Reyes' })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
    expect(await status(lead)).toBe('NEEDS_REVIEW');
  });

  // Review of PR #557: the reply grants the time without naming its day, or says in the same breath that the car is there.
  it.each(
    ['Can I come in T', 'T works?'].flatMap((words) =>
      ['Yes, that works.', 'Yes, HOUR works.', 'Sure, come on in.', 'Yes, that works. Let me know when you are on the way.', 'Yes, you can come in T, it is still available.'].map((reply) => [words, reply] as const),
    ),
  )('name and number on file: "%s" answered "%s" goes to staff (review of PR #557)', async (words, reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime(words, s2), { reply: withTime(reply, s2).replace('HOUR', said(s2)[2]!), buyerName: 'Mike Reyes' })).toEqual({ kind: 'paused', reason: 'BOOKING_CLAIM_WITHOUT_BOOKING' });
    expect(await booked(lead)).toEqual([]);
  });

  it.each([
    ["T doesn't work", 'No problem, we can skip T.'],
    ["I can't do T", 'Ok, no problem. Which day works for you?'],
    ['Can I come in T', 'Yes, it is still available. Which time works for you?'],
  ])('name and number on file: "%s" answered "%s" goes out', async (words, reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime(words, s2), { reply: withTime(reply, s2), buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
  });

  it('"ok to text" beside the number is no question', async () => {
    const { lead, s2 } = await askedAbout(ask);
    expect(await turn(lead, 5, `Mike Reyes ${national(h.phone())}, ok to text`, { reply: `You are all set for ${s2.display}.`, buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([['Hayden Smith'], ['Will Martin']])('"%s" and a number answer "so I can hold it": a name is no question', async (who) => {
    const { lead, s2 } = await askedAbout(ask);
    expect(await turn(lead, 5, `${who} ${national(h.phone())}`, { reply: `You are all set for ${s2.display}.`, buyerName: who })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it.each([['Yes, T is open.'], ['Yes, T is open. Want to come look?'], ['Yes, T is open. Does that work for you?'], ['T works on our side. Does that work for you?']])('name and number on file: a question answered "%s" goes out, and the buyer\'s yes books the time', async (reply) => {
    const { lead, s2 } = await onFile();
    expect(await turn(lead, 5, withTime('Can I come in T', s2), { reply: withTime(reply, s2), buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft' });
    expect(await booked(lead)).toEqual([]);
    expect(await turn(lead, 7, 'Yes', { reply: `You are booked for ${s2.display}.`, buyerName: 'Mike Reyes' })).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  it('with the time held, a question about the visit beside the number does not stop the booking (#554)', async () => {
    const { lead, s2 } = await pilot();
    await turn(lead, 3, withTime('T works', s2), { reply: ask(s2) });
    const r = await turn(lead, 5, `${national(h.phone())}. Can I test drive it when I come in?`, { reply: `Yes, you can. ${s2.display} works.` });
    expect(r).toMatchObject({ kind: 'draft', booked: { slotStart: s2.start } });
  });

  // D98 (#482): in REVIEW with "Book and send" on, the same turn proposes; the proposal is for the time the text names.
  it('in review with Book and send on, the proposal is for the time the reply states, not the marked one', async () => {
    const { lead, s1, s2 } = await pilot();
    const [, day, time] = said(s2);
    await h.message(lead, 'IN', `${day} at ${time} works, John Smith ${national(h.phone())}`, at(3));
    fake.answerJson({ intent: 'appointment_request', confidence: 0.9, reply: `You are booked for ${s2.display}.`, bookSlotStart: s1.start, buyerName: 'John Smith' });
    const r = await draftConversationReply(h.t.cloud, runtime, binding(lead), { review: true, reviewBooking: true });
    expect(r).toMatchObject({ kind: 'draft', proposal: { slot: { start: s2.start } } });
    expect(await booked(lead)).toEqual([]);
    expect(await held(lead)).toBeNull();
  });
});
