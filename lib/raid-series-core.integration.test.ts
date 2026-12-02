import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: '100000000000000009', role: 'officer', name: 'Sample' }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: () => {} }));
import { POST } from '@/app/api/raids/route';
import { PATCH } from '@/app/api/raids/[id]/route';
import { POST as postSeries } from '@/app/api/raid-series/route';
import { PATCH as patchSeries } from '@/app/api/raid-series/[id]/route';
import { GUILD_TIMEZONE } from './config';
import { zonedParts } from './time';
import { generateInstances } from './tick';

// A recurring raid's core list and lock-in hours (#618, decisions 12 and 18, critique findings 5
// and 11), on a real PostgreSQL.
// RAID_SERIES_CORE_INTEGRATION=1 npx vitest run lib/raid-series-core.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;

describe.skipIf(process.env.RAID_SERIES_CORE_INTEGRATION !== '1')('series core lists on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=series_core_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/series_core_test` });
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

  // One Healer slot. Raiders 1 (Healer c1) and 2 (Healer c2); 9 an officer. Series s1 has four
  // raids a week apart in 2099: r1 to r4, with r3 detached.
  const DATES = ['2099-11-04', '2099-11-11', '2099-11-18', '2099-11-25'];
  const form = (date: string) => ({ templateId: 'tmpl', date, time: '19:00', durationMin: 180, requirements: { tank: 0, healer: 1, dps: 0 }, notes: '' });
  const seriesBody = { templateId: 'tmpl', weekday: 3, startTime: '19:00', durationMin: 180, horizonWeeks: 1 };
  const raidIds: string[] = [];
  const setup = async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "RaidSeries", "OutboxJob" CASCADE');
    await db.raidTemplate.create({ data: { id: 'tmpl', name: 'Sample Keep', short: 'SK', size: 1, requirements: { tank: 0, healer: 1, dps: 0 } } });
    for (const n of [1, 2, 9]) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: n === 9 ? 'OFFICER' : 'MEMBER', rank: n === 9 ? 'OFFICER' : 'RAIDER', inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample N${'abcdefghij'[n]}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank: n === 9 ? 'OFFICER' : 'RAIDER' } } } });
    }
    await db.raidSeries.create({ data: { id: 's1', ...seriesBody, createdById: 'u9', lockInHours: 36, core: { create: { characterId: 'c1', userId: 'u1' } } } });
    raidIds.length = 0;
    for (const date of DATES) {
      const res = await POST(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ ...form(date), core: ['c1'], lockInHours: 36 }) }));
      expect(res.status).toBe(201);
      raidIds.push((await res.json()).id);
    }
    await db.raid.updateMany({ where: { id: { in: raidIds } }, data: { seriesId: 's1' } });
    await db.raid.update({ where: { id: raidIds[2] }, data: { detached: true } });
  };
  beforeEach(setup);

  const editRaid = async (n: number, body: Record<string, unknown>) => {
    const res = await PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form(DATES[n]), core: ['c1'], ...body }) }), { params: Promise.resolve({ id: raidIds[n] }) });
    return { status: res.status, body: await res.json() };
  };
  const editSeries = async (body: Record<string, unknown>) => {
    const res = await patchSeries(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 's1' }) });
    return { status: res.status, body: await res.json() };
  };
  const coreOf = async (raidId: string) => (await db.raidCore.findMany({ where: { raidId }, orderBy: { characterId: 'asc' } })).map((c) => c.characterId);
  const lists = () => Promise.all(raidIds.map(coreOf));
  const seriesList = async () => (await db.raidSeriesCore.findMany({ where: { seriesId: 's1' } })).map((c) => c.characterId);
  const answer = (raidId: string, n: number, data: Partial<Prisma.SignupUncheckedUpdateInput>) =>
    db.signup.upsert({ where: { raidId_userId: { raidId, userId: `u${n}` } }, create: { raidId, userId: `u${n}`, source: 'WEB', ...data } as Prisma.SignupUncheckedCreateInput, update: data });
  const row = (raidId: string, n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId, userId: `u${n}` } } });

  it('a series with a core list and 36 lock-in hours makes raids carrying both', async () => {
    const res = await postSeries(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ ...seriesBody, core: ['c2'], lockInHours: 36 }) }));
    expect(res.status).toBe(201);
    const { id: seriesId, generated } = await res.json();
    expect(generated).toBeGreaterThan(0);
    const made = await db.raid.findMany({ where: { seriesId }, select: { lockInHours: true, core: { select: { characterId: true } } } });
    expect(made).toHaveLength(generated);
    for (const raid of made) expect(raid).toEqual({ lockInHours: 36, core: [{ characterId: 'c2' }] });
  });

  it('refuses a series core list that breaks the rules, and a lock-in later than sign-ups close', async () => {
    const bad = (extra: Record<string, unknown>) => postSeries(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ ...seriesBody, ...extra }) }));
    expect((await bad({ core: ['missing'] })).status).toBe(400);
    expect((await bad({ lockInHours: 1 })).status).toBe(400);
    expect(await db.raidSeries.count()).toBe(1);
  });

  it('a series edit of lock-in hours moves owned raids and leaves detached ones alone', async () => {
    expect((await editSeries({ lockInHours: 48 })).status).toBe(200);
    expect(await db.raidSeries.findUniqueOrThrow({ where: { id: 's1' } })).toMatchObject({ lockInHours: 48 });
    const hours = await Promise.all(raidIds.map(async (rid) => (await db.raid.findUniqueOrThrow({ where: { id: rid } })).lockInHours));
    expect(hours).toEqual([48, 48, 36, 48]);
  });

  it('This raid only changes one raid and leaves it attached', async () => {
    expect((await editRaid(1, { core: ['c2'], coreScope: 'this' })).status).toBe(200);
    expect(await lists()).toEqual([['c1'], ['c2'], ['c1'], ['c1']]);
    expect(await seriesList()).toEqual(['c1']);
    expect(await db.raid.findUniqueOrThrow({ where: { id: raidIds[1] } })).toMatchObject({ seriesId: 's1', detached: false });
  });

  it('refuses a list change on a series raid without a scope, changing nothing', async () => {
    for (const over of [{}, { coreScope: 'all' }]) {
      const res = await editRaid(1, { core: ['c2'], ...over });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/this raid only or to this and future raids/);
    }
    expect(await lists()).toEqual([['c1'], ['c1'], ['c1'], ['c1']]);
    // An unchanged list needs none.
    expect((await editRaid(1, { core: ['c1'], notes: '' })).status).toBe(200);
  });

  it('This and future raids from the middle changes it, the later raids (a detached one too), and the series list; earlier raids keep theirs', async () => {
    // A later raid already cancelled is left alone.
    await db.raid.update({ where: { id: raidIds[3] }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
    expect((await editRaid(1, { core: ['c2'], coreScope: 'future' })).status).toBe(200);
    expect(await lists()).toEqual([['c1'], ['c2'], ['c2'], ['c1']]);
    expect(await seriesList()).toEqual(['c2']);
    expect(await db.raid.findUniqueOrThrow({ where: { id: raidIds[2] } })).toMatchObject({ detached: true });
    expect(await db.raid.findUniqueOrThrow({ where: { id: raidIds[1] } })).toMatchObject({ detached: false });
    // A raid the series makes afterwards carries the new list.
    expect(await generateInstances(new Date(), [], 's1')).toBeGreaterThan(0);
    const made = await db.raid.findMany({ where: { seriesId: 's1', id: { notIn: raidIds } }, select: { core: { select: { characterId: true } } } });
    expect(made.length).toBeGreaterThan(0);
    for (const raid of made) expect(raid.core).toEqual([{ characterId: 'c2' }]);
  });

  it('a series form change applies from the next raid that has not started, leaving started, cancelled and done raids alone', async () => {
    const past = (suffix: string, data: { startsAt: Date; durationMin: number; locksAt: Date; status: 'LOCKED' | 'DONE' }) => db.raid.create({ data: { ...data, id: `old-${suffix}`, name: suffix, templateId: 'tmpl', seriesId: 's1', requirements: { tank: 0, healer: 1, dps: 0 }, locksAt: data.startsAt, core: { create: { characterId: 'c1', userId: 'u1' } } } });
    const hour = 3600_000;
    await past('started', { startsAt: new Date(Date.now() - hour), durationMin: 180, locksAt: new Date(), status: 'LOCKED' });
    await past('done', { startsAt: new Date(Date.now() - 48 * hour), durationMin: 180, locksAt: new Date(), status: 'DONE' });
    await db.raid.update({ where: { id: raidIds[3] }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
    expect((await editSeries({ core: ['c2'] })).status).toBe(200);
    expect(await lists()).toEqual([['c2'], ['c2'], ['c2'], ['c1']]);
    expect(await coreOf('old-started')).toEqual(['c1']);
    expect(await coreOf('old-done')).toEqual(['c1']);
    expect(await seriesList()).toEqual(['c2']);
  });

  it('applies the core-list rules on each raid: an unanswered character removed frees its slot, a Tentative one goes to stand-by', async () => {
    // r2: c1 holds the Healer slot unanswered and u2 waits. r4: u1 is Tentative with c1, in the slot, and u2 waits.
    await answer(raidIds[1], 2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
    await answer(raidIds[3], 1, { response: 'TENTATIVE', standing: 'ROSTER', characterId: 'c1', queuedAt: new Date() });
    await answer(raidIds[3], 2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
    const res = await editRaid(1, { core: [], coreScope: 'future' });
    expect(res.status).toBe(200);
    expect(res.body.warnings).toContainEqual(expect.objectContaining({ kind: 'tentative_removed', characterId: 'c1' }));
    expect(await row(raidIds[1], 2)).toMatchObject({ standing: 'ROSTER' });
    expect(await row(raidIds[3], 1)).toMatchObject({ response: 'TENTATIVE', standing: 'BENCH' });
    expect(await row(raidIds[3], 2)).toMatchObject({ standing: 'ROSTER' });
    expect(await db.outboxJob.count({ where: { type: 'raid.slot.given' } })).toBe(2);
  });

  it('a raid cancelled while the edit runs is left alone', async () => {
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE "Raid" SET "cancelledAt" = now(), status = 'CANCELLED' WHERE id = $1`, [raidIds[3]]);
      // The edit reads the last raid as open, then waits on its row until the cancel commits.
      const edit = editRaid(1, { core: ['c2'], coreScope: 'future' });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await other.query('COMMIT');
      expect((await edit).status).toBe(200);
    } finally {
      other.release();
    }
    expect(await lists()).toEqual([['c1'], ['c2'], ['c2'], ['c1']]);
  });

  it('a raid that starts while the edit waits on it is left alone', async () => {
    const startsAt = new Date(Date.now() + 2000);
    await db.raid.create({ data: { id: 'soon', name: 'soon', startsAt, locksAt: startsAt, durationMin: 180, templateId: 'tmpl', seriesId: 's1', requirements: { tank: 0, healer: 1, dps: 0 }, core: { create: { characterId: 'c1', userId: 'u1' } } } });
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE "Raid" SET notes = 'held' WHERE id = 'soon'`);
      const edit = editSeries({ core: ['c2'] });
      await new Promise((resolve) => setTimeout(resolve, 3500));
      await other.query('COMMIT');
      expect((await edit).status).toBe(200);
    } finally {
      other.release();
    }
    expect(await coreOf('soon')).toEqual(['c1']);
    expect(await lists()).toEqual([['c2'], ['c2'], ['c2'], ['c2']]);
  });

  it.each(['this', 'future'])('an edit with scope %s refuses a raid that starts while it waits on the raid row', async (coreScope) => {
    const startsAt = new Date(Date.now() + 2000);
    const p = zonedParts(startsAt, GUILD_TIMEZONE);
    const pad = (n: number) => String(n).padStart(2, '0');
    await db.raid.create({ data: { id: 'soon', name: 'soon', startsAt, locksAt: startsAt, durationMin: 180, templateId: 'tmpl', seriesId: 's1', requirements: { tank: 0, healer: 1, dps: 0 }, core: { create: { characterId: 'c1', userId: 'u1' } } } });
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE "Raid" SET notes = 'held' WHERE id = 'soon'`);
      const edit = PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form('x'), date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}`, notes: 'held', core: ['c2'], coreScope }) }), { params: Promise.resolve({ id: 'soon' }) });
      await new Promise((resolve) => setTimeout(resolve, 3500));
      await other.query('COMMIT');
      expect((await edit).status).toBe(409);
    } finally {
      other.release();
    }
    expect(await coreOf('soon')).toEqual(['c1']);
    expect(await lists()).toEqual([['c1'], ['c1'], ['c1'], ['c1']]);
    expect(await seriesList()).toEqual(['c1']);
  });

  it('a failure on one raid rolls the whole edit back, messages included', async () => {
    await answer(raidIds[1], 2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
    // Adding c2 to the last raid fails after the earlier raids were already changed.
    await pool.query(`CREATE FUNCTION fail_core() RETURNS trigger AS $$ BEGIN IF NEW."raidId" = '${raidIds[3]}' AND NEW."characterId" = 'c2' THEN RAISE EXCEPTION 'boom'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await pool.query('CREATE TRIGGER fail_core BEFORE INSERT ON "RaidCore" FOR EACH ROW EXECUTE FUNCTION fail_core()');
    try {
      await expect(editRaid(0, { core: ['c2'], coreScope: 'future' })).rejects.toThrow();
    } finally {
      await pool.query('DROP TRIGGER fail_core ON "RaidCore"');
      await pool.query('DROP FUNCTION fail_core()');
    }
    expect(await lists()).toEqual([['c1'], ['c1'], ['c1'], ['c1']]);
    expect(await seriesList()).toEqual(['c1']);
    expect(await row(raidIds[1], 2)).toMatchObject({ standing: 'BENCH' });
    expect(await db.outboxJob.count({ where: { type: 'raid.slot.given' } })).toBe(0);
  });
});
