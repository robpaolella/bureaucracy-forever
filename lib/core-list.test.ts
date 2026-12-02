import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));
import { additionEffect, CORE_REASONS, coreListError, overlapWarnings, overWarnings, removalEffect, sameCoreList, type CoreCandidate } from './core-list';

const char = (id: string, userId: string, over: Partial<CoreCandidate> = {}): CoreCandidate => ({ id, name: `Char ${id}`, userId, ownerName: `owner-${userId}`, role: 'healer', canSignUp: true, ...over });

describe('coreListError', () => {
  it('passes one character per member whose owner can sign up', () => {
    expect(coreListError(['a', 'b'], [char('a', 'u1'), char('b', 'u2')])).toBeNull();
    expect(coreListError([], [])).toBeNull();
  });

  it('refuses a second character for the same member', () => {
    expect(coreListError(['a', 'b'], [char('a', 'u1'), char('b', 'u1')])).toBe("Char a and Char b are both owner-u1's characters. Pick one character per member.");
  });

  it('refuses a character whose owner is view-only or not in the guild', () => {
    const viewOnly = char('a', 'u1', { canSignUp: false });
    expect(coreListError(['a'], [viewOnly])).toBe("Char a can't be core: owner-u1 can't sign up for raids.");
  });

  it('refuses a character that no longer exists', () => {
    expect(coreListError(['a', 'gone'], [char('a', 'u1')])).toBe(CORE_REASONS.missing);
  });
});

describe('overWarnings', () => {
  it('warns for each role whose core characters outnumber its slots, never for one that fits', () => {
    const list = [char('a', 'u1'), char('b', 'u2'), char('c', 'u3', { role: 'melee' }), char('d', 'u4', { role: 'ranged' })];
    expect(overWarnings({ tank: 0, healer: 1, dps: 1 }, list)).toEqual([
      { kind: 'over', role: 'healer', message: '2 core Healers for 1 slot. Core members always get in, so Healers will be over by 1.' },
      { kind: 'over', role: 'dps', message: '2 core DPS for 1 slot. Core members always get in, so DPS will be over by 1.' },
    ]);
    expect(overWarnings({ tank: 0, healer: 2, dps: 2 }, list)).toEqual([]);
  });
});

describe('overlapWarnings', () => {
  const start = new Date('2099-11-05T04:00:00Z');
  const at = (h: number) => new Date(start.getTime() + h * 3600_000);
  const client = (rows: { userId: string; raid: { id: string; name: string; startsAt: Date; durationMin: number } }[]) => {
    const findMany = vi.fn().mockResolvedValue(rows);
    return { findMany, client: { raidCore: { findMany }, character: {} } as never };
  };

  it('warns about a member core in another raid whose times overlap, in guild time', async () => {
    const { client: c, findMany } = client([
      { userId: 'u1', raid: { id: 'r2', name: 'Hyjal Summit — Wed Nov 4', startsAt: at(2), durationMin: 180 } },
      // Ended before this one starts.
      { userId: 'u1', raid: { id: 'r3', name: 'Onyxia — Wed Nov 4', startsAt: at(-3), durationMin: 180 } },
    ]);
    expect(await overlapWarnings(c, { id: 'r1', startsAt: start, durationMin: 180 }, [char('a', 'u1'), char('b', 'u2')])).toEqual([
      { kind: 'overlap', characterId: 'a', raidId: 'r2', message: 'Also core in Hyjal Summit, Wed, Nov 4 · 10:00 PM. The times overlap.' },
    ]);
    // Active holds on other, not-cancelled raids only.
    expect(findMany.mock.calls[0][0].where).toMatchObject({ userId: { in: ['u1', 'u2'] }, releasedAt: null, raid: { cancelledAt: null, id: { not: 'r1' } } });
  });

  it('keeps a raid name that has no date to take off', async () => {
    const { client: c } = client([{ userId: 'u1', raid: { id: 'r2', name: 'Hyjal Summit', startsAt: at(2), durationMin: 180 } }]);
    const [w] = await overlapWarnings(c, { id: 'r1', startsAt: start, durationMin: 180 }, [char('a', 'u1')]);
    expect(w.message).toBe('Also core in Hyjal Summit, Wed, Nov 4 · 10:00 PM. The times overlap.');
  });

  it('reads nothing for an empty list', async () => {
    const { client: c, findMany } = client([]);
    expect(await overlapWarnings(c, { startsAt: start, durationMin: 180 }, [])).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('core-list edit rules (finding 5)', () => {
  const hold = { userId: 'u1', characterId: 'c1', role: 'healer' as const, releasedAt: null };
  const signup = (response: 'accept' | 'tentative' | 'absent' | null, characterId = 'c1', standing: 'ROSTER' | 'BENCH' = 'ROSTER') => ({ userId: 'u1', response, characterId, standing });

  describe('removing a character', () => {
    it('frees the slot of an unanswered hold', () => {
      expect(removalEffect(hold, null)).toBe('free');
      expect(removalEffect(hold, signup(null))).toBe('free');
    });
    it('leaves a member who accepted with it on the roster as an ordinary Accept', () => {
      expect(removalEffect(hold, signup('accept'))).toBe('keep');
    });
    it('moves a Tentative core member to stand-by', () => {
      expect(removalEffect(hold, signup('tentative'))).toBe('standby');
    });
    it('changes nothing for a pending or ended hold', () => {
      expect(removalEffect(hold, signup('accept', 'c2'))).toBe('none');
      expect(removalEffect(hold, signup('absent'))).toBe('none');
      expect(removalEffect({ ...hold, releasedAt: new Date() }, null)).toBe('none');
    });
  });

  describe('adding a character', () => {
    const c = { id: 'c1', userId: 'u1' };
    it('puts a member who accepted or is Tentative with it on the roster', () => {
      expect(additionEffect(c, signup('accept', 'c1', 'BENCH'), false)).toEqual({ place: 'roster', release: null });
      expect(additionEffect(c, signup('tentative', 'c1', 'BENCH'), false)).toEqual({ place: 'roster', release: null });
    });
    it('holds a slot for a member who has not answered', () => {
      expect(additionEffect(c, null, false)).toEqual({ place: 'held', release: null });
      expect(additionEffect(c, signup(null), false)).toEqual({ place: 'held', release: null });
    });
    it('leaves a member signed up with another character, or who declined, as they are', () => {
      expect(additionEffect(c, signup('accept', 'c2'), false)).toEqual({ place: 'other_character', release: null });
      expect(additionEffect(c, signup('absent'), false)).toEqual({ place: 'declined', release: null });
    });
    it('after lock-in, keeps only a hold whose member already answered with the character', () => {
      expect(additionEffect(c, signup('tentative'), true)).toEqual({ place: 'roster', release: null });
      expect(additionEffect(c, null, true)).toEqual({ place: 'held', release: 'NO_ANSWER' });
      expect(additionEffect(c, signup('accept', 'c2'), true)).toEqual({ place: 'other_character', release: 'NOT_BROUGHT' });
      expect(additionEffect(c, signup('absent'), true)).toEqual({ place: 'declined', release: 'DECLINED' });
    });
  });
});

describe('sameCoreList', () => {
  it('compares the characters, not their order', () => {
    expect(sameCoreList(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameCoreList([], [])).toBe(true);
    expect(sameCoreList(['a'], ['b'])).toBe(false);
    expect(sameCoreList(['a'], ['a', 'b'])).toBe(false);
  });
});
