import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: '100000000000000009', role: 'officer', name: 'Sample' }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
// after() never runs here, so a "You're in" job found after the reply was queued in the edit's own transaction.
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
import { PATCH as EDIT_RAID } from '@/app/api/raids/[id]/route';
import { PATCH as EDIT_SERIES } from '@/app/api/raid-series/[id]/route';
import { overBy } from './signup-slots';

// Role-number edits on a raid and through its series (SYNC-SPEC §7, #616), on a real PostgreSQL.
// ROLE_NUMBERS_INTEGRATION=1 npx vitest run lib/signup-role-numbers.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const ONE_EACH = { tank: 1, healer: 1, dps: 1 };
/** Size 3 still: a Tank more, a DPS fewer. */
const MORE_TANKS = { tank: 2, healer: 1, dps: 0 };
const NONE = { tank: 0, healer: 0, dps: 0 };
// Thursdays at 20:00 guild time, far ahead.
const week = (n: number) => new Date(Date.UTC(2099, 0, 1 + 7 * n, 4));

describe.skipIf(process.env.ROLE_NUMBERS_INTEGRATION !== '1')('role-number edits on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=role_numbers_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/role_numbers_test`, max: 20 });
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

  // Raiders 1–3 bring tanks, 4 a ranged DPS. Templates `one` (1/1/1) and `more` (2/1/0) are both size 3.
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidSeries", "RaidTemplate", "OutboxJob" CASCADE');
    for (const n of [1, 2, 3, 4]) {
      const tank = n !== 4;
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: 'MEMBER', rank: 'RAIDER', inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample${n}`, class: tank ? 'WARRIOR' : 'MAGE', spec: tank ? 'Protection' : 'Frost', raidRole: tank ? 'TANK' : 'RANGED', isMain: true } } } });
    }
    await db.raidTemplate.create({ data: { id: 'one', name: 'Sample One', short: 'S1', size: 3, requirements: ONE_EACH } });
    await db.raidTemplate.create({ data: { id: 'more', name: 'Sample More', short: 'S2', size: 3, requirements: MORE_TANKS } });
  });

  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  /** A raid at `startsAt` where 1 holds the Tank slot and 4 the DPS slot; 2 waits, and 3, moved off by an officer, waited longer. */
  const raidWithLine = async (raidId: string, startsAt: Date, extra: Partial<Prisma.RaidUncheckedCreateInput> = {}) => {
    await db.raid.create({ data: { id: raidId, name: raidId, templateId: 'one', startsAt, locksAt: new Date(startsAt.getTime() - 2 * 3_600_000), requirements: ONE_EACH, ...extra } });
    const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId, userId: `u${n}`, characterId: `c${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(4, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(3, { standing: 'BENCH', queuedAt: at(90), movedOffAt: at(60) });
    await seed(2, { standing: 'BENCH', queuedAt: at(50) });
  };
  const standings = async (raidId: string) => Object.fromEntries((await db.signup.findMany({ where: { raidId } })).map((s) => [s.userId, s.standing]));
  const given = (raidId: string) => db.outboxJob.findMany({ where: { type: 'raid.slot.given', payload: { path: ['raidId'], equals: raidId } } }).then((jobs) => jobs.map((j) => j.payload));
  const overOf = async (raidId: string) => {
    const raid = await db.raid.findUniqueOrThrow({ where: { id: raidId }, include: { signups: { include: { character: true } } } });
    const rows = raid.signups.map((s) => ({ standing: s.standing, response: s.response === 'ACCEPT' ? 'accept' as const : null, role: s.character ? (s.character.raidRole.toLowerCase() as 'tank' | 'ranged') : null }));
    return overBy(raid.requirements as typeof ONE_EACH, NONE, rows);
  };
  const editRaid = (requirements: typeof ONE_EACH) => EDIT_RAID(new Request('https://example.test', { method: 'PATCH', body: JSON.stringify({ date: '2099-01-08', time: '20:00', durationMin: 180, requirements, notes: '' }) }), { params: Promise.resolve({ id: 'r1' }) });
  const editSeries = (body: Record<string, unknown>) => EDIT_SERIES(new Request('https://example.test', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 's' }) });

  it('a raid edit lowering a number moves nobody and reports "over by 1"', async () => {
    await raidWithLine('r1', week(1));
    expect((await editRaid({ tank: 1, healer: 2, dps: 0 })).status).toBe(200);
    expect(await standings('r1')).toEqual({ u1: 'ROSTER', u2: 'BENCH', u3: 'BENCH', u4: 'ROSTER' });
    expect(await overOf('r1')).toEqual({ tank: 0, healer: 0, dps: 1 });
    expect(await given('r1')).toEqual([]);
  });

  it('a raid edit raising a number fills it from stand-by, skipping the member moved off, with "You\'re in" queued in the edit', async () => {
    await raidWithLine('r1', week(1));
    expect((await editRaid(MORE_TANKS)).status).toBe(200);
    expect(await standings('r1')).toEqual({ u1: 'ROSTER', u2: 'ROSTER', u3: 'BENCH', u4: 'ROSTER' });
    expect(await given('r1')).toEqual([{ raidId: 'r1', discordId: id(2), characterName: 'Sample2', role: 'tank', byOfficer: false }]);
    expect(await overOf('r1')).toEqual({ tank: 0, healer: 0, dps: 1 });
  });

  it('a raid edit compares with the numbers stored once it holds the slot lock, so a raise after a concurrent lowering fills', async () => {
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'one', startsAt: week(1), locksAt: new Date(week(1).getTime() - 2 * 3_600_000), requirements: MORE_TANKS } });
    await db.signup.create({ data: { raidId: 'r1', userId: 'u1', characterId: 'c1', source: 'WEB', response: 'ACCEPT', standing: 'ROSTER', queuedAt: at(100) } });
    // Another edit holds the slot lock: it lowers Tanks to 1, and raider 2's Accept then waits on stand-by.
    let locked!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const other = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext('r1'))`;
      await tx.raid.update({ where: { id: 'r1' }, data: { requirements: ONE_EACH } });
      await tx.signup.create({ data: { raidId: 'r1', userId: 'u2', characterId: 'c2', source: 'WEB', response: 'ACCEPT', standing: 'BENCH', queuedAt: at(10) } });
      locked();
      await hold;
    }, { timeout: 15_000 });
    await ready;
    // This edit read Tanks 2 before the lowering and saves 2 again: a raise once it holds the lock.
    const editing = editRaid(MORE_TANKS);
    let waiting = false;
    for (let attempt = 0; attempt < 150 && !waiting; attempt++) {
      waiting = (await pool.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0')).rows[0].n > 0;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);
    release();
    await other;
    expect((await editing).status).toBe(200);
    expect(await standings('r1')).toEqual({ u1: 'ROSTER', u2: 'ROSTER' });
    expect(await given('r1')).toEqual([{ raidId: 'r1', discordId: id(2), characterName: 'Sample2', role: 'tank', byOfficer: false }]);
  }, 30_000);

  const seriesWithRaids = async () => {
    await db.raidSeries.create({ data: { id: 's', templateId: 'one', weekday: 4, startTime: '20:00', durationMin: 180, createdById: 'officer', horizonWeeks: 1 } });
    await raidWithLine('owned', week(1), { seriesId: 's' });
    await raidWithLine('detached', week(2), { seriesId: 's', detached: true });
  };

  it('a series edit changing the template fills the raids it owns and leaves a detached raid alone', async () => {
    await seriesWithRaids();
    const res = await editSeries({ templateId: 'more' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ moved: 1 });
    expect(await standings('owned')).toEqual({ u1: 'ROSTER', u2: 'ROSTER', u3: 'BENCH', u4: 'ROSTER' });
    expect(await given('owned')).toEqual([{ raidId: 'owned', discordId: id(2), characterName: 'Sample2', role: 'tank', byOfficer: false }]);
    expect(await standings('detached')).toEqual({ u1: 'ROSTER', u2: 'BENCH', u3: 'BENCH', u4: 'ROSTER' });
    expect((await db.raid.findUniqueOrThrow({ where: { id: 'detached' } })).requirements).toEqual(ONE_EACH);
    expect(await given('detached')).toEqual([]);
  });

  it("a series edit on the same template carries its new numbers to the raids it owns, filling them", async () => {
    await seriesWithRaids();
    await db.raidTemplate.update({ where: { id: 'one' }, data: { requirements: MORE_TANKS } });
    expect(await (await editSeries({ notes: 'Bring flasks' })).json()).toMatchObject({ moved: 1 });
    expect(await standings('owned')).toEqual({ u1: 'ROSTER', u2: 'ROSTER', u3: 'BENCH', u4: 'ROSTER' });
    expect(await overOf('owned')).toEqual({ tank: 0, healer: 0, dps: 1 });
    expect(await standings('detached')).toEqual({ u1: 'ROSTER', u2: 'BENCH', u3: 'BENCH', u4: 'ROSTER' });
  });
});
