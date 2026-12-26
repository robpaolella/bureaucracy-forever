import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(),
  remove: vi.fn(), count: vi.fn(), user: vi.fn(), transaction: vi.fn(), rank: vi.fn(), refresh: vi.fn(), discordId: vi.fn(), job: vi.fn(), lookup: vi.fn(), coreOptions: vi.fn(), dbUser: vi.fn(),
}));
vi.mock('@/lib/armory-store', () => ({ queueLevelLookup: mocks.lookup }));
vi.mock('@/lib/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/core-options', () => ({ loadCoreOptions: mocks.coreOptions }));
vi.mock('@/lib/db', () => ({ db: {
  character: { findUnique: mocks.findUnique }, user: { findUnique: mocks.dbUser }, $transaction: mocks.transaction,
} }));
vi.mock('@/lib/roles-sync', () => ({ setRankFromWeb: mocks.rank, refreshPostedRaidsForCharacter: mocks.refresh }));
vi.mock('@/lib/signup-fill', () => ({ lockMembersRaids: vi.fn(), settleSignups: (_tx: unknown, _userIds: string[], change: () => unknown) => change() }));
import { GET, POST } from './route';
import { PATCH, DELETE } from './[characterId]/route';
import { RANKS } from '@/lib/roster-edit';
import { OFFICER_RANK_ERROR, RAID_LEAD_RANK_ERROR } from '@/content/roster-editor';

const body = { userId: 'member', name: 'Sample Name', wowClass: 'paladin', spec: 'Protection', role: 'tank', rank: 'raider' };
const character = { id: 'character', userId: 'member', name: 'Sample Name', class: 'PALADIN', isMain: false, raidRole: 'TANK', rank: 'RAIDER' };
const tx = { user: { findUnique: mocks.user, findUniqueOrThrow: mocks.discordId }, signup: { updateMany: vi.fn(), count: vi.fn() }, reserve: { updateMany: vi.fn() }, $queryRaw: vi.fn(), outboxJob: { create: mocks.job }, character: {
  findFirst: mocks.findFirst, create: mocks.create, update: mocks.update, delete: mocks.remove, count: mocks.count,
} };
/** The member.classes.sync payloads queued, in order. */
const queued = () => mocks.job.mock.calls.map(([{ data }]) => { expect(data.type).toBe('member.classes.sync'); return data.payload; });
const request = (method: string, data: unknown = body) => new Request('http://localhost/api/roster/character', { method, ...(method === 'DELETE' ? {} : { body: JSON.stringify(data) }) });
const params = { params: Promise.resolve({ characterId: 'character' }) };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ role: 'officer' });
  mocks.transaction.mockImplementation((run) => run(tx));
  mocks.findUnique.mockResolvedValue({ ...character, user: { rank: 'RAIDER' } });
  mocks.user.mockResolvedValue({ id: 'member', rank: 'RAIDER', characters: [{ ...character, isMain: true }] });
  mocks.findFirst.mockResolvedValue(null);
  mocks.create.mockResolvedValue(character);
  mocks.update.mockResolvedValue(character);
  mocks.remove.mockResolvedValue(character);
  mocks.count.mockResolvedValue(0);
  mocks.discordId.mockResolvedValue({ discordId: 'discord-member' });
  mocks.job.mockResolvedValue({ id: 'job' });
});

