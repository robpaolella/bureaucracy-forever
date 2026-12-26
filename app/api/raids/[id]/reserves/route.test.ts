import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';
import { REASONS } from '@/lib/loot-rules';

const mocks = vi.hoisted(() => ({
  switchCharacter: vi.fn(),
  session: null as { role: string; discordId: string } | null,
  loot: true,
  raid: vi.fn(),
  user: vi.fn(),
  signup: vi.fn(),
  items: vi.fn(),
  awards: vi.fn(),
  deleteMany: vi.fn(),
  createMany: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
  settings: vi.fn(),
  limits: vi.fn(),
  existing: vi.fn(),
  table: vi.fn(),
  reserves: vi.fn(),
  targets: vi.fn(),
}));

vi.mock('@/lib/character-switch', () => ({ switchCharacterInTransaction: mocks.switchCharacter }));
vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/flags', async () => ({ ...(await vi.importActual<typeof import('@/lib/flags')>('@/lib/flags')), lootEnabled: () => mocks.loot }));
vi.mock('@/lib/users', () => ({ ensureUser: async () => ({ id: 'officer-user' }) }));
vi.mock('@/lib/loot-data', async () => {
  const real = await vi.importActual<typeof import('@/lib/loot-data')>('@/lib/loot-data');
  return { signupAnswer: real.signupAnswer, tableItemIds: mocks.items, hrAwardsFor: mocks.awards, loadLootTable: mocks.table, loadActiveReserves: mocks.reserves, loadReserveTargets: mocks.targets };
});
// A single raid's pair, built from the raid row each test sets; pairs are exercised against Postgres in lib/reserve-pair.integration.test.ts.
vi.mock('@/lib/reserve-pair', async () => {
  const real = await vi.importActual<typeof import('@/lib/reserve-pair')>('@/lib/reserve-pair');
  return {
    ...real,
    loadPair: async (id: string) => {
      const raid = await mocks.raid(id);
      if (!raid) return null;
      const night = { id, startsAt: raid.startsAt, cancelledAt: raid.cancelledAt };
      return { raidId: id, homeId: id, shared: false, nights: [night], lockNight: night, cancelled: raid.cancelledAt !== null, reserveCount: raid.reserveCount ?? 2, reservesAllowed: raid.reservesAllowed, templateId: raid.templateId, olderPair: false, other: null };
    },
  };
});
vi.mock('@/lib/db', () => ({
  db: {
    raid: { findUnique: mocks.raid },
    user: { findUnique: mocks.user },
    signup: { findMany: async () => { const signup = await mocks.signup(); return signup ? [{ raidId: 'r1', ...signup }] : []; } },
    reserve: { deleteMany: mocks.deleteMany, createMany: mocks.createMany, findMany: mocks.existing },
    // Blocks and win limits are separate reads of the same settings rows.
    lootReserveSetting: { findMany: (args: { where: object }) => ('winLimit' in args.where ? mocks.limits(args) : mocks.settings(args)) },
    $queryRaw: mocks.query,
    $transaction: mocks.transaction,
  },
}));

import { GET, PUT } from './route';

const HOUR = 3600_000;
const call = (body: unknown) => PUT(new Request('https://example.test', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'r1' }) });
const BODY = { characterId: 'c1', picks: [100, 200] };

beforeEach(() => {
  vi.unstubAllEnvs();
  mocks.session = { role: 'member', discordId: 'd1' };
  mocks.loot = true;
  for (const m of [mocks.raid, mocks.user, mocks.signup, mocks.items, mocks.awards, mocks.deleteMany, mocks.createMany, mocks.transaction]) m.mockReset();
  mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
  mocks.user.mockResolvedValue({ id: 'u1', discordId: 'd1', characters: [{ id: 'c1' }, { id: 'c2' }] });
  mocks.signup.mockResolvedValue({ response: 'ACCEPT', character: { id: 'c1' }, user: { characters: [{ id: 'c1' }] } });
  mocks.switchCharacter.mockReset().mockResolvedValue({ ok: true, removed: [] });
  mocks.items.mockResolvedValue(new Set([100, 200, 300]));
  mocks.awards.mockResolvedValue([]);
  mocks.deleteMany.mockReturnValue('delete');
  mocks.createMany.mockImplementation((args) => args);
  mocks.query.mockReset().mockResolvedValue([{ id: 't1' }]);
  mocks.settings.mockReset().mockResolvedValue([]);
  mocks.limits.mockReset().mockResolvedValue([]);
  mocks.existing.mockReset().mockResolvedValue([]);
  mocks.transaction.mockImplementation(async (run) => run((await import('@/lib/db')).db));
});

