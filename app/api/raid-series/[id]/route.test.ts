import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';

const mocks = vi.hoisted(() => {
  const session = { role: 'officer', discordId: '1' };
  const tx = { raid: { findMany: vi.fn(), update: vi.fn() }, $executeRaw: vi.fn() };
  return {
    session, rank: vi.fn(), tx,
    seriesFind: vi.fn(), seriesUpdate: vi.fn(), templateFind: vi.fn(),
    raidFindMany: vi.fn(), raidUpdate: vi.fn(), raidDeleteMany: vi.fn(),
    characters: vi.fn(), storedCore: vi.fn(), editSeriesCore: vi.fn(), seriesTx: { raidSeries: { update: vi.fn() } },
    transaction: vi.fn(), lock: vi.fn(), slotLock: vi.fn(), enqueue: vi.fn(), generate: vi.fn(), editRoleNumbers: vi.fn(),
  };
});

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/db', () => ({ db: {
  user: { findUnique: mocks.rank },
  raidSeries: { findUnique: mocks.seriesFind, update: mocks.seriesUpdate },
  raidTemplate: { findUnique: mocks.templateFind },
  character: { findMany: mocks.characters }, raidSeriesCore: { findMany: mocks.storedCore },
  raid: { findMany: mocks.raidFindMany, update: mocks.raidUpdate, deleteMany: mocks.raidDeleteMany },
  $transaction: mocks.transaction,
} }));
vi.mock('@/lib/core-list', async (orig) => ({ ...(await orig<typeof import('@/lib/core-list')>()), editSeriesCore: mocks.editSeriesCore, seriesOverlapWarnings: async () => [] }));
vi.mock('@/lib/loot-blocks', () => ({ lockReserveTier: mocks.lock }));
vi.mock('@/lib/character-switch', () => ({ lockRaidSlots: mocks.slotLock }));
vi.mock('@/lib/outbox', () => ({ enqueue: mocks.enqueue }));
vi.mock('@/lib/raid-edit', () => ({ editRoleNumbers: mocks.editRoleNumbers }));
vi.mock('@/lib/tick', () => ({ generateInstances: mocks.generate, rosterUserIds: async () => [] }));

import { PATCH } from './route';

const SERIES = { id: 's1', templateId: 'tier-b', weekday: 4, startTime: '20:00', durationMin: 180, notes: null, postAheadDays: 14, lockMinutesBefore: 120, horizonWeeks: 4, active: true, skippedDates: [], createdById: 'u' };
const FUTURE = new Date('2099-03-04T12:00:00Z');
const PAST = new Date('2001-03-04T12:00:00Z');
const NUMBERS = { tank: 4, healer: 10, dps: 26 };
const raid = (id: string, templateId: string | null, extra: Record<string, unknown> = {}) => ({ id, startsAt: FUTURE, discordThreadId: null, templateId, ...extra });
const patch = (body: Record<string, unknown> = {}) => PATCH(
  new Request('https://example.test/api/raid-series/s1', { method: 'PATCH', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: 's1' }) },
);
const p2002 = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

