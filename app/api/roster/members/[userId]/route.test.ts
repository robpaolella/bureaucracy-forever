import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), dbUser: vi.fn(), rank: vi.fn() }));
vi.mock('@/lib/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: mocks.dbUser } } }));
vi.mock('@/lib/roles-sync', () => ({ setRankFromWeb: mocks.rank }));
import { PATCH } from './route';
import { RANKS } from '@/lib/roster-edit';

const call = (data: unknown) => PATCH(new Request('http://localhost/api/roster/members/member', { method: 'PATCH', body: JSON.stringify(data) }), { params: Promise.resolve({ userId: 'member' }) });
const target = (rank: string) => mocks.dbUser.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id ? { id: 'member', rank, discordName: 'Sample' } : { rank: 'RAID_LEAD', inGuild: true }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '123');
  mocks.session.mockResolvedValue({ role: 'member', discordId: 'lead' });
  mocks.rank.mockResolvedValue('changed');
});
afterEach(() => vi.unstubAllEnvs());

describe('PATCH /api/roster/members/[userId] as a Raid Lead', () => {
  it('promotes a Trial to Raider with the expected rank', async () => {
    target('TRIAL');
    const response = await call({ rank: 'raider' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId: 'member', rank: 'raider' });
    expect(mocks.rank).toHaveBeenCalledExactlyOnceWith('member', 'RAIDER', 'TRIAL');
  });

  it.each(RANKS.flatMap((from) => RANKS.filter((to) => from !== to && !(from === 'trial' && to === 'raider')).map((to) => [from.toUpperCase(), to])))('refuses %s to %s with 403 and no write', async (current, rank) => {
    target(current);
    const response = await call({ rank });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Raid Leads may only promote a Trial to Raider.' });
    expect(mocks.rank).not.toHaveBeenCalled();
  });

  it.each(RANKS)('answers an unchanged %s rank with success and no write', async (rank) => {
    target(rank.toUpperCase());
    expect((await call({ rank })).status).toBe(200);
    expect(mocks.rank).not.toHaveBeenCalled();
  });

  it('answers 409 when the rank changed under it', async () => {
    target('TRIAL');
    mocks.rank.mockResolvedValue('stale');
    const response = await call({ rank: 'raider' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "That member's rank changed. Reload the roster." });
  });

  it('is refused without the Discord role setting, while an officer is unchanged', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    target('TRIAL');
    expect((await call({ rank: 'raider' })).status).toBe(403);
    expect(mocks.rank).not.toHaveBeenCalled();
    mocks.session.mockResolvedValue({ role: 'officer' });
    expect((await call({ rank: 'social' })).status).toBe(200);
    expect(mocks.rank).toHaveBeenCalledExactlyOnceWith('member', 'SOCIAL');
  });

  it('keeps an officer from setting or removing Officer, and a bad rank a 400', async () => {
    mocks.session.mockResolvedValue({ role: 'officer' });
    target('RAIDER');
    expect((await call({ rank: 'officer' })).status).toBe(400);
    expect((await call({ rank: 'gm' })).status).toBe(400);
    target('OFFICER');
    expect((await call({ rank: 'raider' })).status).toBe(409);
    expect(mocks.rank).not.toHaveBeenCalled();
  });
});
