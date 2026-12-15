import { describe, expect, it } from 'vitest';
import { coreRoleWarning, coreWarning, goAheadWarning, overlapWarning, placeOf, placement, placementSentence, type Change, type Placed } from './signup-placement';
import { signupRole } from './signup-slots';

const row = (over: Partial<Placed> = {}): Placed => ({ standing: 'ROSTER', response: 'accept', role: 'healer', rank: 'RAIDER', movedOffAt: null, ...over });

// A melee and a ranged character's sign-up on the default role: both count as DPS (signupRole).
const melee = signupRole(null, { class: 'ROGUE', raidRole: 'MELEE' });
const ranged = signupRole(null, { class: 'MAGE', raidRole: 'RANGED' });

// Word for word from SYNC-SPEC §8, Placement sentences.
describe('placement sentences', () => {
  it('names the role a slot is in, a Tank, a Healer or DPS', () => {
    expect(placementSentence(row())).toBe("You're on the roster as a Healer.");
    expect(placementSentence(row({ role: 'tank' }))).toBe("You're on the roster as a Tank.");
    expect(placementSentence(row({ role: melee }))).toBe("You're on the roster as DPS.");
    expect(placementSentence(row({ role: ranged, response: 'tentative' }))).toBe("You're on the roster as DPS.");
    expect(placementSentence(row({ role: null }))).toBe("You're on the roster.");
  });

  it('says a raider\'s Accept waits because the role is full', () => {
    expect(placementSentence(row({ standing: 'BENCH' }))).toBe("Healers are full. You're on stand-by; we'll message you if a slot opens.");
    expect(placementSentence(row({ standing: 'BENCH', role: 'tank' }))).toBe("Tanks are full. You're on stand-by; we'll message you if a slot opens.");
    expect(placementSentence(row({ standing: 'BENCH', role: ranged }))).toBe("DPS are full. You're on stand-by; we'll message you if a slot opens.");
  });

  it('with stand-by off, promises a raider\'s Accept only an officer\'s slot, since nothing fills (#868)', () => {
    expect(placementSentence(row({ standing: 'BENCH', standbyAllowed: false }))).toBe("You're on stand-by; we'll message you if an officer gives you a slot.");
    expect(placementSentence(row({ standing: 'BENCH', standbyAllowed: true }))).toBe("Healers are full. You're on stand-by; we'll message you if a slot opens.");
    expect(placementSentence(row({ standing: 'BENCH', response: 'tentative', standbyAllowed: false }))).toMatch(/^You're Tentative, so you're on stand-by/);
    expect(placementSentence(row({ standbyAllowed: false }))).toBe("You're on the roster as a Healer.");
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

// Word for word from SYNC-SPEC §8, Warning texts.
describe('go-ahead warnings', () => {
  const change = (over: Partial<Change> = {}): Change => ({
    before: { standing: 'ROSTER', response: 'accept', role: 'healer' }, response: 'tentative', standing: 'BENCH', character: { name: 'Paper Trail', role: 'healer' }, ...over,
  });

  it('warns a slot holder changing to Tentative, naming the held role', () => {
    expect(goAheadWarning(change())).toBe('Switching to Tentative gives up your Healer slot. It may go to someone on stand-by.');
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role: 'tank' }, character: { name: 'Paper Trail', role: 'tank' } })))
      .toBe('Switching to Tentative gives up your Tank slot. It may go to someone on stand-by.');
    // The answer wins over a switch into a full role in the same change.
    expect(goAheadWarning(change({ character: { name: 'Paper Trail', role: 'tank' } }))).toBe('Switching to Tentative gives up your Healer slot. It may go to someone on stand-by.');
  });

  it('warns a slot holder declining, whatever their answer was', () => {
    for (const response of ['accept', 'tentative'] as const) {
      expect(goAheadWarning(change({ before: { standing: 'ROSTER', response, role: 'healer' }, response: 'absent', standing: 'ROSTER' })))
        .toBe('Declining gives up your Healer slot. It may go to someone on stand-by.');
    }
  });

  it('warns a switch into a full role, naming the new character, the held role and the full one', () => {
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role: 'tank' }, response: 'accept' })))
      .toBe("Healers are full. Bringing Paper Trail gives up your Tank slot, and you'll go on stand-by for Healers.");
    // A Tentative holder's switch alone keeps the answer, so the full role is why the slot goes (#633).
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'tentative', role: 'tank' }, response: 'tentative' })))
      .toBe("Healers are full. Bringing Paper Trail gives up your Tank slot, and you'll go on stand-by for Healers.");
  });

  it('says DPS for melee and ranged, singular and plural', () => {
    for (const role of [melee, ranged]) {
      expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role } }))).toBe('Switching to Tentative gives up your DPS slot. It may go to someone on stand-by.');
      expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role }, response: 'absent', standing: 'ROSTER' }))).toBe('Declining gives up your DPS slot. It may go to someone on stand-by.');
      expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role: 'tank' }, response: 'accept', character: { name: 'Paper Trail', role } })))
        .toBe("DPS are full. Bringing Paper Trail gives up your Tank slot, and you'll go on stand-by for DPS.");
      expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role }, response: 'accept', character: { name: 'Paper Trail', role: 'healer' } })))
        .toBe("Healers are full. Bringing Paper Trail gives up your DPS slot, and you'll go on stand-by for Healers.");
    }
  });

  it('is null when the slot is kept or there is none to give up', () => {
    expect(goAheadWarning(change({ standing: 'ROSTER' }))).toBeNull();
    expect(goAheadWarning(change({ response: 'accept', standing: 'ROSTER', character: { name: 'Paper Trail', role: 'tank' } }))).toBeNull();
    expect(goAheadWarning(change({ before: { standing: 'BENCH', response: 'accept', role: 'healer' } }))).toBeNull();
    expect(goAheadWarning(change({ before: { standing: 'BENCH', response: 'accept', role: 'healer' }, response: 'absent', standing: 'ROSTER' }))).toBeNull();
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: null, role: 'healer' }, response: 'absent', standing: 'ROSTER' }))).toBeNull();
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'absent', role: 'healer' }, response: 'absent', standing: 'ROSTER' }))).toBeNull();
    // A slot with no character (kept from before 609) has no role to give up.
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role: null }, response: 'absent', standing: 'ROSTER' }))).toBeNull();
    expect(goAheadWarning(change({ before: { standing: 'ROSTER', response: 'accept', role: null } }))).toBeNull();
  });
});