it.each(['POST', 'PATCH', 'DELETE'])('%s rejects signed-out and non-officer callers without database access', async (method) => {
  for (const [session, status] of [[null, 401], [{ role: 'member' }, 403], [{ role: 'guest' }, 403]] as const) {
    mocks.session.mockResolvedValue(session);
    const response = await (method === 'POST' ? POST(request(method)) : method === 'PATCH' ? PATCH(request(method), params) : DELETE(request(method), params));
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  }
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.findUnique).not.toHaveBeenCalled();
});
it('adds an alt using the member rank, ignoring the supplied officer rank; retries return 200', async () => {
  const response = await POST(request('POST', { ...body, alt: true, rank: 'officer' }));
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual(character);
  expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'member', isMain: false, rank: 'RAIDER' }) });
  expect(mocks.rank).not.toHaveBeenCalled();
  expect(queued()).toEqual([{ discordId: 'discord-member', classes: ['paladin'], main: false }]);
  expect(mocks.discordId).toHaveBeenCalledWith({ where: { id: 'member' }, select: { discordId: true } });
  mocks.findFirst.mockResolvedValue(character);
  expect((await POST(request('POST', { ...body, alt: true }))).status).toBe(200);
  expect(mocks.job).toHaveBeenCalledTimes(1);
});
it.each(['POST', 'PATCH'])('%s refuses a single name before any write', async (method) => {
  const single = { ...body, name: 'Sample' };
  const response = method === 'POST' ? await POST(request(method, single)) : await PATCH(request(method, single), params);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: expect.stringMatching(/first and a second name/) });
  expect(mocks.transaction).not.toHaveBeenCalled();
});
it('refuses a ninth character with the shared message', async () => {
  mocks.user.mockResolvedValue({ rank: 'RAIDER', characters: Array(8).fill({ isMain: true }) });
  const response = await POST(request('POST', { ...body, alt: true }));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'You can have up to 8 characters.' });
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.job).not.toHaveBeenCalled();
});
it('uses case-insensitive name checks and the shared collision message', async () => {
  mocks.findFirst.mockResolvedValue({ ...character, userId: 'other', name: 'SAMPLE NAME' });
  const response = await POST(request('POST', { ...body, alt: true }));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'That name is taken by another member.' });
  expect(mocks.findFirst).toHaveBeenCalledWith({ where: { name: { equals: 'Sample Name', mode: 'insensitive' } } });
});
it('keeps create-main success, existing-main rejection and officer-rank rejection', async () => {
  mocks.user.mockResolvedValue({ id: 'member', characters: [] });
  mocks.create.mockResolvedValue({ id: 'character', name: 'Sample Name' });
  const response = await POST(request('POST'));
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ id: 'character', name: 'Sample Name' });
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isMain: true }) }));
  expect(mocks.rank).toHaveBeenCalledWith('member', 'RAIDER');
  // Queued in the same transaction as the new main.
  expect(queued()).toEqual([{ discordId: 'discord-member', classes: ['paladin'], main: true }]);
  // Its level is looked up after the response (#569); a refused second main looks nothing up.
  expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith('character');
  mocks.user.mockResolvedValue({ id: 'member', characters: [character] });
  expect((await POST(request('POST'))).status).toBe(409);
  expect(mocks.job).toHaveBeenCalledTimes(1);
  expect(mocks.lookup).toHaveBeenCalledTimes(1);
  mocks.transaction.mockClear();
  const denied = await POST(request('POST', { ...body, rank: 'officer' }));
  expect(denied.status).toBe(400);
  expect(await denied.json()).toEqual({ error: OFFICER_RANK_ERROR });
  expect(mocks.transaction).not.toHaveBeenCalled();
});
it('edits an alt, ignoring rank, and queues a refresh through the shared rules', async () => {
  mocks.findFirst.mockResolvedValueOnce(character).mockResolvedValueOnce(null);
  mocks.update.mockResolvedValue({ ...character, raidRole: 'HEALER' });
  const response = await PATCH(request('PATCH', { ...body, spec: 'Holy', role: 'healer', rank: 'invalid' }), params);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: 'character', name: 'Sample Name' });
  expect(mocks.findFirst).toHaveBeenCalledWith({ where: { id: 'character', userId: 'member' } });
  expect(mocks.update).toHaveBeenCalledWith({ where: { id: 'character' }, data: { name: 'Sample Name', class: 'PALADIN', spec: 'Holy', raidRole: 'HEALER' } });
  expect(mocks.refresh).toHaveBeenCalledWith(character, tx);
  expect(mocks.rank).not.toHaveBeenCalled();
  expect(mocks.job).not.toHaveBeenCalled();
});
it('edits a main\'s raid role on the same class, queueing the main alone', async () => {
  const paladin = { ...character, isMain: true };
  mocks.findUnique.mockResolvedValue({ ...paladin, user: { rank: 'RAIDER' } });
  mocks.findFirst.mockResolvedValueOnce(paladin).mockResolvedValueOnce(null);
  mocks.update.mockResolvedValue({ ...paladin, raidRole: 'HEALER' });
  expect((await PATCH(request('PATCH', { ...body, spec: 'Holy', role: 'healer' }), params)).status).toBe(200);
  expect(queued()).toEqual([{ discordId: 'discord-member', classes: [], main: true }]);
});
it('edits a main\'s class from Druid to Warrior, queueing both classes with the main', async () => {
  const druid = { ...character, class: 'DRUID', isMain: true };
  mocks.findUnique.mockResolvedValue({ ...druid, user: { rank: 'RAIDER' } });
  mocks.findFirst.mockResolvedValueOnce(druid).mockResolvedValueOnce(null);
  mocks.update.mockResolvedValue({ ...druid, class: 'WARRIOR' });
  expect((await PATCH(request('PATCH', { ...body, wowClass: 'warrior' }), params)).status).toBe(200);
  expect(queued()).toEqual([{ discordId: 'discord-member', classes: ['druid', 'warrior'], main: true }]);
});
it.each([['RAIDER', 'officer'], ['OFFICER', 'raider']])('rejects main rank change %s to %s before writing', async (current, rank) => {
  mocks.findUnique.mockResolvedValue({ ...character, isMain: true, user: { rank: current } });
  const response = await PATCH(request('PATCH', { ...body, rank }), params);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: OFFICER_RANK_ERROR });
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.rank).not.toHaveBeenCalled();
});
it('updates main rank after a successful edit, never after a failed edit', async () => {
  mocks.findUnique.mockResolvedValue({ ...character, isMain: true, user: { rank: 'RAIDER' } });
  mocks.findFirst.mockResolvedValueOnce({ ...character, isMain: true }).mockResolvedValueOnce(null);
  expect((await PATCH(request('PATCH', { ...body, rank: 'trial' }), params)).status).toBe(200);
  expect(mocks.rank).toHaveBeenCalledWith('member', 'TRIAL');
  mocks.rank.mockClear();
  mocks.findFirst.mockResolvedValueOnce(character).mockResolvedValueOnce({ ...character, userId: 'other' });
  const response = await PATCH(request('PATCH'), params);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'That name is taken by another member.' });
  expect(mocks.rank).not.toHaveBeenCalled();
  expect(mocks.job).not.toHaveBeenCalled();
});
it.each([false, true])('removes a character with no remaining alts (main: %s)', async (isMain) => {
  mocks.findFirst.mockResolvedValue({ ...character, isMain });
  const response = await DELETE(request('DELETE'), params);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ id: 'character', name: 'Sample Name' });
  expect(mocks.refresh).toHaveBeenCalledWith({ ...character, isMain }, tx);
  expect(mocks.remove).toHaveBeenCalledWith({ where: { id: 'character' } });
  expect(mocks.rank).not.toHaveBeenCalled();
  expect(queued()).toEqual([{ discordId: 'discord-member', classes: ['paladin'], main: isMain }]);
});
it('refuses to remove a main with alts', async () => {
  mocks.findFirst.mockResolvedValue({ ...character, isMain: true });
  mocks.count.mockResolvedValue(1);
  const response = await DELETE(request('DELETE'), params);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'Make another character the main first.' });
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(mocks.job).not.toHaveBeenCalled();
});
it.each(['PATCH', 'DELETE'])('%s returns 404 for an unknown id before editing', async (method) => {
  mocks.findUnique.mockResolvedValue(null);
  const response = await (method === 'PATCH' ? PATCH(request(method, null), params) : DELETE(request(method), params));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'No such character.' });
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it('looks up a new alt and a renamed character, not a retry or an edit that keeps the name (#569)', async () => {
  expect((await POST(request('POST', { ...body, alt: true }))).status).toBe(201);
  expect(mocks.lookup).toHaveBeenLastCalledWith('character');
  mocks.findFirst.mockResolvedValueOnce(character);
  expect((await POST(request('POST', { ...body, alt: true }))).status).toBe(200);
  mocks.findFirst.mockResolvedValueOnce(character).mockResolvedValueOnce(null);
  expect((await PATCH(request('PATCH', { ...body, spec: 'Retribution', role: 'melee' }), params)).status).toBe(200);
  expect(mocks.lookup).toHaveBeenCalledTimes(1);
  mocks.findFirst.mockResolvedValueOnce(character).mockResolvedValueOnce(null);
  expect((await PATCH(request('PATCH', { ...body, name: 'Fresh Name' }), params)).status).toBe(200);
  expect(mocks.update).toHaveBeenLastCalledWith({ where: { id: 'character' }, data: expect.objectContaining({ name: 'Fresh Name', level: null, levelCheckedAt: null, levelAttemptedAt: null }) });
  expect(mocks.lookup.mock.calls).toEqual([['character'], ['character']]);
});

