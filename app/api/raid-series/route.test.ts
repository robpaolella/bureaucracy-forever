import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: { role: 'officer', discordId: '1' }, rank: vi.fn(), templateFind: vi.fn(), create: vi.fn(), generate: vi.fn(), characters: vi.fn(), coreElsewhere: vi.fn(), raidFindMany: vi.fn() }));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/users', () => ({ ensureUser: async () => ({ id: 'u1' }) }));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: mocks.rank }, raidTemplate: { findUnique: mocks.templateFind }, raidSeries: { create: mocks.create }, character: { findMany: mocks.characters }, raidCore: { findMany: mocks.coreElsewhere }, raid: { findMany: mocks.raidFindMany } } }));
vi.mock('@/lib/tick', () => ({ generateInstances: mocks.generate, rosterUserIds: async () => [] }));

import { POST } from './route';

const body = { templateId: 't1', weekday: 2, startTime: '20:00', durationMin: 180 };
const post = (over: Record<string, unknown> = {}) => POST(new Request('https://example.test/api/raid-series', { method: 'POST', body: JSON.stringify({ ...body, ...over }) }));

describe('POST /api/raid-series title addition', () => {
  beforeEach(() => {
    mocks.templateFind.mockReset().mockResolvedValue({ id: 't1', name: 'Upper Blackrock Spire', requirements: { tank: 2, healer: 8, dps: 25 }, active: true });
    mocks.create.mockReset().mockResolvedValue({ id: 's1' });
    mocks.generate.mockReset().mockResolvedValue(4);
    mocks.characters.mockReset().mockResolvedValue([]);
    mocks.coreElsewhere.mockReset().mockResolvedValue([]);
    mocks.raidFindMany.mockReset().mockResolvedValue([]);
  });

  it('stores the tidied addition on the series', async () => {
    expect((await post({ titleAddition: ' Key  Run ' })).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data.titleAddition).toBe('Key Run');
  });

  it('stores none when it is left out', async () => {
    await post();
    expect(mocks.create.mock.calls[0][0].data.titleAddition).toBeNull();
  });

  it('refuses one that could make a title over 100 characters', async () => {
    mocks.templateFind.mockResolvedValue({ id: 't1', name: 'T'.repeat(60), active: true });
    const res = await post({ titleAddition: 'x'.repeat(26) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/100 characters or fewer/);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('POST /api/raid-series as a Raid Lead', () => {
  beforeEach(() => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    mocks.session = { role: 'member', discordId: '2' };
    mocks.rank.mockReset().mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    mocks.templateFind.mockReset().mockResolvedValue({ id: 't1', name: 'Onyxia', requirements: { tank: 2, healer: 1, dps: 27 }, active: true });
    mocks.create.mockReset().mockResolvedValue({ id: 's1' });
    mocks.generate.mockReset().mockResolvedValue(4);
  });
  afterEach(() => { vi.unstubAllEnvs(); mocks.session = { role: 'officer', discordId: '1' }; });

  it('creates a series after a fresh rank read, and refuses once the rank is gone', async () => {
    expect((await post()).status).toBe(201);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.rank).toHaveBeenCalledWith({ where: { discordId: '2' }, select: { rank: true, inGuild: true } });
    mocks.rank.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
    expect((await post()).status).toBe(403);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/raid-series core list and lock-in', () => {
  const character = (id: string, userId: string, over: Record<string, unknown> = {}) => ({ id, name: `Char ${id}`, userId, raidRole: 'HEALER', user: { discordName: `owner-${userId}`, role: 'MEMBER', inGuild: true }, ...over });
  beforeEach(() => {
    mocks.templateFind.mockReset().mockResolvedValue({ id: 't1', name: 'Onyxia', requirements: { tank: 2, healer: 1, dps: 27 }, active: true });
    mocks.create.mockReset().mockResolvedValue({ id: 's1' });
    mocks.generate.mockReset().mockResolvedValue(4);
    mocks.characters.mockReset().mockResolvedValue([]);
    mocks.coreElsewhere.mockReset().mockResolvedValue([]);
    mocks.raidFindMany.mockReset().mockResolvedValue([]);
  });

  it('stores the core list and lock-in hours, default 24', async () => {
    mocks.characters.mockResolvedValue([character('c1', 'u1')]);
    expect((await post({ core: ['c1'], lockInHours: 36 })).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ lockInHours: 36, core: { create: [{ characterId: 'c1', userId: 'u1' }] } });
    await post();
    expect(mocks.create.mock.calls[1][0].data).toMatchObject({ lockInHours: 24, core: { create: [] } });
  });

  it('refuses two characters of one member and a lock-in later than sign-ups close, creating nothing', async () => {
    mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u1')]);
    const two = await post({ core: ['c1', 'c2'] });
    expect(two.status).toBe(400);
    expect((await two.json()).error).toMatch(/Pick one character per member/);
    const late = await post({ lockInHours: 1 });
    expect(late.status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('replies with the outnumber warning and still saves', async () => {
    mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u2')]);
    const res = await post({ core: ['c1', 'c2'] });
    expect(res.status).toBe(201);
    expect((await res.json()).warnings).toEqual([expect.objectContaining({ kind: 'over', role: 'healer' })]);
  });
});
