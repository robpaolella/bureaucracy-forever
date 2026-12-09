import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { DELETE as REMOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { PUT as WEB } from '@/app/api/raids/[id]/signup/route';
import { POST as RESPOND } from '@/app/api/bot/raids/[id]/respond/route';
import { GET as SIGNUPS } from '@/app/api/bot/raids/[id]/signups/route';
import { addableMembers } from '@/lib/raid-detail';
import { runTick } from '@/lib/tick';

// Officers taking someone off a raid (SYNC-SPEC §7, #734), on a real PostgreSQL.
// OFFICER_REMOVE_INTEGRATION=1 npx vitest run lib/signup-officer-remove.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const SECRET = 'remove-test-secret';
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const ONE_EACH = { tank: 1, healer: 1, dps: 1 };
/** Every job that would tell the member something; a removal queues none of them for the removed member. */
const MEMBER_MESSAGES = ['raid.standby.moved', 'raid.signup.changed', 'raid.core.released', 'raid.core.remind'];

describe.skipIf(process.env.OFFICER_REMOVE_INTEGRATION !== '1')('officer removal on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=officer_remove_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/officer_remove_test`, max: 20 });
    for (let attempt = 0; ; attempt++) {
      try { await pool.query('SELECT 1'); break; } catch (error) {
        if (attempt === 60) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  // Members: raiders 1–5 (healer mains), 9 an officer. Raid "raid" is posted, three days ahead, one slot per role,
  // from a series whose core list has raider 1; raid "other" is the series' next week, with raider 1 on it too.
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidSeries", "RaidTemplate", "LootItem", "OutboxJob", "BotRequest" CASCADE');
    state.session = { discordId: id(9), role: 'officer' };
    for (const [n, rank] of [[1, 'RAIDER'], [2, 'RAIDER'], [3, 'RAIDER'], [4, 'RAIDER'], [5, 'RAIDER'], [9, 'OFFICER']] as const) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample${n}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true } } } });
    }
    await db.raidTemplate.create({ data: { id: 'tier', name: 'Sample tier', short: 'ST', size: 3, requirements: { tank: 1, healer: 1, melee: 1, ranged: 0 } } });
    await db.raidSeries.create({ data: { id: 'series', templateId: 'tier', weekday: 4, startTime: '20:00', durationMin: 180, createdById: 'u9', active: false, core: { create: { characterId: 'c1', userId: 'u1' } } } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    const raid = (raidId: string, start: Date) => db.raid.create({ data: { id: raidId, name: 'Sample raid', startsAt: start, locksAt: new Date(start.getTime() - 2 * HOUR), requirements: ONE_EACH, discordThreadId: `thread-${raidId}`, seriesId: 'series', templateId: 'tier' } });
    await raid('raid', startsAt);
    await raid('other', new Date(startsAt.getTime() + 7 * 24 * HOUR));
    await db.lootItem.createMany({ data: [1, 2].map((n) => ({ id: n, name: `Sample item ${n}`, quality: 4, icon: 'inv_misc_questionmark', tooltipHtml: '', source: 'FOREVER' as const, fetchedAt: new Date() })) });
  });

  const remove = (n: number | string, raidId = 'raid') => REMOVE(new Request('http://localhost', { method: 'DELETE' }), { params: Promise.resolve({ id: raidId, userId: typeof n === 'number' ? `u${n}` : n }) });
  const answer = async (n: number, body: Record<string, unknown>) => {
    state.session = { discordId: id(n), role: 'member' };
    const res = await WEB(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid' }) });
    state.session = { discordId: id(9), role: 'officer' };
    return res;
  };
  const respond = (n: number, body: Record<string, unknown>) => RESPOND(new Request('http://localhost', {
    method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'Idempotency-Key': `respond-${n}-${Math.random()}` }, body: JSON.stringify({ discordId: id(n), ...body }),
  }), { params: Promise.resolve({ id: 'raid' }) });
  const botSignups = async () => (await (await SIGNUPS(new Request(`http://localhost/api/bot/raids/raid/signups?byDiscordId=${id(9)}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'raid' }) })).json()).signups as { discordId: string }[];
  const row = (n: number, raidId = 'raid') => db.signup.findUnique({ where: { raidId_userId: { raidId, userId: `u${n}` } } });
  const core = (n: number, raidId = 'raid') => db.raidCore.findUnique({ where: { raidId_userId: { raidId, userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>, raidId = 'raid') => db.signup.create({ data: { raidId, userId: `u${n}`, source: 'WEB', characterId: `c${n}`, ...data } });
  const reserve = (n: number, raidId = 'raid') => db.reserve.createMany({ data: [{ raidId, userId: `u${n}`, characterId: `c${n}`, itemId: 1, kind: 'HR' as const }, { raidId, userId: `u${n}`, characterId: `c${n}`, itemId: 2, kind: 'SR' as const }] });
  const jobs = (type: string) => db.outboxJob.findMany({ where: { type }, orderBy: { createdAt: 'asc' } }).then((list) => list.map((j) => j.payload));
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  /** Raider 1 is on the other raid too, with a sign-up, reserves and a core entry, which a removal from "raid" leaves alone. */
  const elsewhere = async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) }, 'other');
    await reserve(1, 'other');
    await db.raidCore.create({ data: { raidId: 'other', characterId: 'c1', userId: 'u1' } });
  };
  const expectUntouchedElsewhere = async () => {
    expect(await row(1, 'other')).toMatchObject({ response: 'ACCEPT', standing: 'ROSTER' });
    expect(await db.reserve.count({ where: { raidId: 'other', userId: 'u1' } })).toBe(2);
    expect(await core(1, 'other')).toMatchObject({ releasedAt: null });
    expect(await db.raidSeriesCore.count({ where: { seriesId: 'series', userId: 'u1' } })).toBe(1);
  };
  const expectGone = async (n: number) => {
    expect(await row(n)).toBeNull();
    expect(await core(n)).toBeNull();
    expect(await db.reserve.count({ where: { raidId: 'raid', userId: `u${n}` } })).toBe(0);
    expect((await botSignups()).map((s) => s.discordId)).not.toContain(id(n));
  };
  const expectNobodyTold = async () => {
    for (const type of MEMBER_MESSAGES) expect(await jobs(type)).toEqual([]);
  };

  it('removes an accepted slot holder: the slot goes to the next Accept on stand-by, the post refreshes, nobody is told about the removal', async () => {
    await elsewhere();
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await reserve(1);
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    const res = await remove(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ raidId: 'raid', userId: 'u1', removed: true });
    await expectGone(1);
    await expectUntouchedElsewhere();
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(2), characterName: 'Sample2', role: 'healer', byOfficer: false }]);
    expect(await jobs('raid.update')).toEqual([{ raidId: 'raid' }]);
    await expectNobodyTold();
  });

  it('removes a Tentative on the roster, from stand-by and from Absent', async () => {
    await seed(1, { standing: 'ROSTER', response: 'TENTATIVE', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    await seed(3, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(80) });
    await seed(4, { standing: 'ROSTER', response: 'ABSENT', reason: 'Away' });
    await reserve(2);
    for (const n of [1, 2, 3, 4]) expect(await (await remove(n)).json()).toMatchObject({ removed: true });
    for (const n of [1, 2, 3, 4]) await expectGone(n);
    // Removing 1 gave the slot to 2, who was then removed too; 3 is a Tentative, never moved in.
    expect((await jobs('raid.slot.given')).map((j) => (j as { discordId: string }).discordId)).toEqual([id(2)]);
    expect(await jobs('raid.update')).toHaveLength(4);
    expect(await db.signup.count({ where: { raidId: 'raid' } })).toBe(0);
    await expectNobodyTold();
  });

  it("removes a core member who hasn't answered, with or without a row: the core slot ends for this raid only and the officers hear why", async () => {
    await elsewhere();
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    expect(await (await remove(1)).json()).toMatchObject({ removed: true });
    await expectGone(1);
    await expectUntouchedElsewhere();
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await jobs('raid.officers.post')).toEqual([expect.objectContaining({ kind: 'core_slot', character: 'Sample1', role: 'healer', reason: 'removed', outcome: 'filled', filledBy: { character: 'Sample2', name: 'Sample 2', byOfficer: false } })]);
    await expectNobodyTold();

    // With the tick's unanswered row.
    await pool.query('TRUNCATE "Signup", "OutboxJob" CASCADE');
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c3', userId: 'u3' } });
    await seed(3, { standing: 'ROSTER', response: null });
    expect(await (await remove(3)).json()).toMatchObject({ removed: true });
    await expectGone(3);
    expect(await jobs('raid.officers.post')).toEqual([expect.objectContaining({ kind: 'core_slot', character: 'Sample3', reason: 'removed', outcome: 'open' })]);
  });

  it('removes an accepted core member, ending an occupying hold with a core_slot post', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    expect(await (await remove(1)).json()).toMatchObject({ removed: true });
    await expectGone(1);
    expect(await jobs('raid.officers.post')).toEqual([expect.objectContaining({ kind: 'core_slot', reason: 'removed', outcome: 'open' })]);
  });

  it('removes a released core entry with no post, since it held no slot', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1', releasedAt: at(5), releaseReason: 'DECLINED' } });
    await seed(1, { standing: 'ROSTER', response: 'ABSENT' });
    expect(await (await remove(1)).json()).toMatchObject({ removed: true });
    await expectGone(1);
    expect(await jobs('raid.officers.post')).toEqual([]);
  });

  it('lets the removed member answer again on the site and in Discord; the tick gives no unanswered row back, and Add someone lists them', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(2, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await remove(1);
    await remove(2);
    expect((await runTick(new Date())).rosterAdded).toBe(0);
    expect(await row(1)).toBeNull();
    expect(await row(2)).toBeNull();
    const members = await db.user.findMany({ select: { id: true, discordName: true, rank: true } });
    expect(addableMembers(members, []).map((m) => m.id)).toEqual(expect.arrayContaining(['u1', 'u2']));
    expect((await answer(1, { response: 'accept' })).status).toBe(200);
    // No longer core here: an ordinary Accept, which takes the free slot.
    expect(await row(1)).toMatchObject({ response: 'ACCEPT', standing: 'ROSTER' });
    expect(await core(1)).toBeNull();
    expect((await respond(2, { response: 'TENTATIVE' })).status).toBe(200);
    expect(await row(2)).toMatchObject({ response: 'TENTATIVE', standing: 'BENCH' });
  });

  it('removes after the start until the raid is marked done, filling nothing', async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    await db.raid.update({ where: { id: 'raid' }, data: { startsAt: at(30), locksAt: at(150), status: 'LOCKED' } });
    expect(await (await remove(1)).json()).toMatchObject({ removed: true });
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.slot.given')).toEqual([]);
    await db.raid.update({ where: { id: 'raid' }, data: { status: 'DONE' } });
    const res = await remove(2);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This raid is over.' });
    expect(await row(2)).not.toBeNull();
  });

  it('refuses a cancelled raid, a signed-out viewer, a member and an unknown raid or member, changing nothing; nothing to remove is no error', async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await reserve(1);
    const before = { signups: await db.signup.findMany(), reserves: await db.reserve.findMany() };
    state.session = null;
    expect((await remove(1)).status).toBe(401);
    state.session = { discordId: id(2), role: 'member' };
    expect((await remove(1)).status).toBe(403);
    state.session = { discordId: id(9), role: 'officer' };
    expect((await remove(1, 'nope')).status).toBe(404);
    expect((await remove('nobody')).status).toBe(404);
    await db.raid.update({ where: { id: 'raid' }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
    expect((await remove(1)).status).toBe(409);
    expect({ signups: await db.signup.findMany(), reserves: await db.reserve.findMany() }).toEqual(before);
    expect(await db.outboxJob.count()).toBe(0);
    await db.raid.update({ where: { id: 'raid' }, data: { cancelledAt: null, status: 'SCHEDULED' } });
    const none = await remove(3);
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ raidId: 'raid', userId: 'u3', removed: false });
    expect(await db.outboxJob.count()).toBe(0);
  });

  it("ends a removal racing the member's own answer either removed or answered, never half", async () => {
    for (let round = 0; round < 10; round++) {
      await pool.query('TRUNCATE "Signup", "RaidCore", "Reserve", "OutboxJob" CASCADE');
      await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
      await seed(1, { standing: 'ROSTER', response: null });
      const [removal, own] = await Promise.all([remove(1), answer(1, { response: 'accept' })]);
      expect(removal.status).toBe(200);
      expect(own.status).toBe(200);
      const left = await row(1);
      // Removal first: the answer is an ordinary Accept with no core entry. Answer first: the removal takes everything.
      if (left) expect(left).toMatchObject({ response: 'ACCEPT', standing: 'ROSTER' });
      expect(await core(1)).toBeNull();
      expect(await db.signup.count({ where: { raidId: 'raid', response: null } })).toBe(0);
    }
  }, 30_000);
});
