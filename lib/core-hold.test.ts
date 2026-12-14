import { describe, expect, it } from 'vitest';
import { answerEvent, coreCharacterToBring, coreGoAhead, endHold, heldSlots, holdState, placeCoreAnswer, roleChangeEvent, type CoreHold, type HoldEvent, type HoldSignup } from './core-hold';
import { freeSlots, placeAnswer } from './signup-slots';

const hold = (over: Partial<CoreHold> = {}): CoreHold => ({ userId: 'u1', characterId: 'core', role: 'healer', releasedAt: null, ...over });
const signup = (over: Partial<HoldSignup> = {}): HoldSignup => ({ userId: 'u1', response: 'accept', characterId: 'core', ...over });
const released = hold({ releasedAt: new Date(Date.UTC(2026, 11, 1)) });

describe('holdState', () => {
  it('holds before the member answers, with no sign-up or an unanswered one', () => {
    expect(holdState(hold(), null)).toBe('unanswered');
    expect(holdState(hold(), signup({ response: null }))).toBe('unanswered');
  });

  it('is answered by an Accept or a Tentative with the core character', () => {
    expect(holdState(hold(), signup())).toBe('answered');
    expect(holdState(hold(), signup({ response: 'tentative' }))).toBe('answered');
  });

  it('is pending while the member brings another character or has declined', () => {
    expect(holdState(hold(), signup({ characterId: 'alt' }))).toBe('pending');
    expect(holdState(hold(), signup({ response: 'absent' }))).toBe('pending');
  });

  it('stays ended whatever the member does next', () => {
    for (const s of [null, signup(), signup({ response: 'tentative' }), signup({ response: null })]) expect(holdState(released, s)).toBe('ended');
  });
});

describe('heldSlots', () => {
  const holds = [
    hold({ userId: 'u1', characterId: 'c1', role: 'tank' }),
    hold({ userId: 'u2', characterId: 'c2', role: 'melee' }),
    hold({ userId: 'u3', characterId: 'c3', role: 'ranged' }),
    hold({ userId: 'u4', characterId: 'c4', role: 'healer' }),
    hold({ userId: 'u5', characterId: 'c5', role: 'healer' }),
    hold({ userId: 'u6', characterId: 'c6', role: 'healer', releasedAt: new Date() }),
  ];
  const signups: HoldSignup[] = [
    { userId: 'u2', response: null, characterId: 'c2' },
    { userId: 'u4', response: 'accept', characterId: 'c4' },
    { userId: 'u5', response: 'accept', characterId: 'alt' },
  ];

  it('counts unanswered holds by the core character\'s role, melee and ranged as DPS, and nothing answered, pending or ended', () => {
    expect(heldSlots(holds, signups)).toEqual({ tank: 1, healer: 0, dps: 2 });
  });

  it('leaves out the member being placed', () => {
    expect(heldSlots(holds, signups, 'u1')).toEqual({ tank: 0, healer: 0, dps: 2 });
  });

  it('holds nothing for a raid with no core characters', () => {
    expect(heldSlots([], signups)).toEqual({ tank: 0, healer: 0, dps: 0 });
  });
});

describe('held slots in the slot rules', () => {
  const requirements = { tank: 1, healer: 2, dps: 3 };
  const rows = [{ userId: 'r1', standing: 'ROSTER' as const, response: 'accept' as const, role: 'healer' as const, characterId: 'h1' }];

  it('takes the held slots before anyone else gets them', () => {
    const holds = [hold({ userId: 'u1', characterId: 'c1', role: 'healer' }), hold({ userId: 'u2', characterId: 'c2', role: 'tank' })];
    expect(freeSlots(requirements, heldSlots(holds, rows), rows)).toEqual({ tank: 0, healer: 0, dps: 3 });
    // A raider's Accept for the last healer slot goes on stand-by while it is held.
    expect(placeAnswer({ response: 'accept', rank: 'RAIDER', role: 'healer', current: null, free: 0 })).toBe('BENCH');
  });

  it('leaves the slots exactly as before when a raid has no core characters', () => {
    expect(freeSlots(requirements, heldSlots([], rows), rows)).toEqual(freeSlots(requirements, { tank: 0, healer: 0, dps: 0 }, rows));
    expect(freeSlots(requirements, heldSlots([], rows), rows)).toEqual({ tank: 1, healer: 1, dps: 3 });
  });
});

