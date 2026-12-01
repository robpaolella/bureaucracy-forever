import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ userUpdate: vi.fn(), settled: vi.fn(), rank: 'TRIAL' }));

vi.mock('@/lib/db', () => {
  const tx = { user: { update: calls.userUpdate }, character: { updateMany: vi.fn() }, outboxJob: { create: vi.fn(async () => ({ id: 'j' })) } };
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
});
