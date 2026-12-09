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
  const bot = (route: typeof RESPOND, n: number, body: Record<string, unknown> = {}, key?: string) => route(new Request('http://localhost', {
    method: route === BOT_CHARACTER ? 'PUT' : 'POST', headers: { authorization: `Bearer ${SECRET}`, ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify({ discordId: id(n), ...body }),
  }), { params: Promise.resolve({ id: 'raid' }) });
  const webCharacter = async (n: number, body: Record<string, unknown>, as = n) => {
    state.session = { discordId: id(as), role: as === 9 ? 'officer' : 'member' };
    return WEB_CHARACTER(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid' }) });
  };
  const row = (n: number) => db.signup.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, source: 'WEB', ...data } });
  const given = () => db.outboxJob.findMany({ where: { type: 'raid.slot.given' }, orderBy: { createdAt: 'asc' } }).then((jobs) => jobs.map((j) => j.payload));
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  // Everything a refused change must leave alone (SYNC-SPEC §7, Go-ahead).
  const snapshot = async () => ({
    signups: await db.signup.findMany({ orderBy: { id: 'asc' } }),
    defaults: await db.user.findMany({ select: { id: true, defaultCharacterId: true }, orderBy: { id: 'asc' } }),
    jobs: await db.outboxJob.findMany({ orderBy: { id: 'asc' } }),
  });
  /** Raider 4 brings a Tank, filling the one Tank slot. */
  const fillTanks = async () => {
    await db.character.update({ where: { id: 'c4' }, data: { raidRole: 'TANK' } });
    await seed(4, { characterId: 'c4', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(95) });
  };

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
    expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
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
    expect((await bot(RESPOND, 1, { response: 'ABSENT', confirm: true })).status).toBe(200);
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
    expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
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
    const tentative = await web(2, { response: 'tentative', confirm: true });
    expect(await tentative.json()).toMatchObject({ place: 'standby', placement: "You're Tentative, so you're on stand-by. Switch to Accept when you can make the whole raid." });
    expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([expect.objectContaining({ discordId: id(3) })]);
  });

  it('withdrawing: a core member goes back to unanswered, anyone else goes, a moved-off row stays; the slot fills', async () => {
    await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    // Released core: its row survives a withdraw (reset, not deleted) and holds no slot, so the stand-by fills.
    await db.raidCore.create({ data: { raidId: 'raid', userId: 'u1', characterId: 'c1', releasedAt: new Date(), releaseReason: 'OFFICER' } });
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
    const toDps = await bot(BOT_CHARACTER, 1, { characterId: 'dps1', confirm: true });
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
      await Promise.all([bot(RESPOND, 1, { response: 'ABSENT', confirm: true }), bot(RESPOND, 3, { response: 'ACCEPT' }), bot(RESPOND, 2, { response: 'ACCEPT' })]);
      expect(await db.signup.count({ where: { standing: 'ROSTER', response: 'ACCEPT' } })).toBe(1);
      expect((await given()).length).toBeLessThanOrEqual(1);
    }
  });

  it('repeated clicks keep the place, queue nothing and give one "You\'re in" (#622)', async () => {
    await seed(2, { characterId: 'c2', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    await seed(1, { characterId: 'c1', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(50) });
    await seed(3, { characterId: 'c3', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(40) });
    const place = (await row(1))!.queuedAt;
    // The same Accept again, on the web, in Discord, as a retry with the same key and as an old Join bench click.
    expect((await web(1, { response: 'accept' })).status).toBe(200);
    expect((await web(1, { response: 'accept' })).status).toBe(200);
    expect((await bot(RESPOND, 1, { response: 'ACCEPT' }, 'click-1')).status).toBe(200);
    expect((await bot(RESPOND, 1, { response: 'ACCEPT' }, 'click-1')).status).toBe(200);
    expect((await bot(BENCH, 1)).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT', queuedAt: place });
    expect(await db.outboxJob.count({ where: { type: { not: 'raid.update' } } })).toBe(0);
    // The holder declines twice, once as a retry: 1 is next in line and gets the slot once.
    expect((await bot(RESPOND, 2, { response: 'ABSENT', confirm: true }, 'decline-1')).status).toBe(200);
    expect((await bot(RESPOND, 2, { response: 'ABSENT', confirm: true }, 'decline-1')).status).toBe(200);
    expect((await web(2, { response: 'absent' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await row(3)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([expect.objectContaining({ discordId: id(1) })]);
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

  describe('the go-ahead (#633)', () => {
    const TENTATIVE = 'Switching to Tentative gives up your Healer slot. It may go to someone on stand-by.';
    const DECLINE = 'Declining gives up your Healer slot. It may go to someone on stand-by.';
    const TANKS_FULL = "Tanks are full. Bringing Tankone gives up your Healer slot, and you'll go on stand-by for Tanks.";

    it("refuses a slot holder's Tentative or Decline without it, on the web and in Discord, and changes nothing", async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await seed(3, { characterId: 'c3', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
      const before = await snapshot();
      const refusals: [Response, Record<string, unknown>][] = [
        [await web(1, { response: 'tentative' }), { error: TENTATIVE, needsConfirm: true }],
        [await web(1, { response: 'tentative', confirm: false }), { error: TENTATIVE, needsConfirm: true }],
        [await web(1, { response: 'absent', reason: 'Away' }), { error: DECLINE, needsConfirm: true }],
        [await bot(RESPOND, 1, { response: 'TENTATIVE' }), { reason: TENTATIVE, needsConfirm: true }],
        [await bot(RESPOND, 1, { response: 'DECLINE' }), { reason: DECLINE, needsConfirm: true }],
      ];
      for (const [res, body] of refusals) {
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual(body);
      }
      expect(await snapshot()).toEqual(before);
    });

    it('goes through with confirm: true, and the freed slot fills as before', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await seed(2, { characterId: 'c2', standing: 'ROSTER', response: 'TENTATIVE', queuedAt: at(100) });
      await db.raid.update({ where: { id: 'raid' }, data: { requirements: { tank: 1, healer: 2, dps: 1 } } });
      await seed(3, { characterId: 'c3', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
      await seed(4, { characterId: 'c4', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(70) });
      expect((await web(1, { response: 'tentative', confirm: true })).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'BENCH', response: 'TENTATIVE' });
      expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
      const decline = await bot(RESPOND, 2, { response: 'ABSENT', confirm: true });
      expect(decline.status).toBe(200);
      expect(await row(2)).toMatchObject({ response: 'ABSENT' });
      expect(await row(4)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([expect.objectContaining({ discordId: id(3), role: 'healer' }), expect.objectContaining({ discordId: id(4), role: 'healer' })]);
    });

    it('warns an answer that brings a character into a full role by its answer: Tentative, or the full role for an Accept', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await fillTanks();
      const before = await snapshot();
      const accept = await web(1, { response: 'accept', characterId: 'tank1', makeDefault: true });
      expect(accept.status).toBe(409);
      expect(await accept.json()).toEqual({ error: TANKS_FULL, needsConfirm: true });
      const tentative = await bot(RESPOND, 1, { response: 'TENTATIVE', characterId: 'tank1' });
      expect(await tentative.json()).toEqual({ reason: TENTATIVE, needsConfirm: true });
      expect(await snapshot()).toEqual(before);
      expect((await web(1, { response: 'accept', characterId: 'tank1', makeDefault: true, confirm: true })).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'BENCH', characterId: 'tank1' });
      expect(await db.user.findUnique({ where: { id: 'u1' } })).toMatchObject({ defaultCharacterId: 'tank1' });
    });

    it('refuses a switch into a full role on both character routes, then switches with confirm: true and fills the old slot', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await seed(3, { characterId: 'c3', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
      await fillTanks();
      const before = await snapshot();
      const webRes = await webCharacter(1, { characterId: 'tank1' });
      expect(webRes.status).toBe(409);
      expect(await webRes.json()).toEqual({ error: TANKS_FULL, needsConfirm: true });
      const botRes = await bot(BOT_CHARACTER, 1, { characterId: 'tank1' });
      expect(botRes.status).toBe(409);
      expect(await botRes.json()).toEqual({ reason: 'needs_confirm', error: TANKS_FULL, needsConfirm: true });
      expect(await snapshot()).toEqual(before);
      const confirmed = await bot(BOT_CHARACTER, 1, { characterId: 'tank1', confirm: true });
      expect(confirmed.status).toBe(200);
      expect(await confirmed.json()).toMatchObject({ place: 'standby', placement: "Tanks are full. You're on stand-by; we'll message you if a slot opens." });
      expect(await row(1)).toMatchObject({ standing: 'BENCH', characterId: 'tank1' });
      expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([expect.objectContaining({ discordId: id(3), role: 'healer' })]);
    });

    it("warns a Tentative holder's switch into a full role with the full-role text, the answer being unchanged", async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'TENTATIVE', queuedAt: at(100) });
      await fillTanks();
      const res = await webCharacter(1, { characterId: 'tank1' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: TANKS_FULL, needsConfirm: true });
      expect(await (await bot(BOT_CHARACTER, 1, { characterId: 'tank1' })).json()).toEqual({ reason: 'needs_confirm', error: TANKS_FULL, needsConfirm: true });
      // Re-answering Tentative with the same switch is the same change, so it gets the same text.
      expect(await (await web(1, { response: 'tentative', characterId: 'tank1' })).json()).toEqual({ error: TANKS_FULL, needsConfirm: true });
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', characterId: 'c1' });
    });

    it('needs none for an Accept, a switch into a free role, a withdrawal, /bench, an officer for someone, stand-by and no-character Declines', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'TENTATIVE', queuedAt: at(100) });
      expect((await bot(BENCH, 1)).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
      expect((await web(1, { response: 'accept' })).status).toBe(200);
      expect((await webCharacter(1, { characterId: 'tank1' })).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', characterId: 'tank1' });
      expect((await web(1, { response: null })).status).toBe(200);
      await seed(2, { characterId: 'c2', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(90) });
      expect((await web(2, { response: 'absent', forUserId: 'u2' }, 9)).status).toBe(200);
      await seed(3, { characterId: 'c3', standing: 'BENCH', response: 'ACCEPT', queuedAt: at(80) });
      // A confirm on a change that needs none is ignored.
      expect((await web(3, { response: 'absent', confirm: true })).status).toBe(200);
      await seed(5, { characterId: 'c5', standing: 'BENCH', response: 'TENTATIVE', queuedAt: at(80) });
      expect((await bot(RESPOND, 5, { response: 'ABSENT' })).status).toBe(200);
      // A slot kept from before 609 with no character gives up no countable slot.
      await seed(7, { standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(80) });
      expect((await bot(RESPOND, 7, { response: 'ABSENT' })).status).toBe(200);
      expect(await row(7)).toMatchObject({ response: 'ABSENT' });
      // An officer moving a member into a full role needs none either, and keeps their slot past the number (#718).
      await fillTanks();
      await db.signup.update({ where: { raidId_userId: { raidId: 'raid', userId: 'u2' } }, data: { response: 'ACCEPT', standing: 'ROSTER' } });
      await db.character.create({ data: { id: 'tank2', userId: 'u2', name: 'Tanktwo', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
      expect((await webCharacter(2, { characterId: 'tank2', forUserId: 'u2' }, 9)).status).toBe(200);
      expect(await row(2)).toMatchObject({ standing: 'ROSTER', characterId: 'tank2' });
    });

    it("warns an officer changing their own answer like a member", async () => {
      await seed(9, { characterId: 'c9', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      for (const res of [await web(9, { response: 'tentative' }), await web(9, { response: 'tentative', forUserId: 'u9' })]) {
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: TENTATIVE, needsConfirm: true });
      }
      await fillTanks();
      await db.character.create({ data: { id: 'tank9', userId: 'u9', name: 'Tanknine', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
      expect(await (await webCharacter(9, { characterId: 'tank9', forUserId: 'u9' })).json())
        .toEqual({ error: "Tanks are full. Bringing Tanknine gives up your Healer slot, and you'll go on stand-by for Tanks.", needsConfirm: true });
      expect(await row(9)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT', characterId: 'c9' });
    });

    it('refuses a confirm that is not true or false on every route that takes it, before writing', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      const before = await snapshot();
      for (const res of [await web(1, { response: 'absent', confirm: 'yes' }), await webCharacter(1, { characterId: 'tank1', confirm: 1 })]) {
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'confirm must be true or false.' });
      }
      const respond = await bot(RESPOND, 1, { response: 'ABSENT', confirm: 'true' });
      expect(respond.status).toBe(400);
      expect(await respond.json()).toEqual({ error: 'confirm must be true or false.' });
      const character = await bot(BOT_CHARACTER, 1, { characterId: 'tank1', confirm: null });
      expect(character.status).toBe(400);
      expect(await character.json()).toEqual({ reason: 'invalid', error: 'confirm must be true or false.' });
      expect(await snapshot()).toEqual(before);
    });

    it('refuses a locked raid with the lock text, not the warning', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await db.raid.update({ where: { id: 'raid' }, data: { locksAt: at(1) } });
      const res = await bot(RESPOND, 1, { response: 'ABSENT' });
      expect(res.status).toBe(409);
      expect(await res.json()).not.toHaveProperty('needsConfirm');
    });

    it("replays a refused Idempotency-Key's 409; Confirm's new key goes through", async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      expect((await bot(RESPOND, 1, { response: 'TENTATIVE' }, 'click')).status).toBe(409);
      const replay = await bot(RESPOND, 1, { response: 'TENTATIVE', confirm: true }, 'click');
      expect(replay.status).toBe(409);
      expect(await replay.json()).toEqual({ reason: TENTATIVE, needsConfirm: true });
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
      expect((await bot(RESPOND, 1, { response: 'TENTATIVE', confirm: true }, 'confirm')).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'BENCH', response: 'TENTATIVE' });
    });

    it('decides under the slot lock: a switch whose role fills while it waits is refused whole', async () => {
      await seed(1, { characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
      await db.character.update({ where: { id: 'c4' }, data: { raidRole: 'TANK' } });
      const before = await row(1);
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query("SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext('raid'))");
        // The Tank slot is free when the switch starts, and taken by the time it gets the lock.
        const switching = webCharacter(1, { characterId: 'tank1' });
        for (let i = 0; i < 200; i++) {
          const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
          if (rows[0].n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await holder.query(`INSERT INTO "Signup" ("id", "raidId", "userId", "characterId", "standing", "response", "source", "updatedAt") VALUES ('s4', 'raid', 'u4', 'c4', 'ROSTER', 'ACCEPT', 'WEB', now())`);
        await holder.query('COMMIT');
        const res = await switching;
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: TANKS_FULL, needsConfirm: true });
      } finally {
        holder.release();
      }
      expect(await row(1)).toEqual(before);
    });
  });
});
