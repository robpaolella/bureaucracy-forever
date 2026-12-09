import { describe, expect, it } from 'vitest';
import { cantPlay, characterRoles, classCanPlay } from './class-roles';

describe('the roles each class can play (SYNC-SPEC §7, Chosen role)', () => {
  const plays = (c: Parameters<typeof classCanPlay>[0]) => (['tank', 'healer', 'dps'] as const).filter((r) => classCanPlay(c, r));

  it.each([
    ['warrior', ['tank', 'dps']],
    ['paladin', ['tank', 'healer', 'dps']],
    ['druid', ['tank', 'healer', 'dps']],
    ['priest', ['healer', 'dps']],
    ['shaman', ['healer', 'dps']],
    ['hunter', ['dps']],
    ['rogue', ['dps']],
    ['mage', ['dps']],
    ['warlock', ['dps']],
  ] as const)('%s plays %j', (wowClass, roles) => {
    expect(plays(wowClass)).toEqual(roles);
  });

  it("lists a character's own role first, then the others in the order Tank, Healer, DPS", () => {
    expect(characterRoles({ class: 'MAGE', raidRole: 'RANGED' })).toEqual(['dps']);
    expect(characterRoles({ class: 'DRUID', raidRole: 'HEALER' })).toEqual(['healer', 'tank', 'dps']);
    expect(characterRoles({ class: 'WARRIOR', raidRole: 'MELEE' })).toEqual(['dps', 'tank']);
    expect(characterRoles({ class: 'PALADIN', raidRole: 'TANK' })).toEqual(['tank', 'healer', 'dps']);
  });

  it("always allows a character's own role, even where the table doesn't list it", () => {
    expect(characterRoles({ class: 'WARRIOR', raidRole: 'HEALER' })).toEqual(['healer', 'tank', 'dps']);
    expect(cantPlay({ name: 'Odd Ball', class: 'WARRIOR', raidRole: 'HEALER' }, 'healer')).toBeNull();
  });

  it('says why a role is refused, naming the character and class', () => {
    expect(cantPlay({ name: 'Paper Trail', class: 'MAGE', raidRole: 'RANGED' }, 'tank')).toBe("Paper Trail is a Mage and can't play Tank.");
    expect(cantPlay({ name: 'Ink Well', class: 'SHAMAN', raidRole: 'HEALER' }, 'tank')).toBe("Ink Well is a Shaman and can't play Tank.");
    expect(cantPlay({ name: 'Wax Seal', class: 'WARRIOR', raidRole: 'TANK' }, 'healer')).toBe("Wax Seal is a Warrior and can't play Healer.");
    expect(cantPlay({ name: 'Red Tape', class: 'DRUID', raidRole: 'HEALER' }, 'tank')).toBeNull();
  });
});
