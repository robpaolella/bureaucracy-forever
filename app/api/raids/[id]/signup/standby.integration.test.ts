import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { PUT as WEB } from './route';
import { PUT as WEB_CHARACTER } from './character/route';
import { GET as RAID } from '@/app/api/bot/raids/[id]/route';
import { POST as RESPOND } from '@/app/api/bot/raids/[id]/respond/route';
import { POST as BENCH } from '@/app/api/bot/raids/[id]/bench/route';
import { PUT as BOT_CHARACTER } from '@/app/api/bot/raids/[id]/character/route';
import { GET as SIGNUPS } from '@/app/api/bot/raids/[id]/signups/route';

// Stand-by answers on the web and in Discord (SYNC-SPEC §7, #623), on a real PostgreSQL.
// STANDBY_ANSWERS_INTEGRATION=1 npx vitest run 'app/api/raids/[id]/signup/standby.integration.test.ts'
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const SECRET = 'standby-test-secret';
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
// One slot per role, so the second Accept in a role waits.
const ONE_EACH = { tank: 1, healer: 1, dps: 1 };
const FULL = "Healers are full. You're on stand-by; we'll message you if a slot opens.";

describe.skipIf(process.env.STANDBY_ANSWERS_INTEGRATION !== '1')('stand-by answers on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=standby_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/standby_test`, max: 20 });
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

  // Members: raiders 1–5 (healer mains), 6 a social, 7 a raider with no character, 9 an officer.
  // Raider 1 also has a tank alt and a ranged alt.
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob", "BotRequest" CASCADE');
    state.session = null;
    const users: [number, 'RAIDER' | 'SOCIAL' | 'OFFICER', boolean][] = [[1, 'RAIDER', true], [2, 'RAIDER', true], [3, 'RAIDER', true], [4, 'RAIDER', true], [5, 'RAIDER', true], [6, 'SOCIAL', true], [7, 'RAIDER', false], [9, 'OFFICER', true]];
    for (const [n, rank, hasCharacter] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        ...(hasCharacter ? { characters: { create: { id: `c${n}`, name: `Sample${n}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true } } } : {}) } });
    }
    await db.character.create({ data: { id: 'tank1', userId: 'u1', name: 'Tankone', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
    await db.character.create({ data: { id: 'dps1', userId: 'u1', name: 'Dpsone', class: 'MAGE', spec: 'Frost', raidRole: 'RANGED', isMain: false } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    await db.raid.create({ data: { id: 'raid', name: 'Sample raid', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: ONE_EACH, discordThreadId: 'thread' } });
  });

  const web = async (n: number, body: Record<string, unknown>, as = n) => {
    state.session = { discordId: id(as), role: as === 9 ? 'officer' : 'member' };
    return WEB(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid' }) });
  };
  const bot = (route: typeof RESPOND, n: number, body: Record<string, unknown> = {}) => route(new Request('http://localhost', {
    method: route === BOT_CHARACTER ? 'PUT' : 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ discordId: id(n), ...body }),
  }), { params: Promise.resolve({ id: 'raid' }) });
  const row = (n: number) => db.signup.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, source: 'WEB', ...data } });
  const given = () => db.outboxJob.findMany({ where: { type: 'raid.slot.given' }, orderBy: { createdAt: 'asc' } }).then((jobs) => jobs.map((j) => j.payload));
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);

  it("a raider's Accept takes a free slot with no message, then the next waits with the sentence", async () => {
    const first = await web(1, { response: 'accept' });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ place: 'roster', placement: "You're on the roster as a Healer." });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT', queuedAt: expect.any(Date) });
    const second = await bot(RESPOND, 2, { response: 'ACCEPT' });
    expect(second.status).toBe(200);
    expect((await second.json()).viewer).toMatchObject({ standing: 'BENCH', place: 'standby', placement: FULL });
    expect(await row(2)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT' });
    expect(await given()).toEqual([]);
    expect(await db.outboxJob.count({ where: { type: 'raid.update' } })).toBe(2);
  });

  it("a social's and a no-character Accept wait on stand-by and are never filled", async () => {
    expect(await (await web(6, { response: 'accept' })).json()).toMatchObject({ place: 'standby', placement: "You're on stand-by; we'll message you if an officer gives you a slot." });
    expect((await (await bot(RESPOND, 7, { response: 'ACCEPT' })).json()).viewer).toMatchObject({ place: 'standby', placement: "You're on stand-by until you add a character on the site." });
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(90) });
    expect((await web(1, { response: 'absent' })).status).toBe(200);
    expect(await row(6)).toMatchObject({ standing: 'BENCH' });
    expect(await row(7)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([]);
  });

  it('a Decline with no row stores an Absent row on the web and in Discord', async () => {
    const res = await web(1, { response: 'absent', reason: 'Away' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ response: 'absent', place: null, placement: null });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ABSENT', reason: 'Away' });
    const decline = await bot(RESPOND, 6, { response: 'DECLINE' });
    expect(decline.status).toBe(200);
    expect((await decline.json()).viewer).toMatchObject({ response: 'absent', place: null, placement: null });
    expect(await row(6)).toMatchObject({ standing: 'ROSTER', response: 'ABSENT' });
  });

  it('a Decline frees the slot for the first raider Accept on stand-by, with "You\'re in"', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(90) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(50) });
    await seed(4, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    expect((await bot(RESPOND, 1, { response: 'ABSENT' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ABSENT' });
    expect(await row(4)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([{ raidId: 'raid', discordId: id(4), characterName: 'Sample4', role: 'healer', byOfficer: false }]);
  });

  it('never moves in a Tentative, a social, a no-character sign-up or someone an officer moved off', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(90) });
    await seed(6, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    await seed(7, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(70) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(60), movedOffAt: at(60) });
    expect((await web(1, { response: 'absent' })).status).toBe(200);
    for (const n of [2, 6, 7, 3]) expect(await row(n)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([]);
  });

  it("a stand-by Tentative's Accept takes a free slot; a holder's Tentative to Accept keeps it; a holder's Tentative gives it up", async () => {
    await seed(2, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(90) });
    expect(await (await web(2, { response: 'accept' })).json()).toMatchObject({ place: 'roster' });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    await db.signup.update({ where: { raidId_userId: { raidId: 'raid', userId: 'u2' } }, data: { response: 'TENTATIVE' } }); // an officer moved them in
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    expect((await bot(RESPOND, 2, { response: 'ACCEPT' })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    const tentative = await web(2, { response: 'tentative' });
    expect(await tentative.json()).toMatchObject({ place: 'standby', placement: "You're Tentative, so you're on stand-by. Switch to Accept when you can make the whole raid." });
    expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([expect.objectContaining({ discordId: id(3) })]);
  });

  it('withdrawing: a raider goes back to unanswered, a social goes, a moved-off row stays; the slot fills', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(6, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(90) });
    await seed(5, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(90), movedOffAt: at(90) });
    await db.user.update({ where: { id: 'u5' }, data: { rank: 'SOCIAL' } });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    for (const n of [1, 6, 5]) expect((await web(n, { response: null })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: null });
    expect(await row(6)).toBeNull();
    expect(await row(5)).toMatchObject({ standing: 'ROSTER', response: null, movedOffAt: expect.any(Date) });
    expect(await row(3)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await given()).toEqual([expect.objectContaining({ discordId: id(3), role: 'healer' })]);
  });

  it('a role switch takes the slot along, or waits in a full role, and fills the old slot', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    state.session = { discordId: id(1), role: 'member' };
    const toTank = await WEB_CHARACTER(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ characterId: 'tank1' }) }), { params: Promise.resolve({ id: 'raid' }) });
    expect(await toTank.json()).toMatchObject({ place: 'roster', placement: "You're on the roster as a Tank." });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', characterId: 'tank1' });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    await db.signup.create({ data: { raidId: 'raid', userId: 'u3', characterId: 'c3', standing: 'ROSTER', response: 'ACCEPT', source: 'WEB' } });
    await db.character.update({ where: { id: 'c3' }, data: { raidRole: 'MELEE' } }); // DPS is now full
    await seed(4, { characterId: 'c4', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    await db.character.update({ where: { id: 'c4' }, data: { raidRole: 'TANK' } });
    const toDps = await bot(BOT_CHARACTER, 1, { characterId: 'dps1' });
    expect(toDps.status).toBe(200);
    expect(await toDps.json()).toMatchObject({ place: 'standby', placement: "DPS are full. You're on stand-by; we'll message you if a slot opens." });
    expect(await row(1)).toMatchObject({ standing: 'BENCH', characterId: 'dps1' });
    expect(await row(4)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([expect.objectContaining({ discordId: id(2), role: 'healer' }), expect.objectContaining({ discordId: id(4), characterName: 'Sample4', role: 'tank' })]);
  });

  it("/bench answers Accept with /respond's reply, even for a roster member", async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ABSENT', queuedAt: at(100) });
    const res = await bot(BENCH, 1);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ raidId: 'raid', removedReserves: [], viewer: { standing: 'ROSTER', response: 'accept', place: 'roster', placement: "You're on the roster as a Healer." } });
    const waits = await bot(BENCH, 2);
    expect((await waits.json()).viewer).toMatchObject({ place: 'standby', placement: FULL });
  });

  it("doesn't fill after the start; an officer's change after Sign-ups close still fills before it", async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    await db.raid.update({ where: { id: 'raid' }, data: { locksAt: at(1) } });
    expect((await web(1, { response: 'absent' })).status).toBe(409);
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect((await web(1, { response: 'absent', forUserId: 'u1' }, 9)).status).toBe(200);
    expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toHaveLength(1);
    await db.raid.update({ where: { id: 'raid' }, data: { startsAt: at(10), locksAt: at(130) } });
    await seed(4, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(5) });
    expect((await web(3, { response: 'absent', forUserId: 'u3' }, 9)).status).toBe(200);
    expect(await row(3)).toMatchObject({ standing: 'ROSTER', response: 'ABSENT' });
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toHaveLength(1);
  });

  it('a cancelled raid takes no answer and fills nothing', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(3, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
    await db.raid.update({ where: { id: 'raid' }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    expect((await web(1, { response: 'absent', forUserId: 'u1' }, 9)).status).toBe(409);
    expect((await bot(RESPOND, 1, { response: 'ABSENT' })).status).toBe(409);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([]);
  });

  it('two Accepts racing for the last slot end with one slot, one stand-by and no "You\'re in"', async () => {
    for (let round = 0; round < 5; round++) {
      await db.signup.deleteMany();
      await db.outboxJob.deleteMany();
      const [a, b] = await Promise.all([bot(RESPOND, 2, { response: 'ACCEPT' }), bot(RESPOND, 3, { response: 'ACCEPT' })]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const standings = [(await row(2))!.standing, (await row(3))!.standing].sort();
      expect(standings).toEqual(['BENCH', 'ROSTER']);
      expect(await given()).toEqual([]);
    }
  });

  it('a Decline and a waiting Accept racing give at most one "You\'re in"', async () => {
    for (let round = 0; round < 5; round++) {
      await db.signup.deleteMany();
      await db.outboxJob.deleteMany();
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
      await Promise.all([bot(RESPOND, 1, { response: 'ABSENT' }), bot(RESPOND, 3, { response: 'ACCEPT' }), bot(RESPOND, 2, { response: 'ACCEPT' })]);
      expect(await db.signup.count({ where: { standing: 'ROSTER', response: 'ACCEPT' } })).toBe(1);
      expect((await given()).length).toBeLessThanOrEqual(1);
    }
  });

  it('GET /raids/:id reports stand-by, slots left and the viewer\'s place; signups report stand-by as BENCH', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', response: 'ACCEPT', queuedAt: at(90) });
    await seed(6, { standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(80) });
    const read = async (viewer?: number) => (await RAID(new Request(`http://localhost/api/bot/raids/raid${viewer ? `?discordId=${id(viewer)}` : ''}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'raid' }) })).json();
    const view = await read(2);
    expect(view.counts).toMatchObject({ standby: 2, bench: 2 });
    expect(view.slotsLeft).toBe(true);
    expect(view.viewer).toMatchObject({ place: 'standby', placement: FULL });
    await db.raid.update({ where: { id: 'raid' }, data: { requirements: { tank: 0, healer: 1, dps: 0 } } });
    expect((await read()).slotsLeft).toBe(false);
    const signups = await SIGNUPS(new Request(`http://localhost/api/bot/raids/raid/signups?byDiscordId=${id(9)}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'raid' }) });
    expect((await signups.json()).signups).toEqual(expect.arrayContaining([
      { discordId: id(1), response: 'ACCEPT', standing: 'ROSTER' },
      { discordId: id(2), response: 'ACCEPT', standing: 'BENCH' },
      { discordId: id(6), response: 'TENTATIVE', standing: 'BENCH' },
    ]));
  });
});
