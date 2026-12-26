import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ signups: vi.fn(), awards: vi.fn(), reserves: vi.fn(), bosses: vi.fn(), blocked: vi.fn(), limits: vi.fn(), raid: vi.fn(), users: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { signup: { findMany: mocks.signups }, lootAward: { findMany: mocks.awards }, reserve: { findMany: mocks.reserves }, lootBoss: { findMany: mocks.bosses }, raid: { findUnique: mocks.raid }, user: { findMany: mocks.users } } }));
vi.mock('@/lib/loot-blocks', () => ({ blockedItemIds: mocks.blocked, winLimits: mocks.limits }));

import { hrAwardsFor, loadActiveReserves, loadAwards, loadLootTable, loadReserveTargets } from './loot-data';
import { decideReserve, resolveDrop, REASONS } from './loot-rules';

const user = (id: string, discordId: string, chars = [{ id: `${id}-c`, name: id, class: 'MAGE', isMain: true }], reserves: { characterId: string; itemId: number; kind: 'HR' | 'SR' }[] = []) => ({ id, discordId, discordName: id, characters: chars, reserves });

// What lib/reserve-pair.ts reads for a single raid.
const raidRow = (patch: object = {}) => ({ id: 'r1', startsAt: new Date('2099-01-01T20:00:00Z'), cancelledAt: null, templateId: 't1', reservesAllowed: true, reserveCount: 2, sharedReserves: false, firstNight: null, followUp: null, ...patch });

beforeEach(() => {
  mocks.signups.mockReset();
  mocks.awards.mockReset().mockResolvedValue([]);
  mocks.reserves.mockReset();
  mocks.limits.mockReset().mockResolvedValue({});
  mocks.raid.mockReset().mockResolvedValue(raidRow());
});

describe('loadLootTable', () => {
  const item = (id: number) => ({ id, name: `Item ${id}`, quality: 4, icon: 'inv', tooltipHtml: '' });

  it('carries the tier’s blocked items that are in the table, sorted', async () => {
    mocks.bosses.mockResolvedValue([{ id: 'b1', name: 'Onyxia', isTrash: false, entries: [{ item: item(300) }, { item: item(100) }] }]);
    mocks.blocked.mockResolvedValue(new Set([300, 999, 100]));
    const table = await loadLootTable('t1');
    expect(mocks.blocked).toHaveBeenCalledWith('t1');
    expect(table?.blocked).toEqual([100, 300]);
    expect(table?.bosses).toEqual([{ id: 'b1', name: 'Onyxia', isTrash: false, itemIds: [300, 100] }]);
    expect(table?.winLimits).toEqual({});
  });

  it('carries the tier’s win limits for drop resolution', async () => {
    mocks.bosses.mockResolvedValue([{ id: 'b1', name: 'Onyxia', isTrash: false, entries: [{ item: item(100) }] }]);
    mocks.blocked.mockResolvedValue(new Set());
    mocks.limits.mockResolvedValue({ 100: 2 });
    expect((await loadLootTable('t1'))?.winLimits).toEqual({ 100: 2 });
    expect(mocks.limits).toHaveBeenCalledWith('t1');
  });

  it('is null with no items, blocks or not', async () => {
    mocks.bosses.mockResolvedValue([]);
    mocks.blocked.mockResolvedValue(new Set([100]));
    expect(await loadLootTable('t1')).toBeNull();
  });

  it('returns the empty view when asked, bosses without items included', async () => {
    mocks.bosses.mockResolvedValue([{ id: 'b1', name: 'Onyxia', isTrash: false, entries: [] }]);
    mocks.blocked.mockResolvedValue(new Set([100]));
    expect(await loadLootTable('t1', { allowEmpty: true })).toMatchObject({ bosses: [{ id: 'b1', name: 'Onyxia', itemIds: [] }], items: {}, blocked: [] });
    mocks.bosses.mockResolvedValue([]);
    expect((await loadLootTable('t1', { allowEmpty: true }))?.bosses).toEqual([]);
  });
});