describe('PATCH /api/raid-series/:id moving future raids', () => {
  beforeEach(() => {
    for (const fn of [mocks.tx.raid.findMany, mocks.tx.raid.update, mocks.tx.$executeRaw, mocks.raidFindMany, mocks.raidUpdate, mocks.lock, mocks.slotLock, mocks.enqueue]) fn.mockReset();
    mocks.seriesFind.mockReset().mockResolvedValue(SERIES);
    mocks.seriesUpdate.mockReset();
    mocks.templateFind.mockReset().mockResolvedValue({ id: 'tier-b', name: 'Tier B', requirements: { tank: 4, healer: 10, melee: 12, ranged: 14 }, active: true });
    mocks.generate.mockReset().mockResolvedValue(0);
    mocks.transaction.mockReset().mockImplementation(async (fn: (tx: typeof mocks.tx) => unknown) => fn(mocks.tx));
    mocks.editRoleNumbers.mockReset().mockImplementation((_tx, _id, _after, write: () => unknown) => write());
  });

  it('moves raids that are already on the tier one transaction each, through the role-number edit, without a tier lock', async () => {
    mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b', { discordThreadId: 't' }), raid('r2', 'tier-b')]);
    const body = await (await patch()).json();
    expect(body).toMatchObject({ moved: 2 });
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.editRoleNumbers.mock.calls.map((call) => call.slice(1, 3))).toEqual([['r1', NUMBERS], ['r2', NUMBERS]]);
    expect(mocks.tx.raid.update).toHaveBeenCalledTimes(2);
    expect(mocks.raidUpdate).not.toHaveBeenCalled();
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  });

  it('copies an old-shape template onto its raids as exactly tank, healer and DPS', async () => {
    mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
    await patch();
    expect(mocks.tx.raid.update.mock.calls[0][0].data.requirements).toStrictEqual({ tank: 4, healer: 10, dps: 26 });
  });

  it('skips a raid that would land in the past or collide, and does not count it', async () => {
    mocks.raidFindMany.mockResolvedValue([raid('past', 'tier-b', { startsAt: PAST }), raid('clash', 'tier-b', { discordThreadId: 't' }), raid('ok', 'tier-b')]);
    mocks.tx.raid.update.mockImplementation(async ({ where }: { where: { id: string } }) => { if (where.id === 'clash') throw p2002(); });
    expect(await (await patch()).json()).toMatchObject({ moved: 1 });
    expect(mocks.tx.raid.update).toHaveBeenCalledTimes(2);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('rethrows an error that is not a collision', async () => {
    mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
    mocks.tx.raid.update.mockRejectedValue(new Error('boom'));
    await expect(patch()).rejects.toThrow('boom');
  });

  it('lets a Raid Lead edit a series after a fresh rank read', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    Object.assign(mocks.session, { role: 'member', discordId: '2' });
    mocks.rank.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
    expect(await (await patch({ notes: 'x' })).json()).toMatchObject({ moved: 1 });
    expect(mocks.seriesUpdate.mock.calls[0][0].data.notes).toBe('x');
    expect(mocks.rank).toHaveBeenCalledWith({ where: { discordId: '2' }, select: { rank: true, inGuild: true } });
    mocks.rank.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
    expect((await patch({ notes: 'y' })).status).toBe(403);
    vi.unstubAllEnvs();
    Object.assign(mocks.session, { role: 'officer', discordId: '1' });
  });

  describe('title addition', () => {
    it('saves a series with no stored addition (null) without an error', async () => {
      mocks.seriesFind.mockResolvedValue({ ...SERIES, titleAddition: null });
      mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
      expect((await patch({ notes: 'x' })).status).toBe(200);
      expect(mocks.seriesUpdate.mock.calls[0][0].data.titleAddition).toBeNull();
      expect(mocks.tx.raid.update.mock.calls[0][0].data).toMatchObject({ name: 'Tier B — Thu Mar 5', titleAddition: null });
    });

    it('renames the future raids it still owns and never reads detached ones', async () => {
      mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b', { discordThreadId: 't' }), raid('r2', 'tier-b')]);
      expect(await (await patch({ titleAddition: ' Key  Run ' })).json()).toMatchObject({ moved: 2 });
      expect(mocks.seriesUpdate.mock.calls[0][0].data.titleAddition).toBe('Key Run');
      expect(mocks.raidFindMany.mock.calls[0][0].where).toMatchObject({ seriesId: 's1', detached: false });
      for (const [{ data }] of mocks.tx.raid.update.mock.calls) expect(data).toMatchObject({ name: 'Tier B: Key Run — Thu Mar 5', titleAddition: 'Key Run' });
      expect(mocks.enqueue).toHaveBeenCalledWith('raid.update', { raidId: 'r1' });
    });

    it('keeps the stored addition when the body leaves it out, and clears it on blank', async () => {
      mocks.seriesFind.mockResolvedValue({ ...SERIES, titleAddition: 'Key Run' });
      mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
      await patch({ notes: 'x' });
      expect(mocks.tx.raid.update.mock.calls[0][0].data.name).toBe('Tier B: Key Run — Thu Mar 5');
      await patch({ titleAddition: '  ' });
      expect(mocks.tx.raid.update.mock.calls[1][0].data).toMatchObject({ name: 'Tier B — Thu Mar 5', titleAddition: null });
    });

    it('refuses a title that could pass 100 characters, and changes nothing', async () => {
      mocks.templateFind.mockResolvedValue({ id: 'tier-b', name: 'T'.repeat(60), requirements: { tank: 4, healer: 10, dps: 26 }, active: true });
      const res = await patch({ titleAddition: 'x'.repeat(26) });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/100 characters or fewer/);
      expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    describe('after its template was renamed too long for the addition', () => {
      beforeEach(() => {
        mocks.seriesFind.mockResolvedValue({ ...SERIES, titleAddition: 'x'.repeat(40) });
        mocks.templateFind.mockResolvedValue({ id: 'tier-b', name: 'T'.repeat(60), requirements: { tank: 4, healer: 10, dps: 26 }, active: true });
        mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
      });

      it('still lets it be switched off', async () => {
        mocks.raidDeleteMany.mockResolvedValue({ count: 1 });
        expect(await (await patch({ active: false })).json()).toMatchObject({ dropped: 1 });
        expect(mocks.seriesUpdate.mock.calls[0][0].data.active).toBe(false);
      });

      it.each([{ active: true }, { notes: 'x' }])('refuses %j, which would rename its raids too long, and changes nothing', async (body) => {
        const res = await patch(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/100 characters or fewer/);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
        expect(mocks.raidUpdate).not.toHaveBeenCalled();
      });
    });
  });

  describe('when the tier changes', () => {
    it('locks the new tier and each distinct old tier in id order, then moves the raids', async () => {
      const raids = [raid('r1', 'tier-z'), raid('r2', 'tier-a'), raid('r3', 'tier-z'), raid('r4', null), raid('r5', 'tier-b')];
      mocks.raidFindMany.mockResolvedValue(raids);
      mocks.tx.raid.findMany.mockResolvedValue(raids);
      expect(await (await patch()).json()).toMatchObject({ moved: 5 });
      expect(mocks.lock.mock.calls.map((call) => call[1])).toEqual(['tier-a', 'tier-b', 'tier-z']);
      // Every raid's slot lock, read in id order, before any raid row changes (#657).
      expect(mocks.tx.raid.findMany.mock.calls[0][0].orderBy).toEqual({ id: 'asc' });
      expect(mocks.slotLock.mock.calls.map((call) => call[1])).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
      expect(Math.max(...mocks.slotLock.mock.invocationCallOrder)).toBeLessThan(Math.min(...mocks.editRoleNumbers.mock.invocationCallOrder));
      expect(mocks.tx.raid.update).toHaveBeenCalledTimes(5);
      expect(mocks.raidUpdate).not.toHaveBeenCalled();
    });

    it('locks only the new tier for raids with no tier', async () => {
      mocks.raidFindMany.mockResolvedValue([raid('r1', null)]);
      mocks.tx.raid.findMany.mockResolvedValue([raid('r1', null)]);
      await patch();
      expect(mocks.lock.mock.calls.map((call) => call[1])).toEqual(['tier-b']);
    });

    it('skips past and colliding raids, rolling a collision back to its savepoint, and queues updates only for raids that moved', async () => {
      const raids = [raid('past', 'tier-a', { startsAt: PAST, discordThreadId: 't' }), raid('clash', 'tier-a', { discordThreadId: 't' }), raid('ok', 'tier-a', { discordThreadId: 't' })];
      mocks.raidFindMany.mockResolvedValue(raids);
      mocks.tx.raid.findMany.mockResolvedValue(raids);
      mocks.tx.raid.update.mockImplementation(async ({ where }: { where: { id: string } }) => { if (where.id === 'clash') throw p2002(); });
      expect(await (await patch()).json()).toMatchObject({ moved: 1 });
      expect(mocks.tx.raid.update).toHaveBeenCalledTimes(2);
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
      expect(mocks.enqueue).toHaveBeenCalledWith('raid.update', { raidId: 'ok' }, mocks.tx);
      const sql = mocks.tx.$executeRaw.mock.calls.map((call) => (call[0] as string[]).join(''));
      expect(sql).toContain('ROLLBACK TO SAVEPOINT series_move');
    });

    it('locks again when the raids read under the lock sit on a tier it did not hold', async () => {
      mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-a')]);
      mocks.tx.raid.findMany
        .mockResolvedValueOnce([raid('r1', 'tier-a'), raid('r2', 'tier-c')])
        .mockResolvedValueOnce([raid('r1', 'tier-a'), raid('r2', 'tier-c')]);
      expect(await (await patch()).json()).toMatchObject({ moved: 2 });
      expect(mocks.transaction).toHaveBeenCalledTimes(2);
      expect(mocks.lock.mock.calls.map((call) => call[1])).toEqual(['tier-a', 'tier-b', 'tier-a', 'tier-b', 'tier-c']);
      expect(mocks.tx.raid.update).toHaveBeenCalledTimes(2);
    });
  });

  describe('lock-in hours and the core list', () => {
    const character = (id: string, userId: string, over: Record<string, unknown> = {}) => ({ id, name: `Char ${id}`, userId, raidRole: 'HEALER', user: { discordName: `owner-${userId}`, role: 'MEMBER', inGuild: true }, ...over });
    beforeEach(() => {
      mocks.characters.mockReset().mockResolvedValue([character('c1', 'u1')]);
      mocks.storedCore.mockReset().mockResolvedValue([]);
      mocks.editSeriesCore.mockReset().mockResolvedValue([{ kind: 'declined', characterId: 'c1', message: 'x' }]);
      mocks.seriesTx.raidSeries.update.mockReset();
    });

    it('moves lock-in hours onto the owned raids with the rest of the series', async () => {
      mocks.raidFindMany.mockResolvedValue([raid('r1', 'tier-b')]);
      await patch({ lockInHours: 36 });
      expect(mocks.seriesUpdate.mock.calls[0][0].data.lockInHours).toBe(36);
      expect(mocks.tx.raid.update.mock.calls[0][0].data.lockInHours).toBe(36);
      expect(mocks.editSeriesCore).not.toHaveBeenCalled();
    });

    it('refuses a lock-in later than sign-ups close, changing nothing', async () => {
      const res = await patch({ lockInHours: 1 });
      expect(res.status).toBe(400);
      expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    it('a changed core list updates the series and applies to its future raids in one transaction, from now', async () => {
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn({ raidSeries: { update: mocks.seriesUpdate } }));
      mocks.raidFindMany.mockResolvedValue([]);
      const res = await patch({ core: ['c1'] });
      expect(res.status).toBe(200);
      expect(mocks.seriesUpdate).toHaveBeenCalledTimes(1);
      expect(mocks.seriesUpdate.mock.calls[0][0].data).not.toHaveProperty('core');
      expect(mocks.editSeriesCore).toHaveBeenCalledWith(expect.anything(), 's1', expect.any(Date), [expect.objectContaining({ id: 'c1' })], expect.any(Date));
      expect((await res.json()).warnings).toContainEqual({ kind: 'declined', characterId: 'c1', message: 'x' });
    });

    it('leaves every raid alone when the list is unchanged or left out', async () => {
      mocks.storedCore.mockResolvedValue([{ characterId: 'c1' }]);
      mocks.raidFindMany.mockResolvedValue([]);
      await patch({ core: ['c1'] });
      await patch({});
      expect(mocks.editSeriesCore).not.toHaveBeenCalled();
    });

    it('still refuses a list holding a character that can no longer sign up, until it is removed', async () => {
      const departed = character('gone', 'u2', { user: { discordName: 'owner-u2', role: 'MEMBER', inGuild: false } });
      mocks.characters.mockResolvedValue([character('c1', 'u1'), departed]);
      mocks.storedCore.mockResolvedValue([{ characterId: 'c1' }, { characterId: 'gone' }]);
      mocks.raidFindMany.mockResolvedValue([]);
      const refused = await patch({ core: ['c1', 'gone'], notes: 'New notes' });
      expect(refused.status).toBe(400);
      expect(mocks.seriesUpdate).not.toHaveBeenCalled();
      mocks.characters.mockResolvedValue([character('c1', 'u1')]);
      mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn({ raidSeries: { update: mocks.seriesUpdate } }));
      const saved = await patch({ core: ['c1'], notes: 'New notes' });
      expect(saved.status).toBe(200);
      expect(mocks.editSeriesCore).toHaveBeenCalledWith(expect.anything(), 's1', expect.any(Date), [expect.objectContaining({ id: 'c1' })], expect.any(Date));
    });

    it('refuses a bad core list, changing nothing', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u1')]);
      const res = await patch({ core: ['c1', 'c2'] });
      expect(res.status).toBe(400);
      expect(mocks.seriesUpdate).not.toHaveBeenCalled();
      expect(mocks.editSeriesCore).not.toHaveBeenCalled();
    });
  });
});
