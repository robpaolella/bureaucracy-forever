import { describe, expect, it } from 'vitest';
import { characterSlotRole, classCanPlay, freeSlots, isRaider, nextInLine, nextQueuedAt, overBy, placeAnswer, raisedRoles, settleRow, signupCountRole, signupRole, slotsFor, standbyLine, type Answering, type QueueRow } from './signup-slots';

const none = { tank: 0, healer: 0, dps: 0 };
const answer = (over: Partial<Answering>): Answering => ({ response: 'accept', rank: 'RAIDER', role: 'tank', current: null, free: 1, ...over });
const t = (minute: number) => new Date(Date.UTC(2026, 11, 1, 20, minute));

// A melee and a ranged character's sign-up on the default role: both count as DPS (signupRole).
const melee = signupRole(null, { class: 'ROGUE', raidRole: 'MELEE' });
const ranged = signupRole(null, { class: 'MAGE', raidRole: 'RANGED' });

describe('the role a sign-up counts in (#716)', () => {
  const druidHealer = { class: 'DRUID', raidRole: 'HEALER' };

  it('is the brought character\'s own role on the default, melee and ranged as DPS, and none without a character', () => {
    expect(signupRole(null, druidHealer)).toBe('healer');
    expect(signupRole(null, { class: 'WARRIOR', raidRole: 'TANK' })).toBe('tank');
    expect(melee).toBe('dps');
    expect(ranged).toBe('dps');
    expect(signupRole(null, null)).toBeNull();
    expect(signupRole('TANK', null)).toBeNull();
  });

  it('is the chosen role when one is stored, as a Druid healer counted as a Tank', () => {
    expect(signupRole('TANK', druidHealer)).toBe('tank');
    expect(signupRole('DPS', druidHealer)).toBe('dps');
    expect(signupRole('HEALER', { class: 'PALADIN', raidRole: 'TANK' })).toBe('healer');
    expect(signupRole('DPS', { class: 'MAGE', raidRole: 'RANGED' })).toBe('dps');
  });

  it("ignores a stored choice the character's class can't play (left by older code), counting its own role", () => {
    expect(signupRole('TANK', { class: 'MAGE', raidRole: 'RANGED' })).toBe('dps');
    expect(signupRole('HEALER', { class: 'WARRIOR', raidRole: 'TANK' })).toBe('tank');
  });

  it('knows the roles each class can play (SYNC-SPEC §7, Chosen role)', () => {
    const plays = (c: Parameters<typeof classCanPlay>[0]) => (['tank', 'healer', 'dps'] as const).filter((r) => classCanPlay(c, r));
    expect(plays('warrior')).toEqual(['tank', 'dps']);
    expect(plays('paladin')).toEqual(['tank', 'healer', 'dps']);
    expect(plays('druid')).toEqual(['tank', 'healer', 'dps']);
    expect(plays('priest')).toEqual(['healer', 'dps']);
    expect(plays('shaman')).toEqual(['healer', 'dps']);
    for (const c of ['hunter', 'mage', 'rogue', 'warlock'] as const) expect(plays(c)).toEqual(['dps']);
  });

  it("keeps the character's own four-value role for the web's count buckets while the sign-up counts in it", () => {
    expect(signupCountRole(null, { class: 'MAGE', raidRole: 'RANGED' })).toBe('ranged');
    expect(signupCountRole('DPS', { class: 'ROGUE', raidRole: 'MELEE' })).toBe('melee');
    expect(signupCountRole('TANK', druidHealer)).toBe('tank');
    expect(signupCountRole('DPS', druidHealer)).toBe('dps');
    expect(signupCountRole('TANK', { class: 'MAGE', raidRole: 'RANGED' })).toBe('ranged');
    expect(signupCountRole(null, null)).toBeNull();
  });

  it('converts a character\'s own role for holds and the core list', () => {
    expect(characterSlotRole('melee')).toBe('dps');
    expect(characterSlotRole('healer')).toBe('healer');
    expect(characterSlotRole(null)).toBeNull();
  });
});

describe('isRaider', () => {
  it('counts Raider, Trial and Officer ranks as raiders and everyone else as a social', () => {
    expect((['RAIDER', 'TRIAL', 'OFFICER', 'SOCIAL', null] as const).map(isRaider)).toEqual([true, true, true, false, false]);
  });
});

