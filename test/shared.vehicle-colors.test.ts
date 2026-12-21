import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formColor, storeColor } from '../src/shared/vehicle-colors.js';

/*
 * #417: which dealer color names can be given to Facebook's form, by the Store (its own rule, copied) or by the box
 * (facebookColor, tested in worker.store-ui-location.test.ts). The planner holds a car with any other name.
 */

/** The pinned Store build's own function Qc and the words of its list Zc, run from its file (with Xc, the colors). */
function pinnedStore(): { color: (name: string) => string | null; words: string[] } {
  const assets = path.join(import.meta.dirname, 'fixtures/extensions/market-lister-store-1.3.0/assets');
  const file = readdirSync(assets).find((n) => /^queue-.*\.js$/.test(n))!;
  const source = /var Xc=\[.*?\],Zc=\[\[.*?\]\];function Qc\(e\)\{.*?return null\}(?=function \$c)/s.exec(readFileSync(path.join(assets, file), 'utf8'));
  expect(source).not.toBeNull();
  return new Function(`${source![0]};return { color: Qc, words: Zc.map((z) => z[0]) };`)() as ReturnType<typeof pinnedStore>;
}

/** Names the Pilot Dealer website gave for used cars on 2026-12-10, and shapes that test each branch of the rule. */
const NAMES = [
  'Ice', 'Ice Cap', 'Pearl', 'Cement', 'Graphite', 'Copper', 'Copper Crest', 'Palomino', 'Palomino W Ash Bamboo', 'Silver Sky/Midnight Black', 'Maroon', 'Caviar',
  'Frostbite', 'Warm Ivory', 'Light Frost Beige/Mountain Brown', 'Satin Steel', 'Magnetic Gray/Midnight Black', 'Majestic White/Black Obsidian', 'Sterling',
  'Parchment', 'Nightfall Mica', 'Wind Chill Pearl', 'Cognac', 'Ebony', 'Light Slate', 'Black Red', 'Diesel Gray/Black', 'Brown/Black', 'Onyx', 'Electric',
  'Gideon/Very Dark Atmosphere', 'Super Black', 'Charcoal', 'Off-White', 'off white', 'Lunar grey metallic', 'Blueprint', 'Titanium', 'Redwood', 'Blackened', '', '  ',
];

describe('#417 storeColor: the color the Store fills by itself', () => {
  it('answers as the pinned Store build does, for every name', () => {
    const { color, words } = pinnedStore();
    expect(words.length).toBe(36);
    // Every word of its list: alone, inside a longer word, and before and after every other one (its order decides).
    const pairs = words.flatMap((a) => words.map((b) => `${a} ${b}`));
    for (const name of [...NAMES, ...words, ...words.map((w) => `x${w}x`), ...pairs]) expect([name, storeColor(name) ?? null]).toEqual([name, color(name)]);
  });
});

describe('#417 formColor: the color the form gets from the Store or the box', () => {
  it('is the Store\'s when it has one, else the box\'s own', () => {
    expect(formColor('Toyota', 'interior', 'Graphite')).toBe('Charcoal');
    expect(formColor('Toyota', 'exterior', 'Silver Sky/Midnight Black')).toBe('Silver');
    expect(formColor('Toyota', 'exterior', 'Underground')).toBe('Gray');
    expect(formColor('Nissan', 'interior', 'Almond')).toBe('Beige');
  });
  it('is none for a name neither knows', () => {
    // 'Pearl' and 'Pear' are cut by the website: at Pilot Dealer the same 'Pearl' stood on white and on red cars (#419).
    for (const name of ['Electric', 'Pearl', 'Pear']) expect([name, formColor('Toyota', 'exterior', name)]).toEqual([name, undefined]);
    expect(formColor('Toyota', 'interior', 'Java')).toBeUndefined();
    expect(formColor('Honda', 'exterior', 'Underground')).toBeUndefined();
    expect(formColor('Toyota', 'exterior', '')).toBeUndefined();
  });
  it('#419: knows the names checked against the dealership photos (2026-12-14)', () => {
    const names = [
      ['Toyota', 'exterior', { Ice: 'White', Steel: 'Silver', 'Cutting Edge': 'Silver', 'Smoked Mesquite': 'Brown', Meteor: 'Gray' }],
      ['Toyota', 'interior', { Cement: 'Gray', Moonstone: 'Gray', Redwood: 'Brown' }],
      ['LEXUS', 'exterior', { Iridium: 'Silver', Caviar: 'Black', 'Nightfall Mica': 'Blue' }],
      ['LEXUS', 'interior', { Palomino: 'Tan', 'Palomino W Ash Bamboo': 'Tan', Parchment: 'Beige' }],
    ] as const;
    for (const [make, part, colors] of names) for (const [name, color] of Object.entries(colors)) expect([make, name, formColor(make, part, name)]).toEqual([make, name, color]);
    // The whole names keep their color, and a name counts only for its make and its part of the car.
    expect(formColor('Toyota', 'exterior', 'Ice Cap')).toBe('White');
    expect(formColor('Toyota', 'exterior', 'Meteor Shower')).toBe('Gray');
    expect(formColor('Honda', 'exterior', 'Ice')).toBeUndefined();
    expect(formColor('Toyota', 'interior', 'Ice')).toBeUndefined();
    expect(formColor('Toyota', 'exterior', 'Caviar')).toBeUndefined();
  });
});
