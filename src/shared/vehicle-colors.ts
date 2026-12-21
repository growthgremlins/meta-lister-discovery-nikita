/*
 * #374 (live 2026-12-09): Facebook's vehicle form keeps Next disabled until Exterior color and Interior color are both
 * chosen. The Store 1.3.0 fills them only when the dealer's color name holds a plain color word (queue-*.js Qc
 * @0d14a5c); a name like 'Dark Cosmos' or 'Boulder' is skipped and the create stopped at Next. MEASURED on the six forms
 * recorded on box 1: Next enabled on the four with both colors, disabled on the two with one or both empty.
 *
 * This file turns such a name into one of the colors Facebook offers. A buyer reads it, so nothing is guessed: a maker's
 * name is listed here only after its color was looked at on the dealership's own pictures of a car with that name.
 *
 * #417: the cloud's planner reads it too (formColor) and holds a car with a name nobody can turn into a color. So a name
 * added here must be on the boxes before the cloud has it: an older box would still stop at Next.
 */

/** The colors Facebook's two color dropdowns offer (the Store's own list, queue-*.js Xc @0d14a5c). */
export const FACEBOOK_COLORS = [
  'Black', 'Blue', 'Brown', 'Gold', 'Green', 'Gray', 'Pink', 'Purple', 'Red', 'Silver', 'Orange', 'White', 'Yellow',
  'Charcoal', 'Off white', 'Tan', 'Beige', 'Burgundy', 'Turquoise',
] as const;
export type FacebookColor = (typeof FACEBOOK_COLORS)[number];
export type CarPart = 'exterior' | 'interior';

/**
 * By make (lower case) and part: the maker's color names, each looked at on Pilot Dealer's inventory pictures on 2026-12-09.
 * Those pictures are photos of the car, except Storm Cloud, Meteor Shower, Dark Cosmos, Boulder and Macadamia, where they
 * are Toyota's own renders. Storm Cloud, Overcast and Celestite are blue-grays, and Meteor Shower a warm gray: Gray is the
 * nearest. Toyota's 'Electric' is not listed: the website cuts the name, and Toyota has a blue and a lime that start with it.
 *
 * #419, looked at the same way on photos of 2026-12-14: Ice, Steel, Cutting Edge, Smoked Mesquite, Meteor, Cement, Moonstone,
 * Redwood and the Lexus names. Most were seen on one car; Ice on 19, Cement on 4 (a fifth 'Cement' car has black seats).
 * 'Pearl' is not listed: the website cuts that name too, and it stood on white and on red cars. The website's own
 * simplified color is not used: it was wrong on at least 7 of the 34 cars it would have let through.
 */
const MAKER_COLORS: Readonly<Record<string, Readonly<Record<CarPart, readonly (readonly [string, FacebookColor])[]>>>> = {
  toyota: {
    exterior: [
      ['ice cap', 'White'],
      ['underground', 'Gray'],
      ['heavy metal', 'Gray'],
      ['storm cloud', 'Gray'],
      ['meteor shower', 'Gray'],
      ['overcast', 'Gray'],
      ['dark cosmos', 'Blue'],
      ['ocean gem', 'Blue'],
      ['celestite', 'Gray'],
      ['ice', 'White'],
      ['steel', 'Silver'],
      ['cutting edge', 'Silver'],
      ['smoked mesquite', 'Brown'],
      ['meteor', 'Gray'],
    ],
    interior: [
      ['boulder', 'Gray'],
      ['ash', 'Gray'],
      ['portobello', 'Brown'],
      ['macadamia', 'Beige'],
      ['nutmeg', 'Tan'],
      ['cement', 'Gray'],
      ['moonstone', 'Gray'],
      ['redwood', 'Brown'],
    ],
  },
  lexus: {
    exterior: [
      ['iridium', 'Silver'],
      ['caviar', 'Black'],
      ['nightfall mica', 'Blue'],
    ],
    interior: [
      ['palomino', 'Tan'],
      ['parchment', 'Beige'],
    ],
  },
  nissan: {
    exterior: [['gun', 'Gray']],
    interior: [['almond', 'Beige']],
  },
};

/**
 * The Facebook color for a dealer's color name, or undefined when it is not known: the maker's name at the start of the
 * text (what follows is the trim, 'Boulder SofTex trim'), else the one plain color word the name holds.
 */
export function facebookColor(make: string, part: CarPart, name: string | undefined): FacebookColor | undefined {
  const n = (name ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (n === '') return undefined;
  const maker = MAKER_COLORS[make.trim().toLowerCase()]?.[part].find(([k]) => n === k || (n.startsWith(k) && !/[a-z0-9]/.test(n.charAt(k.length))));
  if (maker) return maker[1];
  const plain = n.replace(/\bgrey\b/g, 'gray').replace(/\boff-white\b/g, 'off white');
  const held = FACEBOOK_COLORS.filter((c) => new RegExp(`\\b${c.toLowerCase()}\\b`).test(plain)).filter((c, _, all) => !(c === 'White' && all.includes('Off white')));
  return held.length === 1 ? held[0] : undefined;
}

/**
 * The Store's own words, in its order (queue-*.js Zc of the pinned 1.3.0 build). Copied, and compared with that build by
 * test/shared.vehicle-colors.test.ts.
 */
const STORE_WORDS: readonly (readonly [string, FacebookColor])[] = [
  ['off white', 'Off white'],
  ['off-white', 'Off white'],
  ['wind chill', 'White'],
  ['blizzard', 'White'],
  ['charcoal', 'Charcoal'],
  ['graphite', 'Charcoal'],
  ['burgundy', 'Burgundy'],
  ['bordeaux', 'Burgundy'],
  ['maroon', 'Burgundy'],
  ['wine', 'Burgundy'],
  ['cream', 'Off white'],
  ['ivory', 'Off white'],
  ['turquoise', 'Turquoise'],
  ['teal', 'Turquoise'],
  ['silver', 'Silver'],
  ['gray', 'Gray'],
  ['grey', 'Gray'],
  ['black', 'Black'],
  ['ebony', 'Black'],
  ['white', 'White'],
  ['blue', 'Blue'],
  ['ruby', 'Red'],
  ['crimson', 'Red'],
  ['scarlet', 'Red'],
  ['red', 'Red'],
  ['green', 'Green'],
  ['brown', 'Brown'],
  ['bronze', 'Brown'],
  ['gold', 'Gold'],
  ['orange', 'Orange'],
  ['yellow', 'Yellow'],
  ['pink', 'Pink'],
  ['purple', 'Purple'],
  ['violet', 'Purple'],
  ['tan', 'Tan'],
  ['beige', 'Beige'],
];

/** The color the Store fills by itself for a dealer's color name, or undefined when it skips the field (queue-*.js Qc). */
export function storeColor(name: string): FacebookColor | undefined {
  const n = name.trim().toLowerCase();
  if (n === '') return undefined;
  return (
    FACEBOOK_COLORS.find((c) => c.toLowerCase() === n) ??
    STORE_WORDS.find(([word]) => new RegExp(`\\b${word}\\b`).test(n))?.[1] ??
    STORE_WORDS.find(([word]) => word.length >= 4 && n.includes(word))?.[1]
  );
}

/** The color Facebook's form gets for a dealer's color name: the Store's, else the box's own. Undefined: the field stays empty. */
export function formColor(make: string, part: CarPart, name: string): FacebookColor | undefined {
  return storeColor(name) ?? facebookColor(make, part, name);
}