it('queues the new main\'s lookup even when the rank step after the save fails (#569)', async () => {
  mocks.user.mockResolvedValue({ id: 'member', characters: [] });
  mocks.create.mockResolvedValue({ id: 'character', name: 'Sample Name' });
  mocks.rank.mockRejectedValue(new Error('roles unavailable'));
  await expect(POST(request('POST'))).rejects.toThrow('roles unavailable');
  expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith('character');
});

const get = (query = '') => GET(new Request(`http://localhost/api/roster${query}`));
it('GET rejects signed-out and non-officer callers without reading the roster', async () => {
  for (const [session, status] of [[null, 401], [{ role: 'member' }, 403]] as const) {
    mocks.session.mockResolvedValue(session);
    const response = await get();
    expect(response.status).toBe(status);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  }
  expect(mocks.coreOptions).not.toHaveBeenCalled();
});
it('GET gives an officer the core options for a new raid, or for a raid at the time asked', async () => {
  mocks.coreOptions.mockResolvedValue({ characters: [], lockInHours: null });
  expect(await (await get()).json()).toEqual({ characters: [], lockInHours: null });
  expect(mocks.coreOptions).toHaveBeenLastCalledWith(null, null, null);
  await get('?raidId=r1&startsAt=2026-12-03T04:00:00.000Z&durationMin=180');
  expect(mocks.coreOptions).toHaveBeenLastCalledWith('r1', { startsAt: new Date('2026-12-03T04:00:00.000Z'), durationMin: 180 }, null);
  await get('?startsAt=nonsense&durationMin=180');
  expect(mocks.coreOptions).toHaveBeenLastCalledWith(null, null, null);
});
it('GET passes the series named to the options, and answers 404 for one that does not exist', async () => {
  mocks.coreOptions.mockResolvedValue({ characters: [], lockInHours: null });
  await get('?seriesId=s1');
  expect(mocks.coreOptions).toHaveBeenLastCalledWith(null, null, 's1');
  mocks.coreOptions.mockResolvedValue(null);
  const response = await get('?seriesId=gone');
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'No such series.' });
});
it('GET answers 404 for a raid that does not exist', async () => {
  mocks.coreOptions.mockResolvedValue(null);
  expect((await get('?raidId=gone')).status).toBe(404);
});

