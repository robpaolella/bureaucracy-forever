import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { PATCH as MOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { PUT as WEB } from '@/app/api/raids/[id]/signup/route';
import { runTick } from '@/lib/tick';

// Officers' moves on and off the roster (SYNC-SPEC §7, #616), on a real PostgreSQL.
// OFFICER_MOVE_INTEGRATION=1 npx vitest run lib/signup-officer-move.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const ONE_EACH = { tank: 1, healer: 1, dps: 1 };

describe.skipIf(process.env.OFFICER_MOVE_INTEGRATION !== '1')('officer moves on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    const started = await startTestDatabase('officer_move_test');
    container = started.container;
    const binding = started.binding;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/officer_move_test`, max: 20 });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  afterEach(() => vi.unstubAllEnvs());

  // Members: raiders 1–5 (healer mains), 6 a social, 7 a raider with no character, 8 a raider with a tank main, 9 an officer.
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob" CASCADE');
    const users: [number, 'RAIDER' | 'SOCIAL' | 'OFFICER', 'HEALER' | 'TANK' | null][] = [[1, 'RAIDER', 'HEALER'], [2, 'RAIDER', 'HEALER'], [3, 'RAIDER', 'HEALER'], [4, 'RAIDER', 'HEALER'], [5, 'RAIDER', 'HEALER'], [6, 'SOCIAL', 'HEALER'], [7, 'RAIDER', null], [8, 'RAIDER', 'TANK'], [9, 'OFFICER', 'HEALER']];
    for (const [n, rank, role] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        ...(role ? { characters: { create: { id: `c${n}`, name: `Sample${n}`, class: role === 'TANK' ? 'WARRIOR' : 'PRIEST', spec: role === 'TANK' ? 'Protection' : 'Holy', raidRole: role, isMain: true } } } : {}) } });
    }
    const startsAt = new Date(Date.now() + 72 * HOUR);
    await db.raid.create({ data: { id: 'raid', name: 'Sample raid', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: ONE_EACH, discordThreadId: 'thread' } });
    state.session = { discordId: id(9), role: 'officer' };
  });

  const move = (n: number, body: Record<string, unknown>) => MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid', userId: `u${n}` }) });
  const answer = async (n: number, body: Record<string, unknown>) => {
    state.session = { discordId: id(n), role: 'member' };
    const res = await WEB(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid' }) });
    state.session = { discordId: id(9), role: 'officer' };
    return res;
  };
  const row = (n: number) => db.signup.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, source: 'WEB', ...data } });
  const jobs = (type: string) => db.outboxJob.findMany({ where: { type }, orderBy: { createdAt: 'asc' } }).then((list) => list.map((j) => j.payload));
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  /** Raider 1 holds the one Healer slot; 2 (Tentative), 3 and 4 (Accepts, 4 first) and the social 6 wait. */
  const fullHealers = async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(95) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(50) });
    await seed(4, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    await seed(6, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(99) });
  };

  it('moves someone on stand-by onto the roster past the number, with "You\'re in" from an officer', async () => {
    await fullHealers();
    const res = await move(3, { standing: 'ROSTER' });
    expect(res.status).toBe(200);
    expect(await row(3)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT', movedOffAt: null });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER' });
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample3', role: 'healer', byOfficer: true }]);
    expect(await db.outboxJob.count({ where: { type: 'raid.update' } })).toBe(1);
  });

  it.each(['officer', 'raid-lead'])('%s moves someone off to stand-by and leaves the slot open when no replacement is named', async (role) => {
    await fullHealers();
    if (role === 'raid-lead') {
      vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'local-raid-lead');
      await db.user.update({ where: { id: 'u9' }, data: { role: 'MEMBER', rank: 'RAID_LEAD' } });
      state.session!.role = 'member';
    }
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', movedOffAt: expect.any(Date) });
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.standby.moved')).toEqual([{ raidId: 'raid', discordId: id(1), characterName: 'Sample1', role: 'healer' }]);
    expect(await jobs('raid.slot.given')).toEqual([]);
  });

  it('gives the slot to the chosen replacement, an Accept behind the next in line', async () => {
    await fullHealers();
    expect((await move(1, { standing: 'BENCH', replacementUserId: 'u3' })).status).toBe(200);
    expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample3', role: 'healer', byOfficer: true }]);
  });

  it('lets the officer choose a Tentative or a social as the replacement', async () => {
    await fullHealers();
    expect((await move(1, { standing: 'BENCH', replacementUserId: 'u2' })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'ROSTER', response: 'TENTATIVE' });
    expect((await move(2, { standing: 'BENCH', replacementUserId: 'u6' })).status).toBe(200);
    expect(await row(6)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await row(2)).toMatchObject({ standing: 'BENCH', movedOffAt: expect.any(Date) });
    expect((await jobs('raid.slot.given')).map((j) => (j as { discordId: string }).discordId)).toEqual([id(2), id(6)]);
  });

  it('leaves the slot free when nobody waits', async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', movedOffAt: expect.any(Date) });
    expect(await db.signup.count({ where: { standing: 'ROSTER', response: { in: ['ACCEPT', 'TENTATIVE'] } } })).toBe(0);
    expect(await jobs('raid.standby.moved')).toEqual([{ raidId: 'raid', discordId: id(1), characterName: 'Sample1', role: 'healer' }]);
    expect(await jobs('raid.slot.given')).toEqual([]);
  });

  it('leaves the slot free when only Tentatives and socials wait', async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(95) });
    await seed(6, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect(await row(6)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.slot.given')).toEqual([]);
    expect(await jobs('raid.standby.moved')).toHaveLength(1);
  });

  it('never fills the moved-off member back in, even when a later Decline frees the slot', async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(50) });
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect((await answer(3, { response: 'absent', confirm: true })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', movedOffAt: expect.any(Date) });
    expect((await answer(1, { response: 'accept' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH' });
    // Only an officer moves them back in, which clears the flag.
    expect((await move(1, { standing: 'ROSTER' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', movedOffAt: null });
  });

  it('refuses a replacement who is not on stand-by for that role, and changes nothing', async () => {
    await fullHealers();
    await seed(8, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(70) });
    await seed(5, { standing: 'ROSTER', response: 'ABSENT' });
    const before = await db.signup.findMany({ orderBy: { id: 'asc' } });
    for (const replacementUserId of ['u8', 'u5', 'u1', 'nobody']) {
      const res = await move(1, { standing: 'BENCH', replacementUserId });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Pick someone waiting on stand-by for the same role.' });
    }
    expect(await db.signup.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('refuses a replacement with a move onto the roster, and a move to stand-by for someone who has not answered', async () => {
    await fullHealers();
    await seed(5, { standing: 'ROSTER', response: null });
    expect((await move(3, { standing: 'ROSTER', replacementUserId: 'u4' })).status).toBe(400);
    const res = await move(5, { standing: 'BENCH' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Only someone who accepted or is tentative can go on stand-by.' });
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('moves a sign-up with no character onto the roster, naming no role', async () => {
    await seed(7, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(10) });
    expect((await move(7, { standing: 'ROSTER' })).status).toBe(200);
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(7), characterName: null, role: null, byOfficer: true }]);
  });

  it('changes nothing and sends nothing when the member is already where the officer moves them', async () => {
    await fullHealers();
    expect((await move(1, { standing: 'ROSTER' })).status).toBe(200);
    expect((await move(3, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(3)).toMatchObject({ movedOffAt: null });
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('after the start, fills nothing but the replacement the officer chose; a finished raid refuses', async () => {
    await fullHealers();
    await db.raid.update({ where: { id: 'raid' }, data: { startsAt: at(30), locksAt: at(150), status: 'LOCKED' } });
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect((await move(4, { standing: 'ROSTER' })).status).toBe(200);
    expect((await move(4, { standing: 'BENCH', replacementUserId: 'u3' })).status).toBe(200);
    expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
    await db.raid.update({ where: { id: 'raid' }, data: { status: 'DONE' } });
    const res = await move(3, { standing: 'BENCH' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This raid is over.' });
  });

  it("does not pick a next in line while the role is over its number: a move off brings it back down", async () => {
    await fullHealers();
    await seed(5, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.slot.given')).toEqual([]);
  });

  it.each(['officer', 'raid-lead'])('%s leaves the queue untouched when an over-full role falls from 15/14 to 14/14', async (role) => {
    await fullHealers();
    if (role === 'raid-lead') {
      vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'local-raid-lead');
      await db.user.update({ where: { id: 'u9' }, data: { role: 'MEMBER', rank: 'RAID_LEAD' } });
      state.session!.role = 'member';
    }
    await db.raid.update({ where: { id: 'raid' }, data: { requirements: { ...ONE_EACH, healer: 14 } } });
    for (let n = 10; n < 24; n++) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, rank: 'RAIDER', role: 'MEMBER', inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample ${n}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true } } } });
      await seed(n, { standing: 'ROSTER', response: 'ACCEPT', characterId: `c${n}`, queuedAt: at(100) });
    }
    expect((await move(1, { standing: 'BENCH' })).status).toBe(200);
    expect(await db.signup.count({ where: { raidId: 'raid', standing: 'ROSTER' } })).toBe(14);
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect(await jobs('raid.slot.given')).toEqual([]);
  });

  it("ends a swap racing the member's own Decline with each slot held once", async () => {
    for (let round = 0; round < 10; round++) {
      await pool.query('TRUNCATE "Signup", "OutboxJob" CASCADE');
      await fullHealers();
      const [swap, decline] = await Promise.all([move(1, { standing: 'BENCH', replacementUserId: 'u3' }), answer(1, { response: 'absent', confirm: true })]);
      expect(decline.status).toBe(200);
      expect([200, 409]).toContain(swap.status);
      const holders = await db.signup.findMany({ where: { standing: 'ROSTER', response: { in: ['ACCEPT', 'TENTATIVE'] } }, select: { userId: true } });
      // Swap first: 3 gets the slot and 1's later Decline frees none. Decline first: the fill gives it to 4, and the swap finds no slot to take.
      expect(holders.map((h) => h.userId)).toEqual([swap.status === 200 ? 'u3' : 'u4']);
      expect(await jobs('raid.slot.given')).toHaveLength(1);
    }
  }, 30_000);

  it('ends a swap racing roster lock-in with each slot held once (#622)', async () => {
    const raid = await db.raid.findUniqueOrThrow({ where: { id: 'raid' } });
    const lockIn = new Date(raid.startsAt.getTime() - raid.lockInHours * HOUR);
    await db.raid.update({ where: { id: 'raid' }, data: { requirements: { tank: 1, healer: 2, dps: 1 } } });
    for (let round = 0; round < 10; round++) {
      await pool.query('TRUNCATE "Signup", "RaidCore", "OutboxJob" CASCADE');
      await db.raid.update({ where: { id: 'raid' }, data: { lockedInAt: null } });
      // 1 is core and hasn't answered, so lock-in releases the held slot; 5 holds the other one.
      await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
      await seed(1, { standing: 'ROSTER' });
      await seed(5, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await seed(4, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
      await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(50) });
      const [swap, tick] = await Promise.all([move(5, { standing: 'BENCH', replacementUserId: 'u3' }), runTick(lockIn)]);
      expect(swap.status).toBe(200);
      expect(tick.lockedIn).toBe(1);
      // Either order: the officer gives 5's slot to 3, and the released core slot goes to 4, next in line.
      const holders = await db.signup.findMany({ where: { standing: 'ROSTER', response: { in: ['ACCEPT', 'TENTATIVE'] } }, orderBy: { userId: 'asc' }, select: { userId: true } });
      expect(holders.map((h) => h.userId)).toEqual(['u3', 'u4']);
      expect(await row(5)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT', movedOffAt: expect.any(Date) });
      expect(await jobs('raid.core.released')).toHaveLength(1);
      expect((await jobs('raid.slot.given')).map((p) => (p as { discordId: string }).discordId).sort()).toEqual([id(3), id(4)]);
    }
  }, 60_000);

  // #658, narrowed by #731: a core member's withdrawal keeps the officer's move (SYNC-SPEC §7), and the tick's roster clean-up must too.
  it('keeps a moved-off core member\'s row through withdrawal and the tick, so a later Accept stays on stand-by even with room', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', userId: 'u6', characterId: 'c6', releasedAt: new Date(), releaseReason: 'OFFICER' } });
    await seed(6, { standing: 'BENCH', response: 'ACCEPT', characterId: 'c6', queuedAt: at(99), movedOffAt: at(10) });
    expect((await answer(6, { response: null })).status).toBe(200);
    expect(await row(6)).toMatchObject({ standing: 'ROSTER', response: null, movedOffAt: expect.any(Date) });
    expect((await runTick(new Date())).rosterRemoved).toBe(0);
    expect(await row(6)).toMatchObject({ response: null, movedOffAt: expect.any(Date) });
    await db.user.update({ where: { id: 'u6' }, data: { rank: 'RAIDER' } });
    expect((await answer(6, { response: 'accept' })).status).toBe(200);
    expect(await row(6)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT', movedOffAt: expect.any(Date) });
  });

  it('deletes a moved-off row of a member who is not core when they withdraw, so it is never an unanswered row (#731)', async () => {
    await seed(6, { standing: 'BENCH', response: 'ACCEPT', characterId: 'c6', queuedAt: at(99), movedOffAt: at(10) });
    expect((await answer(6, { response: null })).status).toBe(200);
    expect(await row(6)).toBeNull();
  });

  it('still removes an unanswered, never-moved row of someone outside the roster', async () => {
    await seed(6, { standing: 'ROSTER', response: null });
    await seed(7, { standing: 'ROSTER', response: null, movedOffAt: at(10) });
    await db.user.update({ where: { id: 'u7' }, data: { rank: 'SOCIAL' } });
    expect((await runTick(new Date())).rosterRemoved).toBe(1);
    expect(await row(6)).toBeNull();
    expect(await row(7)).not.toBeNull();
  });
});
