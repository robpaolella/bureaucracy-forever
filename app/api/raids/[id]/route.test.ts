import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';

const mocks = vi.hoisted(() => ({
  session: null as { role: string; discordId?: string } | null,
  rank: vi.fn(),
  findUnique: vi.fn(),
  lootCount: vi.fn(),
  deleteRaid: vi.fn(),
  followUp: vi.fn(),
  loadPair: vi.fn(),
  moveReserves: vi.fn(),
  pickRows: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/reserve-pair', () => ({ loadPair: mocks.loadPair }));
vi.mock('@/lib/outbox', () => ({ enqueue: mocks.enqueue }));
vi.mock('@/lib/db', () => {
  const tx = { raidSeries: { findUnique: vi.fn(), update: vi.fn() }, outboxJob: { updateMany: vi.fn() }, reserve: { updateMany: mocks.moveReserves }, signup: { findMany: vi.fn().mockResolvedValue([]) }, $queryRaw: mocks.pickRows, raid: { delete: mocks.deleteRaid, findUnique: mocks.findUnique, count: mocks.followUp } };
  return {
    db: {
      user: { findUnique: mocks.rank },
      raid: { findUnique: mocks.findUnique },
      lootAward: { count: mocks.lootCount },
      $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});

import { DELETE } from './route';

const call = () => DELETE(new Request('https://example.test/api/raids/r1', { method: 'DELETE' }), { params: Promise.resolve({ id: 'r1' }) });
const RAID = { id: 'r1', name: 'Molten Core', startsAt: new Date('2026-10-16T03:00:00.000Z'), seriesId: null, discordThreadId: null, discordMessageId: null };

describe('DELETE /api/raids/[id]', () => {
  beforeEach(() => {
    mocks.session = { role: 'officer' };
    mocks.findUnique.mockReset().mockResolvedValue(RAID);
    mocks.lootCount.mockReset().mockResolvedValue(0);
    mocks.deleteRaid.mockReset().mockResolvedValue(RAID);
    mocks.followUp.mockReset().mockResolvedValue(0);
    mocks.loadPair.mockReset().mockResolvedValue(null);
    mocks.moveReserves.mockReset();
    mocks.pickRows.mockReset().mockResolvedValue([]);
    mocks.enqueue.mockReset();
  });

  it('deletes a raid with no loot recorded', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'r1', name: 'Molten Core', deleted: true });
    expect(mocks.deleteRaid).toHaveBeenCalledWith({ where: { id: 'r1' }, select: { discordThreadId: true, discordMessageId: true, officerThreadId: true } });
  });

  // A shared pair keeps its picks on the first night; deleting that night must hand them over, not drop them.
  it('hands a deleted first night\'s picks to its follow-up before deleting it', async () => {
    mocks.findUnique.mockResolvedValue({ ...RAID, sharedReserves: true });
    mocks.followUp.mockResolvedValue(1);
    mocks.loadPair.mockResolvedValue({ shared: true, homeId: 'r1', nights: [{ id: 'r1' }, { id: 'r2' }] });
    mocks.pickRows.mockResolvedValueOnce([{ id: 'p1', userId: 'u1', characterId: 'c1' }]);
    expect((await call()).status).toBe(200);
    expect(mocks.loadPair).toHaveBeenCalledWith('r1', expect.anything());
    expect(mocks.moveReserves).toHaveBeenCalledWith({ where: { id: { in: ['p1'] } }, data: { raidId: 'r2' } });
    expect(mocks.moveReserves.mock.invocationCallOrder[0]).toBeLessThan(mocks.deleteRaid.mock.invocationCallOrder[0]);
  });

  it('moves no picks when the raid has no shared follow-up', async () => {
    expect((await call()).status).toBe(200);
    expect(mocks.moveReserves).not.toHaveBeenCalled();
  });

  it('refuses a raid that has loot recorded', async () => {
    mocks.lootCount.mockResolvedValue(2);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This raid has loot recorded. Cancel it instead.' });
    expect(mocks.deleteRaid).not.toHaveBeenCalled();
  });

  it('answers 409 when loot lands between the check and the delete', async () => {
    mocks.deleteRaid.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', { code: 'P2003', clientVersion: 'test' }));
    const res = await call();
    expect(res.status).toBe(409);
  });

  it('lets a Raid Lead delete a raid after a fresh rank read, and not a raider', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    mocks.session = { role: 'member', discordId: '2' };
    mocks.rank.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect((await call()).status).toBe(200);
    expect(mocks.deleteRaid).toHaveBeenCalledTimes(1);
    expect(mocks.rank).toHaveBeenCalledWith({ where: { discordId: '2' }, select: { rank: true, inGuild: true } });
    mocks.rank.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
    expect((await call()).status).toBe(403);
    vi.unstubAllEnvs();
  });

  it('is for officers only', async () => {
    mocks.session = { role: 'member' };
    expect((await call()).status).toBe(403);
    expect(mocks.deleteRaid).not.toHaveBeenCalled();
  });
});