describe('Raid Lead (#802)', () => {
  beforeEach(() => { vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '123'); });
  afterEach(() => vi.unstubAllEnvs());

  it('GET gives a Raid Lead the core options for a raid being scheduled, and for a saved raid or series', async () => {
    mocks.session.mockResolvedValue({ role: 'member', discordId: 'lead' });
    mocks.dbUser.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    mocks.coreOptions.mockResolvedValue({ characters: [], lockInHours: null });
    expect((await get('?startsAt=2026-12-03T04:00:00.000Z&durationMin=180')).status).toBe(200);
    expect(mocks.dbUser).toHaveBeenCalledWith({ where: { discordId: 'lead' }, select: { rank: true, inGuild: true } });
    mocks.coreOptions.mockClear();
    expect((await get('?raidId=r1')).status).toBe(200);
    expect((await get('?seriesId=s1')).status).toBe(200);
    expect(mocks.coreOptions).toHaveBeenCalledTimes(2);
  });

  it('without the setting denies a Raid Lead scheduling options but preserves officer access', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    mocks.session.mockResolvedValue({ role: 'member', discordId: 'lead' });
    mocks.dbUser.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect((await get()).status).toBe(403);
    expect(mocks.coreOptions).not.toHaveBeenCalled();
    expect(mocks.dbUser).not.toHaveBeenCalled();
    mocks.session.mockResolvedValue({ role: 'officer', discordId: 'officer' });
    mocks.coreOptions.mockResolvedValue({ characters: [], lockInHours: null });
    expect((await get()).status).toBe(200);
  });

  it('GET refuses a Raider the core options for a raid being scheduled', async () => {
    mocks.session.mockResolvedValue({ role: 'member', discordId: 'raider' });
    mocks.dbUser.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
    expect((await get()).status).toBe(403);
    expect(mocks.coreOptions).not.toHaveBeenCalled();
  });

  it('sets Raid Lead on a main once its Discord role is set up', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '123');
    mocks.findUnique.mockResolvedValue({ ...character, isMain: true, user: { rank: 'RAIDER' } });
    mocks.findFirst.mockResolvedValueOnce({ ...character, isMain: true }).mockResolvedValueOnce(null);
    expect((await PATCH(request('PATCH', { ...body, rank: 'raid_lead' }), params)).status).toBe(200);
    expect(mocks.rank).toHaveBeenCalledWith('member', 'RAID_LEAD');
  });

  it('refuses Raid Lead without its Discord role, unless the member already holds it', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    mocks.findUnique.mockResolvedValue({ ...character, isMain: true, user: { rank: 'RAIDER' } });
    const refused = await PATCH(request('PATCH', { ...body, rank: 'raid_lead' }), params);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: RAID_LEAD_RANK_ERROR });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.rank).not.toHaveBeenCalled();
    mocks.dbUser.mockResolvedValue({ rank: 'RAIDER' });
    expect((await POST(request('POST', { ...body, rank: 'raid_lead' }))).status).toBe(400);
    expect(mocks.transaction).not.toHaveBeenCalled();

    mocks.findUnique.mockResolvedValue({ ...character, isMain: true, user: { rank: 'RAID_LEAD' } });
    mocks.findFirst.mockResolvedValueOnce({ ...character, isMain: true }).mockResolvedValueOnce(null);
    expect((await PATCH(request('PATCH', { ...body, rank: 'raid_lead' }), params)).status).toBe(200);
  });

  describe('as a Raid Lead', () => {
    const asLead = () => { mocks.session.mockResolvedValue({ role: 'member', discordId: 'lead' }); mocks.dbUser.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true }); };
    const memberAt = (rank: string) => {
      mocks.user.mockResolvedValue({ id: 'member', rank, characters: [] });
      mocks.create.mockResolvedValue({ id: 'character', name: 'Sample Name' });
      mocks.findUnique.mockResolvedValue({ ...character, isMain: true, user: { rank } });
      mocks.findFirst.mockResolvedValueOnce({ ...character, isMain: true }).mockResolvedValueOnce(null);
    };
    beforeEach(asLead);

    it('promotes a Trial to Raider with a compare-and-set, on create and edit', async () => {
      memberAt('TRIAL');
      expect((await POST(request('POST', { ...body, rank: 'raider' }))).status).toBe(201);
      expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rank: 'TRIAL' }) }));
      expect(mocks.rank).toHaveBeenLastCalledWith('member', 'RAIDER', 'TRIAL');
      expect((await PATCH(request('PATCH', { ...body, rank: 'raider' }), params)).status).toBe(200);
      expect(mocks.rank).toHaveBeenLastCalledWith('member', 'RAIDER', 'TRIAL');
    });

    it.each(RANKS.flatMap((from) => RANKS.filter((to) => from !== to && !(from === 'trial' && to === 'raider')).map((to) => [from.toUpperCase(), to])))('refuses %s to %s on create and edit with 403, writing nothing', async (current, rank) => {
      memberAt(current);
      const created = await POST(request('POST', { ...body, rank }));
      expect(created.status).toBe(403);
      expect(await created.json()).toEqual({ error: 'Raid Leads may only promote a Trial to Raider.' });
      expect(mocks.create).not.toHaveBeenCalled();
      mocks.transaction.mockClear();
      expect((await PATCH(request('PATCH', { ...body, rank }), params)).status).toBe(403);
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.rank).not.toHaveBeenCalled();
    });

    it('saves an unchanged rank without a rank write, and still edits and removes characters', async () => {
      memberAt('RAIDER');
      expect((await POST(request('POST', { ...body, rank: 'raider' }))).status).toBe(201);
      expect((await PATCH(request('PATCH', { ...body, spec: 'Holy', role: 'healer', rank: 'raider' }), params)).status).toBe(200);
      expect(mocks.update).toHaveBeenCalled();
      mocks.findFirst.mockReset().mockResolvedValue(null);
      mocks.create.mockResolvedValue(character);
      mocks.user.mockResolvedValue({ id: 'member', rank: 'RAIDER', characters: [{ ...character, isMain: true }] });
      expect((await POST(request('POST', { ...body, alt: true }))).status).toBe(201);
      mocks.findFirst.mockResolvedValue({ ...character });
      expect((await DELETE(request('DELETE'), params)).status).toBe(200);
      expect(mocks.rank).not.toHaveBeenCalled();
    });

    it('answers 409 when the rank moved under it, and keeps the officer path unchanged', async () => {
      memberAt('TRIAL');
      mocks.rank.mockResolvedValue('stale');
      const response = await PATCH(request('PATCH', { ...body, rank: 'raider' }), params);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "That member's rank changed. Reload the roster." });
      expect((await POST(request('POST', { ...body, rank: 'raider' }))).status).toBe(409);
      mocks.session.mockResolvedValue({ role: 'officer' });
      memberAt('RAIDER');
      mocks.rank.mockResolvedValue('changed');
      expect((await POST(request('POST', { ...body, rank: 'trial' }))).status).toBe(201);
      expect(mocks.rank).toHaveBeenLastCalledWith('member', 'TRIAL');
    });

    it('is refused everywhere without the Discord role setting', async () => {
      vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
      memberAt('TRIAL');
      expect((await POST(request('POST', { ...body, rank: 'raider' }))).status).toBe(403);
      expect((await PATCH(request('PATCH', { ...body, rank: 'raider' }), params)).status).toBe(403);
      expect((await DELETE(request('DELETE'), params)).status).toBe(403);
      expect(mocks.transaction).not.toHaveBeenCalled();
    });
  });
});
