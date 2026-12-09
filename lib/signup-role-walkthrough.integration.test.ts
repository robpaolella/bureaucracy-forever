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
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (run: () => unknown) => run() }));
import { PUT as WEB } from '@/app/api/raids/[id]/signup/route';
import { PUT as CHARACTER } from '@/app/api/raids/[id]/signup/character/route';
import { PATCH as MOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { GET as BOT_RAID } from '@/app/api/bot/raids/[id]/route';
import { PUT as BOT_CHARACTER } from '@/app/api/bot/raids/[id]/character/route';
import { POST as BOT_RESPOND } from '@/app/api/bot/raids/[id]/respond/route';
import { lockInRaid } from './core-lockin';
import { loadRaidCards } from './raid-cards';
import { coreHolds, slotRows } from './character-switch';
import { heldSlots } from './core-hold';
import { overBy } from './signup-slots';
import { REASONS } from './signup-rules';
import { webReason } from './signup-web-reason';

// The sign-up role package walkthrough (#721): the matrix items the per-task suites left open, run
// through the same routes the raid page and the bot call, on a real PostgreSQL. Races mix the
// raid page and the bot; cut-offs cover both member routes; every reader counts the same roles;
// and a bot from before 713 still works against the new site.
// ROLE_WALKTHROUGH_INTEGRATION=1 npx vitest run lib/signup-role-walkthrough.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const HOUR = 3_600_000;
const SECRET = 'role-walkthrough-test-secret';
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;

describe.skipIf(process.env.ROLE_WALKTHROUGH_INTEGRATION !== '1')('the sign-up role walkthrough, on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=role_walkthrough_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/role_walkthrough_test`, max: 20 });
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

  // 1 is a Druid healer and 4 a Paladin healer (both can tank), 2 a Warrior Tank, 3 a Priest
  // Healer, 5 a Mage; 9 is an officer. One slot per role unless a test says otherwise.
  const startsAt = new Date(Date.now() + 72 * HOUR);
  beforeEach(async () => {
    state.session = null;
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob", "BotRequest" CASCADE');
    const users: [number, 'RAIDER' | 'OFFICER', string, 'DRUID' | 'WARRIOR' | 'PRIEST' | 'PALADIN' | 'MAGE', 'TANK' | 'HEALER' | 'RANGED', string][] = [
      [1, 'RAIDER', 'Sample Bark', 'DRUID', 'HEALER', 'Restoration'], [2, 'RAIDER', 'Sample Two', 'WARRIOR', 'TANK', 'Protection'], [3, 'RAIDER', 'Sample Three', 'PRIEST', 'HEALER', 'Holy'],
      [4, 'RAIDER', 'Sample Four', 'PALADIN', 'HEALER', 'Holy'], [5, 'RAIDER', 'Sample Five', 'MAGE', 'RANGED', 'Frost'], [9, 'OFFICER', 'Sample Nine', 'PRIEST', 'HEALER', 'Holy'],
    ];
    for (const [n, rank, name, cls, raidRole, spec] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Member ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name, class: cls, spec, raidRole, isMain: true, rank } } } });
    }
    await db.raid.create({ data: { id: 'raid', name: 'Sample Keep — Thu', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 1 }, discordThreadId: 'thread', postedAt: new Date() } });
  });

  const as = (n: number) => { state.session = { discordId: id(n), role: n === 9 ? 'officer' : 'member' }; };
  const params = { params: Promise.resolve({ id: 'raid' }) };
  const put = (body: Record<string, unknown>) => new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) });
  /** A member's own change on the raid page. */
  const choose = async (n: number, body: Record<string, unknown>) => { as(n); return CHARACTER(put({ characterId: `c${n}`, ...body }), params); };
  /** An officer's change to `n`'s sign-up on the raid page. */
  const officer = async (n: number, body: Record<string, unknown>) => { as(9); return CHARACTER(put({ characterId: `c${n}`, forUserId: `u${n}`, ...body }), params); };
  const bot = (n: number, body: Record<string, unknown>) => BOT_CHARACTER(new Request('http://localhost/api/bot/raids/raid/character', {
    method: 'PUT', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ discordId: id(n), characterId: `c${n}`, ...body }) }), params);
  const respond = (n: number, body: Record<string, unknown>) => BOT_RESPOND(new Request('http://localhost/api/bot/raids/raid/respond', {
    method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ discordId: id(n), ...body }) }), params);
  const botRaid = async (n?: number) => {
    const res = await BOT_RAID(new Request(`http://localhost/api/bot/raids/raid${n ? `?discordId=${id(n)}` : ''}`, { headers: { authorization: `Bearer ${SECRET}` } }), params);
    expect(res.status).toBe(200);
    return res.json();
  };
  const requirements = (r: { tank: number; healer: number; dps: number }) => db.raid.update({ where: { id: 'raid' }, data: { requirements: r } });
  const row = (n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, characterId: `c${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const jobs = (type: string) => db.outboxJob.findMany({ where: { type }, orderBy: { createdAt: 'asc' } }).then((js) => js.map((j) => j.payload));
  const over = async (r: { tank: number; healer: number; dps: number }) => { const rows = await slotRows(db, 'raid'); return overBy(r, heldSlots(await coreHolds(db, 'raid'), rows), rows); };
  const reset = async () => { await db.signup.deleteMany(); await db.outboxJob.deleteMany(); };

  describe('item 3: two members racing for the last slot through role changes', () => {
    it('one on the raid page and one in Discord: one Tank slot, one Tank stand-by, each freed Healer slot filled once (5 rounds)', async () => {
      await requirements({ tank: 1, healer: 2, dps: 1 });
      for (let round = 0; round < 5; round++) {
        await reset();
        await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
        await seed(4, { standing: 'ROSTER', queuedAt: at(100) });
        await seed(3, { standing: 'BENCH', queuedAt: at(90) });
        const replies = await Promise.all([choose(1, { role: 'tank', confirm: true }), bot(4, { role: 'tank', confirm: true })]);
        expect(replies.map((r) => r.status)).toEqual([200, 200]);
        const places = (await Promise.all(replies.map((r) => r.json()))).map((b) => b.place).sort();
        expect(places).toEqual(['roster', 'standby']);
        expect((await Promise.all([1, 4].map(async (n) => (await row(n)).standing))).sort()).toEqual(['BENCH', 'ROSTER']);
        // Both gave up a Healer slot; the one Healer waiting gets one of them, and nobody is over.
        expect((await row(3)).standing).toBe('ROSTER');
        expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample Three', role: 'healer', byOfficer: false }]);
        expect(await over({ tank: 1, healer: 2, dps: 1 })).toEqual({ tank: 0, healer: 0, dps: 0 });
        expect(await db.signup.count({ where: { chosenRole: 'TANK' } })).toBe(2);
      }
    });
  });

  describe("item 4: an officer's change racing the member's own change", () => {
    it("ends in one of the two orders, never a mix, with the officer's one DM (5 rounds)", async () => {
      await requirements({ tank: 1, healer: 1, dps: 2 });
      for (let round = 0; round < 5; round++) {
        await reset();
        await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
        // The member picks Tank in Discord while an officer moves them to DPS on the raid page.
        const [mine, theirs] = await Promise.all([bot(1, { role: 'tank', confirm: true }), officer(1, { role: 'dps' })]);
        expect([mine.status, theirs.status]).toEqual([200, 200]);
        const final = await row(1);
        expect(['TANK', 'DPS']).toContain(final.chosenRole);
        expect(final.standing).toBe('ROSTER');
        // One DM for the officer's real change. When the member's change came last, the bot finds
        // the sign-up changed since (SYNC-SPEC §5) and sends nothing.
        expect(await jobs('raid.signup.changed')).toEqual([{ raidId: 'raid', discordId: id(1), characterId: 'c1', characterName: 'Sample Bark', role: 'dps', place: 'roster', slotGiven: false, removedReserves: [] }]);
        expect((await botRaid(1)).viewer.role).toBe(final.chosenRole!.toLowerCase());
        expect(await over({ tank: 1, healer: 1, dps: 2 })).toEqual({ tank: 0, healer: 0, dps: 0 });
      }
    });
  });

  describe('item 8: sign-ups closing and the raid starting', () => {
    it('once sign-ups close, members can no longer change their role on either route; the same role is still a no-op and officers still can', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await db.raid.update({ where: { id: 'raid' }, data: { locksAt: at(1), status: 'LOCKED' } });
      const page = await choose(1, { role: 'tank' });
      expect(page.status).toBe(409);
      expect(await page.json()).toMatchObject({ error: webReason(REASONS.locked) });
      const discord = await bot(1, { role: 'tank', confirm: true });
      expect(discord.status).toBe(409);
      expect(await discord.json()).toEqual({ reason: 'locked', error: REASONS.locked });
      expect((await choose(1, { role: 'healer' })).status).toBe(200);
      expect((await bot(1, {})).status).toBe(200);
      expect(await row(1)).toMatchObject({ chosenRole: null, standing: 'ROSTER' });
      expect(await db.outboxJob.count()).toBe(0);
      expect((await officer(1, { role: 'tank' })).status).toBe(200);
      expect(await row(1)).toMatchObject({ chosenRole: 'TANK' });
    });

    it('from the start, nobody changes a role: members get the lock message, officers "already started"', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      await db.raid.update({ where: { id: 'raid' }, data: { startsAt: at(5), locksAt: at(125), status: 'LOCKED' } });
      expect((await choose(1, { role: 'dps' })).status).toBe(409);
      expect((await bot(1, { role: 'dps', confirm: true })).status).toBe(409);
      const byOfficer = await officer(1, { role: 'dps' });
      expect(byOfficer.status).toBe(409);
      expect(await byOfficer.json()).toEqual({ error: REASONS.started });
      expect(await row(1)).toMatchObject({ chosenRole: 'TANK' });
      expect(await db.outboxJob.count()).toBe(0);
    });
  });

  describe('item 10: the same counts on every reader', () => {
    it("the calendar card, GET /api/bot/raids/:id (the Discord post's source) and the officers' lock-in summary agree, chosen roles and over-by included", async () => {
      // The Druid healer chose Tank and the Paladin healer DPS; the Priest heals. The Warrior waits
      // for Tanks and the Mage for DPS, until an officer moves the Warrior in past the number.
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      await seed(4, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'DPS' });
      await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(2, { standing: 'BENCH', queuedAt: at(90) });
      await seed(5, { standing: 'BENCH', queuedAt: at(80) });
      as(9);
      expect((await MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ standing: 'ROSTER' }) }), { params: Promise.resolve({ id: 'raid', userId: 'u2' }) })).status).toBe(200);
      expect(await over({ tank: 1, healer: 1, dps: 1 })).toEqual({ tank: 1, healer: 0, dps: 0 });

      const view = await botRaid();
      expect(view).toMatchObject({ requirements: { tank: 1, healer: 1, dps: 1 }, bars: { tank: 2, healer: 1, dps: 1 }, counts: { accepted: 4, roster: 4, standby: 1, bench: 1 }, slotsLeft: false });
      const [card] = await loadRaidCards(new Date(0), null);
      expect(card.counts).toEqual({ tank: view.bars.tank, healer: view.bars.healer, melee: view.bars.dps, ranged: 0 });
      expect(await lockInRaid({ id: 'raid', startsAt, lockInHours: 24, discordThreadId: 'thread' }, new Date())).toBe(true);
      const [summary] = await jobs('raid.officers.post');
      expect(summary).toMatchObject({ kind: 'lockin', roles: [{ role: 'tank', taken: 2, needed: 1 }, { role: 'healer', taken: 1, needed: 1 }, { role: 'dps', taken: 1, needed: 1 }] });
    });
  });

  describe('item 11: a bot from before 713 against the new site', () => {
    it('never sends a role: answers keep a role chosen on the web, its one-option menu changes nothing, and a switch brings the new character\'s own role', async () => {
      await db.character.create({ data: { id: 'c1-alt', userId: 'u1', name: 'Sample Leaf', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false, rank: 'RAIDER' } });
      await requirements({ tank: 1, healer: 2, dps: 1 });
      expect((await respond(1, { response: 'ACCEPT' })).status).toBe(200);
      expect((await choose(1, { role: 'tank' })).status).toBe(200);
      // Tentative (confirmed, as it gives up the slot) and Accept again, as the old buttons send them, keep the choice.
      for (const response of ['TENTATIVE', 'ACCEPT']) {
        const res = await respond(1, { response, confirm: true });
        expect(res.status).toBe(200);
        expect((await res.json()).viewer).toMatchObject({ character: { id: 'c1' }, role: 'tank', roleChosen: true });
      }
      // The old "Which character?" menu picking the character already brought changes nothing.
      const before = await row(1);
      const same = await bot(1, {});
      expect(same.status).toBe(200);
      expect(await same.json()).toMatchObject({ character: { id: 'c1' }, removedReserves: [] });
      expect(await row(1)).toEqual(before);
      // Switching to the alt brings its own role, Healer.
      expect(await (await bot(1, { characterId: 'c1-alt', confirm: true })).json()).toMatchObject({ character: { id: 'c1-alt' }, role: 'healer', roleChosen: false });
      expect(await row(1)).toMatchObject({ characterId: 'c1-alt', chosenRole: null });
      expect(await db.outboxJob.count({ where: { type: 'raid.signup.changed' } })).toBe(0);
    });

    it("GET /api/bot/raids/:id still sends every field the old bot reads, three-line bars with a dps key, and counts.bench", async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      const view = await botRaid(1);
      for (const key of ['id', 'name', 'status', 'startsAt', 'endsAt', 'locksAt', 'requirements', 'bars', 'counts', 'slotsLeft', 'discord', 'url', 'lockInAt', 'lockedInAt', 'officerThreadId']) expect(view).toHaveProperty(key);
      expect(Object.keys(view.requirements).sort()).toEqual(['dps', 'healer', 'tank']);
      expect(view.counts.bench).toBe(view.counts.standby);
      expect(view.viewer).toMatchObject({ standing: 'ROSTER', response: 'accept', place: 'roster', placement: "You're on the roster as a Tank.", core: null,
        character: { id: 'c1', name: 'Sample Bark', wowClass: 'druid', spec: 'Restoration', raidRole: 'healer' } });
      for (const key of ['lootTable', 'reservesLocked', 'reservesComplete', 'reservesUrl']) expect(view.viewer).toHaveProperty(key);
      // A lone Druid now gets a one-item list, which the old bot shows as a menu with one option.
      expect(view.viewer.characters).toHaveLength(1);
    });
  });
});