describe('PUT /api/raids/[id]/reserves', () => {
  // The captain's ask: how many reserves a member sets is chosen per raid.
  it('saves three picks on a raid that allows three, as the first three slots, and refuses a fourth', async () => {
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true, reserveCount: 3 });
    mocks.items.mockResolvedValue(new Set([100, 200, 300, 400]));
    const res = await call({ characterId: 'c1', picks: [100, 200, 300] });
    expect(res.status).toBe(200);
    expect(mocks.createMany.mock.calls[0][0].data.map((r: { itemId: number; kind: string }) => [r.itemId, r.kind])).toEqual([[100, 'HR'], [200, 'SR'], [300, 'SLOT_3']]);
    mocks.createMany.mockClear();
    const fourth = await call({ characterId: 'c1', picks: [100, 200, 300, 400] });
    expect(fourth.status).toBe(409);
    expect(await fourth.json()).toEqual({ error: 'This raid allows 3 reserves.' });
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('refuses more picks than the app ever allows as a bad request', async () => {
    expect((await call({ characterId: 'c1', picks: [1, 2, 3, 4, 5, 6] })).status).toBe(400);
  });

  it('refuses a social with a message and saves nothing', async () => {
    mocks.session = { role: 'social', discordId: 'd1' };
    const res = await call(BODY);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Loot reserves are for guild members.' });
    expect(mocks.raid).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('replaces the member’s reserves with the new pair', async () => {
    const res = await call(BODY);
    expect(res.status).toBe(200);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { raidId: 'r1', userId: 'u1' } });
    expect(mocks.createMany.mock.calls[0][0].data).toEqual([
      { kind: 'HR', itemId: 100, raidId: 'r1', userId: 'u1', characterId: 'c1', setById: null },
      { kind: 'SR', itemId: 200, raidId: 'r1', userId: 'u1', characterId: 'c1', setById: null },
    ]);
  });

  describe('switching character with picks kept', () => {
    const WARNING = 'Switching to Triplicate gives up your core slot.';
    it('sends the member\u2019s own switch without the go-ahead unless confirm is true', async () => {
      await call({ ...BODY, characterId: 'c2' });
      expect(mocks.switchCharacter.mock.calls[0][1]).toMatchObject({ characterId: 'c2', goAhead: { confirmed: false } });
      await call({ ...BODY, characterId: 'c2', confirm: true });
      expect(mocks.switchCharacter.mock.calls[1][1]).toMatchObject({ goAhead: { confirmed: true } });
    });
    it('refuses with the warning and needsConfirm, and saves nothing', async () => {
      mocks.switchCharacter.mockResolvedValue({ ok: false, status: 409, reason: WARNING, needsConfirm: true });
      const res = await call({ ...BODY, characterId: 'c2' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: WARNING, needsConfirm: true });
      expect(mocks.createMany).not.toHaveBeenCalled();
    });
    it('asks no go-ahead of an officer choosing for someone else, and rejects a non-boolean confirm', async () => {
      mocks.session = { role: 'officer', discordId: 'd9' };
      await call({ ...BODY, characterId: 'c2', forUserId: 'u1' });
      expect(mocks.switchCharacter.mock.calls[0][1].goAhead).toBeUndefined();
      expect((await call({ ...BODY, confirm: 'yes' })).status).toBe(400);
    });
  });

  it.each([
    ['member', false], ['officer', false], ['officer', true],
  ] as const)('refuses previously won HR and SR for %s (locked: %s), including kept reserves', async (role, locked) => {
    mocks.session = { role, discordId: 'd1' };
    if (locked) mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    const forUserId = role === 'officer' ? 'u1' : undefined;
    // Save first, then win: the stored reserve must survive a refused re-save.
    expect((await call({ ...BODY, forUserId })).status).toBe(200);
    mocks.transaction.mockClear();
    mocks.deleteMany.mockClear();
    mocks.createMany.mockClear();
    mocks.awards.mockResolvedValue([{ characterId: 'c1', itemId: 100 }]);
    for (const picks of [{ hr: 100, sr: 300 }, { hr: 300, sr: 100 }]) {
      const res = await call({ characterId: 'c1', ...picks, forUserId });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'This character already won that item.' });
    }
    expect(mocks.awards).toHaveBeenCalledWith(['c1'], (await import('@/lib/db')).db);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
    expect((await call({ characterId: 'c1', hr: 300, sr: 200, forUserId })).status).toBe(200);
  });

  it.each([
    ['a trial', 'member', undefined], ['an officer acting for a trial', 'officer', 'u1'],
  ] as const)('refuses %s setting reserves and writes nothing', async (_label, role, forUserId) => {
    mocks.session = { role, discordId: 'd1' };
    mocks.query.mockResolvedValue([{ rank: 'TRIAL' }]);
    const res = await call({ ...BODY, forUserId });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Reserves open once your trial ends.' });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('refuses a trial even after the lock, for an officer with the override', async () => {
    mocks.session = { role: 'officer', discordId: 'd1' };
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    mocks.query.mockResolvedValue([{ rank: 'TRIAL' }]);
    expect((await call({ ...BODY, forUserId: 'u1' })).status).toBe(409);
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('lets a trial clear what they hold', async () => {
    mocks.query.mockResolvedValue([{ rank: 'TRIAL' }]);
    expect((await call({ characterId: 'c1', hr: null, sr: null })).status).toBe(200);
    expect(mocks.deleteMany).toHaveBeenCalled();
  });

  it('uses the rank under the row lock, not as first read', async () => {
    mocks.query.mockResolvedValue([{ rank: 'TRIAL' }]);
    expect((await call(BODY)).status).toBe(409);
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('clears with two nulls', async () => {
    expect((await call({ characterId: 'c1', hr: null, sr: null })).status).toBe(200);
    expect(mocks.createMany.mock.calls[0][0].data).toEqual([]);
  });

  it.each([
    ['a member\'s save', 'member', BODY],
    ['an officer\'s change for someone else', 'officer', { ...BODY, forUserId: 'u1' }],
    ['a clear', 'member', { characterId: 'c1', hr: null, sr: null }],
  ])('refuses %s with 409 while the raid\'s reserves are off, before switching characters or writing', async (_label, role, body) => {
    mocks.session = { role, discordId: 'd1' };
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: false });
    const res = await call(body);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: REASONS.reservesOff });
    expect(mocks.switchCharacter).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('reads the switch after taking the tier lock, not from the first read', async () => {
    const on = { startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true };
    mocks.raid.mockReset().mockResolvedValueOnce(on).mockResolvedValue({ ...on, reservesAllowed: false });
    expect((await call(BODY)).status).toBe(409);
    expect(mocks.query.mock.invocationCallOrder[0]).toBeLessThan(mocks.raid.mock.invocationCallOrder[1]);
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('is a 404 while the loot flag is off, and needs a login', async () => {
    mocks.loot = false;
    expect((await call(BODY)).status).toBe(404);
    mocks.loot = true;
    mocks.session = null;
    expect((await call(BODY)).status).toBe(401);
  });

  it.each([
    ['an absent sign-up', () => mocks.signup.mockResolvedValue({ response: 'ABSENT', character: { id: 'c1' }, user: { characters: [] } }), 409, 'Sign up as Accept or Tentative to reserve.'],
    ['no sign-up', () => mocks.signup.mockResolvedValue(null), 409, 'Sign up as Accept or Tentative to reserve.'],
    ['a cancelled raid', () => mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: new Date(), templateId: 't1', reservesAllowed: true }), 409, 'This raid was cancelled.'],
    ['a locked raid', () => mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true }), 409, 'Reserves are locked. Ask an officer to change them.'],
    ['a raid without a table', () => mocks.items.mockResolvedValue(new Set()), 409, 'This raid has no loot table yet.'],
    ['an HR already won', () => mocks.awards.mockResolvedValue([{ characterId: 'c1', itemId: 100 }]), 409, 'This character already won that item.'],
  ])('refuses %s', async (_label, arrange, status, error) => {
    arrange();
    const res = await call(BODY);
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it('lets a member who is no longer eligible clear, but not set', async () => {
    mocks.signup.mockResolvedValue({ response: 'ABSENT', character: { id: 'c1' }, user: { characters: [] } });
    expect((await call({ characterId: 'c1', hr: null, sr: null })).status).toBe(200);
  });

  it('locks a member out from exactly two hours before the start', async () => {
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 2 * HOUR - 1000), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    expect((await call(BODY)).status).toBe(409);
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 2 * HOUR + 60_000), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    expect((await call(BODY)).status).toBe(200);
  });

  it('with OPEN_UNTIL_START on, stays open until the start; officers can still change it after', async () => {
    vi.stubEnv('OPEN_UNTIL_START', 'true');
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 5 * 60_000), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    expect((await call(BODY)).status).toBe(200);
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() - 1000), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    expect((await call(BODY)).status).toBe(409);
    mocks.session = { role: 'officer', discordId: 'd9' };
    expect((await call({ ...BODY, forUserId: 'u2' })).status).toBe(200);
  });

  it('refuses an item outside the table and a raid without a template', async () => {
    expect(await (await call({ ...BODY, picks: [100, 999] })).json()).toEqual({ error: "That item isn't in this raid's loot table." });
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: null, reservesAllowed: true });
    expect(await (await call(BODY)).json()).toEqual({ error: 'This raid has no loot table yet.' });
  });

  it('refuses the same item twice, a character that is not theirs and a bad body', async () => {
    expect((await call({ ...BODY, picks: [100, 100] })).status).toBe(409);
    expect((await call({ ...BODY, characterId: 'someone-else' })).status).toBe(403);
    expect((await call({ characterId: 'c1', hr: 'sword', sr: null })).status).toBe(400);
  });

  it('lets only officers set someone else’s, and past the lock', async () => {
    expect((await call({ ...BODY, forUserId: 'u2' })).status).toBe(403);
    mocks.session = { role: 'officer', discordId: 'd9' };
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    expect((await call({ ...BODY, forUserId: 'u2' })).status).toBe(200);
    expect(mocks.user).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u2' } }));
    expect(mocks.createMany.mock.calls[0][0].data[0]).toMatchObject({ setById: 'officer-user' });
  });

  it.each(['member', 'officer'] as const)('preserves the stored blocked row when %s edits the other slot', async (role) => {
    mocks.session = { role, discordId: 'd1' };
    if (role === 'officer') mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() - HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    mocks.settings.mockResolvedValue([{ itemId: 100 }]);
    mocks.existing.mockResolvedValue([{ id: 'kept', characterId: 'c1', kind: 'HR', itemId: 100 }]);
    expect((await call({ ...BODY, picks: [100, 300] })).status).toBe(200);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { raidId: 'r1', userId: 'u1', id: { notIn: ['kept'] } } });
    expect(mocks.createMany).toHaveBeenCalledWith({ data: [{ kind: 'SR', itemId: 300, raidId: 'r1', userId: 'u1', characterId: 'c1', setById: null }] });
  });

  it('rechecks after waiting for a block transaction, rather than trusting the earlier table read', async () => {
    let release!: () => void;
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    const lock = new Promise<void>((resolve) => { release = resolve; });
    mocks.query.mockImplementation(async () => { arrived(); await lock; return [{ id: 't1' }]; });
    const saving = call(BODY);
    await waiting;
    expect(mocks.items).toHaveBeenCalled();
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
    // The block commits while the save waits for the tier lock.
    mocks.settings.mockResolvedValue([{ itemId: 100 }]);
    release();
    const response = await saving;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Not open to reserves' });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.createMany).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'ReadCommitted' });
  });

  it.each(['HR', 'SR'] as const)('with win limit 2, allows a second %s after one win and refuses after two', async (kind) => {
    mocks.limits.mockResolvedValue([{ itemId: 100, winLimit: 2 }]);
    const picks = kind === 'HR' ? { hr: 100, sr: 200 } : { hr: 200, sr: 100 };
    mocks.awards.mockResolvedValue([{ characterId: 'c1', itemId: 100 }]);
    expect((await call({ characterId: 'c1', ...picks })).status).toBe(200);
    expect(mocks.limits).toHaveBeenCalledWith({ where: { templateId: 't1', winLimit: { gt: 1 } }, select: { itemId: true, winLimit: true } });
    mocks.createMany.mockClear();
    mocks.awards.mockResolvedValue([{ characterId: 'c1', itemId: 100 }, { characterId: 'c1', itemId: 100 }]);
    const res = await call({ characterId: 'c1', ...picks });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This character already won that item.' });
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('reads the win limit after waiting for the tier lock, so a limit change and a save are serialized', async () => {
    let release!: () => void;
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => { arrived = resolve; });
    const lock = new Promise<void>((resolve) => { release = resolve; });
    mocks.query.mockImplementation(async () => { arrived(); await lock; return [{ id: 't1' }]; });
    mocks.awards.mockResolvedValue([{ characterId: 'c1', itemId: 100 }]);
    mocks.limits.mockResolvedValue([{ itemId: 100, winLimit: 2 }]);
    const saving = call(BODY);
    await waiting;
    expect(mocks.limits).not.toHaveBeenCalled();
    // An officer lowers the limit to 1 while the save waits for the tier lock.
    mocks.limits.mockResolvedValue([]);
    release();
    const response = await saving;
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'This character already won that item.' });
    expect(mocks.createMany).not.toHaveBeenCalled();
  });

  it('answers 409 when the database unique index catches a race', async () => {
    mocks.transaction.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }));
    expect((await call(BODY)).status).toBe(409);
  });
});

