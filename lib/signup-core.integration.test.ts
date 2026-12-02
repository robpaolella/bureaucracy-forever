import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('@/lib/armory-store', () => ({ queueLevelLookup: () => {} }));
vi.mock('@/lib/character-level-refresh', () => ({ refreshCharacterLevels: async () => 0 }));
import { PUT as WEB } from '@/app/api/raids/[id]/signup/route';
import { PUT as WEB_CHARACTER } from '@/app/api/raids/[id]/signup/character/route';
import { PATCH as MOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { GET as RAID } from '@/app/api/bot/raids/[id]/route';
import { POST as RESPOND } from '@/app/api/bot/raids/[id]/respond/route';
import { PUT as BOT_CHARACTER } from '@/app/api/bot/raids/[id]/character/route';
import { POST as BOT_SYNC } from '@/app/api/bot/members/sync/route';
import { DELETE as MEMBER_DELETE, PATCH as MEMBER_EDIT } from '@/app/api/me/characters/[characterId]/route';

// Signing up with a core character, and every way a hold ends outside lock-in (SYNC-SPEC §7,
// Core characters; #625), through the web and Discord routes on a real PostgreSQL.
// SIGNUP_CORE_INTEGRATION=1 npx vitest run lib/signup-core.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const SECRET = 'signup-core-secret';
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const ROLES = { officer: '200000000000000001', member: '200000000000000002', raider: '200000000000000003', trial: '200000000000000004', social: '200000000000000005' };
const IN_CORE = "You're on the roster in your core slot with Sample Red.";
const HELD = 'Your core slot with Sample Red is held for you until roster lock-in. Accept to keep it.';
const DECLINE = "Declining gives up your core slot with Sample Red. It may go to someone else, and it won't come back if you change your mind.";
const SWITCH = "Bringing Sample Paper gives up your core slot with Sample Red. Sample Paper signs up like anyone else, and the core slot won't come back if you change your mind.";

describe.skipIf(process.env.SIGNUP_CORE_INTEGRATION !== '1')('core characters in sign-ups on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=signup_core_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/signup_core_test`, max: 20 });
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
  afterAll(async () => { vi.unstubAllEnvs(); await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  // Raider 1's Tank main Sample Red is core; their default is the Healer alt Sample Paper.
  // Raider 2 brings a Tank, raider 3 a Healer, 9 is an officer. One Tank and one Healer slot.
  beforeEach(async () => {
    vi.stubEnv('BOT_SHARED_SECRET', SECRET);
    vi.stubEnv('DISCORD_ROLE_OFFICER', ROLES.officer); vi.stubEnv('DISCORD_ROLE_MEMBER', ROLES.member);
    vi.stubEnv('DISCORD_ROLE_RAIDER', ROLES.raider); vi.stubEnv('DISCORD_ROLE_TRIAL', ROLES.trial); vi.stubEnv('DISCORD_ROLE_SOCIAL', ROLES.social);
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob", "BotRequest" CASCADE');
    state.session = null;
    const users: [number, 'RAIDER' | 'OFFICER', string, 'WARRIOR' | 'PRIEST'][] = [[1, 'RAIDER', 'Sample Red', 'WARRIOR'], [2, 'RAIDER', 'Sample Two', 'WARRIOR'], [3, 'RAIDER', 'Sample Three', 'PRIEST'], [9, 'OFFICER', 'Sample Nine', 'PRIEST']];
    for (const [n, rank, name, cls] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name, class: cls, spec: cls === 'WARRIOR' ? 'Protection' : 'Holy', raidRole: cls === 'WARRIOR' ? 'TANK' : 'HEALER', isMain: true, rank } } } });
    }
    await db.character.create({ data: { id: 'alt1', userId: 'u1', name: 'Sample Paper', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false } });
    await db.user.update({ where: { id: 'u1' }, data: { defaultCharacterId: 'alt1' } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    await db.raid.create({ data: { id: 'raid', name: 'Sample raid', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 0 }, discordThreadId: 'thread' } });
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
  });

  const as = (n: number) => { state.session = { discordId: id(n), role: n === 9 ? 'officer' : 'member' }; };
  const put = (body: Record<string, unknown>) => new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) });
  const params = { params: Promise.resolve({ id: 'raid' }) };
  const web = (n: number, body: Record<string, unknown>) => { as(n); return WEB(put(body), params); };
  const webCharacter = (n: number, body: Record<string, unknown>) => { as(n); return WEB_CHARACTER(put(body), params); };
  const bot = (route: typeof RESPOND, n: number, body: Record<string, unknown>) => route(new Request('http://localhost', {
    method: route === BOT_CHARACTER ? 'PUT' : 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ discordId: id(n), ...body }),
  }), params);
  const viewer = async (n: number) => (await (await RAID(new Request(`http://localhost/?discordId=${id(n)}`, { headers: { authorization: `Bearer ${SECRET}` } }), params)).json()).viewer;
  const row = (n: number) => db.signup.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const hold = () => db.raidCore.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: 'u1' } }, select: { releasedAt: true, releaseReason: true } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
  const given = () => db.outboxJob.findMany({ where: { type: 'raid.slot.given' }, orderBy: { createdAt: 'asc' } }).then((jobs) => jobs.map((j) => j.payload));
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  /** Raider 2 waits for the Tank slot the core hold keeps. */
  const tankWaiting = () => seed(2, { characterId: 'c2', standing: 'BENCH', queuedAt: at(90) });
  const tankGiven = { raidId: 'raid', discordId: id(2), characterName: 'Sample Two', role: 'tank', byOfficer: false };
  const snapshot = async () => ({ signups: await db.signup.findMany({ orderBy: { id: 'asc' } }), core: await db.raidCore.findMany(), jobs: await db.outboxJob.findMany({ orderBy: { id: 'asc' } }) });

  describe('signing up', () => {
    it('brings the core character on the web, over the default, onto the roster even past the role\'s number', async () => {
      await seed(2, { characterId: 'c2', standing: 'ROSTER', queuedAt: at(90) });
      const res = await web(1, { response: 'accept' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ characterId: 'c1', role: 'tank', place: 'roster', placement: IN_CORE });
      expect(await row(1)).toMatchObject({ characterId: 'c1', standing: 'ROSTER', response: 'ACCEPT' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await hold()).toEqual({ releasedAt: null, releaseReason: null });
    });

    it('brings the core character in Discord, and the viewer block names it', async () => {
      const res = await bot(RESPOND, 1, { response: 'ACCEPT' });
      expect(res.status).toBe(200);
      expect((await res.json()).viewer).toMatchObject({
        standing: 'ROSTER', place: 'roster', placement: IN_CORE, character: { id: 'c1' }, core: { characterId: 'c1', characterName: 'Sample Red', held: true },
      });
    });

    it('brings it when an officer answers for the member, with no go-ahead', async () => {
      const res = await web(9, { response: 'tentative', forUserId: 'u1' });
      expect(res.status).toBe(200);
      expect(await row(1)).toMatchObject({ characterId: 'c1', standing: 'ROSTER', response: 'TENTATIVE', setByUserId: 'u9' });
    });

    it('keeps a Tentative core member in the slot, with no go-ahead, on the web and in Discord', async () => {
      await tankWaiting();
      await web(1, { response: 'accept' });
      const res = await web(1, { response: 'tentative' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ place: 'roster', placement: "You're Tentative and keep your core slot with Sample Red until an officer decides." });
      expect((await (await bot(RESPOND, 1, { response: 'TENTATIVE' })).json()).viewer).toMatchObject({ standing: 'ROSTER', response: 'tentative' });
      expect(await row(2)).toMatchObject({ standing: 'BENCH' });
      expect(await hold()).toEqual({ releasedAt: null, releaseReason: null });
    });

    it('brings the core character the list names once the answer has the slot lock, after an officer\'s edit it waited on', async () => {
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query("SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext('raid'))");
        // The answer reads Sample Red as core, then waits while the officer replaces it with Sample Paper.
        const answering = web(1, { response: 'accept' });
        for (let i = 0; i < 200; i++) {
          const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
          if (rows[0].n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await holder.query(`DELETE FROM "RaidCore" WHERE "raidId" = 'raid'`);
        await holder.query(`INSERT INTO "RaidCore" ("id", "raidId", "characterId", "userId") VALUES ('core-b', 'raid', 'alt1', 'u1')`);
        await holder.query('COMMIT');
        const res = await answering;
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ characterId: 'alt1', place: 'roster', placement: "You're on the roster in your core slot with Sample Paper." });
      } finally {
        holder.release();
      }
      expect(await db.raidCore.findMany({ select: { characterId: true, releasedAt: true } })).toEqual([{ characterId: 'alt1', releasedAt: null }]);
    });

    it('makes a pending hold occupy when the member switches to the core character, with no go-ahead', async () => {
      await seed(1, { characterId: 'alt1', standing: 'ROSTER', queuedAt: at(100) });
      await seed(2, { characterId: 'c2', standing: 'ROSTER', queuedAt: at(90) });
      await seed(3, { characterId: 'c3', standing: 'BENCH', queuedAt: at(80) });
      const res = await webCharacter(1, { characterId: 'c1' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ place: 'roster', placement: IN_CORE });
      expect(await row(1)).toMatchObject({ characterId: 'c1', standing: 'ROSTER' });
      // The Healer slot it left goes to raider 3.
      expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample Three', role: 'healer', byOfficer: false }]);
    });
  });

  describe('switching away from the core character', () => {
    beforeEach(async () => {
      await tankWaiting();
      await seed(3, { characterId: 'c3', standing: 'ROSTER', queuedAt: at(80) });
      await web(1, { response: 'accept' });
    });

    it('needs the go-ahead on both character routes, and nothing changes without it', async () => {
      const before = await snapshot();
      const res = await webCharacter(1, { characterId: 'alt1' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: SWITCH, needsConfirm: true });
      const discord = await bot(BOT_CHARACTER, 1, { characterId: 'alt1' });
      expect(discord.status).toBe(409);
      expect(await discord.json()).toEqual({ reason: 'needs_confirm', error: SWITCH, needsConfirm: true });
      expect(await snapshot()).toEqual(before);
    });

    it('then ends the hold, the new character signs up like anyone else, and the Tank slot fills', async () => {
      const res = await bot(BOT_CHARACTER, 1, { characterId: 'alt1', confirm: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ place: 'standby', placement: "Healers are full. You're on stand-by; we'll message you if a slot opens." });
      expect(await row(1)).toMatchObject({ characterId: 'alt1', standing: 'BENCH' });
      expect(await hold()).toMatchObject({ releasedAt: expect.any(Date), releaseReason: 'SWITCHED' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([tankGiven]);
      expect((await viewer(1)).core).toEqual({ characterId: 'c1', characterName: 'Sample Red', held: false });
    });

    it('a later Accept with the core character is ordinary once the hold has ended', async () => {
      expect((await webCharacter(1, { characterId: 'alt1', confirm: true })).status).toBe(200);
      const released = (await hold())!.releasedAt;
      const res = await webCharacter(1, { characterId: 'c1' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ place: 'standby', placement: "Tanks are full. You're on stand-by; we'll message you if a slot opens." });
      expect(await hold()).toEqual({ releasedAt: released, releaseReason: 'SWITCHED' });
    });
  });

  it('answering with another character on /respond needs the go-ahead from an unanswered core member, then frees the held slot', async () => {
    await tankWaiting();
    const refused = await bot(RESPOND, 1, { response: 'ACCEPT', characterId: 'alt1' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ reason: SWITCH, needsConfirm: true });
    expect(await row(1)).toBeNull();
    const res = await bot(RESPOND, 1, { response: 'ACCEPT', characterId: 'alt1', confirm: true });
    expect(res.status).toBe(200);
    expect((await res.json()).viewer).toMatchObject({ standing: 'ROSTER', placement: "You're on the roster as a Healer.", core: { held: false } });
    expect(await hold()).toMatchObject({ releaseReason: 'SWITCHED' });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([tankGiven]);
  });

  describe('declining', () => {
    it('needs the go-ahead, then frees the slot and fills it; a later Accept is ordinary', async () => {
      await tankWaiting();
      await web(1, { response: 'accept' });
      const before = await snapshot();
      const res = await web(1, { response: 'absent' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: DECLINE, needsConfirm: true });
      expect(await (await bot(RESPOND, 1, { response: 'ABSENT' })).json()).toEqual({ reason: DECLINE, needsConfirm: true });
      expect(await snapshot()).toEqual(before);

      expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
      expect(await hold()).toMatchObject({ releasedAt: expect.any(Date), releaseReason: 'DECLINED' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([tankGiven]);

      // The hold never comes back: Accept brings the default, as any first Accept after a Decline.
      const again = await web(1, { response: 'accept' });
      expect(await again.json()).toMatchObject({ characterId: 'alt1', place: 'roster', placement: "You're on the roster as a Healer." });
      expect(await hold()).toMatchObject({ releaseReason: 'DECLINED' });
    });

    it('needs the go-ahead from an unanswered core member too, and fills the held slot', async () => {
      await tankWaiting();
      await seed(1, { characterId: null, response: null, standing: 'ROSTER' });
      expect(await (await bot(RESPOND, 1, { response: 'ABSENT' })).json()).toEqual({ reason: DECLINE, needsConfirm: true });
      expect((await bot(RESPOND, 1, { response: 'ABSENT', confirm: true })).status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'DECLINED' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    });
  });

  it("GET /raids/:id's viewer block names the core character and the held slot, and is null for others", async () => {
    await seed(1, { characterId: null, response: null, standing: 'ROSTER' });
    await tankWaiting();
    expect(await viewer(1)).toMatchObject({ response: null, place: null, placement: HELD, core: { characterId: 'c1', characterName: 'Sample Red', held: true } });
    expect((await viewer(2)).core).toBeNull();
  });

  describe('other ways a hold ends', () => {
    beforeEach(tankWaiting);

    it("an officer's move to stand-by ends it (OFFICER) and the slot fills", async () => {
      await web(1, { response: 'accept' });
      as(9);
      const res = await MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ standing: 'BENCH' }) }), { params: Promise.resolve({ id: 'raid', userId: 'u1' }) });
      expect(res.status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'OFFICER' });
      expect(await row(1)).toMatchObject({ standing: 'BENCH', movedOffAt: expect.any(Date) });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([tankGiven]);
    });

    const moveOff = (userId: string, body: Record<string, unknown> = { standing: 'BENCH' }) => {
      as(9);
      return MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid', userId }) });
    };
    const officerPosts = () => db.outboxJob.findMany({ where: { type: 'raid.officers.post' } }).then((jobs) => jobs.map((j) => j.payload));
    const coreSlot = (byOfficer: boolean) => ({ raidId: 'raid', kind: 'core_slot', mentionOfficers: false, character: 'Sample Red', role: 'tank', reason: 'moved_off', outcome: 'filled', filledBy: { character: 'Sample Two', name: 'Sample 2', byOfficer } });
    const types = () => db.outboxJob.findMany({ select: { type: true } }).then((jobs) => jobs.map((j) => j.type));

    it("an officer's move of an unanswered core holder with no row ends the hold, keeps the answer empty and fills the slot", async () => {
      expect(await row(1)).toBeNull();
      expect((await moveOff('u1')).status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'OFFICER' });
      expect(await row(1)).toMatchObject({ response: null, standing: 'ROSTER', movedOffAt: expect.any(Date) });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([{ ...tankGiven, byOfficer: false }]);
      // No answer means no stand-by, so no "moved to stand-by" message.
      expect(await types()).not.toContain('raid.standby.moved');
      expect(await officerPosts()).toEqual([coreSlot(false)]);
      expect(await viewer(1)).toMatchObject({ response: null, place: null, core: { held: false } });
      // Moving them again is refused: the hold is gone and nothing holds a slot.
      expect((await moveOff('u1')).status).toBe(409);
    });

    it('with an empty row it keeps the row, gives the slot to the officer-chosen replacement and never moves them back', async () => {
      await seed(1, { characterId: null, response: null, standing: 'ROSTER' });
      await seed(3, { characterId: 'c3', standing: 'BENCH', queuedAt: at(80) });
      expect((await moveOff('u1', { standing: 'BENCH', replacementUserId: 'u3' })).status).toBe(409);
      expect(await hold()).toEqual({ releasedAt: null, releaseReason: null });
      expect((await moveOff('u1', { standing: 'BENCH', replacementUserId: 'u2' })).status).toBe(200);
      expect(await row(1)).toMatchObject({ response: null, movedOffAt: expect.any(Date) });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([{ ...tankGiven, byOfficer: true }]);
      expect(await officerPosts()).toEqual([coreSlot(true)]);
      // A later Accept goes on stand-by, as for anyone an officer moved off.
      await web(1, { response: 'accept', characterId: 'c1' });
      expect(await row(1)).toMatchObject({ standing: 'BENCH' });
    });

    it('still refuses a non-core unanswered member, a released hold and a member with no row', async () => {
      await seed(3, { characterId: null, response: null, standing: 'ROSTER' });
      const refused = await moveOff('u3');
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'Only someone who accepted or is tentative can go on stand-by.' });
      expect((await moveOff('u9')).status).toBe(404);
      await db.raidCore.update({ where: { raidId_userId: { raidId: 'raid', userId: 'u1' } }, data: { releasedAt: new Date(), releaseReason: 'NO_ANSWER' } });
      expect((await moveOff('u1')).status).toBe(404);
      expect(await row(3)).toMatchObject({ movedOffAt: null });
      expect(await row(2)).toMatchObject({ standing: 'BENCH' });
    });

    it('deleting the core character takes its hold, and the held slot fills', async () => {
      // The core character is the Healer alt; raider 1 hasn't answered and has no row.
      await db.raidCore.deleteMany();
      await db.raidCore.create({ data: { raidId: 'raid', characterId: 'alt1', userId: 'u1' } });
      await seed(3, { characterId: 'c3', standing: 'BENCH', queuedAt: at(80) });
      as(1);
      expect((await MEMBER_DELETE(new Request('http://localhost', { method: 'DELETE' }), { params: Promise.resolve({ characterId: 'alt1' }) })).status).toBe(200);
      expect(await db.raidCore.count()).toBe(0);
      expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample Three', role: 'healer', byOfficer: false }]);
    });

    const leave = () => BOT_SYNC(new Request('http://localhost', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({
      full: true, members: [2, 3].map((n) => ({ discordId: id(n), name: `Sample ${n}`, roles: [ROLES.member, ROLES.raider] })).concat({ discordId: id(9), name: 'Sample 9', roles: [ROLES.officer, ROLES.member] }),
    }) }));

    describe("a role change to an unanswered core hold", () => {
      // The hold is the Healer alt, and the member has no sign-up (their sign-up, if any, would bring another character).
      const edit = (body: Record<string, unknown>) => { as(1); return MEMBER_EDIT(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ characterId: 'alt1' }) }); };
      const toTank = { name: 'Sample Paper', wowClass: 'paladin', spec: 'Protection', role: 'tank' };
      const updates = () => db.outboxJob.findMany({ where: { type: 'raid.update' } }).then((jobs) => jobs.map((j) => j.payload));
      beforeEach(async () => {
        await db.raidCore.deleteMany();
        await db.raidCore.create({ data: { raidId: 'raid', characterId: 'alt1', userId: 'u1' } });
      });

      it('refreshes the raid post once and leaves the freed Healer slot open', async () => {
        expect((await edit(toTank)).status).toBe(200);
        expect(await updates()).toEqual([{ raidId: 'raid' }]);
        expect(await db.signup.findMany({ where: { standing: 'ROSTER' } })).toEqual([]);
      });

      it('gives the freed Healer slot to a Healer waiting for it, with one refresh', async () => {
        await seed(3, { characterId: 'c3', standing: 'BENCH', queuedAt: at(80) });
        expect((await edit(toTank)).status).toBe(200);
        expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
        expect(await updates()).toEqual([{ raidId: 'raid' }]);
      });

      it('refreshes once for an answered hold too: the member accepted with the core alt', async () => {
        await seed(1, { characterId: 'alt1' });
        expect((await edit(toTank)).status).toBe(200);
        expect(await updates()).toEqual([{ raidId: 'raid' }]);
      });

      it('queues nothing when the role stays in the same slot (ranged to melee)', async () => {
        await db.character.update({ where: { id: 'alt1' }, data: { class: 'MAGE', spec: 'Frost', raidRole: 'RANGED' } });
        expect((await edit({ name: 'Sample Paper', wowClass: 'warrior', spec: 'Arms', role: 'melee' })).status).toBe(200);
        expect(await updates()).toEqual([]);
      });
    });

    it('leaving the guild ends an unanswered hold (LEFT_GUILD) and the held slot fills', async () => {
      expect((await leave()).status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'LEFT_GUILD' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([tankGiven]);
    });

    it('leaving the guild ends an answered hold too, the sign-up goes on stand-by and the slot fills', async () => {
      await web(1, { response: 'accept' });
      expect((await leave()).status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'LEFT_GUILD' });
      expect(await row(1)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    });

    it('withdrawing after lock-in ends it (NO_ANSWER) and the slot fills; before lock-in it is held again', async () => {
      await web(1, { response: 'accept' });
      expect((await web(1, { response: null })).status).toBe(200);
      expect(await hold()).toEqual({ releasedAt: null, releaseReason: null });
      expect(await row(2)).toMatchObject({ standing: 'BENCH' });
      await web(1, { response: 'accept' });
      await db.raid.update({ where: { id: 'raid' }, data: { lockedInAt: new Date() } });
      expect((await web(1, { response: null })).status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'NO_ANSWER' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([tankGiven]);
    });
  });
});