describe('previous reserve wins', () => {
  it('queries live HR and SR awards for these characters without restricting the raid', async () => {
    await hrAwardsFor(['c1']);
    expect(mocks.awards).toHaveBeenCalledWith({
      where: { characterId: { in: ['c1'] }, method: { in: ['HR', 'SR'] }, voidedAt: null },
      select: { id: true, characterId: true, itemId: true },
    });
  });

  it.each([
    ['HR', null, 'c1', true], ['SR', null, 'c1', true],
    ['OPEN_ROLL', null, 'c1', false], ['DISENCHANT_BANK', null, 'c1', false],
    ['MAIN_SPEC', null, 'c1', false], ['OFF_SPEC', null, 'c1', false],
    ['HR', new Date(), 'c1', false], ['SR', new Date(), 'c1', false],
    ['HR', null, 'c2', false], ['SR', null, 'c2', false],
  ])('%s (voided %s, character %s) blocks both kinds: %s', async (method, voidedAt, characterId, blocked) => {
    mocks.awards.mockImplementation(async ({ where }) =>
      where.method.in.includes(method) && where.voidedAt === voidedAt && where.characterId.in.includes(characterId)
        ? [{ id: 'award', characterId, itemId: 100 }] : []);
    const awards = await hrAwardsFor(['c1']);
    for (const kind of ['HR', 'SR'] as const) {
      const result = decideReserve({ role: 'member' }, { cancelled: false, startsAt: new Date('2030-01-02'), hasLootTable: true, reserveCount: 2 },
        { characterId: 'c1', picks: [100] },
        { response: 'accept', ownCharacterIds: ['c1'], tableItemIds: new Set([100]), hrAwards: awards }, new Date('2030-01-01'));
      expect(result).toEqual(blocked ? { ok: false, status: 409, reason: REASONS.hrReceived } : { ok: true });
      expect(resolveDrop(100, [{ userId: 'u1', characterId: 'c1', itemId: 100, kind }], [], awards).mode).toBe(blocked ? 'OPEN' : 'RESERVE');
    }
  });

  it('does not query awards for no characters', async () => {
    expect(await hrAwardsFor([])).toEqual([]);
    expect(mocks.awards).not.toHaveBeenCalled();
  });
});

describe('loadReserveTargets', () => {
  it('asks only for the viewer’s own sign-up unless they are an officer', async () => {
    mocks.signups.mockResolvedValue([]);
    await loadReserveTargets('r1', 'd1', false);
    expect(mocks.signups.mock.calls[0][0].where).toEqual({ raidId: { in: ['r1'] }, user: { discordId: 'd1' } });
    await loadReserveTargets('r1', 'd1', true);
    expect(mocks.signups.mock.calls[1][0].where).toEqual({ raidId: { in: ['r1'] } });
  });

  it('keeps eligible members with characters, the viewer first, with saved picks and HR blocks', async () => {
    mocks.signups.mockResolvedValue([
      { response: 'ACCEPT', user: user('zed', 'd2', undefined, [{ characterId: 'zed-c', itemId: 5, kind: 'SR' }]) },
      { response: 'ABSENT', user: user('amy', 'd3') },
      { response: 'TENTATIVE', user: user('me', 'd1') },
      { response: 'ACCEPT', user: user('nochar', 'd4', []) },
    ]);
    mocks.awards.mockResolvedValue([{ characterId: 'zed-c', itemId: 9 }]);
    const { targets, reason } = await loadReserveTargets('r1', 'd1', true);
    expect(reason).toBeNull();
    expect(targets.map((t) => t.name)).toEqual(['me', 'zed']);
    expect(targets[1]).toMatchObject({ current: { characterId: 'zed-c', picks: [5], slots: [null, 5] }, blockedHr: { 'zed-c': [9] }, characters: [{ wowClass: 'mage' }] });
  });

  // Review finding: the picker defaulted to the character last saved on the shared rows, so keeping it silently changed the night's sign-up.
  it('offers the character brought on the night, not the one last saved on the shared picks', async () => {
    mocks.signups.mockResolvedValue([{ response: 'ACCEPT', character: { id: 'main' }, user: user('me', 'd1', [
      { id: 'main', name: 'Main', class: 'MAGE', isMain: true },
      { id: 'alt', name: 'Alt', class: 'MAGE', isMain: false },
    ], [{ characterId: 'alt', itemId: 7, kind: 'HR' }]) }]);
    expect((await loadReserveTargets('r1', 'd1', false)).targets[0].current).toMatchObject({ characterId: 'main', picks: [7] });
  });

  it.each(['alt', null])('defaults empty reserves to the brought character (%s), not always the main', async (characterId) => {
    mocks.signups.mockResolvedValue([{ response: 'ACCEPT', character: characterId ? { id: characterId } : null, user: user('me', 'd1', [
      { id: 'main', name: 'Main', class: 'MAGE', isMain: true },
      { id: 'alt', name: 'Alt', class: 'MAGE', isMain: false },
    ]) }]);
    expect((await loadReserveTargets('r1', 'd1', false)).targets[0].current).toEqual({ characterId: characterId ?? 'main', savedCharacterId: null, picks: [], slots: [null, null] });
    expect(mocks.signups.mock.calls[0][0].select.character).toEqual({ select: { id: true } });
  });

  it('marks an item previously won only once the character reaches its win limit', async () => {
    mocks.signups.mockResolvedValue([{ response: 'ACCEPT', user: user('me', 'd1', [{ id: 'c1', name: 'One', class: 'MAGE', isMain: true }, { id: 'c2', name: 'Two', class: 'MAGE', isMain: false }]) }]);
    const won = (characterId: string, itemId: number) => ({ characterId, itemId });
    mocks.awards.mockResolvedValue([won('c1', 100), won('c1', 200), won('c1', 200), won('c2', 100), won('c1', 300)]);
    mocks.limits.mockResolvedValue({ 100: 2, 200: 2 });
    const { targets } = await loadReserveTargets('r1', 'd1', false);
    expect(mocks.limits).toHaveBeenCalledWith('t1');
    // 100: one win of two; 200: two of two; 300: limit 1. c2's single win of 100 is below its limit.
    expect(targets[0].blockedHr).toEqual({ c1: [200, 300] });
  });

  it('uses limit 1 for a raid without a tier', async () => {
    mocks.raid.mockResolvedValue(raidRow({ templateId: null }));
    mocks.signups.mockResolvedValue([{ response: 'ACCEPT', user: user('me', 'd1') }]);
    mocks.awards.mockResolvedValue([{ characterId: 'me-c', itemId: 100 }]);
    expect((await loadReserveTargets('r1', 'd1', false)).targets[0].blockedHr).toEqual({ 'me-c': [100] });
    expect(mocks.limits).not.toHaveBeenCalled();
  });

  it('leaves trials out of the targets; a trial viewer gets the trial reason and can take back what they hold', async () => {
    const trialUser = (id: string, discordId: string, reserves: { characterId: string; itemId: number; kind: 'HR' | 'SR' }[] = []) => ({ ...user(id, discordId, undefined, reserves), rank: 'TRIAL' });
    mocks.signups.mockResolvedValue([
      { response: 'ACCEPT', user: { ...trialUser('me', 'd1'), rank: 'TRIAL' } },
      { response: 'ACCEPT', user: trialUser('other', 'd2') },
      { response: 'ACCEPT', user: { ...user('raider', 'd3'), rank: 'RAIDER' } },
    ]);
    const out = await loadReserveTargets('r1', 'd1', true);
    expect(out.targets.map((t) => t.name)).toEqual(['raider']);
    expect(out.reason).toBe('trial');
    expect(out.trialClear).toBeNull();
    mocks.signups.mockResolvedValue([{ response: 'ACCEPT', user: trialUser('me', 'd1', [{ characterId: 'me-c', itemId: 5, kind: 'HR' }]) }]);
    expect(await loadReserveTargets('r1', 'd1', false)).toMatchObject({ targets: [], reason: 'trial', trialClear: { characterId: 'me-c' } });
  });

  it('says why the viewer has nothing to set', async () => {
    mocks.signups.mockResolvedValue([{ response: 'ABSENT', user: user('me', 'd1') }]);
    expect((await loadReserveTargets('r1', 'd1', false)).reason).toBe('notEligible');
    mocks.signups.mockResolvedValue([{ response: 'ACCEPT', user: user('me', 'd1', []) }]);
    expect((await loadReserveTargets('r1', 'd1', false)).reason).toBe('noCharacter');
    mocks.signups.mockResolvedValue([]);
    expect((await loadReserveTargets('r1', 'd1', false)).reason).toBe('notEligible');
  });
});