describe('placeCoreAnswer', () => {
  it('puts a core Accept on the roster, even past the role\'s number', () => {
    expect(placeCoreAnswer(hold(), { response: 'accept', characterId: 'core' })).toBe('ROSTER');
    // The ordinary rules would have put it on stand-by: the role has no free slot.
    expect(placeAnswer({ response: 'accept', rank: 'RAIDER', role: 'healer', current: null, free: 0 })).toBe('BENCH');
  });

  it('keeps a Tentative core member in the slot', () => {
    expect(placeCoreAnswer(hold(), { response: 'tentative', characterId: 'core' })).toBe('ROSTER');
  });

  it('leaves a Decline, another character and an ended hold to the ordinary rules', () => {
    expect(placeCoreAnswer(hold(), { response: 'absent', characterId: 'core' })).toBeNull();
    expect(placeCoreAnswer(hold(), { response: 'accept', characterId: 'alt' })).toBeNull();
    expect(placeCoreAnswer(released, { response: 'accept', characterId: 'core' })).toBeNull();
    expect(placeCoreAnswer(released, { response: 'tentative', characterId: 'core' })).toBeNull();
  });
});

describe('endHold', () => {
  it('ends an active hold for each event, with its reason', () => {
    const cases: [HoldEvent, HoldSignup | null, boolean, ReturnType<typeof endHold>][] = [
      ['declined', signup(), false, { release: 'DECLINED' }],
      ['declined', null, false, { release: 'DECLINED' }],
      ['switched', signup(), false, { release: 'SWITCHED' }],
      ['switched', null, false, { release: 'SWITCHED' }],
      ['role_changed', signup(), false, { release: 'SWITCHED' }],
      ['lock_in', null, true, { release: 'NO_ANSWER' }],
      ['lock_in', signup({ response: null }), true, { release: 'NO_ANSWER' }],
      ['lock_in', signup({ characterId: 'alt' }), true, { release: 'NOT_BROUGHT' }],
      ['lock_in', signup({ response: 'absent' }), true, { release: 'DECLINED' }],
      ['withdrew', signup({ response: null }), true, { release: 'NO_ANSWER' }],
      ['officer', signup({ response: 'tentative' }), true, { release: 'OFFICER' }],
      ['left_guild', signup(), false, { release: 'LEFT_GUILD' }],
      ['removed', signup(), false, { remove: true }],
      ['deleted', null, false, { remove: true }],
    ];
    for (const [event, s, lockedIn, end] of cases) expect(endHold(hold(), s, event, lockedIn), event).toEqual(end);
  });

  it('keeps an answered hold at lock-in, a Tentative one included, until an officer decides', () => {
    expect(endHold(hold(), signup(), 'lock_in', true)).toBeNull();
    expect(endHold(hold(), signup({ response: 'tentative' }), 'lock_in', true)).toBeNull();
    expect(endHold(hold(), signup({ response: 'tentative' }), 'officer', true)).toEqual({ release: 'OFFICER' });
  });

  it('keeps the hold when an answer is withdrawn before lock-in, unanswered again', () => {
    expect(endHold(hold(), signup({ response: null }), 'withdrew', false)).toBeNull();
    expect(holdState(hold(), signup({ response: null }))).toBe('unanswered');
  });

  it('has nothing to give up when a pending member switches between other characters', () => {
    expect(endHold(hold(), signup({ characterId: 'alt' }), 'switched', false)).toBeNull();
  });

  it('never ends an ended hold again, and nothing but an officer brings it back', () => {
    for (const event of ['declined', 'switched', 'role_changed', 'lock_in', 'withdrew', 'officer', 'left_guild'] as const) {
      expect(endHold(released, signup(), event, true), event).toBeNull();
    }
    // A later Accept with the core character is an ordinary Accept: no held slot, no roster by right.
    expect(holdState(released, signup())).toBe('ended');
    expect(heldSlots([released], [])).toEqual({ tank: 0, healer: 0, dps: 0 });
    expect(placeCoreAnswer(released, { response: 'accept', characterId: 'core' })).toBeNull();
    // Taking it off the list, or the character being deleted, still removes the row.
    expect(endHold(released, null, 'removed', true)).toEqual({ remove: true });
  });
});