describe('slots', () => {
  it('takes held core slots off each role, never below 0', () => {
    expect(slotsFor({ tank: 2, healer: 3, dps: 15 }, { tank: 1, healer: 4, dps: 0 })).toEqual({ tank: 1, healer: 0, dps: 15 });
  });

  it('counts slot rows in the brought role, melee and ranged together as DPS, and ignores stand-by, unanswered and declined rows', () => {
    const free = freeSlots({ tank: 2, healer: 2, dps: 3 }, { tank: 1, healer: 0, dps: 0 }, [
      { standing: 'ROSTER', response: 'accept', role: melee },
      { standing: 'ROSTER', response: 'tentative', role: ranged },
      { standing: 'ROSTER', response: 'accept', role: 'tank' },
      { standing: 'BENCH', response: 'accept', role: 'healer' },
      { standing: 'ROSTER', response: null, role: 'healer' },
      { standing: 'ROSTER', response: 'absent', role: 'healer' },
      { standing: 'ROSTER', response: 'accept', role: null },
    ]);
    expect(free).toEqual({ tank: 0, healer: 2, dps: 1 });
  });

  it('reports a role over its number as no free slots', () => {
    expect(freeSlots({ tank: 1, healer: 0, dps: 0 }, none, [{ standing: 'ROSTER', response: 'accept', role: 'tank' }, { standing: 'ROSTER', response: 'accept', role: 'tank' }]).tank).toBe(0);
  });

  it('reports "over by N" from slot rows above the number, never below 0 and never counting stand-by', () => {
    const over = overBy({ tank: 1, healer: 2, dps: 1 }, { tank: 0, healer: 0, dps: 1 }, [
      { standing: 'ROSTER', response: 'accept', role: 'tank' },
      { standing: 'ROSTER', response: 'tentative', role: 'tank' },
      { standing: 'ROSTER', response: 'accept', role: 'healer' },
      { standing: 'ROSTER', response: 'accept', role: melee },
      { standing: 'BENCH', response: 'accept', role: 'tank' },
      { standing: 'ROSTER', response: 'accept', role: null },
    ]);
    expect(over).toEqual({ tank: 1, healer: 0, dps: 1 });
  });

  it('counts held core slots above the number as over, even with no slot rows', () => {
    expect(overBy({ tank: 1, healer: 2, dps: 1 }, { tank: 2, healer: 1, dps: 0 }, [{ standing: 'ROSTER', response: 'accept', role: 'healer' }])).toEqual({ tank: 1, healer: 0, dps: 0 });
  });

  it('lists only the roles a new number raises', () => {
    expect(raisedRoles({ tank: 2, healer: 4, dps: 10 }, { tank: 3, healer: 3, dps: 10 })).toEqual(['tank']);
    expect(raisedRoles({ tank: 2, healer: 4, dps: 10 }, { tank: 1, healer: 4, dps: 9 })).toEqual([]);
  });
});

describe('placeAnswer', () => {
  it('puts a raider: Accept in a free slot, Accept in a full role on stand-by, Tentative on stand-by, Decline nowhere', () => {
    expect(placeAnswer(answer({}))).toBe('ROSTER');
    expect(placeAnswer(answer({ free: 0 }))).toBe('BENCH');
    expect(placeAnswer(answer({ response: 'tentative' }))).toBe('BENCH');
    expect(placeAnswer(answer({ response: 'absent' }))).toBe('ROSTER');
  });

  it('puts a social on stand-by for Accept or Tentative, even with a free slot, and nowhere for Decline', () => {
    for (const rank of ['SOCIAL', null] as const) {
      expect(placeAnswer(answer({ rank }))).toBe('BENCH');
      expect(placeAnswer(answer({ rank, response: 'tentative' }))).toBe('BENCH');
      expect(placeAnswer(answer({ rank, response: 'absent' }))).toBe('ROSTER');
    }
  });

  it('never gives a slot to an Accept with no character', () => {
    expect(placeAnswer(answer({ role: null, free: 5 }))).toBe('BENCH');
  });

  it('lets an Accept fill a melee or ranged slot alike, since both count as DPS', () => {
    expect(placeAnswer(answer({ role: melee }))).toBe('ROSTER');
    expect(placeAnswer(answer({ role: ranged }))).toBe('ROSTER');
  });

  it('keeps a slot on the same answer, or Tentative to Accept, even when the role is full', () => {
    const holder = { standing: 'ROSTER' as const, response: 'accept' as const, role: 'tank' as const, movedOffAt: null };
    expect(placeAnswer(answer({ free: 0, current: holder }))).toBe('ROSTER');
    expect(placeAnswer(answer({ rank: 'SOCIAL', free: 0, current: holder }))).toBe('ROSTER');
    expect(placeAnswer(answer({ free: 0, current: { ...holder, response: 'tentative' } }))).toBe('ROSTER');
    expect(placeAnswer(answer({ response: 'tentative', free: 0, current: { ...holder, response: 'tentative' } }))).toBe('ROSTER');
    expect(placeAnswer(answer({ role: null, free: 0, current: { ...holder, role: null } }))).toBe('ROSTER');
  });

  it('gives up the slot from Accept to Tentative, or on a switch to a full role', () => {
    const holder = { standing: 'ROSTER' as const, response: 'accept' as const, role: 'tank' as const, movedOffAt: null };
    expect(placeAnswer(answer({ response: 'tentative', current: holder }))).toBe('BENCH');
    expect(placeAnswer(answer({ role: 'healer', free: 0, current: holder }))).toBe('BENCH');
    expect(placeAnswer(answer({ role: 'healer', free: 1, current: holder }))).toBe('ROSTER');
  });

  it('never moves in a raider an officer moved off, even with a free slot', () => {
    expect(placeAnswer(answer({ current: { standing: 'ROSTER', response: null, role: 'tank', movedOffAt: t(0) } }))).toBe('BENCH');
    expect(placeAnswer(answer({ current: { standing: 'BENCH', response: 'accept', role: 'tank', movedOffAt: t(0) } }))).toBe('BENCH');
  });
});