describe('loadActiveReserves', () => {
  it('marks a trial holder so a drop skips them', async () => {
    const row = (rank: string) => ({ userId: rank, characterId: 'c', itemId: 1, kind: 'HR', user: { discordName: rank, rank, characters: [], signups: [] }, character: { name: 'C', class: 'MAGE' } });
    mocks.reserves.mockResolvedValue([row('TRIAL'), row('RAIDER')]);
    expect((await loadActiveReserves('r1')).map((r) => r.onTrial)).toEqual([true, false]);
  });

  it('asks only for holders whose sign-up is Accept or Tentative, on a raid with reserves on', async () => {
    mocks.reserves.mockResolvedValue([]);
    await loadActiveReserves('r1');
    expect(mocks.reserves.mock.calls[0][0].where).toEqual({ raidId: 'r1', user: { signups: { some: { raidId: 'r1', response: { in: ['ACCEPT', 'TENTATIVE'] } } } } });
  });
});

describe('loadAwards', () => {
  it('returns the award’s own cached item, so an item off the loot table still has a name', async () => {
    mocks.awards.mockResolvedValue([{
      id: 'a1', itemId: 248713, bossName: null, characterName: 'Notary Public', method: 'OPEN_ROLL', roll: 64, note: null, createdAt: new Date('2026-10-14T21:41:00Z'), recordedById: 'o1', voidedAt: null, voidReason: null,
      source: 'ADDON', handedOutByName: 'Ledgerline', deliveredVia: 'HELPER', confirmation: 'CONFIRMED', practice: false,
      user: null, character: null, item: { id: 248713, name: 'Gnarled Branch', quality: 2, icon: 'inv_branch', tooltipHtml: '<b>Gnarled Branch</b>' },
    }]);
    mocks.users.mockResolvedValue([{ id: 'o1', discordName: 'ledgerline' }]);
    const [award] = await loadAwards('r1');
    expect(award.item).toMatchObject({ id: 248713, name: 'Gnarled Branch', quality: 2, icon: 'inv_branch' });
    expect(mocks.awards.mock.calls.at(-1)![0].select.item).toBeTruthy();
  });
});
