import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, failOn: null as string | null }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: '100000000000000009', role: 'officer', name: 'Sample' }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
// Fails the transaction at a chosen job, to show every message lands with its change or not at all.
vi.mock('@/lib/outbox', async (orig) => {
  const real = await orig<typeof import('@/lib/outbox')>();
  return { ...real, enqueue: async (...args: Parameters<typeof real.enqueue>) => {
    if (args[0] === state.failOn) throw new Error('enqueue failed');
    return real.enqueue(...args);
  } };
});
import { POST as nudge } from '@/app/api/raids/[id]/remind/route';
import { runTick } from './tick';

// Roster lock-in and the core reminders (#626; SYNC-SPEC §6 steps 3a and 3b), on a real PostgreSQL.
// CORE_LOCKIN_INTEGRATION=1 npx vitest run lib/core-lockin.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const HOUR = 3_600_000;

describe.skipIf(process.env.CORE_LOCKIN_INTEGRATION !== '1')('lock-in and core reminders on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=core_lockin_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/core_lockin_test` });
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

  // One Tank and one Healer slot, lock-in 24 hours before the start. Raiders 1 (Healer c1), 2
  // (Healer c2), 3 (Tank c3), 4 (Healer c4, alt Tank alt4); 9 an officer.
  const start = new Date('2099-11-04T03:00:00.000Z');
  const before = (hours: number) => new Date(start.getTime() - hours * HOUR);
  const lockIn = before(24);
  let raidId: string;
  const raid = async (data: Partial<Prisma.RaidUncheckedCreateInput> = {}) => (await db.raid.create({ data: {
    name: 'Sample Keep', startsAt: start, locksAt: before(2), requirements: { tank: 1, healer: 1, dps: 0 }, templateId: 'tmpl',
    postedAt: before(14 * 24), discordThreadId: `th-${Math.random()}`, ...data,
  } })).id;
  beforeEach(async () => {
    state.failOn = null;
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob", "BotRequest" CASCADE');
    await db.raidTemplate.create({ data: { id: 'tmpl', name: 'Sample Keep', short: 'SK', size: 2, requirements: { tank: 1, healer: 1, dps: 0 } } });
    const users: [number, 'HEALER' | 'TANK', 'RAIDER' | 'OFFICER'][] = [[1, 'HEALER', 'RAIDER'], [2, 'HEALER', 'RAIDER'], [3, 'TANK', 'RAIDER'], [4, 'HEALER', 'RAIDER'], [9, 'HEALER', 'OFFICER']];
    for (const [n, raidRole, rank] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample N${'abcdefghij'[n]}`, class: raidRole === 'TANK' ? 'WARRIOR' : 'PRIEST', spec: raidRole === 'TANK' ? 'Protection' : 'Holy', raidRole, isMain: true, rank } } } });
    }
    await db.character.create({ data: { id: 'alt4', userId: 'u4', name: 'Sample Alt', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
    raidId = await raid();
  });

  const answer = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>, raid = raidId) =>
    db.signup.upsert({ where: { raidId_userId: { raidId: raid, userId: `u${n}` } }, create: { raidId: raid, userId: `u${n}`, source: 'WEB', ...data } as Prisma.SignupUncheckedCreateInput, update: data });
  const makeCore = (characters: string[], raid = raidId) => db.raidCore.createMany({ data: characters.map((c) => ({ raidId: raid, characterId: c, userId: `u${c.replace(/\D/g, '')}` })) });
  const row = (n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId, userId: `u${n}` } } });
  const core = (raid = raidId) => db.raidCore.findMany({ where: { raidId: raid }, orderBy: { characterId: 'asc' }, select: { characterId: true, releasedAt: true, releaseReason: true } });
  const jobs = (type: string) => db.outboxJob.findMany({ where: { type }, orderBy: { createdAt: 'asc' } }).then((list) => list.map((j) => j.payload));
  const raidRow = (raid = raidId) => db.raid.findUniqueOrThrow({ where: { id: raid } });

  // 1 core unanswered; 3 core Tentative on the roster; 4 core declined (a pending hold); 2 accepted, waiting on stand-by behind 1's held slot.
  async function lineUp() {
    await makeCore(['c1', 'c3', 'c4']);
    await answer(3, { response: 'TENTATIVE', standing: 'ROSTER', characterId: 'c3' });
    await answer(4, { response: 'ABSENT', standing: 'ROSTER', characterId: 'c4' });
    await answer(2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: before(48) });
  }

  describe('lock-in', () => {
    it('releases unanswered holds once with "core slot released", ends pending ones quietly, keeps a Tentative and fills the slots', async () => {
      await lineUp();
      expect((await runTick(before(24.01))).lockedIn).toBe(0);
      expect((await runTick(lockIn)).lockedIn).toBe(1);
      expect((await raidRow()).lockedInAt).toEqual(lockIn);
      expect(await core()).toEqual([
        { characterId: 'c1', releasedAt: lockIn, releaseReason: 'NO_ANSWER' },
        { characterId: 'c3', releasedAt: null, releaseReason: null },
        { characterId: 'c4', releasedAt: lockIn, releaseReason: 'DECLINED' },
      ]);
      expect(await jobs('raid.core.released')).toEqual([{ raidId, discordId: id(1), characterName: 'Sample Nb', role: 'healer' }]);
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await row(3)).toMatchObject({ response: 'TENTATIVE', standing: 'ROSTER' });
      expect(await jobs('raid.slot.given')).toEqual([{ raidId, discordId: id(2), characterName: 'Sample Nc', role: 'healer', byOfficer: false }]);
      expect(await jobs('raid.update')).toEqual([{ raidId }]);
      // A second tick does nothing.
      expect((await runTick(new Date(lockIn.getTime() + 60_000))).lockedIn).toBe(0);
      expect(await jobs('raid.core.released')).toHaveLength(1);
      expect(await jobs('raid.slot.given')).toHaveLength(1);
      expect(await jobs('raid.update')).toHaveLength(1);
      expect((await raidRow()).lockedInAt).toEqual(lockIn);
    });

    it('ends a hold whose member brought another character quietly', async () => {
      await makeCore(['c4']);
      await answer(4, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'alt4' });
      await runTick(lockIn);
      expect(await core()).toEqual([{ characterId: 'c4', releasedAt: lockIn, releaseReason: 'NOT_BROUGHT' }]);
      expect(await jobs('raid.core.released')).toEqual([]);
    });

    it('leaves the raid post alone when lock-in ends no hold', async () => {
      await makeCore(['c3']);
      await answer(3, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'c3' });
      expect((await runTick(lockIn)).lockedIn).toBe(1);
      expect(await jobs('raid.update')).toEqual([]);
    });

    it('queues each message in the same transaction as the change, so a failure changes and sends nothing', async () => {
      await lineUp();
      state.failOn = 'raid.slot.given';
      await expect(runTick(lockIn)).rejects.toThrow('enqueue failed');
      expect((await raidRow()).lockedInAt).toBeNull();
      expect((await core()).every((c) => c.releasedAt === null)).toBe(true);
      expect(await jobs('raid.core.released')).toEqual([]);
      expect(await jobs('raid.update')).toEqual([]);
      expect(await row(2)).toMatchObject({ standing: 'BENCH' });
      state.failOn = null;
      expect((await runTick(lockIn)).lockedIn).toBe(1);
    });

    it('gives nothing back to a raid moved later after lock-in', async () => {
      await lineUp();
      await runTick(lockIn);
      await db.raid.update({ where: { id: raidId }, data: { startsAt: new Date(start.getTime() + 7 * 24 * HOUR), locksAt: new Date(start.getTime() + 7 * 24 * HOUR - 2 * HOUR) } });
      expect((await runTick(new Date(lockIn.getTime() + HOUR))).lockedIn).toBe(0);
      expect(await core()).toContainEqual({ characterId: 'c1', releasedAt: lockIn, releaseReason: 'NO_ANSWER' });
      expect(await jobs('raid.core.remind')).toEqual([]);
    });

    it('locks in a raid created past its lock-in at the next tick, locked or not', async () => {
      const late = await raid({ startsAt: new Date(lockIn.getTime() + 3 * HOUR), locksAt: new Date(lockIn.getTime() + HOUR), status: 'LOCKED', lockedAt: lockIn });
      await makeCore(['c1'], late);
      expect((await runTick(lockIn)).lockedIn).toBe(2);
      expect((await raidRow(late)).lockedInAt).toEqual(lockIn);
      expect(await core(late)).toEqual([{ characterId: 'c1', releasedAt: lockIn, releaseReason: 'NO_ANSWER' }]);
    });

    it('locks in at the next tick a raid whose lock-in an edit put in the past: more hours, or an earlier start (#622)', async () => {
      await lineUp();
      // Thirty hours before the start, an officer sets 48 lock-in hours: lock-in was 18 hours ago.
      await db.raid.update({ where: { id: raidId }, data: { lockInHours: 48 } });
      expect((await runTick(before(30))).lockedIn).toBe(1);
      expect((await raidRow()).lockedInAt).toEqual(before(30));
      expect(await core()).toContainEqual({ characterId: 'c1', releasedAt: before(30), releaseReason: 'NO_ANSWER' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      // Another raid moved to start in ten hours: its 24-hour lock-in has passed.
      const moved = await raid({ startsAt: new Date(start.getTime() + 7 * 24 * HOUR), locksAt: new Date(start.getTime() + 7 * 24 * HOUR - 2 * HOUR) });
      await makeCore(['c1'], moved);
      await db.raid.update({ where: { id: moved }, data: { startsAt: new Date(before(30).getTime() + 10 * HOUR), locksAt: new Date(before(30).getTime() + 8 * HOUR) } });
      expect((await runTick(new Date(before(30).getTime() + 60_000))).lockedIn).toBe(1);
      expect(await core(moved)).toEqual([{ characterId: 'c1', releasedAt: new Date(before(30).getTime() + 60_000), releaseReason: 'NO_ANSWER' }]);
      // Neither gets a core reminder late.
      expect(await jobs('raid.core.remind')).toEqual([]);
    });

    it('never locks in a cancelled or finished raid', async () => {
      await db.raid.update({ where: { id: raidId }, data: { status: 'CANCELLED', cancelledAt: before(48) } });
      const done = await raid({ status: 'DONE' });
      await makeCore(['c1']);
      await makeCore(['c1'], done);
      expect((await runTick(lockIn)).lockedIn).toBe(0);
      expect((await raidRow()).lockedInAt).toBeNull();
      expect((await raidRow(done)).lockedInAt).toBeNull();
      expect(await jobs('raid.core.released')).toEqual([]);
    });
  });

  describe('core reminders', () => {
    it('go 48 and 24 hours before lock-in, only to unanswered core members, naming the character', async () => {
      await lineUp();
      expect((await runTick(before(72.01))).coreReminded).toBe(0);
      expect((await runTick(before(72))).coreReminded).toBe(1);
      expect((await runTick(before(60))).coreReminded).toBe(0);
      expect((await runTick(before(48))).coreReminded).toBe(1);
      expect((await runTick(before(30))).coreReminded).toBe(0);
      const lockInAt = lockIn.toISOString();
      expect(await jobs('raid.core.remind')).toEqual([
        { raidId, members: [{ discordId: id(1), characterName: 'Sample Nb' }], hours: 48, lockInAt },
        { raidId, members: [{ discordId: id(1), characterName: 'Sample Nb' }], hours: 24, lockInAt },
      ]);
      expect(await jobs('raid.remind')).toEqual([]);
    });

    it('sends only the later one when both are due, and never the earlier one late', async () => {
      await makeCore(['c1']);
      expect((await runTick(before(30))).coreReminded).toBe(1);
      expect((await runTick(before(29))).coreReminded).toBe(0);
      expect((await jobs('raid.core.remind')).map((j) => (j as { hours: number }).hours)).toEqual([24]);
      expect(await raidRow()).toMatchObject({ coreRemind48At: before(30), coreRemind24At: before(30) });
    });

    it('sends none on a raid with no core members, and none at or after lock-in', async () => {
      expect((await runTick(before(30))).coreReminded).toBe(0);
      expect(await raidRow()).toMatchObject({ coreRemind24At: before(30) });
      const other = await raid({ startsAt: new Date(start.getTime() + HOUR), locksAt: before(1) });
      await makeCore(['c1'], other);
      expect((await runTick(new Date(lockIn.getTime() + HOUR))).coreReminded).toBe(0);
      expect(await jobs('raid.core.remind')).toEqual([]);
      expect(await jobs('raid.remind')).toEqual([]);
    });

    it('move with a changed lock-in', async () => {
      await makeCore(['c1']);
      await db.raid.update({ where: { id: raidId }, data: { lockInHours: 48 } });
      expect((await runTick(before(96.01))).coreReminded).toBe(0);
      expect((await runTick(before(96))).coreReminded).toBe(1);
      expect((await runTick(before(72))).coreReminded).toBe(1);
      const members = [{ discordId: id(1), characterName: 'Sample Nb' }];
      expect(await jobs('raid.core.remind')).toEqual([{ raidId, members, hours: 48, lockInAt: before(48).toISOString() }, { raidId, members, hours: 24, lockInAt: before(48).toISOString() }]);
    });

    it('reach a member core on two raids with each raid\'s character, separately', async () => {
      const other = await raid({ startsAt: new Date(start.getTime() + HOUR), locksAt: before(1) });
      await makeCore(['c4']);
      await makeCore(['alt4'], other);
      expect((await runTick(before(30))).coreReminded).toBe(2);
      expect(await jobs('raid.core.remind')).toEqual(expect.arrayContaining([
        expect.objectContaining({ raidId, members: [{ discordId: id(4), characterName: 'Sample Ne' }] }),
        expect.objectContaining({ raidId: other, members: [{ discordId: id(4), characterName: 'Sample Alt' }] }),
      ]));
    });
  });

  describe('Nudge in Discord', () => {
    const post = async () => {
      const res = await nudge(new Request('http://localhost', { method: 'POST' }), { params: Promise.resolve({ id: raidId }) });
      return { status: res.status, body: await res.json() };
    };

    it('reaches only core members who haven\'t answered', async () => {
      await lineUp();
      await answer(9, { response: null, standing: 'ROSTER' });
      expect(await post()).toEqual({ status: 200, body: { nudged: 1 } });
      expect(await jobs('raid.core.remind')).toEqual([{ raidId, members: [{ discordId: id(1), characterName: 'Sample Nb' }], hours: null, lockInAt: lockIn.toISOString() }]);
      expect(await jobs('raid.remind')).toEqual([]);
    });

    it('is refused on a raid with no core members', async () => {
      await answer(1, { response: null, standing: 'ROSTER' });
      expect(await post()).toEqual({ status: 409, body: { error: 'This raid has no core members to nudge.' } });
      expect(await db.outboxJob.count()).toBe(0);
    });

    it('queues nothing when every core member has answered', async () => {
      await makeCore(['c3']);
      await answer(3, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'c3' });
      expect(await post()).toEqual({ status: 200, body: { nudged: 0 } });
      expect(await db.outboxJob.count()).toBe(0);
    });
  });
});