describe('nextQueuedAt', () => {
  const now = t(30);
  it('sets the place when the answer changes to Accept or Tentative, including a first answer', () => {
    expect(nextQueuedAt(null, { response: 'accept', role: 'tank' }, now)).toEqual(now);
    expect(nextQueuedAt({ response: null, role: 'tank', queuedAt: null }, { response: 'tentative', role: 'tank' }, now)).toEqual(now);
    expect(nextQueuedAt({ response: 'tentative', role: 'tank', queuedAt: t(1) }, { response: 'accept', role: 'tank' }, now)).toEqual(now);
    expect(nextQueuedAt({ response: 'accept', role: 'tank', queuedAt: t(1) }, { response: 'tentative', role: 'tank' }, now)).toEqual(now);
    expect(nextQueuedAt({ response: 'absent', role: 'tank', queuedAt: t(1) }, { response: 'accept', role: 'tank' }, now)).toEqual(now);
  });

  it('keeps the place on the same answer again, and on a switch within the same role (melee to ranged is DPS to DPS)', () => {
    expect(nextQueuedAt({ response: 'accept', role: 'tank', queuedAt: t(1) }, { response: 'accept', role: 'tank' }, now)).toEqual(t(1));
    expect(nextQueuedAt({ response: 'accept', role: melee, queuedAt: t(1) }, { response: 'accept', role: ranged }, now)).toEqual(t(1));
  });

  it('sets the place on a switch to a character with a different role', () => {
    expect(nextQueuedAt({ response: 'accept', role: 'tank', queuedAt: t(1) }, { response: 'accept', role: 'healer' }, now)).toEqual(now);
    expect(nextQueuedAt({ response: 'accept', role: null, queuedAt: t(1) }, { response: 'accept', role: 'healer' }, now)).toEqual(now);
  });

  it('leaves the place alone on a Decline', () => {
    expect(nextQueuedAt({ response: 'accept', role: 'tank', queuedAt: t(1) }, { response: 'absent', role: 'tank' }, now)).toEqual(t(1));
  });
});

const q = (id: string, over: Partial<QueueRow>): QueueRow => ({ id, standing: 'BENCH', response: 'accept', role: 'tank', rank: 'RAIDER', queuedAt: t(0), movedOffAt: null, inGuild: true, ...over });

