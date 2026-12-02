import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: '100000000000000009', role: 'officer', name: 'Sample' }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: () => {} }));
import { PATCH } from '@/app/api/raids/[id]/route';
import { PATCH as patchSeries } from '@/app/api/raid-series/[id]/route';
import { lockInRaid } from './core-lockin';
import { settleSignups } from './signup-fill';

// One lock order for the raid locks (#657): the raid slot lock, then the Raid row; several raids
// take every slot lock by ascending id before any row. Core-list edits race lock-in, ordinary
// edits and roster settlement without a deadlock, and every changed posted raid is refreshed.
// RAID_LOCK_INTEGRATION=1 npx vitest run lib/raid-lock.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const WEEK = 7 * 24 * 3600_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(process.env.RAID_LOCK_INTEGRATION !== '1')('raid lock order on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=raid_lock_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/raid_lock_test` });
    for (let attempt = 0; ; attempt++) {
      try { await pool.query('SELECT 1'); break; } catch (error) {
        if (attempt === 60) throw error;
        await sleep(250);
      }
    }
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  // One Healer slot, lock-in 36 hours before the start. Raiders 1 (Healer c1) and 2 (Healer c2);
  // 9 an officer. Series s1's raids, a week apart from 19:00 guild time on Wed 4 Nov 2099, have
  // ids in the reverse of their start order (raid-d first, raid-a last); raid-b is detached.
  // All are posted, and c1 is core in each.
  const first = new Date('2099-11-05T03:00:00.000Z');
  const DATES = ['2099-11-04', '2099-11-11', '2099-11-18', '2099-11-25'];
  const IDS = ['raid-d', 'raid-c', 'raid-b', 'raid-a'];
  const form = (date: string) => ({ templateId: 'tmpl', date, time: '19:00', durationMin: 180, requirements: { tank: 0, healer: 1, dps: 0 }, lockInHours: 36 });
  const makeRaid = (raidId: string, week: number, data: Partial<Prisma.RaidUncheckedCreateInput> = {}) => {
    const startsAt = new Date(first.getTime() + week * WEEK);
    return db.raid.create({ data: {
      id: raidId, name: `Sample Keep ${raidId}`, startsAt, locksAt: new Date(startsAt.getTime() - 2 * 3600_000), durationMin: 180, templateId: 'tmpl', seriesId: 's1',
      requirements: { tank: 0, healer: 1, dps: 0 }, lockInHours: 36, postedAt: new Date(), discordThreadId: `th-${raidId}`, ...data,
      core: { create: { characterId: 'c1', userId: 'u1' } },
    } });
  };
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "RaidSeries", "OutboxJob" CASCADE');
    await db.raidTemplate.create({ data: { id: 'tmpl', name: 'Sample Keep', short: 'SK', size: 1, requirements: { tank: 0, healer: 1, dps: 0 } } });
    for (const n of [1, 2, 9]) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: n === 9 ? 'OFFICER' : 'MEMBER', rank: n === 9 ? 'OFFICER' : 'RAIDER', inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample N${'abcdefghij'[n]}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank: n === 9 ? 'OFFICER' : 'RAIDER' } } } });
    }
    await db.raidSeries.create({ data: { id: 's1', templateId: 'tmpl', weekday: 3, startTime: '19:00', durationMin: 180, horizonWeeks: 1, createdById: 'u9', lockInHours: 36, core: { create: { characterId: 'c1', userId: 'u1' } } } });
    for (const [week, raidId] of IDS.entries()) await makeRaid(raidId, week, raidId === 'raid-b' ? { detached: true } : {});
    // u2 waits for the Healer slot in every raid, which c1's unanswered hold takes.
    for (const raidId of IDS) await answer(raidId, 2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
  });

  const answer = (raidId: string, n: number, data: Partial<Prisma.SignupUncheckedUpdateInput>) =>
    db.signup.upsert({ where: { raidId_userId: { raidId, userId: `u${n}` } }, create: { raidId, userId: `u${n}`, source: 'WEB', ...data } as Prisma.SignupUncheckedCreateInput, update: data });
  const editRaid = async (raidId: string, date: string, body: Record<string, unknown>) => {
    const res = await PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form(date), ...body }) }), { params: Promise.resolve({ id: raidId }) });
    return { status: res.status, body: await res.json() };
  };
  const editSeries = async (body: Record<string, unknown>) => {
    const res = await patchSeries(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 's1' }) });
    return { status: res.status, body: await res.json() };
  };
  const coreOf = async (raidId: string) => (await db.raidCore.findMany({ where: { raidId }, orderBy: { characterId: 'asc' } })).map((c) => c.characterId);
  const refreshed = async () => (await db.outboxJob.findMany({ where: { type: 'raid.update' } })).map((j) => (j.payload as { raidId: string }).raidId).sort();

  /**
   * Another transaction takes the raid locks as lock-in, an ordinary edit or roster settlement
   * do: each raid's slot lock in turn, then (`row`) an update of the first raid's row, holding
   * each a while so a core edit started meanwhile runs into it. Rejects if PostgreSQL aborts it,
   * or if the edit never waits on this transaction's lock within 10 seconds (or finishes first).
   */
  /** Polls until some session waits on a lock `pid` holds; throws if the edit finishes first or 10 seconds pass. */
  const waitBlockedBy = async (pid: number, finished: () => boolean) => {
    for (const end = Date.now() + 10_000; Date.now() < end; await sleep(20)) {
      if (finished()) throw new Error('The edit finished without waiting on the held lock');
      const { rows } = await pool.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting', [pid]);
      if (rows[0].waiting) return;
    }
    throw new Error('The edit never waited on the held lock');
  };

  const holdLocks = async <T,>(raidIds: string[], options: { row: boolean }, started: () => Promise<T>): Promise<T> => {
    const other: PoolClient = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext($1))`, [raidIds[0]]);
      const { rows: [{ pid }] } = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const edit = started();
      // A rejection is read once the other transaction has finished, not left unhandled meanwhile.
      let done = false;
      const settled = edit.then(() => null, (error: unknown) => error).finally(() => { done = true; });
      await waitBlockedBy(pid, () => done);
      for (const raidId of raidIds.slice(1)) await other.query(`SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext($1))`, [raidId]);
      if (options.row) await other.query(`UPDATE "Raid" SET notes = notes WHERE id = $1`, [raidIds[0]]);
      await sleep(200);
      await other.query('COMMIT');
      const error = await settled;
      if (error) throw error;
      return edit;
    } catch (error) {
      await other.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      other.release();
    }
  };

  describe('no deadlock', () => {
    it('a core edit that starts while lock-in holds the slot lock waits for it, then saves', async () => {
      const res = await holdLocks(['raid-c'], { row: true }, () => editRaid('raid-c', DATES[1], { core: ['c2'], coreScope: 'this' }));
      expect(res.status).toBe(200);
      expect(await coreOf('raid-c')).toEqual(['c2']);
    }, 20_000);

    it('a This and future raids edit that starts while an ordinary edit holds a later raid waits for it, then saves', async () => {
      const res = await holdLocks(['raid-a'], { row: true }, () => editRaid('raid-d', DATES[0], { core: ['c2'], coreScope: 'future' }));
      expect(res.status).toBe(200);
      expect(await Promise.all(IDS.map(coreOf))).toEqual([['c2'], ['c2'], ['c2'], ['c2']]);
    }, 20_000);

    it('a series core edit that starts while roster settlement holds raids by id waits for it, then saves', async () => {
      // Settlement locks by id (raid-a first); the series' raids start the other way round.
      const res = await holdLocks(['raid-a', 'raid-b', 'raid-c', 'raid-d'], { row: false }, () => editSeries({ core: ['c2'] }));
      expect(res.status).toBe(200);
      expect(await Promise.all(IDS.map(coreOf))).toEqual([['c2'], ['c2'], ['c2'], ['c2']]);
    }, 20_000);

    it('repeated core edits racing lock-in all complete', async () => {
      for (let round = 0; round < 8; round++) {
        await db.raid.updateMany({ data: { lockedInAt: null } });
        const raid = await db.raid.findUniqueOrThrow({ where: { id: 'raid-d' } });
        const [edit, lockedIn] = await Promise.all([
          editRaid('raid-d', DATES[0], { core: [round % 2 ? 'c1' : 'c2'], coreScope: 'future' }),
          lockInRaid(raid, new Date()),
        ]);
        expect(edit.status).toBe(200);
        expect(lockedIn).toBe(true);
      }
    }, 60_000);

    it('repeated core edits racing ordinary edits all complete', async () => {
      for (let round = 0; round < 8; round++) {
        const [edit, ordinary] = await Promise.all([
          editRaid('raid-d', DATES[0], { core: [round % 2 ? 'c1' : 'c2'], coreScope: 'future' }),
          editRaid('raid-a', DATES[3], { notes: `round ${round}` }),
        ]);
        expect([edit.status, ordinary.status]).toEqual([200, 200]);
      }
    }, 60_000);

    it('repeated series core edits racing roster settlement all complete', async () => {
      for (let round = 0; round < 8; round++) {
        await Promise.all([
          editSeries({ core: [round % 2 ? 'c1' : 'c2'] }).then((res) => expect(res.status).toBe(200)),
          db.$transaction((tx) => settleSignups(tx, ['u1', 'u2'], () => tx.user.update({ where: { id: 'u2' }, data: { discordName: `Sample 2 ${round}` } })), { isolationLevel: 'ReadCommitted' }),
        ]);
      }
    }, 60_000);
  });

  describe('raid.update for every changed posted raid', () => {
    beforeEach(async () => {
      // A locked raid, one already on the new list (detached, so a series edit doesn't move it either), one never posted and one cancelled.
      await makeRaid('raid-locked', 4, { status: 'LOCKED', lockedAt: new Date() });
      await makeRaid('raid-same', 5, { detached: true });
      await db.raidCore.updateMany({ where: { raidId: 'raid-same' }, data: { characterId: 'c2', userId: 'u2' } });
      await makeRaid('raid-unposted', 6, { postedAt: null, discordThreadId: null });
      await makeRaid('raid-cancelled', 7, { cancelledAt: new Date(), status: 'CANCELLED' });
      await db.outboxJob.deleteMany();
    });

    it('This and future raids refreshes the later raids it changed, detached and locked ones too, in the edit', async () => {
      expect((await editRaid('raid-c', DATES[1], { core: ['c2'], coreScope: 'future' })).status).toBe(200);
      // raid-c's own refresh is in the edit too (the route's after() refresh doesn't run here).
      expect(await refreshed()).toEqual(['raid-a', 'raid-b', 'raid-c', 'raid-locked']);
      expect(await coreOf('raid-unposted')).toEqual(['c2']);
      expect(await coreOf('raid-cancelled')).toEqual(['c1']);
    });

    it('a series edit refreshes every raid it changed, detached and locked ones too', async () => {
      expect((await editSeries({ core: ['c2'] })).status).toBe(200);
      // The series' own raids (the attached, scheduled ones) are refreshed again after their move, as any series edit does.
      const jobs = await refreshed();
      const count = (raidId: string) => jobs.filter((j) => j === raidId).length;
      expect([count('raid-b'), count('raid-locked')]).toEqual([1, 1]);
      for (const raidId of ['raid-a', 'raid-c', 'raid-d']) expect(count(raidId)).toBe(2);
      expect([count('raid-same'), count('raid-unposted'), count('raid-cancelled')]).toEqual([0, 0, 0]);
    });

    it('This raid only refreshes that raid in the edit, and no other', async () => {
      expect((await editRaid('raid-c', DATES[1], { core: ['c2'], coreScope: 'this' })).status).toBe(200);
      expect(await refreshed()).toEqual(['raid-c']);
    });

    it('an edit that leaves the list as it is queues no refresh in the edit', async () => {
      expect((await editRaid('raid-same', '2099-12-09', { core: ['c2'], notes: 'kept' })).status).toBe(200);
      expect(await refreshed()).toEqual([]);
    });

    it('an edit rolled back queues nothing', async () => {
      await pool.query(`CREATE FUNCTION fail_core() RETURNS trigger AS $$ BEGIN IF NEW."raidId" = 'raid-locked' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await pool.query('CREATE TRIGGER fail_core BEFORE INSERT ON "RaidCore" FOR EACH ROW EXECUTE FUNCTION fail_core()');
      try {
        await expect(editSeries({ core: ['c2'] })).rejects.toThrow();
      } finally {
        await pool.query('DROP TRIGGER fail_core ON "RaidCore"');
        await pool.query('DROP FUNCTION fail_core()');
      }
      expect(await db.outboxJob.count()).toBe(0);
      expect(await coreOf('raid-d')).toEqual(['c1']);
    });
  });
});
