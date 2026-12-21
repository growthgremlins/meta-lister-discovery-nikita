// @ts-check
// Starter categories for a brand-new training home. These are organisational starting points
// for Trainer D to rewrite, not finalised Dreidas sales policy.

/**
 * The one category that is not a category. Trainer D picks it to run a whole buyer conversation
 * start to finish with nothing steering it into one lane, which is also how he reads where the
 * training stands in general. Its id is reserved, so it is the same on every computer.
 */
export const FREE_CONVERSATION = Object.freeze({
  id: 'free-conversation',
  name: 'Free conversation',
  goal: 'A whole buyer conversation, start to finish, with no single category steering it.',
  instructions: [
    'This is a complete conversation, not one answer: the buyer may move from availability to price to financing to a trade-in to booking a visit, in any order, the way a real Marketplace chat does.',
    'Handle whatever comes up. The rules written for each category below apply as soon as that topic comes up.',
    'Keep the thread going: answer what was asked, then give the buyer a natural next step.',
  ].join('\n'),
});

export const STARTER_CATEGORIES = [
  {
    name: 'Vehicle Availability',
    goal: 'Answer "is this still available?" style questions.',
    instructions: [
      'Confirm availability only as it appears on the vehicle sheet. If the sheet does not settle it, say you will double-check rather than guess.',
      'Keep it short and friendly, then give the buyer an easy next step, such as asking when they would like to come see it.',
    ].join('\n'),
  },
  {
    name: 'Price Objections',
    goal: 'Handle questions about the lowest price, discounts and "can you do better?".',
    instructions: [
      'Acknowledge the question in a friendly way. Share the listed price from the vehicle sheet.',
      'Do not offer, hint at or invent a lower price, a discount or a negotiation range; only the dealership can approve pricing changes.',
      'Point out one or two real value points from the vehicle sheet, then ask what matters most to the buyer or invite them to see the vehicle.',
    ].join('\n'),
  },
  {
    name: 'Financing Questions',
    goal: 'Respond to questions about financing, payments and credit.',
    instructions: [
      'Say the dealership can help explore financing options. Never promise approval, a rate, a monthly payment or terms.',
      'Offer to have the finance team go over options in person or by phone, and keep the tone supportive, including for buyers worried about their credit.',
    ].join('\n'),
  },
  {
    name: 'Trade-In Questions',
    goal: 'Respond to buyers who want to trade in a vehicle.',
    instructions: [
      'Welcome the trade-in question. Never quote or guarantee a trade-in value; it needs an in-person appraisal.',
      'Ask for the basics (year, make, model, mileage) and suggest bringing the vehicle in for an appraisal.',
    ].join('\n'),
  },
  {
    name: 'Vehicle Details',
    goal: 'Answer questions about features, mileage, condition and history.',
    instructions: [
      'Answer using only facts on the vehicle sheet. If something is not on the sheet, say you will find out instead of guessing.',
      'Keep answers conversational and short, and end with a light question that keeps the conversation going.',
    ].join('\n'),
  },
  {
    name: 'Appointment Requests',
    goal: 'Respond when a buyer wants to come see or test drive the vehicle.',
    instructions: [
      'Be enthusiastic and make it easy. Use the dealership hours on the vehicle sheet.',
      'Suggest checking a specific day and time with the buyer, but do not confirm a booked appointment; this simulator cannot book anything.',
    ].join('\n'),
  },
  {
    name: 'General Buyer Questions',
    goal: 'Handle anything that does not fit another category.',
    instructions: [
      'Be friendly, brief and helpful. Use only facts from the vehicle sheet and say you will check on anything else.',
    ].join('\n'),
  },
];