describe('standbyLine', () => {
  it("orders raiders' Accepts, then raiders' Tentatives, then socials, each by place, so a later Accept passes an earlier Tentative", () => {
    const rows = [
      q('social-early', { rank: 'SOCIAL', queuedAt: t(0) }),
      q('tentative-early', { response: 'tentative', queuedAt: t(1) }),
      q('accept-late', { queuedAt: t(9) }),
      q('accept-early', { rank: 'TRIAL', queuedAt: t(2) }),
      q('social-tentative', { rank: 'SOCIAL', response: 'tentative', queuedAt: t(3) }),
    ];
    expect(standbyLine(rows, 'tank').map((r) => r.id)).toEqual(['accept-early', 'accept-late', 'tentative-early', 'social-early', 'social-tentative']);
  });

  it('places an answer an officer gave by the same rules: a changed answer goes to the back of its group', () => {
    const officerAnswered = nextQueuedAt({ response: 'tentative', role: 'tank', queuedAt: t(0) }, { response: 'accept', role: 'tank' }, t(5))!;
    const rows = [q('waiting', { queuedAt: t(3) }), q('officer-set', { queuedAt: officerAnswered })];
    expect(standbyLine(rows, 'tank').map((r) => r.id)).toEqual(['waiting', 'officer-set']);
  });

  it('breaks a tie in place by the order the site saved them, and puts rows with no place last in their group', () => {
    const rows = [q('b', {}), q('none', { queuedAt: null }), q('a', {})];
    expect(standbyLine(rows, 'tank').map((r) => r.id)).toEqual(['a', 'b', 'none']);
  });

  it('keeps each role to its own line, melee and ranged in DPS, and sign-ups without a character apart', () => {
    const rows = [q('melee', { role: melee }), q('ranged', { role: ranged, queuedAt: t(1) }), q('tank', {}), q('nochar', { role: null }), q('slot', { standing: 'ROSTER' })];
    expect(standbyLine(rows, 'dps').map((r) => r.id)).toEqual(['melee', 'ranged']);
    expect(standbyLine(rows, null).map((r) => r.id)).toEqual(['nochar']);
    expect(standbyLine(rows, 'tank').map((r) => r.id)).toEqual(['tank']);
  });
});

describe('nextInLine', () => {
  it("picks the first raider's Accept on that role's stand-by", () => {
    expect(nextInLine([q('second', { queuedAt: t(2) }), q('first', { queuedAt: t(1) }), q('healer', { role: 'healer', queuedAt: t(0) })], 'tank')?.id).toBe('first');
  });

  it('skips Tentatives, socials, members moved off by an officer and members who left the guild', () => {
    const rows = [
      q('tentative', { response: 'tentative', queuedAt: t(0) }),
      q('moved-off', { movedOffAt: t(0), queuedAt: t(0) }),
      q('left', { inGuild: false, queuedAt: t(0) }),
      q('social', { rank: 'SOCIAL', queuedAt: t(0) }),
      q('picked', { queuedAt: t(5) }),
    ];
    expect(nextInLine(rows, 'tank')?.id).toBe('picked');
  });

  it('picks nobody when nobody qualifies', () => {
    expect(nextInLine([q('tentative', { response: 'tentative' }), q('social', { rank: 'SOCIAL' }), q('moved-off', { movedOffAt: t(0) })], 'tank')).toBeNull();
    expect(nextInLine([], 'dps')).toBeNull();
  });
});

describe('settleRow', () => {
  const after = (over: Partial<Parameters<typeof settleRow>[1]> = {}) => ({ standing: 'ROSTER' as const, response: 'accept' as const, characterId: 'c1', inGuild: true, queuedAt: t(0), ...over });
  it('moves nobody when the character stays, whatever its role now', () => {
    expect(settleRow({ characterId: 'c1' }, after(), t(30))).toBeNull();
    expect(settleRow({ characterId: 'c1' }, after({ standing: 'BENCH' }), t(30))).toBeNull();
  });
  it('puts a row whose character is gone on stand-by with the one it brings now, its place set then', () => {
    expect(settleRow({ characterId: 'c1' }, after({ characterId: 'main' }), t(30))).toEqual({ standing: 'BENCH', queuedAt: t(30) });
    expect(settleRow({ characterId: 'c1' }, after({ characterId: null, response: 'tentative', standing: 'BENCH' }), t(30))).toEqual({ standing: 'BENCH', queuedAt: t(30) });
  });
  it('frees a leaver\'s slot, keeping the answer and place, and leaves a leaver on stand-by alone', () => {
    expect(settleRow({ characterId: 'c1' }, after({ inGuild: false }), t(30))).toEqual({ standing: 'BENCH', queuedAt: t(0) });
    expect(settleRow({ characterId: 'c1' }, after({ inGuild: false, response: 'tentative' }), t(30))).toEqual({ standing: 'BENCH', queuedAt: t(0) });
    expect(settleRow({ characterId: 'c1' }, after({ inGuild: false, standing: 'BENCH' }), t(30))).toBeNull();
  });
  it('leaves Declines and unanswered rows as they are', () => {
    expect(settleRow({ characterId: 'c1' }, after({ response: 'absent', characterId: 'main', inGuild: false }), t(30))).toBeNull();
    expect(settleRow({ characterId: 'c1' }, after({ response: null, characterId: null, inGuild: false }), t(30))).toBeNull();
  });
});