describe('GET /api/raids/[id]/reserves', () => {
  const get = () => GET(new Request('https://example.test'), { params: Promise.resolve({ id: 'r1' }) });
  const TABLE = { bosses: [], items: { 100: { id: 100 } }, blocked: [] };

  beforeEach(() => {
    mocks.table.mockReset().mockResolvedValue(TABLE);
    mocks.reserves.mockReset().mockResolvedValue([{ itemId: 100 }]);
    mocks.targets.mockReset().mockResolvedValue({ targets: [{ userId: 'u1', self: true }], reason: null });
  });

  it('lets a Raid Lead, by a fresh rank read, load officer targets, edit another member\'s reserves and their own past the lock', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    mocks.session = { role: 'member', discordId: 'd9' };
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    mocks.user.mockImplementation(async (args: { select?: { rank?: boolean }; where: { id?: string } }) => (args.select?.rank ? { rank: 'RAID_LEAD', inGuild: true } : { id: args.where.id ?? 'u1', discordId: args.where.id ? 'd2' : 'd9', characters: [{ id: 'c1' }] }));
    expect(await (await get()).json()).toMatchObject({ locked: true });
    expect(mocks.targets).toHaveBeenCalledWith('r1', 'd9', true, expect.objectContaining({ homeId: 'r1' }));
    expect((await call({ ...BODY, forUserId: 'u2' })).status).toBe(200);
    expect(mocks.createMany.mock.calls[0][0].data[0]).toMatchObject({ userId: 'u2', setById: 'officer-user' });
    expect((await call(BODY)).status).toBe(200);
    expect(mocks.createMany.mock.calls[1][0].data[0]).toMatchObject({ setById: null });
    expect(mocks.user).toHaveBeenCalledWith(expect.objectContaining({ where: { discordId: 'd9' }, select: { rank: true, inGuild: true } }));
  });

  it('returns the window’s table, reserves, targets and lock for the viewer', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ table: TABLE, reserves: [{ itemId: 100 }], targets: [{ userId: 'u1', self: true }], locked: false, cancelled: false, reservesAllowed: true });
    expect(Date.parse(body.lockAt)).toBeGreaterThan(Date.now());
    expect(mocks.table).toHaveBeenCalledWith('t1');
    expect(mocks.targets).toHaveBeenCalledWith('r1', 'd1', false, expect.objectContaining({ homeId: 'r1' }));
  });

  it('reports reserves switched off, with what the loaders return for that raid', async () => {
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: false });
    mocks.reserves.mockResolvedValue([]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ reservesAllowed: false, reserves: [] });
  });

  it('lets an officer load everyone they can reserve for, and reports a lock', async () => {
    mocks.session = { role: 'officer', discordId: 'd9' };
    mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + HOUR), cancelledAt: null, templateId: 't1', reservesAllowed: true });
    expect(await (await get()).json()).toMatchObject({ locked: true });
    expect(mocks.targets).toHaveBeenCalledWith('r1', 'd9', true, expect.objectContaining({ homeId: 'r1' }));
  });

  it.each([
    ['loot is off', () => { mocks.loot = false; }],
    ['there is no such raid', () => mocks.raid.mockResolvedValue(null)],
    ['the raid has no template', () => mocks.raid.mockResolvedValue({ startsAt: new Date(Date.now() + 24 * HOUR), cancelledAt: null, templateId: null, reservesAllowed: true })],
    ['the table is empty', () => mocks.table.mockResolvedValue(null)],
  ])('is a 404 when %s', async (_label, arrange) => {
    arrange();
    expect((await get()).status).toBe(404);
    expect(mocks.targets).not.toHaveBeenCalled();
  });

  it('needs a login', async () => {
    mocks.session = null;
    expect((await get()).status).toBe(401);
  });

  it('refuses a social with a message, before reading the raid', async () => {
    mocks.session = { role: 'social', discordId: 'd1' };
    const res = await get();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Loot reserves are for guild members.' });
    expect(mocks.raid).not.toHaveBeenCalled();
    expect(mocks.targets).not.toHaveBeenCalled();
  });
});
