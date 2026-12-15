import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ userUpdate: vi.fn(), userUpdateMany: vi.fn(), mirror: vi.fn(), job: vi.fn(async () => ({ id: 'j' })), settled: vi.fn(), rank: 'TRIAL' }));

vi.mock('@/lib/db', () => {
  const tx = { user: { update: calls.userUpdate, updateMany: calls.userUpdateMany }, character: { updateMany: calls.mirror }, outboxJob: { create: calls.job } };
  return {
    db: {
      user: { findUnique: async () => ({ discordId: '100000000000000003', rank: calls.rank }) },
      $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    },
  };
});
// Records the settle around the rank write; the slot rules are tested on PostgreSQL (#624).
vi.mock('@/lib/signup-fill', () => ({ settleSignups: (_tx: unknown, userIds: string[], change: () => unknown) => { calls.settled(userIds, calls.userUpdate.mock.calls.length); return change(); } }));

import { setRankFromWeb } from './roles-sync';

describe('setRankFromWeb', () => {
  beforeEach(() => {
    calls.userUpdate.mockReset();
    calls.settled.mockReset();
    calls.userUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    calls.mirror.mockReset();
    calls.job.mockClear();
  });

  it('writes the rank inside a settle of the member\'s sign-ups, so a social turned raider can take a free slot (#624)', async () => {
    calls.rank = 'SOCIAL';
    expect(await setRankFromWeb('u', 'RAIDER')).toBe('changed');
    expect(calls.settled).toHaveBeenCalledExactlyOnceWith(['u'], 0);
    expect(calls.userUpdate).toHaveBeenCalledTimes(1);
  });

  it('clears the trial clock, the nudge and any extension on leaving Trial', async () => {
    calls.rank = 'TRIAL';
    expect(await setRankFromWeb('u', 'RAIDER')).toBe('changed');
    expect(calls.userUpdate).toHaveBeenCalledWith({ where: { id: 'u' }, data: { rank: 'RAIDER', trialStartedAt: null, trialNudgedAt: null, trialCheckInAt: null } });
  });

  it('starts a fresh trial with no extension on entering Trial', async () => {
    calls.rank = 'SOCIAL';
    expect(await setRankFromWeb('u', 'TRIAL')).toBe('changed');
    const data = calls.userUpdate.mock.calls[0][0].data;
    expect(data.trialStartedAt).toBeInstanceOf(Date);
    expect(data).toMatchObject({ rank: 'TRIAL', trialNudgedAt: null, trialCheckInAt: null });
  });

  describe('with an expected rank', () => {
    it('is stale before any transaction when the rank already moved', async () => {
      calls.rank = 'RAIDER';
      expect(await setRankFromWeb('u', 'RAIDER', 'TRIAL')).toBe('stale');
      expect(await setRankFromWeb('u', 'SOCIAL', 'TRIAL')).toBe('stale');
      expect(calls.settled).not.toHaveBeenCalled();
      expect(calls.userUpdateMany).not.toHaveBeenCalled();
    });

    it('writes with a compare-and-set on the expected rank, then mirrors the main', async () => {
      calls.rank = 'TRIAL';
      expect(await setRankFromWeb('u', 'RAIDER', 'TRIAL')).toBe('changed');
      expect(calls.userUpdateMany).toHaveBeenCalledWith({ where: { id: 'u', rank: 'TRIAL' }, data: { rank: 'RAIDER', trialStartedAt: null, trialNudgedAt: null, trialCheckInAt: null } });
      expect(calls.userUpdate).not.toHaveBeenCalled();
      expect(calls.mirror).toHaveBeenCalledWith({ where: { userId: 'u', isMain: true }, data: { rank: 'RAIDER' } });
    });

    it('is stale when a concurrent change wins the write, with no main mirror or queued job', async () => {
      calls.rank = 'TRIAL';
      calls.userUpdateMany.mockResolvedValue({ count: 0 });
      expect(await setRankFromWeb('u', 'RAIDER', 'TRIAL')).toBe('stale');
      expect(calls.mirror).not.toHaveBeenCalled();
      expect(calls.job).not.toHaveBeenCalled();
    });

    it('lets an unchanged rank and an officer rank through before the compare-and-set', async () => {
      calls.rank = 'TRIAL';
      expect(await setRankFromWeb('u', 'TRIAL', 'TRIAL')).toBe('unchanged');
      calls.rank = 'OFFICER';
      expect(await setRankFromWeb('u', 'RAIDER', 'OFFICER')).toBe('officer');
      expect(calls.userUpdateMany).not.toHaveBeenCalled();
    });
  });
});
