import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ raid: vi.fn(), linked: vi.fn(), characters: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { raid: { findUnique: mocks.raid, findMany: mocks.linked }, character: { findMany: mocks.characters }, reserve: { groupBy: async () => [] } } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { loadRaidView } from './raid-view';

const main = { id: 'main', name: 'Samplemain', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK' };
const alt = { id: 'alt', name: 'Samplealt', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER' };
const raid = (character: Record<string, unknown> | null = main, mains: Record<string, unknown>[] = [main]) => ({
  id: 'raid', name: 'Sample raid', status: 'SCHEDULED', startsAt: new Date('2099-01-01'), locksAt: new Date('2099-01-01'),
  durationMin: 180, notes: null, cancelReason: null, postedAt: null, requirements: {}, templateId: null, template: null, series: null,
  discordThreadId: null, discordMessageId: null, officerThreadId: null, lockInHours: 24, lockedInAt: null, firstNight: null, followUp: null, core: [], standbyAllowed: true, reservesAllowed: true, reserveCount: 2, sharedReserves: false,
  signups: [{ standing: 'ROSTER', response: 'ACCEPT', attended: null, character,
    user: { discordId: 'member', characters: mains, reserves: [] } }],
});
beforeEach(() => {
  mocks.raid.mockResolvedValue(raid());
  mocks.linked.mockReset();
  mocks.characters.mockReset().mockResolvedValue([{ ...main, isMain: true }]);
});

const mage = { id: 'mage', name: 'Samplemage', class: 'MAGE', spec: 'Frost', raidRole: 'RANGED' };
const druid = { id: 'druid', name: 'Sampledruid', class: 'DRUID', spec: 'Restoration', raidRole: 'HEALER' };
it('returns null linked for an unlinked raid', async () => {
  expect((await loadRaidView('raid', null))?.linked).toBeNull();
  expect(mocks.linked).not.toHaveBeenCalled();
});

it.each([
  ['first', { firstNight: null, followUp: { id: 'other', name: 'Second', startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null } }, 'first'],
  ['follow-up', { firstNight: { id: 'other', name: 'First', startsAt: new Date('2098-12-31'), durationMin: 180, cancelledAt: null }, followUp: null }, 'follow_up'],
])('returns exactly the linked API fields for the %s night', async (_label, relations, night) => {
  mocks.raid.mockResolvedValue({ ...raid(), ...relations });
  mocks.linked.mockResolvedValue([
    { id: 'raid', status: 'SCHEDULED', locksAt: new Date('2099-01-01'), startsAt: new Date('2099-01-01'), durationMin: 180, cancelledAt: null },
    { id: 'other', status: 'SCHEDULED', locksAt: new Date('2099-01-02'), startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null },
  ]);
  const linked = (await loadRaidView('raid', null))?.linked;
  expect(linked).toEqual({ id: 'other', name: relations.firstNight?.name ?? relations.followUp!.name, startsAt: (relations.firstNight?.startsAt ?? relations.followUp!.startsAt).toISOString(), night, bothOpen: true, sharedReserves: false });
  expect(Object.keys(linked ?? {}).sort()).toEqual(['bothOpen', 'id', 'name', 'night', 'sharedReserves', 'startsAt']);
});

// SYNC-SPEC §4: the bot names both nights in a reserve message only for a pair that shares its reserves; an older pair keeps one set per night.
it.each([[true], [false]])('reports sharedReserves %s from the requested night', async (sharedReserves) => {
  mocks.raid.mockResolvedValue({ ...raid(), sharedReserves, firstNight: null, followUp: { id: 'other', name: 'Second', startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null, sharedReserves } });
  mocks.linked.mockResolvedValue([
    { id: 'raid', status: 'SCHEDULED', locksAt: new Date('2099-01-01'), startsAt: new Date('2099-01-01'), durationMin: 180, cancelledAt: null },
    { id: 'other', status: 'SCHEDULED', locksAt: new Date('2099-01-02'), startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null },
  ]);
  expect((await loadRaidView('raid', null))?.linked?.sharedReserves).toBe(sharedReserves);
});

it.each([
  ['cancelled', { id: 'other', status: 'SCHEDULED', locksAt: new Date('2099-01-02'), startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: new Date() }],
  ['done', { id: 'other', status: 'DONE', locksAt: new Date('2099-01-02'), startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null }],
  ['locked', { id: 'other', status: 'SCHEDULED', locksAt: new Date(0), startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null }],
])('marks bothOpen false when the other night is %s', async (_label, other) => {
  mocks.raid.mockResolvedValue({ ...raid(), followUp: { id: 'other', name: 'Second', startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null } });
  mocks.linked.mockResolvedValue([
    { id: 'raid', status: 'SCHEDULED', locksAt: new Date('2099-01-01'), startsAt: new Date('2099-01-01'), durationMin: 180, cancelledAt: null }, other,
  ]);
  expect((await loadRaidView('raid', null))?.linked?.bothOpen).toBe(false);
});

it.each([
  ['cancelled', { status: 'SCHEDULED', locksAt: new Date('2099-01-01'), startsAt: new Date('2099-01-01'), durationMin: 180, cancelledAt: new Date() }],
  ['done', { status: 'DONE', locksAt: new Date('2099-01-01'), startsAt: new Date('2099-01-01'), durationMin: 180, cancelledAt: null }],
  ['locked', { status: 'SCHEDULED', locksAt: new Date(0), startsAt: new Date('2099-01-01'), durationMin: 180, cancelledAt: null }],
])('marks bothOpen false when the requested night is %s', async (_label, requested) => {
  mocks.raid.mockResolvedValue({ ...raid(), ...requested, followUp: { id: 'other', name: 'Second', startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null } });
  mocks.linked.mockResolvedValue([
    { id: 'raid', ...requested },
    { id: 'other', status: 'SCHEDULED', locksAt: new Date('2099-01-02'), startsAt: new Date('2099-01-02'), durationMin: 180, cancelledAt: null },
  ]);
  expect((await loadRaidView('raid', null))?.linked?.bothOpen).toBe(false);
});

it('uses the stored OPEN_UNTIL_START close time for bothOpen', async () => {
  vi.useFakeTimers();
  try {
    const startsAt = new Date('2099-01-02T20:00:00Z');
    mocks.raid.mockResolvedValue({ ...raid(), startsAt, locksAt: startsAt, followUp: { id: 'other', name: 'Second', startsAt, durationMin: 180, cancelledAt: null } });
    mocks.linked.mockResolvedValue([
      { id: 'raid', status: 'SCHEDULED', locksAt: startsAt, startsAt, durationMin: 180, cancelledAt: null },
      { id: 'other', status: 'SCHEDULED', locksAt: startsAt, startsAt, durationMin: 180, cancelledAt: null },
    ]);
    vi.setSystemTime(new Date(startsAt.getTime() - 1));
    expect((await loadRaidView('raid', null))?.linked?.bothOpen).toBe(true);
    vi.setSystemTime(startsAt);
    expect((await loadRaidView('raid', null))?.linked?.bothOpen).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('adds only the brought character for a member whose lone character has one role, a Mage', async () => {
  mocks.raid.mockResolvedValue(raid(mage, [mage]));
  mocks.characters.mockResolvedValue([{ ...mage, isMain: true }]);
  const view = await loadRaidView('raid', 'member');
  expect(view?.viewer?.character).toEqual({ id: 'mage', name: 'Samplemage', wowClass: 'mage', spec: 'Frost', raidRole: 'ranged', level: null, underRaidLevel: false });
  expect(view?.viewer).toMatchObject({ role: 'dps', roleChosen: false });
  expect(view?.viewer).not.toHaveProperty('characters');
});
it('sends a lone Druid its one character with every role it can play, its own first (SYNC-SPEC §4, Chosen role)', async () => {
  mocks.raid.mockResolvedValue(raid(druid, [druid]));
  mocks.characters.mockResolvedValue([{ ...druid, isMain: true }]);
  const view = await loadRaidView('raid', 'member');
  expect(view?.viewer?.characters).toEqual([{ id: 'druid', name: 'Sampledruid', wowClass: 'druid', spec: 'Restoration', raidRole: 'healer', level: null, underRaidLevel: false, isMain: true, roles: ['healer', 'tank', 'dps'] }]);
  expect(view?.viewer).toMatchObject({ role: 'healer', roleChosen: false });
});
it.each([
  ['a chosen role it can play', 'TANK', 'tank', true],
  ["a stored choice of the character's own role", 'HEALER', 'healer', true],
  ["a stored choice the class can't play, counted as the default", 'TANK', 'healer', false],
])('gives the role the sign-up counts in, and whether it is chosen: %s', async (label, chosenRole, role, roleChosen) => {
  const character = label.includes("can't") ? { ...druid, class: 'PRIEST' } : druid;
  const view = raid(character, [character]);
  view.signups[0] = { ...view.signups[0], chosenRole } as typeof view.signups[0];
  mocks.raid.mockResolvedValue(view);
  expect((await loadRaidView('raid', 'member'))?.viewer).toMatchObject({ role, roleChosen });
});
it('gives no role to a sign-up that brings no character', async () => {
  mocks.raid.mockResolvedValue(raid(null, []));
  mocks.characters.mockResolvedValue([]);
  expect((await loadRaidView('raid', 'member'))?.viewer).toMatchObject({ character: null, role: null, roleChosen: false });
});
it('reports the saved alt and requests the complete list in main-first, name order', async () => {
  mocks.raid.mockResolvedValue(raid(alt));
  mocks.characters.mockResolvedValue([{ ...main, isMain: true }, { ...alt, isMain: false }]);
  const view = await loadRaidView('raid', 'member');
  expect(view?.viewer?.character).toEqual({ id: 'alt', name: 'Samplealt', wowClass: 'priest', spec: 'Holy', raidRole: 'healer', level: null, underRaidLevel: false });
  expect(view?.viewer?.characters).toEqual([
    { id: 'main', name: 'Samplemain', wowClass: 'warrior', spec: 'Protection', raidRole: 'tank', level: null, underRaidLevel: false, isMain: true, roles: ['tank', 'dps'] },
    { id: 'alt', name: 'Samplealt', wowClass: 'priest', spec: 'Holy', raidRole: 'healer', level: null, underRaidLevel: false, isMain: false, roles: ['healer', 'dps'] },
  ]);
  expect(mocks.characters).toHaveBeenCalledWith(expect.objectContaining({ where: { user: { discordId: 'member' } }, orderBy: [{ isMain: 'desc' }, { name: 'asc' }] }));
  expect(view?.bars).toEqual({ tank: 0, healer: 1, dps: 0 });
});
it("gives each of the viewer's characters its level, as the Bringing menu shows it (SYNC-SPEC §8)", async () => {
  mocks.raid.mockResolvedValue(raid(main, [main]));
  mocks.characters.mockResolvedValue([{ ...main, isMain: true, level: 60, levelCheckedAt: new Date() }, { ...alt, isMain: false, level: 54, levelCheckedAt: new Date() }]);
  expect((await loadRaidView('raid', 'member'))?.viewer?.characters?.map((c) => [c.id, c.level, c.underRaidLevel])).toEqual([['main', 60, false], ['alt', 54, true]]);
});
it('falls back to the main for a legacy null choice, never an arbitrary alt', async () => {
  mocks.raid.mockResolvedValue(raid(null));
  expect((await loadRaidView('raid', 'member'))?.viewer?.character?.id).toBe('main');
  mocks.raid.mockResolvedValue(raid(null, []));
  mocks.characters.mockResolvedValue([{ ...alt, isMain: false }]);
  expect((await loadRaidView('raid', 'member'))?.viewer?.character).toBeNull();
});
it.each([
  ['unknown', { level: null, levelCheckedAt: null }, null, false],
  ['older than 30 days', { level: 40, levelCheckedAt: new Date(Date.now() - 31 * 86_400_000) }, null, false],
  ['59', { level: 59, levelCheckedAt: new Date() }, 59, true],
  ['60', { level: 60, levelCheckedAt: new Date() }, 60, false],
])('gives the brought character its level for the bot: %s (#569)', async (_label, stored, level, underRaidLevel) => {
  mocks.raid.mockResolvedValue(raid({ ...alt, ...stored }));
  const view = await loadRaidView('raid', 'member');
  expect(view?.viewer?.character).toMatchObject({ id: 'alt', level, underRaidLevel });
  expect(view?.viewer?.character).not.toHaveProperty('levelCheckedAt');
  const select = mocks.raid.mock.calls.at(-1)![0].select.signups.select;
  expect(select.character.select).toMatchObject({ level: true, levelCheckedAt: true });
  expect(select.user.select.characters).toMatchObject({ where: { isMain: true }, take: 1, select: { level: true, levelCheckedAt: true } });
});
it.each([null, 'stranger'])('keeps viewer null without a matching sign-up (%s)', async (discordId) => {
  expect((await loadRaidView('raid', discordId))?.viewer).toBeNull();
  expect(mocks.characters).not.toHaveBeenCalled();
});

it('sends requirements and bars as exactly tank, healer and dps', async () => {
  mocks.raid.mockResolvedValue({ ...raid(), requirements: { tank: 2, healer: 8, melee: 9, ranged: 11 } });
  const view = await loadRaidView('raid', null);
  expect(view?.requirements).toEqual({ tank: 2, healer: 8, dps: 20 });
  expect(Object.keys(view!.bars).sort()).toEqual(['dps', 'healer', 'tank']);
  expect(Object.keys(view!.requirements).sort()).toEqual(['dps', 'healer', 'tank']);
});

it('counts stand-by as bench: Accept and Tentative bench rows only', async () => {
  const row = (standing: string, response: string | null) => ({ standing, response, attended: null, character: main, user: { discordId: `${standing}-${response}`, characters: [main], reserves: [] } });
  mocks.raid.mockResolvedValue({ ...raid(), signups: [row('ROSTER', 'ACCEPT'), row('BENCH', 'ACCEPT'), row('BENCH', 'TENTATIVE'), row('BENCH', null), row('BENCH', 'ABSENT'), row('ROSTER', null)] });
  const view = await loadRaidView('raid', null);
  expect(view?.counts).toMatchObject({ bench: 2, accepted: 1, tentative: 1 });
  expect(view?.bars).toEqual({ tank: 1, healer: 0, dps: 0 });
});

it('reports stand-by, slots left and the viewer\'s place and placement (SYNC-SPEC §4)', async () => {
  const row = (discordId: string, standing: string, response: string | null, character = alt, rank = 'RAIDER') => ({ standing, response, attended: null, movedOffAt: null, character, user: { discordId, rank, characters: [character], reserves: [] } });
  const signups = [row('member', 'BENCH', 'ACCEPT'), row('holder', 'ROSTER', 'ACCEPT'), row('tank', 'ROSTER', 'ACCEPT', main), row('maybe', 'BENCH', 'TENTATIVE')];
  mocks.raid.mockResolvedValue({ ...raid(), requirements: { tank: 1, healer: 1, dps: 0 }, signups });
  const full = await loadRaidView('raid', 'member');
  expect(full?.counts).toMatchObject({ standby: 2, bench: 2 });
  expect(full?.slotsLeft).toBe(false);
  expect(full?.viewer).toMatchObject({ place: 'standby', placement: "Healers are full. You're on stand-by; we'll message you if a slot opens." });
  mocks.raid.mockResolvedValue({ ...raid(), requirements: { tank: 1, healer: 2, dps: 0 }, signups });
  expect((await loadRaidView('raid', 'holder'))).toMatchObject({ slotsLeft: true, viewer: { place: 'roster', placement: "You're on the roster as a Healer." } });
  mocks.raid.mockResolvedValue({ ...raid(), signups: [row('member', 'ROSTER', 'ABSENT')] });
  expect((await loadRaidView('raid', 'member'))?.viewer).toMatchObject({ place: null, placement: null });
});

it('carries standbyAllowed for the post\'s invite line (SYNC-SPEC §4, #868)', async () => {
  expect((await loadRaidView('raid', null))?.standbyAllowed).toBe(true);
  mocks.raid.mockResolvedValue({ ...raid(), standbyAllowed: false });
  expect((await loadRaidView('raid', null))?.standbyAllowed).toBe(false);
  expect(mocks.raid.mock.calls.at(-1)?.[0].select.standbyAllowed).toBe(true);
});

it('holds unanswered core characters\' slots, so the raid has no slots left for anyone else (#617)', async () => {
  const row = (userId: string, character: typeof main, response: string | null) => ({ userId, standing: 'ROSTER', response, attended: null, movedOffAt: null, character, user: { discordId: userId, rank: 'RAIDER', characters: [character], reserves: [] } });
  const core = (userId: string, characterId: string, raidRole: string, releasedAt: Date | null = null) => ({ userId, characterId, releasedAt, character: { raidRole } });
  const base = { ...raid(), requirements: { tank: 1, healer: 1, dps: 0 }, signups: [row('tank', main, 'ACCEPT'), row('healer', alt, null)] };
  // Without core characters the healer slot is free, as before.
  mocks.raid.mockResolvedValue(base);
  expect((await loadRaidView('raid', null))?.slotsLeft).toBe(true);
  // The unanswered core healer holds it.
  mocks.raid.mockResolvedValue({ ...base, core: [core('healer', 'alt', 'HEALER')] });
  expect((await loadRaidView('raid', null))?.slotsLeft).toBe(false);
  // A released hold holds nothing.
  mocks.raid.mockResolvedValue({ ...base, core: [core('healer', 'alt', 'HEALER', new Date())] });
  expect((await loadRaidView('raid', null))?.slotsLeft).toBe(true);
  expect(mocks.raid.mock.calls.at(-1)?.[0].select.core).toBeDefined();
});

it("sends the officers' thread, null until its first post's ack, so the bot reuses it (SYNC-SPEC §8)", async () => {
  expect((await loadRaidView('raid', null))?.officerThreadId).toBeNull();
  mocks.raid.mockResolvedValue({ ...raid(), officerThreadId: 'officers-thread' });
  expect((await loadRaidView('raid', null))?.officerThreadId).toBe('officers-thread');
  expect(mocks.raid.mock.calls.at(-1)?.[0].select.officerThreadId).toBe(true);
});

it('sends lockInAt as startsAt − lockInHours and lockedInAt null until lock-in ran (SYNC-SPEC §4)', async () => {
  const view = await loadRaidView('raid', null);
  expect(view?.lockInAt).toBe('2098-12-31T00:00:00.000Z');
  expect(view?.lockedInAt).toBeNull();
  expect(mocks.raid.mock.calls.at(-1)?.[0].select).toMatchObject({ lockInHours: true, lockedInAt: true });
});

it('uses a non-default lockInHours, and the stored time once locked in', async () => {
  mocks.raid.mockResolvedValue({ ...raid(), lockInHours: 48, lockedInAt: new Date('2098-12-30T12:34:56.000Z') });
  for (const viewer of [null, 'member']) {
    const view = await loadRaidView('raid', viewer);
    expect(view?.lockInAt).toBe('2098-12-30T00:00:00.000Z');
    expect(view?.lockedInAt).toBe('2098-12-30T12:34:56.000Z');
  }
});
