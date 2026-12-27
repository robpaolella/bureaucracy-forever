import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: { discordId: 'd-ana', role: 'member' } as { discordId: string; role: string } }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ ...state.session, name: 'Sample' }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => true, openUntilStart: () => false }));
vi.mock('@/lib/addon-release', async (real) => ({ ...(await real<typeof import('@/lib/addon-release')>()), getAddonRelease: async () => ({ status: 'none' }) }));
import { GET, PUT } from '@/app/api/raids/[id]/reserves/route';
import { PUT as switchCharacter } from '@/app/api/raids/[id]/signup/character/route';
import { DELETE } from '@/app/api/raids/[id]/route';
import { writeOperationBatch } from './addon-batch';
import { parseOperation, type Operation } from './addon-operations';
import { GET as snapshotRoute } from '@/app/api/raids/[id]/snapshot/route';
import { loadSnapshot } from './addon-snapshot';
import { loadCatchup } from './helper-catchup';
import { loadActiveReserves, loadLootLogContext, type ReserveWindowData } from './loot-data';
import { lockReserveTier, setReserveSettings } from './loot-blocks';
import { resolveDrop } from './loot-rules';
import { runTick } from './tick';
import { removeCharacter } from './characters';

const FIRST = new Date('2099-06-01T20:00:00.000Z');
const SECOND = new Date('2099-06-03T20:00:00.000Z');
const as = (who: 'ana' | 'bo' | 'cy' | 'officer') => { state.session = { discordId: `d-${who}`, role: who === 'officer' ? 'officer' : 'member' }; };
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const put = (raid: string, body: unknown) => PUT(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), ctx(raid));
const get = (raid: string) => GET(new Request('http://localhost'), ctx(raid));
const op = (input: Record<string, unknown>): Operation => {
  const parsed = parseOperation({ formatVersion: 1, env: 'staging', at: 1_790_000_000, ...input });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
};
const items = (rows: { itemId: number }[]) => rows.map((r) => r.itemId).sort();

