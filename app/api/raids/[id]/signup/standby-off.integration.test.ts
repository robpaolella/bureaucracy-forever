import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
import { PUT as WEB } from './route';
import { PATCH as EDIT } from '../route';
import { GET as RAID } from '@/app/api/bot/raids/[id]/route';
import { POST as RESPOND } from '@/app/api/bot/raids/[id]/respond/route';
import { POST as BENCH } from '@/app/api/bot/raids/[id]/bench/route';
import { moveSignup } from '@/lib/character-switch';
import { raidToInput } from '@/lib/raids';

// A raid with stand-by off (SYNC-SPEC §7, Stand-by off, #868) on the web and in Discord, on a real PostgreSQL.
// STANDBY_ANSWERS_INTEGRATION=1 npx vitest run 'app/api/raids/[id]/signup/standby-off.integration.test.ts'
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const SECRET = 'standby-off-test-secret';
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
// One slot per role, so the second Accept in a role waits.
const ONE_EACH = { tank: 1, healer: 1, dps: 1 };
const CORE_ONLY = "This raid is core list only. Ask an officer if you'd like to join.";

describe.skipIf(process.env.STANDBY_ANSWERS_INTEGRATION !== '1')('stand-by off on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    const started = await startTestDatabase('standby_off_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/standby_off_test`, max: 20 });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  // Raiders 1–5 (healer mains), 9 an officer. The raid has stand-by off unless a test turns it on.
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob", "BotRequest" CASCADE');
    state.session = null;
    for (const n of [1, 2, 3, 4, 5, 9]) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: n === 9 ? 'OFFICER' : 'MEMBER', rank: n === 9 ? 'OFFICER' : 'RAIDER', inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample${n}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true } } } });
    }
    await db.raidTemplate.create({ data: { id: 't1', name: 'Sample template', short: 'ST', size: 3, requirements: ONE_EACH } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    await db.raid.create({ data: { id: 'raid', name: 'Sample raid', templateId: 't1', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: ONE_EACH, discordThreadId: 'thread', standbyAllowed: false } });
  });

  const web = async (n: number, body: Record<string, unknown>, as = n) => {
    state.session = { discordId: id(as), role: as === 9 ? 'officer' : 'member' };
    return WEB(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid' }) });
  };
  const bot = (route: typeof RESPOND, n: number, body: Record<string, unknown> = {}) => route(new Request('http://localhost', {
    method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ discordId: id(n), ...body }),
  }), { params: Promise.resolve({ id: 'raid' }) });
  /** An officer's Edit raid save, with the raid's own fields and `over`. */
  const edit = async (over: Record<string, unknown>) => {
    state.session = { discordId: id(9), role: 'officer' };
    const r = await db.raid.findUniqueOrThrow({ where: { id: 'raid' } });
    const form = raidToInput({ templateId: r.templateId, startsAt: r.startsAt.toISOString(), locksAt: r.locksAt.toISOString(), durationMin: r.durationMin, requirements: r.requirements as typeof ONE_EACH, notes: r.notes, standbyAllowed: r.standbyAllowed });
    return EDIT(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form, ...over }) }), { params: Promise.resolve({ id: 'raid' }) });
  };
  const row = (n: number) => db.signup.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, characterId: `c${n}`, source: 'WEB', ...data } });
  const given = () => db.outboxJob.findMany({ where: { type: 'raid.slot.given' } }).then((jobs) => jobs.map((j) => j.payload));
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const setStandby = (standbyAllowed: boolean) => db.raid.update({ where: { id: 'raid' }, data: { standbyAllowed } });

  it('reads as allowed on a raid made without the setting (the column defaults to on)', async () => {
    await pool.query(`INSERT INTO "Raid" ("id", "name", "startsAt", "locksAt", "requirements", "updatedAt") VALUES ('old', 'Old raid', now() + interval '3 days', now() + interval '2 days', '{}', now())`);
    expect(await db.raid.findUniqueOrThrow({ where: { id: 'old' }, select: { standbyAllowed: true } })).toEqual({ standbyAllowed: true });
  });

  it('refuses a new Accept or Tentative from someone not on the core list, on the web, /respond and /bench, and changes nothing', async () => {
    await seed(4, { standing: 'ROSTER', response: 'ABSENT' });
    const before = await db.signup.findMany({ orderBy: { id: 'asc' } });
    const refusals = [
      await web(1, { response: 'accept' }),
      await web(1, { response: 'tentative' }),
      await web(4, { response: 'accept' }),
    ];
    for (const res of refusals) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: CORE_ONLY });
    }
    for (const res of [await bot(RESPOND, 2, { response: 'ACCEPT' }), await bot(RESPOND, 2, { response: 'TENTATIVE' }), await bot(BENCH, 3)]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ reason: CORE_ONLY });
    }
    expect(await db.signup.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('always takes a Decline', async () => {
    expect((await web(1, { response: 'absent' })).status).toBe(200);
    expect((await bot(RESPOND, 2, { response: 'DECLINE' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ response: 'ABSENT' });
    expect(await row(2)).toMatchObject({ response: 'ABSENT' });
  });

  it('lets a core member answer as today, even after their hold ended', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', userId: 'u1', characterId: 'c1' } });
    await db.raidCore.create({ data: { raidId: 'raid', userId: 'u2', characterId: 'c2', releasedAt: new Date(), releaseReason: 'OFFICER' } });
    expect(await (await web(1, { response: 'accept' })).json()).toMatchObject({ place: 'roster' });
    // The ended hold answers like anyone else did before: Healers are full, so stand-by.
    const ended = await bot(RESPOND, 2, { response: 'TENTATIVE' });
    expect(ended.status).toBe(200);
    expect((await ended.json()).viewer).toMatchObject({ place: 'standby' });
  });

  it('lets someone already Accept or Tentative switch between them, and Decline', async () => {
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    expect((await web(1, { response: 'tentative', confirm: true })).status).toBe(200);
    expect(await row(1)).toMatchObject({ response: 'TENTATIVE' });
    expect((await bot(RESPOND, 1, { response: 'ACCEPT' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
    // Declined, they are like anyone else again.
    expect((await web(1, { response: 'accept' })).status).toBe(409);
  });

  it('lets an officer answer for someone not on the core list and move them onto the roster', async () => {
    await seed(2, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    const answered = await web(1, { response: 'accept', forUserId: 'u1' }, 9);
    expect(answered.status).toBe(200);
    // Nothing fills on this raid, so the sentence promises only an officer's slot.
    expect(await answered.json()).toMatchObject({ place: 'standby', placement: "You're on stand-by; we'll message you if an officer gives you a slot." });
    expect(await row(1)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT' });
    expect(await db.$transaction((tx) => moveSignup(tx, { raidId: 'raid', userId: 'u1', standing: 'ROSTER', replacementUserId: null }))).toEqual({ ok: true, changed: true });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER' });
    // Now answered, they manage their own answer.
    expect((await web(1, { response: 'tentative', confirm: true })).status).toBe(200);
  });

  it("keeps stand-by where it is: turning it off moves nobody, a member's freed slot or a raised number stays open, and turning it on moves nobody", async () => {
    await setStandby(true);
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    expect((await edit({ standbyAllowed: false })).status).toBe(200);
    expect(await db.raid.findUniqueOrThrow({ where: { id: 'raid' }, select: { standbyAllowed: true } })).toEqual({ standbyAllowed: false });
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
    expect((await edit({ requirements: { tank: 1, healer: 2, dps: 0 } })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect((await edit({ standbyAllowed: true })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([]);
  });

  it("with stand-by on, a member's own Decline still fills from stand-by", async () => {
    await setStandby(true);
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([expect.objectContaining({ discordId: id(2) })]);
  });

  it.each([true, false])('an officer moving someone to stand-by leaves the slot open (stand-by allowed: %s)', async (allowed) => {
    await setStandby(allowed);
    await seed(1, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    expect(await db.$transaction((tx) => moveSignup(tx, { raidId: 'raid', userId: 'u1', standing: 'BENCH', replacementUserId: null }))).toEqual({ ok: true, changed: true });
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([]);
  });

  it('tells the bot whether the raid takes stand-by', async () => {
    const read = async () => (await (await RAID(new Request('http://localhost/api/bot/raids/raid', { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'raid' }) })).json()).standbyAllowed;
    expect(await read()).toBe(false);
    await setStandby(true);
    expect(await read()).toBe(true);
  });
});
