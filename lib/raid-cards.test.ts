import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ raids: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: { raid: { findMany: mocks.raids }, raidTemplate: { findMany: vi.fn() } } }));
import { loadRaidCards } from './raid-cards';

const char = (id: string, raidRole: string) => ({ id, name: id, class: 'PRIEST', spec: 'Holy', raidRole });
const signup = (n: number, over: Record<string, unknown> = {}, role = 'HEALER') => ({
  userId: `u${n}`, response: 'ACCEPT', standing: 'ROSTER', movedOffAt: null, character: char(`c${n}`, role),
  user: { discordId: `d${n}`, rank: 'RAIDER', characters: [] }, ...over,
});
const core = (n: number, over: Record<string, unknown> = {}) => ({ userId: `u${n}`, characterId: `c${n}`, releasedAt: null, character: { name: `Core ${n}`, raidRole: 'HEALER' }, user: { discordId: `d${n}` }, ...over });
const raid = (over: Record<string, unknown> = {}) => ({
  id: 'r', name: 'Onyxia', startsAt: new Date('2099-01-02T02:00:00Z'), durationMin: 180, notes: null, cancelledAt: null, requirements: { tank: 1, healer: 2, dps: 1 },
  status: 'SCHEDULED', locksAt: new Date('2099-01-02T00:00:00Z'), template: { short: 'ONY' }, core: [], signups: [], ...over,
});
const load = async (r: object, viewer: string | null = 'd1') => { mocks.raids.mockResolvedValue([r]); return (await loadRaidCards(new Date(0), viewer))[0]; };

beforeEach(() => mocks.raids.mockReset());

describe('loadRaidCards slots filled', () => {
  it('counts Accept and Tentative on the roster and held core slots; stand-by and declines count nothing', async () => {
    const card = await load(raid({
      core: [core(5), core(2, { characterId: 'c2' })],
      signups: [signup(1), signup(2), signup(3, { response: 'TENTATIVE' }), signup(4, { standing: 'BENCH' }), signup(6, { response: 'ABSENT' }), signup(7, {}, 'MELEE')],
    }));
    // u5 is core and has no sign-up: a held Healer slot. u2 is core and answered with their own character, so the row counts, not a second slot.
    expect(card.counts).toEqual({ tank: 0, healer: 4, melee: 1, ranged: 0 });
  });
});

describe('loadRaidCards coreHold', () => {
  it('is true only for the viewer\u2019s own unreleased hold', async () => {
    expect((await load(raid({ core: [core(1)] }))).coreHold).toBe(true);
    expect((await load(raid({ core: [core(1, { releasedAt: new Date(0) })] }))).coreHold).toBe(false);
    expect((await load(raid({ core: [core(2)] }))).coreHold).toBe(false);
    expect((await load(raid({ core: [core(1)] }), null)).coreHold).toBe(false);
  });

  it('names the character the viewer’s active hold brings, and none otherwise', async () => {
    expect((await load(raid({ core: [core(2), core(1)] }))).coreCharacterId).toBe('c1');
    expect((await load(raid({ core: [core(1, { releasedAt: new Date(0) })] }))).coreCharacterId).toBeNull();
    expect((await load(raid({ core: [core(2)] }))).coreCharacterId).toBeNull();
    expect((await load(raid({ core: [core(1)] }), null)).coreCharacterId).toBeNull();
  });
});

describe('loadRaidCards place', () => {
  it('says on the roster, with the answer it was worked out for', async () => {
    const card = await load(raid({ signups: [signup(1)] }));
    expect(card.place).toEqual({ tone: 'ok', pill: 'On the roster', text: "You're on the roster as a Healer.", answer: 'accept' });
  });

  it('says stand-by when the role is full', async () => {
    const card = await load(raid({ signups: [signup(1, { standing: 'BENCH' }), signup(2), signup(3)] }));
    expect(card.place).toMatchObject({ pill: 'Stand-by', text: "Healers are full. You're on stand-by; we'll message you if a slot opens.", answer: 'accept' });
  });

  it('holds a core slot for a member with no sign-up', async () => {
    const card = await load(raid({ core: [core(1)] }), 'd1');
    expect(card.place).toMatchObject({ pill: 'Core slot held', answer: null });
    expect(card.counts.healer).toBe(1);
  });

  it('invites an unanswered member to stand-by when every slot is filled, and not before', async () => {
    const full = raid({ requirements: { tank: 0, healer: 1, dps: 0 }, signups: [signup(2)] });
    expect((await load(full)).place).toMatchObject({ pill: 'No slots left', answer: null });
    expect((await load(raid({ signups: [signup(2)] }))).place).toBeNull();
  });

  it('says nothing for a raid that no longer takes answers, or to someone not signed in', async () => {
    expect((await load(raid({ requirements: { tank: 0, healer: 1, dps: 0 }, signups: [signup(2)], status: 'LOCKED' }))).place).toBeNull();
    expect((await load(raid({ requirements: { tank: 0, healer: 1, dps: 0 }, signups: [signup(2)] }), null)).place).toBeNull();
  });
});
