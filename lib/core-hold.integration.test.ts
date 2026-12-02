import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { fillRoles, withdrawSignup } from './character-switch';
import { loadRaidView } from './raid-view';

// Core characters on PostgreSQL (#617): the migration, deletes that never fail or leave core
// rows behind, and held slots reaching the slot rules. Core rows are written directly: nothing
// sets a core list yet (#627).
// CORE_HOLD_INTEGRATION=1 npx vitest run lib/core-hold.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const MIGRATION = '20261201130000_core_characters';
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

describe.skipIf(process.env.CORE_HOLD_INTEGRATION !== '1')('core characters on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const coreRows = () => db.raidCore.count();
  const seriesCoreRows = () => db.raidSeriesCore.count();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=core_hold_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/core_hold_test` });
    for (let attempt = 0; ; attempt++) {
      try { await pool.query('SELECT 1'); break; } catch (error) {
        if (attempt === 60) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    // Every migration before this one, then raids on both sides of lock-in, then this one and any after it.
    const folders = readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort();
    const at = folders.indexOf(MIGRATION);
    expect(at).toBeGreaterThan(0);
    const apply = async (list: string[]) => { for (const folder of list) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8')); };
    await apply(folders.slice(0, at));
    // Times in UTC, as Prisma stores them, whatever this machine's zone.
    const raid = (name: string, fromNow: number) => pool.query(
      `INSERT INTO "Raid" ("id", "name", "startsAt", "locksAt", "requirements", "updatedAt")
       VALUES ($1, $1, now() AT TIME ZONE 'UTC' + make_interval(hours => $2), now() AT TIME ZONE 'UTC', '{}', now())`, [name, fromNow]);
    await raid('past', -48);
    await raid('inside', 23);
    await raid('outside', 25);
    await apply(folders.slice(at));
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  it('marks only raids already past their lock-in time as locked in, with 24 hours by default', async () => {
    const raids = await db.raid.findMany({ orderBy: { name: 'asc' }, select: { name: true, lockInHours: true, lockedInAt: true, coreRemind48At: true, coreRemind24At: true } });
    expect(raids.map((r) => [r.name, r.lockInHours, r.lockedInAt !== null, r.coreRemind48At, r.coreRemind24At])).toEqual([
      ['inside', 24, true, null, null],
      ['outside', 24, false, null, null],
      ['past', 24, true, null, null],
    ]);
    // Prisma stores UTC: the time set is now, not now shifted by the session's zone.
    const inside = raids.find((r) => r.name === 'inside')!;
    expect(Math.abs(inside.lockedInAt!.getTime() - Date.now())).toBeLessThan(10 * 60_000);
  });

  describe('with members', () => {
    // Raiders 1 and 2 bring tanks; 1's main is on the core list. Raid r1 has one Tank slot.
    beforeEach(async () => {
      await pool.query('TRUNCATE "User", "Raid", "RaidSeries", "RaidTemplate", "OutboxJob" CASCADE');
      for (const n of [1, 2]) {
        await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: 'MEMBER', rank: 'RAIDER', inGuild: true,
          characters: { create: { id: `c${n}`, name: `Sample${n}`, class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: true } } } });
      }
      await db.raidTemplate.create({ data: { id: 'tpl', name: 'Sample', short: 'S', size: 1, requirements: { tank: 1, healer: 0, dps: 0 } } });
      await db.raidSeries.create({ data: { id: 's1', templateId: 'tpl', weekday: 4, startTime: '20:00', durationMin: 180, createdById: 'u1' } });
      await db.raid.create({ data: { id: 'r1', name: 'r1', seriesId: 's1', templateId: 'tpl', startsAt: hours(24 * 30), locksAt: hours(24 * 30 - 2), requirements: { tank: 1, healer: 0, dps: 0 } } });
      await db.raidCore.create({ data: { raidId: 'r1', characterId: 'c1', userId: 'u1' } });
      await db.raidSeriesCore.create({ data: { seriesId: 's1', characterId: 'c1', userId: 'u1' } });
    });

    it('deletes a raid with core rows and takes its rows with it', async () => {
      await db.raid.delete({ where: { id: 'r1' } });
      expect(await coreRows()).toBe(0);
    });

    it('deletes a series with core rows and takes its rows with it, leaving its raids\' rows', async () => {
      await db.raidSeries.delete({ where: { id: 's1' } });
      expect([await seriesCoreRows(), await coreRows()]).toEqual([0, 1]);
    });

    it('deletes a core character and clears its rows', async () => {
      await db.character.delete({ where: { id: 'c1' } });
      expect([await coreRows(), await seriesCoreRows()]).toEqual([0, 0]);
    });

    it('deletes a core member and clears their rows', async () => {
      await db.user.delete({ where: { id: 'u1' } });
      expect([await coreRows(), await seriesCoreRows()]).toEqual([0, 0]);
    });

    it('allows one character per member per raid and per series', async () => {
      await db.character.create({ data: { id: 'c1b', userId: 'u1', name: 'Samplealt', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false } });
      await expect(db.raidCore.create({ data: { raidId: 'r1', characterId: 'c1b', userId: 'u1' } })).rejects.toThrow();
      await expect(db.raidSeriesCore.create({ data: { seriesId: 's1', characterId: 'c1b', userId: 'u1' } })).rejects.toThrow();
    });

    const waitingTank = () => db.signup.create({ data: { raidId: 'r1', userId: 'u2', characterId: 'c2', source: 'WEB', response: 'ACCEPT', standing: 'BENCH', queuedAt: hours(-1) } });
    const standingOf = async (userId: string) => (await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'r1', userId } } })).standing;

    it('holds the unanswered core character\'s slot: a fill gives it to nobody and the raid has no slots left', async () => {
      await waitingTank();
      expect(await db.$transaction((tx) => fillRoles(tx, 'r1', ['tank']))).toBe(0);
      expect(await standingOf('u2')).toBe('BENCH');
      expect((await loadRaidView('r1', null))?.slotsLeft).toBe(false);
    });

    it('frees the slot once the hold has ended, and a raid without core rows fills as before', async () => {
      await waitingTank();
      await db.raidCore.updateMany({ data: { releasedAt: new Date(), releaseReason: 'NO_ANSWER' } });
      expect((await loadRaidView('r1', null))?.slotsLeft).toBe(true);
      await db.raidCore.deleteMany();
      expect(await db.$transaction((tx) => fillRoles(tx, 'r1', ['tank']))).toBe(1);
      expect(await standingOf('u2')).toBe('ROSTER');
    });

    it('holds the slot again when a core member withdraws before lock-in', async () => {
      await db.signup.create({ data: { raidId: 'r1', userId: 'u1', characterId: 'c1', source: 'WEB', response: 'ACCEPT', standing: 'ROSTER', queuedAt: hours(-2) } });
      await waitingTank();
      await db.$transaction((tx) => withdrawSignup(tx, 'r1', 'u1', null));
      expect(await standingOf('u2')).toBe('BENCH');
      expect((await loadRaidView('r1', null))?.slotsLeft).toBe(false);
    });
  });
});
