import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: null as { role: string; discordId: string } | null,
  findTemplate: vi.fn(),
  create: vi.fn(),
  cards: vi.fn(),
  characters: vi.fn(),
  coreElsewhere: vi.fn(),
  user: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/raid-cards', () => ({ loadRaidCards: mocks.cards }));
vi.mock('@/lib/tick', () => ({ rosterUserIds: async () => ['u1', 'u3'], rosterSignups: async (ids: string[]) => ids.map((userId) => ({ userId })) }));
vi.mock('@/lib/db', () => ({ db: { $transaction: async (run: (tx: unknown) => unknown) => run({ raid: { create: mocks.create } }), raidTemplate: { findFirst: mocks.findTemplate }, raid: { create: mocks.create, findUnique: vi.fn() }, character: { findMany: mocks.characters }, raidCore: { findMany: mocks.coreElsewhere }, user: { findUnique: mocks.user } } }));

import { GET, POST } from './route';

const body = { templateId: 't1', date: '2099-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };
const post = (over: Record<string, unknown> = {}) => POST(new Request('https://example.test/api/raids', { method: 'POST', body: JSON.stringify({ ...body, ...over }) }));

describe('GET /api/raids', () => {
  beforeEach(() => { mocks.cards.mockReset().mockResolvedValue([]); });

  it('needs a login', async () => {
    mocks.session = null;
    expect((await GET()).status).toBe(401);
    expect(mocks.cards).not.toHaveBeenCalled();
  });

  it('refuses a social with a message, before reading any raid', async () => {
    mocks.session = { role: 'social', discordId: '1' };
    const res = await GET();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'The raid calendar is for guild members.' });
    expect(mocks.cards).not.toHaveBeenCalled();
  });

  it.each(['member', 'officer'])('gives a %s the upcoming raids', async (role) => {
    mocks.session = { role, discordId: '1' };
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ raids: [] });
    expect(mocks.cards).toHaveBeenCalledWith(expect.any(Date), '1');
  });
});

