import { describe, expect, it } from 'vitest';
import { placeOf, placement, placementSentence, type Placed } from './signup-placement';

const row = (over: Partial<Placed> = {}): Placed => ({ standing: 'ROSTER', response: 'accept', role: 'healer', rank: 'RAIDER', movedOffAt: null, ...over });

// Word for word from SYNC-SPEC §8, Placement sentences.
describe('placement sentences', () => {
  it('names the role a slot is in, a Tank, a Healer or DPS', () => {
    expect(placementSentence(row())).toBe("You're on the roster as a Healer.");
    expect(placementSentence(row({ role: 'tank' }))).toBe("You're on the roster as a Tank.");
    expect(placementSentence(row({ role: 'melee' }))).toBe("You're on the roster as DPS.");
    expect(placementSentence(row({ role: 'ranged', response: 'tentative' }))).toBe("You're on the roster as DPS.");
    expect(placementSentence(row({ role: null }))).toBe("You're on the roster.");
  });

  it('says a raider\'s Accept waits because the role is full', () => {
    expect(placementSentence(row({ standing: 'BENCH' }))).toBe("Healers are full. You're on stand-by; we'll message you if a slot opens.");
    expect(placementSentence(row({ standing: 'BENCH', role: 'tank' }))).toBe("Tanks are full. You're on stand-by; we'll message you if a slot opens.");
    expect(placementSentence(row({ standing: 'BENCH', role: 'ranged' }))).toBe("DPS are full. You're on stand-by; we'll message you if a slot opens.");
  });

  it('tells a Tentative on stand-by to switch to Accept', () => {
    expect(placementSentence(row({ standing: 'BENCH', response: 'tentative' }))).toBe("You're Tentative, so you're on stand-by. Switch to Accept when you can make the whole raid.");
  });

  it('tells a social, or someone an officer moved off, that an officer gives the slot', () => {
    const officer = "You're on stand-by; we'll message you if an officer gives you a slot.";
    expect(placementSentence(row({ standing: 'BENCH', rank: 'SOCIAL' }))).toBe(officer);
    expect(placementSentence(row({ standing: 'BENCH', rank: null, response: 'tentative' }))).toBe(officer);
    expect(placementSentence(row({ standing: 'BENCH', movedOffAt: new Date() }))).toBe(officer);
    expect(placementSentence(row({ standing: 'BENCH', role: null, rank: 'SOCIAL' }))).toBe(officer);
  });

  it('asks a member with no character to add one', () => {
    expect(placementSentence(row({ standing: 'BENCH', role: null }))).toBe("You're on stand-by until you add a character on the site.");
    expect(placementSentence(row({ standing: 'BENCH', role: null, response: 'tentative' }))).toBe("You're on stand-by until you add a character on the site.");
  });

  it('is null when unanswered or declined, and never explains the order', () => {
    for (const r of [row({ response: null }), row({ response: 'absent' }), row({ standing: 'BENCH', response: 'absent' })]) {
      expect(placement(r)).toEqual({ place: null, placement: null });
    }
    expect(placeOf(row())).toBe('roster');
    expect(placeOf(row({ standing: 'BENCH', response: 'tentative' }))).toBe('standby');
  });
});