describe('core placement sentences', () => {
  const core = (state: 'unanswered' | 'answered' | 'pending' | 'ended') => ({ characterName: 'Red Tape', state });

  it('says a core Accept or Tentative is in the core slot', () => {
    expect(placementSentence(row(), core('answered'))).toBe("You're on the roster in your core slot with Red Tape.");
    expect(placementSentence(row({ response: 'tentative' }), core('answered'))).toBe("You're Tentative and keep your core slot with Red Tape until an officer decides.");
  });

  it('says an unanswered core slot is held until lock-in, with or without a row', () => {
    const held = 'Your core slot with Red Tape is held for you until roster lock-in. Accept to keep it.';
    expect(placement(row({ response: null }), core('unanswered'))).toEqual({ place: null, placement: held });
  });

  it('uses the ordinary sentences once the hold is pending or ended', () => {
    expect(placementSentence(row(), core('ended'))).toBe("You're on the roster as a Healer.");
    expect(placementSentence(row({ standing: 'BENCH' }), core('ended'))).toBe("Healers are full. You're on stand-by; we'll message you if a slot opens.");
    expect(placementSentence(row({ role: 'tank' }), core('pending'))).toBe("You're on the roster as a Tank.");
    expect(placementSentence(row({ response: 'absent' }), core('pending'))).toBeNull();
  });
});