describe('coreCharacterToBring', () => {
  it('brings the core character on an Accept or a Tentative with none chosen, ahead of the default', () => {
    expect(coreCharacterToBring(hold(), 'accept', null)).toBe('core');
    expect(coreCharacterToBring(hold(), 'tentative', null)).toBe('core');
  });

  it('leaves a chosen character, a Decline, an ended hold and no hold to the ordinary rules', () => {
    expect(coreCharacterToBring(hold(), 'accept', 'alt')).toBeNull();
    expect(coreCharacterToBring(hold(), 'absent', null)).toBeNull();
    expect(coreCharacterToBring(released, 'accept', null)).toBeNull();
    expect(coreCharacterToBring(null, 'accept', null)).toBeNull();
  });
});

describe('coreGoAhead', () => {
  it('needs it to decline or bring another character while the hold occupies a slot, an unanswered one included', () => {
    for (const before of [null, signup({ response: null }), signup(), signup({ response: 'tentative' })]) {
      expect(coreGoAhead(hold(), before, { response: 'absent', characterId: 'core' })).toBe('declined');
      expect(coreGoAhead(hold(), before, { response: 'accept', characterId: 'alt' })).toBe('switched');
      expect(coreGoAhead(hold(), before, { response: 'tentative', characterId: 'alt' })).toBe('switched');
    }
  });

  it('needs none for an Accept or a Tentative with the core character', () => {
    for (const response of ['accept', 'tentative'] as const) expect(coreGoAhead(hold(), signup(), { response, characterId: 'core' })).toBeNull();
    expect(coreGoAhead(hold(), null, { response: 'tentative', characterId: 'core' })).toBeNull();
  });

  it('leaves a pending or ended hold to the ordinary rules: no core slot to give up', () => {
    expect(coreGoAhead(hold(), signup({ characterId: 'alt' }), { response: 'absent', characterId: 'alt' })).toBeNull();
    expect(coreGoAhead(hold(), signup({ response: 'absent' }), { response: 'accept', characterId: 'alt' })).toBeNull();
    expect(coreGoAhead(released, signup(), { response: 'absent', characterId: 'core' })).toBeNull();
  });
});

describe('answerEvent', () => {
  it('is a Decline, another character, or nothing for the core character', () => {
    expect(answerEvent(hold(), { response: 'absent', characterId: 'core' })).toBe('declined');
    expect(answerEvent(hold(), { response: 'accept', characterId: 'alt' })).toBe('switched');
    expect(answerEvent(hold(), { response: 'tentative', characterId: 'core' })).toBeNull();
  });
});

describe('roleChangeEvent (713)', () => {
  const before = { ...signup(), role: 'healer' as const };

  it('gives up the core slot when the core character changes into a full role', () => {
    expect(roleChangeEvent(hold(), before, { characterId: 'core', role: 'tank', free: 0 })).toBe('role_changed');
    expect(roleChangeEvent(hold(), { ...before, response: 'tentative' }, { characterId: 'core', role: 'dps', free: 0 })).toBe('role_changed');
  });

  it('keeps the hold when the new role has a free slot, or the role stays', () => {
    expect(roleChangeEvent(hold(), before, { characterId: 'core', role: 'tank', free: 1 })).toBeNull();
    expect(roleChangeEvent(hold(), before, { characterId: 'core', role: 'healer', free: 0 })).toBeNull();
  });

  it('leaves another character, and a pending or ended hold, to the other rules', () => {
    expect(roleChangeEvent(hold(), before, { characterId: 'alt', role: 'tank', free: 0 })).toBeNull();
    expect(roleChangeEvent(hold(), { ...before, characterId: 'alt' }, { characterId: 'alt', role: 'tank', free: 0 })).toBeNull();
    expect(roleChangeEvent(released, before, { characterId: 'core', role: 'tank', free: 0 })).toBeNull();
  });

  it("ends it as a switch, and only while it's answered", () => {
    expect(endHold(hold(), signup({ characterId: 'alt' }), 'role_changed', false)).toBeNull();
    expect(endHold(hold(), signup({ response: null }), 'role_changed', false)).toBeNull();
  });
});