// RESERVE_PAIR_INTEGRATION=1 npx vitest run lib/reserve-pair.integration.test.ts
// Owns a disposable loopback-only PostgreSQL container, never an existing database or settings file.
describe.skipIf(process.env.RESERVE_PAIR_INTEGRATION !== '1')('per-raid reserve count shared across linked nights on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  let beforeMigration: { reserves: unknown[]; raid: unknown; series: unknown };
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const stored = (raidId: string, userId = 'ana') => db.reserve.findMany({ where: { raidId, userId }, orderBy: { kind: 'asc' }, select: { kind: true, itemId: true, raidId: true } });

  beforeAll(async () => {
    const started = await startTestDatabase('reserve_pair_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/reserve_pair_test` });
    const folders = readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort();
    const MIGRATION = '20261226120000_raid_reserve_count';
    const at = folders.indexOf(MIGRATION);
    expect(at).toBeGreaterThanOrEqual(0);
    for (const folder of folders.slice(0, at)) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    // What exists before the migration: a raid with a hard and a soft reserve, and a series.
    await pool.query(`INSERT INTO "User" ("id", "discordId", "discordName") VALUES ('old', 'd-old', 'old')`);
    await pool.query(`INSERT INTO "Character" ("id", "userId", "name", "isMain", "raidRole", "class", "spec") VALUES ('old-main', 'old', 'Old Main', true, 'TANK', 'WARRIOR', 'Sample')`);
    await pool.query(`INSERT INTO "RaidTemplate" ("id", "name", "short", "size", "requirements") VALUES ('old-tier', 'Tier', 'T', 40, '{}')`);
    await pool.query(`INSERT INTO "LootItem" ("id", "name", "quality", "icon", "tooltipHtml", "source", "fetchedAt") VALUES (1, 'One', 4, 'x', '', 'FOREVER', now()), (2, 'Two', 4, 'x', '', 'FOREVER', now())`);
    await pool.query(`INSERT INTO "Raid" ("id", "name", "startsAt", "requirements", "locksAt", "updatedAt") VALUES ('old-raid', 'Old raid', now(), '{}', now(), now())`);
    await pool.query(`INSERT INTO "Reserve" ("id", "raidId", "userId", "characterId", "itemId", "kind", "updatedAt") VALUES ('old-hr', 'old-raid', 'old', 'old-main', 1, 'HR', now()), ('old-sr', 'old-raid', 'old', 'old-main', 2, 'SR', now())`);
    await pool.query(`INSERT INTO "RaidSeries" ("id", "templateId", "weekday", "startTime", "durationMin", "horizonWeeks", "createdById", "updatedAt") VALUES ('old-series', 'old-tier', 2, '20:00', 180, 2, 'old', now())`);
    const read = async () => ({
      reserves: (await pool.query(`SELECT "id", "raidId", "itemId", "kind"::text FROM "Reserve" ORDER BY "id"`)).rows,
      raid: (await pool.query(`SELECT "name", "startsAt" FROM "Raid" WHERE "id" = 'old-raid'`)).rows[0],
      series: (await pool.query(`SELECT "weekday", "startTime" FROM "RaidSeries" WHERE "id" = 'old-series'`)).rows[0],
    });
    beforeMigration = await read();
    await pool.query(readFileSync(`prisma/migrations/${MIGRATION}/migration.sql`, 'utf8'));
    expect(await read()).toEqual(beforeMigration);
    for (const folder of folders.slice(at + 1)) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
    state.db = db;
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect();
    await pool?.end();
    if (container) docker('stop', container);
  });

  /** Two linked nights that share reserves, three reserves allowed, and members who can sign up to either. */
  async function seed({ shared = true, count = 3 }: { shared?: boolean; count?: number } = {}) {
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "LootItem", "OutboxJob" CASCADE');
    for (const who of ['ana', 'bo', 'cy', 'officer'] as const) {
      await db.user.create({ data: { id: who, discordId: `d-${who}`, discordName: who, role: who === 'officer' ? 'OFFICER' : 'MEMBER', inGuild: true } });
      await db.character.create({ data: { id: `${who}-main`, userId: who, name: `${who} Main`, isMain: true, raidRole: 'TANK', class: 'WARRIOR', spec: 'Sample' } });
      await db.character.create({ data: { id: `${who}-alt`, userId: who, name: `${who} Alt`, isMain: false, raidRole: 'HEALER', class: 'PRIEST', spec: 'Sample' } });
    }
    await db.lootItem.createMany({ data: [1, 2, 3, 4, 5, 6].map((id) => ({ id, name: `Item ${id}`, quality: 4, icon: 'sample', tooltipHtml: '', source: 'FOREVER' as const, fetchedAt: new Date() })) });
    await db.raidTemplate.create({ data: {
      id: 'tier', name: 'Tier', short: 'T', size: 40, requirements: {},
      lootBosses: { create: { id: 'boss', name: 'Boss', position: 0, entries: { create: [1, 2, 3, 4, 5, 6].map((itemId, position) => ({ itemId, position })) } } },
    } });
    const night = { requirements: {}, templateId: 'tier', postedAt: new Date('2099-05-01'), reserveCount: count, sharedReserves: shared };
    await db.raid.create({ data: { id: 'night1', name: 'Night one', startsAt: FIRST, locksAt: FIRST, ...night } });
    await db.raid.create({ data: { id: 'night2', name: 'Night two', startsAt: SECOND, locksAt: SECOND, firstNightId: 'night1', ...night } });
    for (const raidId of ['night1', 'night2']) for (const who of ['ana', 'bo']) await db.signup.create({ data: { raidId, userId: who, characterId: `${who}-main`, response: 'ACCEPT', source: 'WEB' } });
    as('ana');
  }

  it('migration: HR and SR rows and their raid stay as they were; counts default to two; the range is enforced', async () => {
    expect(beforeMigration.reserves).toHaveLength(2);
    const raid = (await pool.query(`SELECT "reserveCount", "sharedReserves" FROM "Raid" WHERE "id" = 'old-raid'`)).rows[0];
    expect(raid).toEqual({ reserveCount: 2, sharedReserves: false });
    expect((await pool.query(`SELECT "reserveCount" FROM "RaidSeries" WHERE "id" = 'old-series'`)).rows[0]).toEqual({ reserveCount: 2 });
    for (const bad of [0, 6]) {
      await expect(pool.query(`UPDATE "Raid" SET "reserveCount" = ${bad} WHERE "id" = 'old-raid'`)).rejects.toThrow(/Raid_reserveCount_check/);
      await expect(pool.query(`UPDATE "RaidSeries" SET "reserveCount" = ${bad} WHERE "id" = 'old-series'`)).rejects.toThrow(/RaidSeries_reserveCount_check/);
    }
    // The three new slots exist beside HR and SR.
    expect((await pool.query(`SELECT unnest(enum_range(NULL::"ReserveKind"))::text AS kind`)).rows.map((r) => r.kind)).toEqual(['HR', 'SR', 'SLOT_3', 'SLOT_4', 'SLOT_5']);
  });

  it('a raid allowing three saves three reserves and refuses a fourth', async () => {
    await seed();
    expect((await put('night1', { characterId: 'ana-main', picks: [1, 2, 3] })).status).toBe(200);
    expect((await stored('night1')).map((r) => [r.kind, r.itemId])).toEqual([['HR', 1], ['SR', 2], ['SLOT_3', 3]]);
    const fourth = await put('night1', { characterId: 'ana-main', picks: [1, 2, 3, 4] });
    expect(fourth.status).toBe(409);
    expect(await fourth.json()).toEqual({ error: 'This raid allows 3 reserves.' });
    expect(await stored('night1')).toHaveLength(3);
  });

  it('the picks are one set for both nights: saved on either, shown on both, stored on the first', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    expect((await put('night2', { characterId: 'ana-main', picks: [2, 3, 4] })).status).toBe(200);
    for (const raidId of ['night1', 'night2']) {
      const window = (await (await get(raidId)).json()) as ReserveWindowData;
      expect(items(window.reserves)).toEqual([2, 3, 4]);
      // Item 2 was saved as Reserve 2 and keeps that number; the two new picks take Reserves 1 and 3.
      expect(window.targets.find((t) => t.self)?.current.slots).toEqual([3, 2, 4]);
      expect(window.pair).toMatchObject({ count: 3 });
    }
    expect(await db.reserve.count({ where: { raidId: 'night2' } })).toBe(0);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night1' } }))).toEqual([2, 3, 4]);
  });

  it('a member on night two only (a late joiner) can pick, and counts on night two alone', async () => {
    await seed();
    await db.signup.create({ data: { raidId: 'night2', userId: 'cy', characterId: 'cy-main', response: 'ACCEPT', source: 'WEB' } });
    as('cy');
    expect((await put('night2', { characterId: 'cy-main', picks: [5] })).status).toBe(200);
    expect(items(await loadActiveReserves('night2'))).toEqual([5]);
    expect(await loadActiveReserves('night1')).toEqual([]);
  });

  it('Absent on night two stops a pick counting there, and Accept on night one keeps it counting on night one', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1] });
    await db.signup.update({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } }, data: { response: 'ABSENT' } });
    expect(items(await loadActiveReserves('night1'))).toEqual([1]);
    expect(await loadActiveReserves('night2')).toEqual([]);
    const { candidates } = await loadLootLogContext('night2');
    expect(candidates.map((c) => c.userId)).toEqual(['bo']);
  });

  it('a pick is spent when its holder receives the item on either night, and the other picks still count', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    await db.lootAward.create({ data: { raidId: 'night1', itemId: 1, characterId: 'ana-main', characterName: 'ana Main', userId: 'ana', method: 'HR', recordedById: 'officer' } });
    const { raidAwards, hrAwards } = await loadLootLogContext('night2');
    const reserves = await loadActiveReserves('night2');
    const spent = resolveDrop(1, reserves.map((r) => ({ userId: r.userId, characterId: r.characterId, itemId: r.itemId, kind: r.kind })), raidAwards, hrAwards);
    const kept = resolveDrop(2, reserves.map((r) => ({ userId: r.userId, characterId: r.characterId, itemId: r.itemId, kind: r.kind })), raidAwards, hrAwards);
    expect(spent.mode).toBe('OPEN');
    expect(kept).toMatchObject({ mode: 'RESERVE', contenders: [{ userId: 'ana', itemId: 2 }] });
    // Picking the won item again is refused for the same character.
    expect((await put('night2', { characterId: 'ana-main', picks: [1, 2] })).status).toBe(409);
  });

  it('a loot council award on night one spends only the winner\'s pick on night two and does not count toward the character\'s win limit', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2, 3] });
    as('bo');
    await put('night1', { characterId: 'bo-main', picks: [1] });
    as('officer');
    const award = { type: 'award', id: 'aw-council-1', raid: 'night1', boss: 'boss', item: 1, char: 'ana Main', user: 'ana', method: 'LOOT_COUNCIL', roll: null, note: null, sender: 'officer Main' };
    expect((await writeOperationBatch({ raidId: 'night1', operations: [op(award)], env: 'staging', officerId: 'officer', receivedAt: new Date(), via: 'helper' }))[0]).toMatchObject({ status: 'recorded' });
    const { raidAwards, hrAwards } = await loadLootLogContext('night2');
    // The council award is a received item on the raid, but not an HR/SR award, so the win limit is untouched.
    expect((await db.lootAward.findMany({ select: { itemId: true, characterId: true, method: true } }))).toEqual([{ itemId: 1, characterId: 'ana-main', method: 'LOOT_COUNCIL' }]);
    expect(raidAwards.map((a) => [a.itemId, a.userId])).toEqual([[1, 'ana']]);
    expect(hrAwards).toEqual([]);
    const holders = (await loadActiveReserves('night2')).map((r) => ({ userId: r.userId, characterId: r.characterId, itemId: r.itemId, kind: r.kind }));
    expect(resolveDrop(1, holders, raidAwards, hrAwards)).toMatchObject({ mode: 'RESERVE', contenders: [{ userId: 'bo', itemId: 1 }] });
    expect(resolveDrop(2, holders, raidAwards, hrAwards)).toMatchObject({ mode: 'RESERVE', contenders: [{ userId: 'ana', itemId: 2 }] });
    expect(resolveDrop(3, holders, raidAwards, hrAwards)).toMatchObject({ mode: 'RESERVE', contenders: [{ userId: 'ana', itemId: 3 }] });
    as('ana');
    expect((await put('night2', { characterId: 'ana-main', picks: [1, 2, 3] })).status).toBe(200);
  });

  it('locks both nights at once before night one, for members but not officers; cancelling night one moves the lock to night two', async () => {
    await seed();
    await db.raid.updateMany({ where: { id: 'night1' }, data: { startsAt: new Date(Date.now() + 60 * 60_000) } });
    as('ana');
    const late = await put('night2', { characterId: 'ana-main', picks: [1] });
    expect(late.status).toBe(409);
    expect((await late.json()).error).toMatch(/locked/i);
    as('officer');
    expect((await put('night2', { characterId: 'ana-main', picks: [1], forUserId: 'ana' })).status).toBe(200);
    await db.raid.update({ where: { id: 'night1' }, data: { cancelledAt: new Date() } });
    as('ana');
    expect((await put('night2', { characterId: 'ana-main', picks: [2] })).status).toBe(200);
    const window = (await (await get('night2')).json()) as ReserveWindowData;
    expect(window).toMatchObject({ locked: false, cancelled: false, pair: { firstCancelled: true } });
  });

  it('refuses lowering the count while a member holds more, naming them, and lowers both nights once nobody does', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2, 3] });
    const refused = await setReserveSettings('night2', { count: 2 });
    expect(refused).toMatchObject({ ok: false, status: 409 });
    expect(refused.ok === false && refused.error).toBe('Can’t lower to 2 yet. These members hold 3 reserves: ana. Ask them to remove one, or keep 3.');
    expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([3, 3]);
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    expect(await setReserveSettings('night2', { count: 2 })).toEqual({ ok: true });
    expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([2, 2]);
  });

  it('deleting the first night hands its picks to the follow-up', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2, 3] });
    as('officer');
    expect((await DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1'))).status).toBe(200);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' } }))).toEqual([1, 2, 3]);
    expect((await db.raid.findUniqueOrThrow({ where: { id: 'night2' } })).firstNightId).toBeNull();
    as('ana');
    expect(items(await loadActiveReserves('night2'))).toEqual([1, 2, 3]);
  });

  it('a pair scheduled before shared reserves keeps one set per night', async () => {
    await seed({ shared: false, count: 2 });
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    await put('night2', { characterId: 'ana-main', picks: [3] });
    expect(items(await db.reserve.findMany({ where: { raidId: 'night1' } }))).toEqual([1, 2]);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2' } }))).toEqual([3]);
    expect(items(await loadActiveReserves('night1'))).toEqual([1, 2]);
    expect(items(await loadActiveReserves('night2'))).toEqual([3]);
    expect(((await (await get('night2')).json()) as ReserveWindowData).pair.older).not.toBeNull();
  });

  it('sends one reminder for the pair, queued from the first night, owed only by members under the count', async () => {
    await seed({ count: 2 });
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    as('bo');
    await put('night2', { characterId: 'bo-main', picks: [3] });
    const now = new Date(FIRST.getTime() - 3 * 60 * 60_000);
    expect((await runTick(now)).reservesReminded).toBe(1);
    expect((await runTick(now)).reservesReminded).toBe(0);
    const jobs = await db.outboxJob.findMany({ where: { type: 'raid.reserves.remind' } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload).toMatchObject({ raidId: 'night1', discordIds: ['d-bo'] });
    expect((await db.raid.findMany({ select: { remindReservesAt: true } })).every((r) => r.remindReservesAt !== null)).toBe(true);
  });

  describe('reminder jobs', () => {
    const jobs = async () => (await db.outboxJob.findMany({ where: { type: 'raid.reserves.remind' } })).map((j) => j.payload as { raidId: string; discordIds: string[]; reservesLockAt: string });
    const lockCutoff = (startsAt: Date) => new Date(startsAt.getTime() - 120 * 60_000).toISOString();

    it('a shared pair gets one job: two of three picks, night two alone and no picks are each named once; the second night\'s window adds none', async () => {
      await seed({ count: 3 });
      await db.signup.create({ data: { raidId: 'night2', userId: 'cy', characterId: 'cy-main', response: 'ACCEPT', source: 'WEB' } });
      await put('night1', { characterId: 'ana-main', picks: [1, 2] });
      expect((await runTick(new Date(FIRST.getTime() - 3 * 60 * 60_000))).reservesReminded).toBe(1);
      expect((await runTick(new Date(SECOND.getTime() - 3 * 60 * 60_000))).reservesReminded).toBe(0);
      const [job, ...rest] = await jobs();
      expect(rest).toEqual([]);
      expect({ ...job, discordIds: [...job.discordIds].sort() }).toEqual({ raidId: 'night1', discordIds: ['d-ana', 'd-bo', 'd-cy'], reservesLockAt: lockCutoff(FIRST) });
    });

    it('an older pair gets one job per night, each from its own picks', async () => {
      await seed({ shared: false, count: 2 });
      await put('night1', { characterId: 'ana-main', picks: [1, 2] });
      as('bo');
      await put('night2', { characterId: 'bo-main', picks: [3, 4] });
      expect((await runTick(new Date(FIRST.getTime() - 3 * 60 * 60_000))).reservesReminded).toBe(1);
      expect((await runTick(new Date(SECOND.getTime() - 3 * 60 * 60_000))).reservesReminded).toBe(1);
      expect((await jobs()).map((j) => ({ raidId: j.raidId, discordIds: [...j.discordIds].sort() })).sort((x, y) => x.raidId.localeCompare(y.raidId)))
        .toEqual([{ raidId: 'night1', discordIds: ['d-bo'] }, { raidId: 'night2', discordIds: ['d-ana'] }]);
    });

    it('with night one cancelled the job comes from night two, with its cutoff, and leaves out a member rostered only for night one', async () => {
      await seed({ count: 3 });
      await db.signup.create({ data: { raidId: 'night1', userId: 'cy', characterId: 'cy-main', response: 'ACCEPT', source: 'WEB' } });
      await db.raid.update({ where: { id: 'night1' }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
      expect((await runTick(new Date(SECOND.getTime() - 3 * 60 * 60_000))).reservesReminded).toBe(1);
      const [job, ...rest] = await jobs();
      expect(rest).toEqual([]);
      expect({ ...job, discordIds: [...job.discordIds].sort() }).toEqual({ raidId: 'night2', discordIds: ['d-ana', 'd-bo'], reservesLockAt: lockCutoff(SECOND) });
    });
  });

  it('snapshot: one HR entry per member per item on the viewed night; the other night\'s awards ride in awards, a void stays void and the pick stays', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    as('bo');
    await put('night2', { characterId: 'bo-main', picks: [2] });
    const live = await db.lootAward.create({ data: { raidId: 'night1', itemId: 2, characterId: 'bo-main', characterName: 'bo Main', userId: 'bo', method: 'HR', recordedById: 'officer' } });
    const voided = await db.lootAward.create({ data: { raidId: 'night1', itemId: 1, characterId: 'ana-main', characterName: 'ana Main', userId: 'ana', method: 'HR', recordedById: 'officer', voidedAt: new Date(), voidedById: 'officer', voidReason: 'mistake' } });
    const snapshot = await loadSnapshot('night2');
    expect(snapshot?.reserves['1']).toEqual([{ user: 'ana', char: 'ana Main', kind: 'HR', trial: false, class: 'warrior' }]);
    expect(snapshot?.reserves['2']?.map((h) => [h.user, h.kind, h.blocked]).sort()).toEqual([['ana', 'HR', undefined], ['bo', 'HR', undefined]]);
    expect(snapshot?.awards.map((a) => [a.user, a.item, a.voided]).sort()).toEqual([['ana', 1, true], ['bo', 2, false]].sort());
    expect(snapshot?.awards.map((a) => a.key).sort()).toEqual([`site-${live.id}`, `site-${voided.id}`].sort());
    expect(snapshot?.reservesLockAt).toBe(Math.floor((FIRST.getTime() - 120 * 60_000) / 1000));
    // A pair's snapshot never marks a holder blocked from the other night; the add-on subtracts that night's awards.
    expect(Object.values(snapshot?.reserves ?? {}).flat().some((h) => h.blocked)).toBe(false);
  });

  // Review findings: the plan's scenarios the first proof left out.
  it('picks follow the character brought each night, and a win only blocks the character that won', async () => {
    await seed();
    await db.signup.update({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 3, winLimit: 2 } });
    await db.lootAward.create({ data: { raidId: 'night1', itemId: 1, characterId: 'ana-main', characterName: 'ana Main', userId: 'ana', method: 'HR', recordedById: 'officer' } });
    await db.lootAward.create({ data: { raidId: 'night1', itemId: 3, characterId: 'ana-main', characterName: 'ana Main', userId: 'ana', method: 'HR', recordedById: 'officer' } });
    // Night one brings the main, who won item 1 (limit 1) but may take item 3 again (limit 2).
    expect((await put('night1', { characterId: 'ana-main', picks: [1] })).status).toBe(409);
    expect((await put('night1', { characterId: 'ana-main', picks: [3, 2] })).status).toBe(200);
    // Night two brings the alt, who won nothing: the same picks count under the alt there, and item 1 is open to her.
    expect((await loadActiveReserves('night1')).map((r) => r.characterName)).toEqual(['ana Main', 'ana Main']);
    expect((await loadActiveReserves('night2')).map((r) => r.characterName)).toEqual(['ana Alt', 'ana Alt']);
    expect((await put('night2', { characterId: 'ana-alt', picks: [1, 2] })).status).toBe(200);
    const window = (await (await get('night2')).json()) as ReserveWindowData;
    expect(window.targets.find((t) => t.self)?.current).toMatchObject({ characterId: 'ana-alt' });
    expect((await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'night1', userId: 'ana' } } })).characterId).toBe('ana-main');
  });

  it('keeps the picker on the character brought on the viewed night when the stored picks name another', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    await db.signup.update({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    const window = (await (await get('night2')).json()) as ReserveWindowData;
    expect(window.targets.find((t) => t.self)?.current.characterId).toBe('ana-alt');
    // Saving what the window offered changes no sign-up.
    expect((await put('night2', { characterId: 'ana-alt', picks: [1, 2] })).status).toBe(200);
    expect((await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } } })).characterId).toBe('ana-alt');
  });

  it('an officer saves picks for a member who joined only night two after the lock; the member cannot', async () => {
    await seed();
    await db.raid.update({ where: { id: 'night1' }, data: { startsAt: new Date(Date.now() + 60 * 60_000) } });
    await db.signup.create({ data: { raidId: 'night2', userId: 'cy', characterId: 'cy-main', response: 'ACCEPT', source: 'WEB' } });
    as('cy');
    expect((await put('night2', { characterId: 'cy-main', picks: [4] })).status).toBe(409);
    as('officer');
    expect((await put('night2', { characterId: 'cy-main', picks: [4, 5], forUserId: 'cy' })).status).toBe(200);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night1', userId: 'cy' } }))).toEqual([4, 5]);
    expect(items(await loadActiveReserves('night2'))).toEqual([4, 5]);
    expect(await loadActiveReserves('night1')).toEqual([]);
  });

  it('officers list every holder on the pair, including a night-two-only member, without adding them to night one', async () => {
    await seed();
    await db.signup.create({ data: { raidId: 'night2', userId: 'cy', characterId: 'cy-main', response: 'ACCEPT', source: 'WEB' } });
    as('cy');
    await put('night2', { characterId: 'cy-main', picks: [5] });
    expect((await loadActiveReserves('night1')).map((r) => r.userId)).toEqual([]);
    expect((await loadActiveReserves('night1', { stored: true })).map((r) => r.userId)).toEqual(['cy']);
    as('officer');
    expect(((await (await get('night1')).json()) as ReserveWindowData).reserves.map((r) => r.userId)).toEqual(['cy']);
    as('ana');
    expect(((await (await get('night1')).json()) as ReserveWindowData).reserves).toEqual([]);
  });

  // The tier lock orders a save and the handoff; each order is pinned by holding the lock from an outside transaction.
  // Resolves once `n` sessions are blocked by the transaction holding `holder`'s backend, and fails if they never are, so a test
  // releases its outside lock only when the contention it names exists.
  const lockWaiters = async (n: number, holder: number) => {
    for (let i = 0; i < 120; i++) {
      // A second request queues behind the first, so waiters are counted through the chain of blockers back to the holder.
      const { rows } = await pool.query(`WITH RECURSIVE chain(pid) AS (
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))
          UNION SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.datname = current_database())
        SELECT count(*)::int AS n FROM chain`, [holder]);
      if (rows[0].n >= n) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Fewer than ${n} sessions waited on backend ${holder}.`);
  };
  // Holds and requests still open when a test ends, released and drained even if an assertion threw.
  const openHolds: Array<() => Promise<unknown>> = [];
  const pendingRequests: Promise<unknown>[] = [];
  const track = <T,>(request: Promise<T>) => { pendingRequests.push(request); return request; };
  afterEach(async () => {
    for (const release of openHolds.splice(0)) await release();
    await Promise.allSettled(pendingRequests.splice(0));
  });
  const holdTier = async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: (pid: number) => void;
    const ready = new Promise<number>((r) => { locked = r; });
    const tx = db.$transaction(async (t) => {
      await lockReserveTier(t, 'tier');
      const [{ pid }] = await t.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      locked(pid);
      await held;
    }, { timeout: 30_000 });
    const pid = await ready;
    const done = tx.then(() => undefined);
    openHolds.push(async () => { release(); await done.catch(() => undefined); });
    return { release, done, pid };
  };

  it('save first, then delete the first night: the save moves to the surviving night with the other picks', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2, 3] });
    as('bo');
    await put('night1', { characterId: 'bo-main', picks: [4] });
    as('ana');
    const hold = await holdTier();
    const saving = track(put('night1', { characterId: 'ana-main', picks: [5, 6] }));
    await lockWaiters(1, hold.pid);
    as('officer');
    const deleting = track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1')));
    await lockWaiters(2, hold.pid);
    hold.release(); await hold.done;
    const saved = await saving;
    expect(saved.status).toBe(200);
    expect((await deleting).status).toBe(200);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' } }))).toEqual([5, 6]);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2', userId: 'bo' } }))).toEqual([4]);
    expect(await db.reserve.count({ where: { raidId: 'night1' } })).toBe(0);
    // A save to the removed night is refused, and the surviving night is the new home.
    as('ana');
    const stale = await put('night1', { characterId: 'ana-main', picks: [1] });
    expect(stale.status).toBe(404);
    const again = await put('night2', { characterId: 'ana-main', picks: [1, 6] });
    expect(again.status).toBe(200);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' } }))).toEqual([1, 6]);
  });

  it('delete first, then save: the save to the removed night is refused and every pick survives', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2, 3] });
    as('bo');
    await put('night1', { characterId: 'bo-main', picks: [4] });
    as('officer');
    const hold = await holdTier();
    const deleting = track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1')));
    await lockWaiters(1, hold.pid);
    as('ana');
    const saving = track(put('night1', { characterId: 'ana-main', picks: [5, 6] }));
    await lockWaiters(2, hold.pid);
    hold.release(); await hold.done;
    expect((await deleting).status).toBe(200);
    expect((await saving).status).toBe(404);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' } }))).toEqual([1, 2, 3]);
    expect(items(await db.reserve.findMany({ where: { raidId: 'night2', userId: 'bo' } }))).toEqual([4]);
  });

  it('a pick chosen as Reserve 2 with Reserve 1 empty stays Reserve 2 after saving and reopening', async () => {
    await seed({ count: 3 });
    expect((await put('night1', { characterId: 'ana-main', picks: [4], slots: [1] })).status).toBe(200);
    expect((await stored('night1')).map((r) => [r.kind, r.itemId])).toEqual([['SR', 4]]);
    const window = (await (await get('night2')).json()) as ReserveWindowData;
    expect(window.targets.find((t) => t.self)?.current.slots).toEqual([null, 4, null]);
    expect((await put('night1', { characterId: 'ana-main', picks: [4, 5], slots: [1, 0] })).status).toBe(200);
    expect((await stored('night1')).map((r) => [r.kind, r.itemId])).toEqual([['HR', 5], ['SR', 4]]);
    for (const slots of [[1], [0, 0], [9, 8], 'x']) expect((await put('night1', { characterId: 'ana-main', picks: [4, 5], slots })).status).toBe(400);
    expect((await stored('night1')).map((r) => [r.kind, r.itemId])).toEqual([['HR', 5], ['SR', 4]]);
  });

  it('a malformed picks value is a 400 that leaves the stored picks untouched', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    for (const picks of ['1,2', { a: 1 }, [1, 'x'], null, [1, 1.5]]) {
      expect((await put('night1', { characterId: 'ana-main', picks, hr: null, sr: null })).status).toBe(400);
    }
    expect((await stored('night1')).map((r) => r.itemId)).toEqual([1, 2]);
  });

  it('a count edit that waited on the tier lock judges the count another edit set meanwhile, not the one it first read', async () => {
    await seed({ count: 2 });
    let locked!: (pid: number) => void;
    const ready = new Promise<number>((r) => { locked = r; });
    const other = db.$transaction(async (tx) => {
      await lockReserveTier(tx, 'tier');
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      locked(pid);
      await lockWaiters(1, pid);
      await tx.raid.updateMany({ data: { reserveCount: 5 } });
      await tx.reserve.createMany({ data: [1, 2, 3, 4].map((itemId, i) => ({ raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId, kind: (['HR', 'SR', 'SLOT_3', 'SLOT_4'] as const)[i] })) });
    }, { timeout: 20_000 });
    await ready;
    const waiting = track(setReserveSettings('night1', { count: 3 }));
    await other;
    const result = await waiting;
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect((await db.raid.findUniqueOrThrow({ where: { id: 'night1' } })).reserveCount).toBe(5);
    expect(await db.reserve.count({ where: { raidId: 'night1' } })).toBe(4);
  });

  it('removing an alt keeps the shared picks under the main; a single-night raid still drops them with the character', async () => {
    await seed();
    await db.signup.updateMany({ where: { userId: 'ana' }, data: { characterId: 'ana-alt' } });
    await put('night1', { characterId: 'ana-alt', picks: [1, 2] });
    await db.raid.create({ data: { id: 'solo', name: 'Solo', startsAt: new Date('2099-07-01T20:00:00Z'), locksAt: new Date('2099-07-01T20:00:00Z'), requirements: {}, templateId: 'tier', postedAt: new Date('2099-05-01'), reserveCount: 2 } });
    await db.signup.create({ data: { raidId: 'solo', userId: 'ana', characterId: 'ana-alt', response: 'ACCEPT', source: 'WEB' } });
    await db.reserve.create({ data: { raidId: 'solo', userId: 'ana', characterId: 'ana-alt', itemId: 3, kind: 'HR' } });
    expect((await removeCharacter('ana', 'ana-alt')).status).toBe(200);
    expect((await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, select: { characterId: true, itemId: true }, orderBy: { itemId: 'asc' } })))
      .toEqual([{ characterId: 'ana-main', itemId: 1 }, { characterId: 'ana-main', itemId: 2 }]);
    expect(await db.reserve.count({ where: { raidId: 'solo' } })).toBe(0);
  });

  it('a blocked pick saved under another character stays through an unchanged save and an edit of another slot', async () => {
    await seed({ count: 3 });
    await db.signup.updateMany({ where: { userId: 'ana' }, data: { characterId: 'ana-alt' } });
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 3, blocked: true } });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 3, kind: 'SR' } });
    const window = (await (await get('night2')).json()) as ReserveWindowData;
    expect(window.targets.find((t) => t.self)?.current).toMatchObject({ characterId: 'ana-alt', savedCharacterId: 'ana-main', slots: [null, 3, null] });
    expect((await put('night2', { characterId: 'ana-alt', picks: [3], slots: [1] })).status).toBe(200);
    expect(await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, select: { characterId: true, itemId: true, kind: true } })).toEqual([{ characterId: 'ana-main', itemId: 3, kind: 'SR' }]);
    // The compact form keeps the stored number; an explicit move to Reserve 1 is refused and leaves the row alone.
    expect((await put('night2', { characterId: 'ana-alt', picks: [3] })).status).toBe(200);
    const moved = await put('night2', { characterId: 'ana-alt', picks: [3], slots: [0] });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as { error: string }).error).toBe('A blocked item can stay only in the reserve it was saved in.');
    expect(await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, select: { characterId: true, itemId: true, kind: true } })).toEqual([{ characterId: 'ana-main', itemId: 3, kind: 'SR' }]);
    expect((await put('night2', { characterId: 'ana-alt', picks: [3, 1], slots: [1, 0] })).status).toBe(200);
    expect((await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, select: { characterId: true, itemId: true, kind: true }, orderBy: { kind: 'asc' } })))
      .toEqual([{ characterId: 'ana-alt', itemId: 1, kind: 'HR' }, { characterId: 'ana-main', itemId: 3, kind: 'SR' }]);
    // A real switch back to the other character is the explicit way a blocked pick goes.
    expect((await put('night2', { characterId: 'ana-main', picks: [1], confirm: true })).status).toBe(200);
    expect(await db.reserve.count({ where: { raidId: 'night1', userId: 'ana', itemId: 3 } })).toBe(0);
  });

  it('a blocked pick saved past a lowered count keeps the number it is shown under through reopening, a wrong-number save, a removal above it and its own removal', async () => {
    await seed({ count: 3 });
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 3, blocked: true } });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 1, kind: 'HR' } });
    const blockedRow = await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 3, kind: 'SLOT_3' } });
    expect(await setReserveSettings('night2', { count: 2 })).toEqual({ ok: true });
    const stored = () => db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, select: { id: true, itemId: true, kind: true }, orderBy: { itemId: 'asc' } });
    const shownSlots = async (night: string) => ((await (await get(night)).json()) as ReserveWindowData).targets.find((t) => t.self)?.current.slots;
    expect(await shownSlots('night1')).toEqual([1, 3]);
    expect(await shownSlots('night2')).toEqual([1, 3]);
    // The picker sends the number it showed; another number for the blocked pick is a move and changes nothing.
    const moved = await put('night1', { characterId: 'ana-main', picks: [3, 1], slots: [0, 1] });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as { error: string }).error).toBe('A blocked item can stay only in the reserve it was saved in.');
    expect(await stored()).toEqual([{ id: expect.any(String), itemId: 1, kind: 'HR' }, { id: blockedRow.id, itemId: 3, kind: 'SLOT_3' }]);
    // Removing Reserve 1 leaves the blocked pick in Reserve 2, the same row.
    expect((await put('night2', { characterId: 'ana-main', remove: [{ slot: 0, itemId: 1 }] })).status).toBe(200);
    expect(await stored()).toEqual([{ id: blockedRow.id, itemId: 3, kind: 'SR' }]);
    expect(await shownSlots('night1')).toEqual([null, 3]);
    // An unchanged save from the number it is shown under keeps it there, and a pick can join in Reserve 1.
    expect((await put('night1', { characterId: 'ana-main', picks: [3, 1], slots: [1, 0] })).status).toBe(200);
    expect(await stored()).toEqual([{ id: expect.any(String), itemId: 1, kind: 'HR' }, { id: blockedRow.id, itemId: 3, kind: 'SR' }]);
    // A pick saved past the count is removed by the number it is shown under.
    await db.reserve.update({ where: { id: blockedRow.id }, data: { kind: 'SLOT_3' } });
    expect((await put('night2', { characterId: 'ana-main', remove: [{ slot: 1, itemId: 3 }] })).status).toBe(200);
    expect(await stored()).toEqual([{ id: expect.any(String), itemId: 1, kind: 'HR' }]);
    // A stale click naming another item in that number removes nothing.
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 3, kind: 'SLOT_3' } });
    expect((await put('night2', { characterId: 'ana-main', remove: [{ slot: 1, itemId: 1 }] })).status).toBe(200);
    expect((await stored()).map((r) => r.itemId)).toEqual([1, 3]);
  });

  it('an unblocked pick saved past a lowered count keeps its row, setter and timestamp through an unchanged save', async () => {
    await seed({ count: 3 });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 2, kind: 'SLOT_3', setById: 'officer-1' } });
    expect(await setReserveSettings('night1', { count: 2 })).toEqual({ ok: true });
    const before = await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' } });
    expect(before).toHaveLength(1);
    expect((await put('night1', { characterId: 'ana-main', picks: [2], slots: [0] })).status).toBe(200);
    expect(await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' } })).toEqual([{ ...before[0], kind: 'HR' }]);
  });

  it('an unblocked pick saved past a lowered count keeps its row through an unchanged compact save that names no numbers', async () => {
    await seed({ count: 3 });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 2, kind: 'SLOT_3', setById: 'officer-1' } });
    expect(await setReserveSettings('night1', { count: 2 })).toEqual({ ok: true });
    const before = await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' } });
    expect((await put('night1', { characterId: 'ana-main', picks: [2] })).status).toBe(200);
    expect(await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' } })).toEqual([{ ...before[0], kind: 'HR' }]);
  });

  it('picks saved under the character brought on night one stay the same rows when night two saves them unchanged under another character', async () => {
    await seed();
    expect((await put('night1', { characterId: 'ana-main', picks: [1, 2], slots: [0, 1] })).status).toBe(200);
    const before = await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, orderBy: { kind: 'asc' } });
    await db.signup.update({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    expect((await put('night2', { characterId: 'ana-alt', picks: [1, 2], slots: [0, 1] })).status).toBe(200);
    const after = await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, orderBy: { kind: 'asc' } });
    expect(after).toEqual(before);
    // Each night still counts the picks for the character brought there.
    expect((await loadActiveReserves('night1')).map((r) => r.characterName)).toEqual(['ana Main', 'ana Main']);
    expect((await loadActiveReserves('night2')).map((r) => r.characterName)).toEqual(['ana Alt', 'ana Alt']);
  });

  it('a single night rebinds an unchanged pick to the character brought now, as the same row: after the other night is deleted, and in an older pair', async () => {
    await seed();
    await db.signup.update({ where: { raidId_userId: { raidId: 'night1', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    expect((await put('night1', { characterId: 'ana-alt', picks: [1, 2], slots: [0, 1] })).status).toBe(200);
    const kept = await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, orderBy: { kind: 'asc' } });
    // The alt's night is deleted; the pick moves to the main's night, which is now alone.
    as('officer');
    expect((await DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1'))).status).toBe(200);
    as('ana');
    const handed = await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' }, orderBy: { kind: 'asc' } });
    // Right after the deletion, with no save in between, the rows already name the main brought to the surviving night.
    expect(handed.map((r) => r.id)).toEqual(kept.map((r) => r.id));
    expect(handed.map((r) => r.characterId)).toEqual(['ana-main', 'ana-main']);
    expect((await loadActiveReserves('night2')).map((r) => r.characterName)).toEqual(['ana Main', 'ana Main']);
    expect((await put('night2', { characterId: 'ana-main', picks: [1, 2], slots: [0, 1] })).status).toBe(200);
    const survivors = await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' }, orderBy: { kind: 'asc' } });
    expect(survivors.map(({ characterId, itemId }) => ({ characterId, itemId }))).toEqual([{ characterId: 'ana-main', itemId: 1 }, { characterId: 'ana-main', itemId: 2 }]);
    expect(survivors.map((r) => r.id)).toEqual(kept.map((r) => r.id));
    expect(survivors.map((r) => r.updatedAt)).toEqual(handed.map((r) => r.updatedAt));

    await seed({ shared: false });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-alt', itemId: 4, kind: 'HR', setById: 'officer' } });
    const older = await db.reserve.findFirstOrThrow({ where: { raidId: 'night1', userId: 'ana' } });
    expect((await put('night1', { characterId: 'ana-main', picks: [4], slots: [0] })).status).toBe(200);
    expect(await db.reserve.findFirstOrThrow({ where: { raidId: 'night1', userId: 'ana' } })).toEqual({ ...older, characterId: 'ana-main' });
  });

  it('deleting the first night puts a blocked pick under the character brought to the surviving night too, before any save', async () => {
    await seed();
    await db.signup.update({ where: { raidId_userId: { raidId: 'night1', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    expect((await put('night1', { characterId: 'ana-alt', picks: [1, 2], slots: [0, 1] })).status).toBe(200);
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 2, blocked: true } });
    const before = await db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, orderBy: { itemId: 'asc' } });
    as('officer');
    expect((await DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1'))).status).toBe(200);
    const handed = await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' }, orderBy: { itemId: 'asc' } });
    expect(handed.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(handed.map(({ itemId, characterId }) => ({ itemId, characterId }))).toEqual([{ itemId: 1, characterId: 'ana-main' }, { itemId: 2, characterId: 'ana-main' }]);
    // The unused alt can go without taking the picks with it.
    expect((await removeCharacter('ana', 'ana-alt')).status).toBe(200);
    expect(await db.reserve.count({ where: { raidId: 'night2', userId: 'ana' } })).toBe(2);
  });

  it('deleting the follow-up night leaves the picks on the first night under the character brought there, before any save', async () => {
    await seed();
    await db.signup.update({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    expect((await put('night2', { characterId: 'ana-alt', picks: [1, 2], slots: [0, 1] })).status).toBe(200);
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 2, blocked: true } });
    as('bo');
    expect((await put('night1', { characterId: 'bo-main', picks: [4] })).status).toBe(200);
    const boBefore = await db.reserve.findMany({ where: { userId: 'bo' }, orderBy: { id: 'asc' } });
    const before = await db.reserve.findMany({ where: { userId: 'ana' }, orderBy: { itemId: 'asc' } });
    expect(before.map((r) => [r.raidId, r.characterId])).toEqual([['night1', 'ana-alt'], ['night1', 'ana-alt']]);
    as('officer');
    expect((await DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night2'))).status).toBe(200);
    const after = await db.reserve.findMany({ where: { userId: 'ana' }, orderBy: { itemId: 'asc' } });
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after.map((r) => [r.raidId, r.characterId])).toEqual([['night1', 'ana-main'], ['night1', 'ana-main']]);
    expect((await loadActiveReserves('night1')).map((r) => r.characterName)).toEqual(['ana Main', 'ana Main', 'bo Main']);
    // A holder whose picks were already on the first night under the right character is not rewritten.
    expect(await db.reserve.findMany({ where: { userId: 'bo' }, orderBy: { id: 'asc' } })).toEqual(boBefore);
    expect((await removeCharacter('ana', 'ana-alt')).status).toBe(200);
    expect(await db.reserve.count({ where: { raidId: 'night1', userId: 'ana' } })).toBe(2);
  });

  it.each(['night1', 'night2'])('an older pair night is deleted while the tier is held, leaving the other night\'s picks as they were: %s', async (id) => {
    await seed({ shared: false, count: 2 });
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    await put('night2', { characterId: 'ana-main', picks: [3] });
    const other = id === 'night1' ? 'night2' : 'night1';
    const picksBefore = await db.reserve.findMany({ where: { raidId: other }, orderBy: { id: 'asc' } });
    as('officer');
    const hold = await holdTier();
    const outcome = await Promise.race([
      track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx(id))).then((r) => r.status),
      new Promise<string>((r) => setTimeout(() => r('waited on the tier lock'), 3_000)),
    ]);
    hold.release(); await hold.done;
    expect(outcome).toBe(200);
    expect(await db.reserve.findMany({ where: { raidId: other }, orderBy: { id: 'asc' } })).toEqual(picksBefore);
  });

  // Both deletions are queued on the tier lock; the one that runs second reads the pair after the first and must not hand picks to a night that is gone.
  it.each([['follow-up first', 'night2', 'night1'], ['first night first', 'night1', 'night2']])('both nights deleted together, %s: both succeed with no false recorded-loot refusal', async (_name, firstId, secondId) => {
    await seed();
    expect((await put('night1', { characterId: 'ana-main', picks: [1, 2] })).status).toBe(200);
    as('officer');
    const hold = await holdTier();
    const first = track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx(firstId)));
    await lockWaiters(1, hold.pid);
    const second = track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx(secondId)));
    await lockWaiters(2, hold.pid);
    hold.release(); await hold.done;
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(await db.raid.count({ where: { id: { in: ['night1', 'night2'] } } })).toBe(0);
  });

  it('a character removed while the first night is being deleted does not fail the handoff: the picks go to the main', async () => {
    await seed();
    await db.character.create({ data: { id: 'ana-third', userId: 'ana', name: 'ana Third', isMain: false, raidRole: 'HEALER', class: 'PRIEST', spec: 'Sample' } });
    await db.signup.update({ where: { raidId_userId: { raidId: 'night2', userId: 'ana' } }, data: { characterId: 'ana-alt' } });
    await db.reserve.createMany({ data: [1, 2].map((itemId, i) => ({ raidId: 'night1', userId: 'ana', characterId: 'ana-third', itemId, kind: i ? 'SR' : 'HR', setById: 'officer' })) });
    // An outside transaction is removing the character brought to night two when the delete reads it.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: (pid: number) => void;
    const ready = new Promise<number>((r) => { locked = r; });
    const removing = db.$transaction(async (t) => {
      await t.character.delete({ where: { id: 'ana-alt' } });
      const [{ pid }] = await t.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      locked(pid);
      await held;
    }, { timeout: 30_000 });
    openHolds.push(async () => { release(); await removing.catch(() => undefined); });
    const pid = await ready;
    as('officer');
    const deleting = track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1')));
    await lockWaiters(1, pid);
    release(); await removing;
    expect((await deleting).status).toBe(200);
    const handed = await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' }, orderBy: { itemId: 'asc' } });
    expect(handed.map(({ itemId, characterId }) => ({ itemId, characterId }))).toEqual([{ itemId: 1, characterId: 'ana-main' }, { itemId: 2, characterId: 'ana-main' }]);
  });

  // The alt both saved the picks and is brought to night two. removeCharacter locks the picks, then the character; the handoff takes them in that order, so neither request can deadlock the other.
  describe.each([['removal first', true, false], ['delete first', false, false], ['last character, removal first', true, true], ['last character, delete first', false, true]])('the character that saved the picks is removed while night one is deleted: %s', (_name, removalFirst, onlyCharacter) => {
    it('both succeed, with no failed write', async () => {
      await seed();
      const saver = onlyCharacter ? 'ana-main' : 'ana-alt';
      if (onlyCharacter) await db.character.delete({ where: { id: 'ana-alt' } });
      else await db.signup.updateMany({ where: { userId: 'ana' }, data: { characterId: 'ana-alt' } });
      expect((await put('night1', { characterId: saver, picks: [1, 2], slots: [0, 1] })).status).toBe(200);
      const ids = (await db.reserve.findMany({ where: { userId: 'ana' }, orderBy: { itemId: 'asc' } })).map((r) => r.id);
      const hold = await (async () => {
        let release!: () => void;
        const held = new Promise<void>((r) => { release = r; });
        let locked!: (pid: number) => void;
        const ready = new Promise<number>((r) => { locked = r; });
        const tx = db.$transaction(async (t) => {
          await t.$queryRaw`SELECT "id" FROM "Reserve" WHERE "userId" = 'ana' FOR UPDATE`;
          const [{ pid }] = await t.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          locked(pid);
          await held;
        }, { timeout: 30_000 });
        const pid = await ready;
        openHolds.push(async () => { release(); await tx.catch(() => undefined); });
        return { release, done: tx, pid };
      })();
      const remove = () => track(removeCharacter('ana', saver));
      as('officer');
      const del = () => track(DELETE(new Request('http://localhost', { method: 'DELETE' }), ctx('night1')));
      const first = removalFirst ? remove() : del();
      await lockWaiters(1, hold.pid);
      // A removal waiting on the held picks has not yet locked its character: an independent key-share lock on it is granted at once.
      if (removalFirst) await expect(db.$queryRaw`SELECT "id" FROM "Character" WHERE "id" = ${saver} FOR KEY SHARE NOWAIT`).resolves.toHaveLength(1);
      const second = removalFirst ? del() : remove();
      await lockWaiters(2, hold.pid);
      hold.release(); await hold.done;
      const [removed, deleted] = removalFirst ? [await first, await second] : [await second, await first];
      expect((removed as { status: number }).status).toBe(200);
      expect((deleted as Response).status).toBe(200);
      const after = await db.reserve.findMany({ where: { raidId: 'night2', userId: 'ana' }, orderBy: { itemId: 'asc' } });
      // Removal first rehomes the picks to the main before the handoff reads them; a removal after the handoff finds a single night, whose picks go with the character.
      if (onlyCharacter) {
        // Nothing is left to rehome to: the picks go with the member's only character, in either order.
        expect(after).toEqual([]);
      } else if (removalFirst) {
        expect(after.map((r) => r.id)).toEqual(ids);
        expect(after.map((r) => r.characterId)).toEqual(['ana-main', 'ana-main']);
      } else {
        expect(after).toEqual([]);
      }
    });
  });

  it('two picks saved past a lowered count show in their stored order on both nights, save unchanged, and a stale removal writes nothing', async () => {
    await seed({ count: 5 });
    await db.lootReserveSetting.createMany({ data: [{ templateId: 'tier', itemId: 3, blocked: true }, { templateId: 'tier', itemId: 1, blocked: true }] });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 3, kind: 'SLOT_4' } });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 1, kind: 'SLOT_5' } });
    expect(await setReserveSettings('night1', { count: 2 })).toEqual({ ok: true });
    const stored = () => db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, orderBy: { itemId: 'desc' } });
    const before = await stored();
    const shownSlots = async (night: string) => ((await (await get(night)).json()) as ReserveWindowData).targets.find((t) => t.self)?.current.slots;
    // Item 3 was saved under the lower number though item 1 has the lower id.
    expect(await shownSlots('night1')).toEqual([3, 1]);
    expect(await shownSlots('night2')).toEqual([3, 1]);
    const swapped = await put('night1', { characterId: 'ana-main', picks: [1, 3], slots: [0, 1] });
    expect(swapped.status).toBe(409);
    expect(await stored()).toEqual(before);
    // A click naming an item that is not under the number it names removes nothing, and rewrites no survivor.
    expect((await put('night2', { characterId: 'ana-main', remove: [{ slot: 0, itemId: 1 }] })).status).toBe(200);
    expect(await stored()).toEqual(before);
    // An unchanged save from the shown numbers keeps both rows, pins them to those numbers and leaves their timestamps.
    expect((await put('night2', { characterId: 'ana-main', picks: [3, 1], slots: [0, 1] })).status).toBe(200);
    expect(await stored()).toEqual([{ ...before[0], kind: 'HR' }, { ...before[1], kind: 'SR' }]);
  });

  it('switching away from a character while the blocked pick is the only pick: a refused switch leaves the row, a committed one removes it', async () => {
    await seed({ count: 3 });
    await db.signup.updateMany({ where: { userId: 'ana' }, data: { characterId: 'ana-alt' } });
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 3, blocked: true } });
    await db.reserve.create({ data: { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 3, kind: 'SR' } });
    const stored = () => db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, select: { characterId: true, itemId: true, kind: true } });
    const swap = (characterId: string, confirm?: boolean) => switchCharacter(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ characterId, confirm }) }), ctx('night2'));
    // The picker asks for the switch first; a character the member does not own is refused and nothing is cleared.
    expect((await swap('bo-main')).status).toBeGreaterThanOrEqual(400);
    expect(await stored()).toEqual([{ characterId: 'ana-main', itemId: 3, kind: 'SR' }]);
    // Keep at the confirmation changes nothing; a committed switch, even to the character named on the stored row, removes the blocked pick; the picker sends nothing after it.
    const asked = await swap('ana-main');
    expect(asked.status).toBe(409);
    expect(await asked.json()).toMatchObject({ needsConfirm: true });
    expect(await stored()).toEqual([{ characterId: 'ana-main', itemId: 3, kind: 'SR' }]);
    expect((await swap('ana-main', true)).status).toBe(200);
    expect(await stored()).toEqual([]);
  });

  it('removing one item leaves every other row, and a newer item in the clicked slot, untouched', async () => {
    await seed({ count: 3 });
    await db.signup.updateMany({ where: { userId: 'ana' }, data: { characterId: 'ana-alt' } });
    await db.lootReserveSetting.create({ data: { templateId: 'tier', itemId: 3, blocked: true } });
    await db.reserve.createMany({ data: [
      { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 1, kind: 'HR' },
      { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 3, kind: 'SR' },
      // Saved by an officer after the member's window opened.
      { raidId: 'night1', userId: 'ana', characterId: 'ana-main', itemId: 5, kind: 'SLOT_3', setById: 'officer' },
    ] });
    const rows = () => db.reserve.findMany({ where: { raidId: 'night1', userId: 'ana' }, orderBy: { kind: 'asc' } });
    const before = await rows();
    // A newer item took the clicked slot: the request names item 1 in slot 0, so it deletes nothing.
    await db.reserve.updateMany({ where: { itemId: 1 }, data: { itemId: 2 } });
    const swapped = await rows();
    expect((await put('night2', { characterId: 'ana-alt', remove: [{ slot: 0, itemId: 1 }] })).status).toBe(200);
    expect(await rows()).toEqual(swapped);
    await db.reserve.updateMany({ where: { itemId: 2 }, data: { itemId: 1 } });
    expect((await put('night2', { characterId: 'ana-alt', remove: [{ slot: 0, itemId: 1 }] })).status).toBe(200);
    // The other rows keep their id, character, setter and timestamp, not just item and slot.
    expect(await rows()).toEqual(before.filter((r) => r.kind !== 'HR'));
    // The request is a removal only: mixing it with picks is refused and changes nothing.
    for (const bad of [{ remove: [{ slot: 0, itemId: 1 }], picks: [1] }, { remove: [{ slot: 9, itemId: 1 }] }, { remove: [{ slot: 1, itemId: 3 }, { slot: 1, itemId: 4 }] }, { remove: 'x' }, { remove: [{ slot: 0 }] }]) {
      expect((await put('night2', { characterId: 'ana-alt', ...bad })).status).toBe(400);
    }
    expect(await rows()).toEqual(before.filter((r) => r.kind !== 'HR'));
  });

  it('one reminder covers a pair: a member on both nights and one on night two alone are each named once', async () => {
    await seed({ count: 2 });
    await db.signup.create({ data: { raidId: 'night2', userId: 'cy', characterId: 'cy-main', response: 'ACCEPT', source: 'WEB' } });
    as('ana');
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    const now = new Date(FIRST.getTime() - 3 * 60 * 60_000);
    expect((await runTick(now)).reservesReminded).toBe(1);
    const jobs = await db.outboxJob.findMany({ where: { type: 'raid.reserves.remind' } });
    expect(jobs).toHaveLength(1);
    expect((jobs[0].payload as { discordIds: string[] }).discordIds.sort()).toEqual(['d-bo', 'd-cy']);
  });

  it('reads the same snapshot from either night through the officer copy route', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    as('officer');
    const text = async (raidId: string) => {
      const res = await snapshotRoute(new Request('http://localhost'), ctx(raidId));
      expect(res.status).toBe(200);
      const { parts } = (await res.json()) as { parts: string[] };
      expect(parts.length).toBeGreaterThan(0);
      return parts.map((line, i) => { const m = /^BFSNAP1:(\d+)\/(\d+):([\s\S]*)$/.exec(line)!; expect([Number(m[1]), Number(m[2])]).toEqual([i + 1, parts.length]); return m[3]; }).join('');
    };
    const first = await text('night1'), second = await text('night2');
    // The reserves are the same on both nights; each response names its own raid and code.
    const holder = '{user="ana",char="ana Main",kind="HR",trial=false,class="warrior"}';
    for (const [text, raidId, code] of [[first, 'night1', 'PIGHT1'], [second, 'night2', 'PIGHT2']] as const) {
      expect(text).toContain(`raid="${raidId}",code="${code}"`);
      expect(text).toContain(`reserves={[1]={${holder}},[2]={${holder}}},awards={}`);
    }
  });

  it('an award on night one stays spent on night two; a void sent for the wrong night changes nothing, the right night restores the pick', async () => {
    await seed();
    await put('night1', { characterId: 'ana-main', picks: [1, 2] });
    as('officer');
    const award = { type: 'award', id: 'aw-pair-one1', raid: 'night1', boss: 'boss', item: 1, char: 'ana Main', user: 'ana', method: 'HR', roll: null, note: null, sender: 'officer Main' };
    const batch = (raidId: string, ops: Record<string, unknown>[]) => writeOperationBatch({ raidId, operations: ops.map(op), env: 'staging', officerId: 'officer', receivedAt: new Date(), via: 'helper' });
    expect((await batch('night1', [award]))[0]).toMatchObject({ status: 'recorded' });
    const manual = await db.lootAward.create({ data: { raidId: 'night1', itemId: 2, characterId: 'ana-main', characterName: 'ana Main', userId: 'ana', method: 'HR', recordedById: 'officer' } });
    const awards = async () => (await loadSnapshot('night2'))?.awards.map((a) => [a.key, a.item, a.voided]).sort();
    expect(await awards()).toEqual([['aw-pair-one1', 1, false], [`site-${manual.id}`, 2, false]]);

    // The add-on on night two sees both awards, but a void reaching the site for night two names no award of that night.
    const wrong = await batch('night2', [{ type: 'void', id: 'vd-wrong-1', raid: 'night2', key: 'aw-pair-one1', reason: 'mistake' }, { type: 'void', id: 'vd-wrong-2', raid: 'night2', key: `site-${manual.id}`, reason: 'mistake' }]);
    expect(wrong.map((r) => [r.id, r.status])).toEqual([['vd-wrong-1', 'rejected'], ['vd-wrong-2', 'pending']]);
    expect((wrong[0] as { code?: string }).code).toBe('key-conflict');
    expect((await db.lootAward.findMany({ where: { voidedAt: { not: null } } }))).toEqual([]);
    expect(await awards()).toEqual([['aw-pair-one1', 1, false], [`site-${manual.id}`, 2, false]]);
    // Catch-up: night one still lists both awards unvoided with no void waiting; night two owns no award and only holds the stray void.
    const one = await loadCatchup('night1'), two = await loadCatchup('night2');
    expect(one?.awards.map((a) => [a.key, a.voided])).toEqual([['aw-pair-one1', false], [`site-${manual.id}`, false]]);
    expect(one?.voids).toEqual([]);
    expect(two?.awards).toEqual([]);
    expect(two?.voids.map((v) => v.key)).toEqual([`site-${manual.id}`]);

    // On the right night both keys void through the batch, and night two's snapshot lets the resolver offer the picks again.
    expect((await batch('night1', [{ type: 'void', id: 'vd-right-1', raid: 'night1', key: 'aw-pair-one1', reason: 'mistake' }, { type: 'void', id: 'vd-right-2', raid: 'night1', key: `site-${manual.id}`, reason: 'mistake' }])).map((r) => r.status)).toEqual(['voided', 'voided']);
    expect(await awards()).toEqual([['aw-pair-one1', 1, true], [`site-${manual.id}`, 2, true]]);
    expect((await loadCatchup('night1'))?.awards.map((a) => a.voided)).toEqual([true, true]);
    // The stray void stays on night two alone; the right-night void moves nothing onto it.
    const [afterOne, afterTwo] = [await loadCatchup('night1'), await loadCatchup('night2')];
    expect(afterTwo?.awards).toEqual([]);
    expect(afterTwo?.voids.map((v) => v.key)).toEqual([`site-${manual.id}`]);
    expect(afterOne?.voids).toEqual([]);
    const { raidAwards, hrAwards } = await loadLootLogContext('night2');
    const holders = (await loadActiveReserves('night2')).map((r) => ({ userId: r.userId, characterId: r.characterId, itemId: r.itemId, kind: r.kind }));
    expect(resolveDrop(1, holders, raidAwards, hrAwards)).toMatchObject({ mode: 'RESERVE', contenders: [{ userId: 'ana', itemId: 1 }] });
    expect(resolveDrop(2, holders, raidAwards, hrAwards)).toMatchObject({ mode: 'RESERVE', contenders: [{ userId: 'ana', itemId: 2 }] });
  });
});