describe('go-ahead warnings for a chosen role (713)', () => {
  const change = (character: Change['character']): Change => ({ before: { standing: 'ROSTER', response: 'accept', role: 'healer' }, response: 'accept', standing: 'BENCH', character });

  it('warns choosing a full role for the character already brought', () => {
    expect(goAheadWarning(change({ name: 'Red Tape', role: 'tank', roleOnly: true }))).toBe("Tanks are full. Switching to Tank gives up your Healer slot, and you'll go on stand-by for Tanks.");
    expect(goAheadWarning(change({ name: 'Red Tape', role: 'dps', roleOnly: true }))).toBe("DPS are full. Switching to DPS gives up your Healer slot, and you'll go on stand-by for DPS.");
  });

  it('names the chosen role when bringing another character in it, and keeps the old sentence on its default', () => {
    expect(goAheadWarning(change({ name: 'Rubber Stamp', role: 'tank', chosen: true }))).toBe("Tanks are full. Bringing Rubber Stamp as a Tank gives up your Healer slot, and you'll go on stand-by for Tanks.");
    expect(goAheadWarning(change({ name: 'Paper Trail', role: 'tank' }))).toBe("Tanks are full. Bringing Paper Trail gives up your Healer slot, and you'll go on stand-by for Tanks.");
  });

  it('says nothing when the new role has room', () => {
    expect(goAheadWarning({ ...change({ name: 'Red Tape', role: 'tank', roleOnly: true }), standing: 'ROSTER' })).toBeNull();
  });
});

describe('core go-ahead warnings', () => {
  it('warns declining a core slot', () => {
    expect(coreWarning('declined', 'Red Tape', 'Red Tape')).toBe("Declining gives up your core slot with Red Tape. It may go to someone else, and it won't come back if you change your mind.");
  });

  it('warns switching away from the core character, naming both', () => {
    expect(coreWarning('switched', 'Red Tape', 'Paper Trail')).toBe("Bringing Paper Trail gives up your core slot with Red Tape. Paper Trail signs up like anyone else, and the core slot won't come back if you change your mind.");
  });

  it('warns choosing a full role for the core character (713)', () => {
    expect(coreRoleWarning('Rubber Stamp', 'healer')).toBe("Switching to Healer gives up your core slot with Rubber Stamp. Healers are full, so you'll go on stand-by for Healers, and the core slot won't come back if you change your mind.");
    expect(coreRoleWarning('Rubber Stamp', 'dps')).toBe("Switching to DPS gives up your core slot with Rubber Stamp. DPS are full, so you'll go on stand-by for DPS, and the core slot won't come back if you change your mind.");
  });
});

describe('overlapWarning', () => {
  const at = (iso: string) => new Date(iso);
  it('names one raid without its date, with its guild time', () => {
    expect(overlapWarning([{ name: "Onyxia's Lair — Mon Jun 1", startsAt: at('2099-06-01T20:00:00Z') }]))
      .toBe("You're also core in Onyxia's Lair, Mon, Jun 1 · 1:00 PM guild time. It overlaps this raid, so you may not make both.");
  });
  it('names several raids in one sentence', () => {
    expect(overlapWarning([{ name: 'A', startsAt: at('2099-06-01T20:00:00Z') }, { name: 'B', startsAt: at('2099-06-01T21:30:00Z') }]))
      .toBe("You're also core in A, Mon, Jun 1 · 1:00 PM guild time, and B, Mon, Jun 1 · 2:30 PM guild time. They overlap this raid, so you may not make more than one.");
    expect(overlapWarning([{ name: 'A', startsAt: at('2099-06-01T20:00:00Z') }, { name: 'B', startsAt: at('2099-06-01T21:00:00Z') }, { name: 'C', startsAt: at('2099-06-01T22:00:00Z') }]))
      .toContain('A, Mon, Jun 1 · 1:00 PM guild time, B, Mon, Jun 1 · 2:00 PM guild time, and C,');
  });
});