describe('POST /api/raids', () => {
  beforeEach(() => {
    mocks.session = { role: 'officer', discordId: '1' };
    mocks.user.mockReset().mockResolvedValue(null);
    mocks.findTemplate.mockReset().mockResolvedValue({ id: 't1', name: 'Molten Core', size: 30 });
    mocks.create.mockReset().mockImplementation(async ({ data }) => ({ id: 'r1', name: data.name, startsAt: data.startsAt, durationMin: data.durationMin }));
    mocks.characters.mockReset().mockResolvedValue([]);
    mocks.coreElsewhere.mockReset().mockResolvedValue([]);
  });

  it('copies shared fields, links the follow-up and returns each night’s own warnings', async () => {
    mocks.create.mockImplementation(async ({ data }) => ({ ...data, id: data.firstNightId ? 'r2' : 'r1' }));
    const res = await post({ followUp: { date: '2099-11-05', time: '20:00', notes: 'ignored' }, notes: 'Shared', titleAddition: 'Key Run', reservesAllowed: false, closeBeforeStart: false, lockInHours: 36 });
    expect(res.status).toBe(201);
    const first = mocks.create.mock.calls[0][0].data;
    const second = mocks.create.mock.calls[1][0].data;
    expect(second).toMatchObject({ firstNightId: 'r1', templateId: first.templateId, titleAddition: first.titleAddition, requirements: first.requirements, durationMin: first.durationMin, notes: 'Shared', reservesAllowed: false, lockInHours: 36, signups: first.signups, core: first.core });
    expect(second.startsAt).not.toEqual(first.startsAt);
    expect(second.locksAt).toEqual(second.startsAt);
    expect(await res.json()).toEqual({ id: 'r1', name: first.name, startsAt: first.startsAt.toISOString(), warnings: [], followUp: { id: 'r2', name: second.name, startsAt: second.startsAt.toISOString(), warnings: [] } });
    expect(mocks.coreElsewhere).toHaveBeenCalledTimes(0); // No core members: nothing to warn about.
  });

  it('applies the Allow stand-by choice to both nights, on when left out (#868)', async () => {
    mocks.create.mockImplementation(async ({ data }) => ({ ...data, id: data.firstNightId ? 'r2' : 'r1' }));
    expect((await post({ followUp: { date: '2099-11-05', time: '20:00' }, standbyAllowed: false })).status).toBe(201);
    expect(mocks.create.mock.calls.map((c) => c[0].data.standbyAllowed)).toEqual([false, false]);
    mocks.create.mockClear();
    expect((await post({ followUp: { date: '2099-11-05', time: '20:00' } })).status).toBe(201);
    expect(mocks.create.mock.calls.map((c) => c[0].data.standbyAllowed)).toEqual([true, true]);
  });

  it('keeps the single-night reply unchanged', async () => {
    const res = await post();
    expect(Object.keys(await res.json()).sort()).toEqual(['id', 'name', 'startsAt', 'warnings']);
  });

  it.each([null, {}, 'tomorrow', { date: '2099-02-30', time: '20:00' }, { date: '2099-11-05', time: '25:00' }, { date: '2099-03-08', time: '02:30' }])('refuses invalid follow-up %j without writing', async (followUp) => {
    expect((await post({ followUp })).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('lets a Raid Lead schedule both nights', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    mocks.session = { role: 'member', discordId: '2' };
    mocks.user.mockReset().mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect((await post({ followUp: { date: '2099-11-05', time: '20:00' } })).status).toBe(201);
    expect(mocks.create).toHaveBeenCalledTimes(2);
    vi.unstubAllEnvs();
  });

  it('refuses a request without a template', async () => {
    const res = await post({ templateId: undefined });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Pick a raid template.' });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('refuses an unknown or inactive template', async () => {
    mocks.findTemplate.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Pick a raid template.' });
    expect(mocks.findTemplate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 't1', active: true } }));
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('saves the template and names the event from it in guild time', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ templateId: 't1', name: 'Molten Core — Wed Nov 4' });
  });

  it('adds a title addition after the template name, tidied', async () => {
    const res = await post({ titleAddition: '  Key   Run ' });
    expect(res.status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ name: 'Molten Core: Key Run — Wed Nov 4', titleAddition: 'Key Run' });
  });

  it.each([undefined, '', '  ', null])('stores no addition and the plain title for %j', async (value) => {
    await post({ titleAddition: value });
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ name: 'Molten Core — Wed Nov 4', titleAddition: null });
  });

  it('refuses a title addition that is too long or would make the title too long', async () => {
    const res = await post({ titleAddition: 'x'.repeat(41) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Keep the title addition to 40 characters.' });
    mocks.findTemplate.mockResolvedValue({ id: 't1', name: 'T'.repeat(60), size: 30 });
    const long = await post({ titleAddition: 'x'.repeat(40) });
    expect(long.status).toBe(400);
    expect((await long.json()).error).toMatch(/100 characters or fewer/);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([[true, 120], [false, 0], [undefined, 120]])('with the switch %j locks sign-ups %i minutes before the start', async (closeBeforeStart, minutes) => {
    await post({ closeBeforeStart });
    const data = mocks.create.mock.calls[0][0].data;
    expect(data.startsAt.getTime() - data.locksAt.getTime()).toBe(minutes * 60_000);
  });

  it('refuses a switch that is not on or off', async () => {
    expect((await post({ closeBeforeStart: 'no' })).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('ignores a typed name', async () => {
    await post({ name: 'Something else' });
    expect(mocks.create.mock.calls[0][0].data.name).toBe('Molten Core — Wed Nov 4');
  });

  it('stores the switch, and yes when it is left out', async () => {
    await post({ reservesAllowed: false });
    expect(mocks.create.mock.calls[0][0].data.reservesAllowed).toBe(false);
    await post({ reservesAllowed: true });
    expect(mocks.create.mock.calls[1][0].data.reservesAllowed).toBe(true);
    await post();
    expect(mocks.create.mock.calls[2][0].data.reservesAllowed).toBe(true);
  });

  it('refuses a switch that is not on or off', async () => {
    expect((await post({ reservesAllowed: 'no' })).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('accepts template lengths and refuses others', async () => {
    expect((await post({ durationMin: 45 })).status).toBe(201);
    expect((await post({ durationMin: 420 })).status).toBe(201);
    for (const durationMin of [20, 500, 100]) expect((await post({ durationMin })).status).toBe(400);
  });

  it('stores Needed as exactly tank, healer and DPS, from either body shape', async () => {
    expect((await post()).status).toBe(201);
    expect((await post({ requirements: { tank: 2, healer: 8, melee: 9, ranged: 11 } })).status).toBe(201);
    for (const [{ data }] of mocks.create.mock.calls) expect(data.requirements).toStrictEqual({ tank: 2, healer: 8, dps: 20 });
  });

  it('refuses Needed that does not add up to the template size', async () => {
    for (const requirements of [{ tank: 2, healer: 9, dps: 20 }, { tank: 0, healer: 0, dps: 0 }]) {
      const res = await post({ requirements });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Tank, healer and DPS must add up to 30.' });
    }
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('refuses negative and fractional requirements', async () => {
    for (const requirements of [{ tank: -2, healer: 12, dps: 20 }, { tank: 2, healer: 7.5, dps: 20.5 }]) expect((await post({ requirements })).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('is for officers only', async () => {
    mocks.session = { role: 'member', discordId: '2' };
    expect((await post()).status).toBe(403);
  });

  describe('Raid Leads (#802)', () => {
    beforeEach(() => { vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006'); });
    afterEach(() => { vi.unstubAllEnvs(); });

    const asMember = (rank: string, inGuild = true) => {
      mocks.session = { role: 'member', discordId: '2' };
      mocks.user.mockReset().mockResolvedValue({ rank, inGuild });
    };

    it('lets an officer and a Raid Lead schedule, reading the Raid Lead\'s stored rank', async () => {
      mocks.user.mockReset();
      expect((await post()).status).toBe(201);
      expect(mocks.user).not.toHaveBeenCalled();
      asMember('RAID_LEAD');
      expect((await post()).status).toBe(201);
      expect(mocks.user).toHaveBeenCalledWith({ where: { discordId: '2' }, select: { rank: true, inGuild: true } });
    });

    it.each([['RAIDER', true], ['TRIAL', true], ['SOCIAL', true], ['RAID_LEAD', false]])('refuses rank %s (in guild: %s)', async (rank, inGuild) => {
      asMember(rank as string, inGuild as boolean);
      const res = await post();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Officers and Raid Leads schedule raids.' });
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it('refuses a social access level and an unknown member without saving', async () => {
      mocks.session = { role: 'social', discordId: '3' };
      mocks.user.mockReset().mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
      expect((await post()).status).toBe(403);
      expect(mocks.user).not.toHaveBeenCalled();
      asMember('RAID_LEAD');
      mocks.user.mockResolvedValue(null);
      expect((await post()).status).toBe(403);
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it('refuses a Raid Lead without a lookup while the Raid Lead role is not configured, officers still schedule', async () => {
      vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
      asMember('RAID_LEAD');
      expect((await post()).status).toBe(403);
      expect(mocks.user).not.toHaveBeenCalled();
      mocks.session = { role: 'officer', discordId: '9' };
      expect((await post()).status).toBe(201);
    });
  });

  describe('core members and roster lock-in', () => {
    const character = (id: string, userId: string, over: Record<string, unknown> = {}) => ({ id, name: `Char ${id}`, userId, raidRole: 'HEALER', user: { discordName: `owner-${userId}`, role: 'MEMBER', inGuild: true }, ...over });

    it('saves lock-in hours, 24 when left out, and no core list', async () => {
      expect((await post()).status).toBe(201);
      expect(mocks.create.mock.calls[0][0].data).toMatchObject({ lockInHours: 24, core: { create: [] } });
      expect((await post({ lockInHours: 36 })).status).toBe(201);
      expect(mocks.create.mock.calls[1][0].data.lockInHours).toBe(36);
    });

    it('saves the core list with each character’s owner, and replies with no warnings when none apply', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u2')]);
      const res = await post({ core: ['c1', 'c2'] });
      expect(res.status).toBe(201);
      expect(mocks.create.mock.calls[0][0].data.core).toEqual({ create: [{ characterId: 'c1', userId: 'u1' }, { characterId: 'c2', userId: 'u2' }] });
      expect((await res.json()).warnings).toEqual([]);
    });

    it('gives an unanswered row only to the roster members who are core, and none when the raid has no core list (#731)', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u2')]);
      await post({ core: ['c1', 'c2'] });
      expect(mocks.create.mock.calls[0][0].data.signups).toEqual({ create: [{ userId: 'u1' }] });
      await post();
      expect(mocks.create.mock.calls[1][0].data.signups).toEqual({ create: [] });
    });

    it('refuses a second character for the same member, and saves nothing', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u1')]);
      const res = await post({ core: ['c1', 'c2'] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Char c1 and Char c2 are both owner-u1's characters. Pick one character per member." });
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it.each([['view-only on the site', { role: 'SOCIAL', inGuild: true }], ['not in the guild', { role: 'MEMBER', inGuild: false }]])('refuses a character whose owner is %s', async (_name, user) => {
      mocks.characters.mockResolvedValue([character('c1', 'u1', { user: { discordName: 'owner-u1', ...user } })]);
      const res = await post({ core: ['c1'] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Char c1 can't be core: owner-u1 can't sign up for raids." });
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it('refuses a lock-in later than sign-ups close, and saves nothing', async () => {
      const res = await post({ lockInHours: 1 });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Lock-in can't be later than sign-ups close, 2 hours before the start. Use 2 hours or more." });
      expect(mocks.create).not.toHaveBeenCalled();
      // With sign-ups open until the start, a short lock-in is fine.
      expect((await post({ lockInHours: 0, closeBeforeStart: false })).status).toBe(201);
    });

    it('replies with the overlap and outnumber warnings, and still saves', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u2')]);
      mocks.coreElsewhere.mockResolvedValue([{ userId: 'u1', raid: { id: 'r9', name: 'Onyxia — Wed Nov 4', startsAt: new Date('2099-11-05T04:00:00.000Z'), durationMin: 120 } }]);
      const res = await post({ core: ['c1', 'c2'], requirements: { tank: 2, healer: 1, dps: 27 } });
      expect(res.status).toBe(201);
      expect(mocks.create).toHaveBeenCalledTimes(1);
      expect((await res.json()).warnings).toEqual([
        { kind: 'overlap', characterId: 'c1', raidId: 'r9', message: 'Also core in Onyxia, Wed, Nov 4 · 8:00 PM. The times overlap.' },
        { kind: 'over', role: 'healer', message: '2 core Healers for 1 slot. Core members always get in, so Healers will be over by 1.' },
      ]);
    });
  });
});
