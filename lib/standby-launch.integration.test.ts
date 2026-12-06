import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { GET } from '@/app/api/bot/raids/[id]/route';
import { runTick } from './tick';

// The launch (#622; decision 25, critique findings 8 and 13 item 7), on a real PostgreSQL.
// LAUNCH_INTEGRATION=1 npx vitest run lib/standby-launch.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
// Raids on the calendar are written the way main's code wrote them, then the package's three
// migrations run, then the new tick runs as the bot would call it straight after the deploy:
// nobody is messaged, and a raid already locked or starting during the deploy is left as it was.
// Migrations from later packages run after the package's, as a deploy applies them.
const PACKAGE = ['20261201120000_standby_signups', '20261201130000_core_characters', '20261201140000_officer_thread'];
const MEMBER_JOBS = ['raid.remind', 'raid.slot.given', 'raid.standby.moved', 'raid.core.released', 'raid.core.remind', 'raid.officers.post'];
const HOUR = 3_600_000;
const SECRET = 'launch-test-secret';

describe.skipIf(process.env.LAUNCH_INTEGRATION !== '1')('switching existing raids over at launch, on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const t0 = Date.now();
  const at = (hours: number) => new Date(t0 + hours * HOUR);
  // Prisma stores UTC without a zone; pg would write a Date in this machine's zone.
  const sql = (hours: number) => at(hours).toISOString();

  // [raid, status, starts in hours, sign-ups close in hours, old 72-hour reminder sent]
  const RAIDS: [string, string, number, number, boolean][] = [
    ['future', 'SCHEDULED', 120, 118, false],
    // Inside the old 24-hour reminder and past its 24-hour lock-in.
    ['soon', 'SCHEDULED', 23, 21, true],
    // Sign-ups already closed at the deploy.
    ['closed', 'LOCKED', 1, -1, true],
    // Starting during the deploy.
    ['starting', 'LOCKED', -1 / 60, -2, true],
    // Due to finish (start, three hours, an hour's grace) at the first tick.
    ['ending', 'LOCKED', -4.5, -6.5, true],
  ];
  // [member, rank, raid role, standing, response]: the old site's shapes, on every raid. One Tank,
  // one Healer and one DPS slot, so the Tanks are over their number.
  const LINEUP: [string, string, string, string, string | null][] = [
    ['tank-a', 'RAIDER', 'TANK', 'ROSTER', 'ACCEPT'],
    ['tank-b', 'OFFICER', 'TANK', 'ROSTER', 'ACCEPT'],
    ['healer-tentative', 'RAIDER', 'HEALER', 'ROSTER', 'TENTATIVE'],
    ['social-accept', 'SOCIAL', 'MELEE', 'BENCH', 'ACCEPT'],
    ['social-tentative', 'SOCIAL', 'HEALER', 'BENCH', 'TENTATIVE'],
    ['raider-benched', 'RAIDER', 'RANGED', 'BENCH', 'ACCEPT'],
    ['raider-unanswered', 'RAIDER', 'MELEE', 'ROSTER', null],
    ['raider-declined', 'RAIDER', 'HEALER', 'ROSTER', 'ABSENT'],
  ];
  const AFTER: Record<string, [string, string | null]> = {
    'tank-a': ['ROSTER', 'ACCEPT'], 'tank-b': ['ROSTER', 'ACCEPT'], 'healer-tentative': ['BENCH', 'TENTATIVE'],
    'social-accept': ['BENCH', 'ACCEPT'], 'social-tentative': ['BENCH', 'TENTATIVE'], 'raider-benched': ['BENCH', 'ACCEPT'],
    'raider-unanswered': ['ROSTER', null], 'raider-declined': ['ROSTER', 'ABSENT'],
  };
  const discordId = (user: string) => `1000000000000000${String(LINEUP.findIndex(([u]) => u === user)).padStart(2, '0')}`;
  let oldJob: string;
  let later: string[];
  const signups = async () => (await pool.query<{ raidId: string; userId: string; standing: string; response: string | null }>(
    'SELECT "raidId", "userId", standing, response FROM "Signup" ORDER BY "raidId", "userId"')).rows;
  const newJobs = async () => (await db.outboxJob.findMany({ where: { id: { not: oldJob } }, orderBy: { createdAt: 'asc' } })).map((j) => [j.type, (j.payload as { raidId?: string }).raidId]);

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=launch_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/launch_test` });
    for (let attempt = 0; ; attempt++) {
      try { await pool.query('SELECT 1'); break; } catch (error) {
        if (attempt === 60) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    const folders = readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort();
    const start = folders.indexOf(PACKAGE[0]);
    expect(folders.slice(start, start + PACKAGE.length)).toEqual(PACKAGE);
    later = folders.slice(start + PACKAGE.length);
    for (const folder of folders.slice(0, start)) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));

    for (const [id, status, starts, closes, sent72] of RAIDS) {
      await pool.query(`INSERT INTO "Raid" (id, name, "startsAt", "locksAt", "lockedAt", requirements, status, "postedAt", "discordThreadId", "discordMessageId", "remind72At", "updatedAt")
        VALUES ($1, $1, $2, $3, $4, '{"tank":1,"healer":1,"dps":1}', $5, $6, $7, $7, $8, now())`,
      [id, sql(starts), sql(closes), status === 'LOCKED' ? sql(closes) : null, status, sql(-48), `thread-${id}`, sent72 ? sql(starts - 72) : null]);
    }
    for (const [user, rank, raidRole, standing, response] of LINEUP) {
      await pool.query(`INSERT INTO "User" (id, "discordId", "discordName", role, rank, "inGuild") VALUES ($1, $2, $1, $3, $4, true)`, [user, discordId(user), rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank]);
      await pool.query(`INSERT INTO "Character" (id, "userId", name, class, spec, "raidRole", "isMain") VALUES ($1, $1, $1, 'WARRIOR', 'Sample', $2, true)`, [user, raidRole]);
      for (const [raid] of RAIDS) {
        await pool.query(`INSERT INTO "Signup" (id, "raidId", "userId", "characterId", response, standing, source, "updatedAt") VALUES ($1, $2, $3, $3, $4, $5, 'WEB', $6)`,
          [`${raid}-${user}`, raid, user, response, standing, sql(-24)]);
      }
    }
    // The old site's 24-hour reminder for "soon", queued just before the deploy and not yet sent.
    oldJob = (await pool.query(`INSERT INTO "OutboxJob" (id, type, payload) VALUES ('old-remind', 'raid.remind', '{"raidId":"soon","hours":24}') RETURNING id`)).rows[0].id;

    for (const folder of [...PACKAGE, ...later]) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  it('converts every raid by decision 25, whatever its state, and the migrations queue nothing', async () => {
    const rows = await signups();
    expect(rows).toHaveLength(RAIDS.length * LINEUP.length);
    for (const row of rows) expect([row.standing, row.response], `${row.raidId} ${row.userId}`).toEqual(AFTER[row.userId]);
    expect(await newJobs()).toEqual([]);
    expect(await db.outboxJob.findUniqueOrThrow({ where: { id: oldJob } })).toMatchObject({ type: 'raid.remind', status: 'PENDING', attempts: 0 });
  });

  it('marks every raid already past its lock-in as locked in, and leaves its sign-ups and status as they were', async () => {
    const raids = await db.raid.findMany({ orderBy: { id: 'asc' }, select: { id: true, status: true, lockedInAt: true, officerThreadId: true } });
    expect(raids.map((r) => [r.id, r.status, r.lockedInAt !== null, r.officerThreadId])).toEqual([
      ['closed', 'LOCKED', true, null], ['ending', 'LOCKED', true, null], ['future', 'SCHEDULED', false, null],
      ['soon', 'SCHEDULED', true, null], ['starting', 'LOCKED', true, null],
    ]);
  });

  it("GET /raids/:id reports the converted raid, with counts.bench a copy of stand-by for older bots", async () => {
    const res = await GET(new Request(`http://localhost/api/bot/raids/future?discordId=${discordId('healer-tentative')}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'future' }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.counts).toMatchObject({ accepted: 2, standby: 4, bench: 4, unanswered: 1, declined: 1 });
    expect(body.slotsLeft).toBe(true);
    expect(body.viewer).toMatchObject({ standing: 'BENCH', response: 'tentative', place: 'standby' });
  });

  it('the first ticks after the deploy message nobody, fill nothing and lock in nothing', async () => {
    const first = await runTick(new Date());
    expect(first).toMatchObject({ posted: 0, coreReminded: 0, lockedIn: 0, locked: 0, closed: 1 });
    const second = await runTick(at(1));
    expect(second).toMatchObject({ posted: 0, coreReminded: 0, lockedIn: 0, closed: 0 });
    // Only the finished raid's post is closed; it never had an officers' thread, so it gets no closing line.
    expect((await newJobs()).filter(([type]) => MEMBER_JOBS.includes(type!))).toEqual([]);
    expect(await newJobs()).toContainEqual(['raid.close', 'ending']);
    for (const row of await signups()) expect([row.standing, row.response], `${row.raidId} ${row.userId}`).toEqual(AFTER[row.userId]);
    expect(await db.outboxJob.findUniqueOrThrow({ where: { id: oldJob } })).toMatchObject({ status: 'PENDING' });
  });

  it("a raid still before its lock-in gets the officers' summary at lock-in, and still no member message", async () => {
    const lockIn = at(120 - 24);
    expect((await runTick(lockIn)).lockedIn).toBe(1);
    const posts = await db.outboxJob.findMany({ where: { type: 'raid.officers.post' } });
    expect(posts.map((p) => p.payload)).toEqual([expect.objectContaining({
      raidId: 'future', kind: 'lockin', mentionOfficers: true,
      roles: [{ role: 'tank', taken: 2, needed: 1 }, { role: 'healer', taken: 0, needed: 1 }, { role: 'dps', taken: 0, needed: 1 }],
      released: [],
    })]);
    expect((await newJobs()).filter(([type]) => MEMBER_JOBS.includes(type!) && type !== 'raid.officers.post')).toEqual([]);
    for (const row of await signups()) expect([row.standing, row.response], `${row.raidId} ${row.userId}`).toEqual(AFTER[row.userId]);
  });
});
