import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null, loot: false }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => state.loot, openUntilStart: () => false }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (run: () => unknown) => run() }));
import { PUT as WEB } from '@/app/api/raids/[id]/signup/route';
import { PUT as CHARACTER } from '@/app/api/raids/[id]/signup/character/route';
import { PATCH as MOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { GET as BOT_RAID } from '@/app/api/bot/raids/[id]/route';
import { PUT as BOT_CHARACTER } from '@/app/api/bot/raids/[id]/character/route';
import { POST as BOT_RESPOND } from '@/app/api/bot/raids/[id]/respond/route';
import { DELETE as BOT_DELETE_ALT } from '@/app/api/bot/members/[discordId]/characters/[characterId]/route';
import { editCharacter } from './characters';
import { lockInRaid } from './core-lockin';
import { loadRaidCards } from './raid-cards';
import { coreHolds, slotRows } from './character-switch';
import { heldSlots } from './core-hold';
import { overBy } from './signup-slots';

// The role a sign-up counts in (#716; SYNC-SPEC §3, Chosen role data): a stored choice is followed
// by every reader, on a real PostgreSQL; and members choosing it through the raid page's character
// route (#717; SYNC-SPEC §4 and §7, Chosen role); the bot's route and viewer block, and a deleted or
// changed character (#722).
// CHOSEN_ROLE_INTEGRATION=1 npx vitest run lib/signup-chosen-role.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const HOUR = 3_600_000;
const SECRET = 'chosen-role-test-secret';
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;

describe.skipIf(process.env.CHOSEN_ROLE_INTEGRATION !== '1')('the role a sign-up counts in, on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=chosen_role_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/chosen_role_test`, max: 20 });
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

  // Raider 1 brings Sample Bark, a Druid healer whose sign-up chose Tank. Raider 2 brings a Warrior
  // Tank, raider 3 a Priest Healer; 9 is an officer. One Tank, one Healer and one DPS slot.
  const startsAt = new Date(Date.now() + 72 * HOUR);
  beforeEach(async () => {
    state.session = null; state.loot = false;
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob", "BotRequest", "LootItem" CASCADE');
    // 4 is a Paladin healer and 5 a Mage, for the role changes below.
    const users: [number, 'RAIDER' | 'OFFICER', string, 'DRUID' | 'WARRIOR' | 'PRIEST' | 'PALADIN' | 'MAGE', 'TANK' | 'HEALER' | 'RANGED', string][] = [
      [1, 'RAIDER', 'Sample Bark', 'DRUID', 'HEALER', 'Restoration'], [2, 'RAIDER', 'Sample Two', 'WARRIOR', 'TANK', 'Protection'], [3, 'RAIDER', 'Sample Three', 'PRIEST', 'HEALER', 'Holy'],
      [4, 'RAIDER', 'Sample Four', 'PALADIN', 'HEALER', 'Holy'], [5, 'RAIDER', 'Sample Five', 'MAGE', 'RANGED', 'Frost'], [9, 'OFFICER', 'Sample Nine', 'PRIEST', 'HEALER', 'Holy'],
    ];
    for (const [n, rank, name, cls, raidRole, spec] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Member ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name, class: cls, spec, raidRole, isMain: true, rank } } } });
    }
    await db.raidTemplate.create({ data: { id: 'tpl', name: 'Sample Keep', short: 'SK', size: 3, requirements: { tank: 1, healer: 1, dps: 1 } } });
    await db.raid.create({ data: { id: 'raid', name: 'Sample Keep — Thu', templateId: 'tpl', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 1 }, discordThreadId: 'thread', postedAt: new Date() } });
  });

  const as = (n: number) => { state.session = { discordId: id(n), role: n === 9 ? 'officer' : 'member' }; };
  const params = { params: Promise.resolve({ id: 'raid' }) };
  const web = async (n: number, body: Record<string, unknown>) => { as(n); return WEB(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), params); };
  const choose = async (n: number, body: Record<string, unknown>) => { as(n); return CHARACTER(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ characterId: `c${n}`, ...body }) }), params); };
  const row = (n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, characterId: `c${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const standing = async (n: number) => (await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } })).standing;
  const jobs = (type: string) => db.outboxJob.findMany({ where: { type }, orderBy: { createdAt: 'asc' } }).then((js) => js.map((j) => j.payload));
  const botRaid = async (n: number) => {
    const res = await BOT_RAID(new Request(`http://localhost/api/bot/raids/raid?discordId=${id(n)}`, { headers: { authorization: `Bearer ${SECRET}` } }), params);
    expect(res.status).toBe(200);
    return res.json();
  };

  it('an answer takes a free slot in the chosen role and is placed there; the role it frees stays free for others', async () => {
    await seed(1, { response: null, chosenRole: 'TANK' });
    const res = await web(1, { response: 'accept' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ role: 'tank', counts: { tank: 1, healer: 0 }, place: 'roster', placement: "You're on the roster as a Tank." });
    // Tanks are now full, so the Warrior waits; the Healer slot is still free for the Priest.
    expect(await (await web(2, { response: 'accept' })).json()).toMatchObject({ place: 'standby', placement: "Tanks are full. You're on stand-by; we'll message you if a slot opens." });
    expect(await (await web(3, { response: 'accept' })).json()).toMatchObject({ place: 'roster', placement: "You're on the roster as a Healer." });
  });

  it('waits on the chosen role\'s stand-by line, gets the next slot there, and "You\'re in" names that role', async () => {
    await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(1, { standing: 'BENCH', queuedAt: at(90), chosenRole: 'TANK' });
    // The Healer slot opening does nothing for a sign-up on the Tank line.
    expect((await web(3, { response: null })).status).toBe(200);
    expect(await standing(1)).toBe('BENCH');
    expect(await jobs('raid.slot.given')).toEqual([]);
    // The Tank slot opening gives it to them.
    expect((await web(2, { response: null })).status).toBe(200);
    expect(await standing(1)).toBe('ROSTER');
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(1), characterName: 'Sample Bark', role: 'tank', byOfficer: false }]);
  });

  it('an officer moving them to stand-by names the chosen role, and the fill comes from that line', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
    await seed(3, { standing: 'BENCH', queuedAt: at(90) });
    await seed(2, { standing: 'BENCH', queuedAt: at(80) });
    as(9);
    expect((await MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ standing: 'BENCH' }) }), { params: Promise.resolve({ id: 'raid', userId: 'u1' }) })).status).toBe(200);
    expect(await jobs('raid.standby.moved')).toEqual([{ raidId: 'raid', discordId: id(1), characterName: 'Sample Bark', role: 'tank' }]);
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(2), characterName: 'Sample Two', role: 'tank', byOfficer: false }]);
  });

  it('GET /api/bot/raids/:id counts the bars and slots in the chosen role and places the viewer there', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
    await seed(2, { standing: 'BENCH', queuedAt: at(90) });
    const view = await botRaid(1);
    expect(view.bars).toEqual({ tank: 1, healer: 0, dps: 0 });
    expect(view.slotsLeft).toBe(true);
    expect(view.viewer).toMatchObject({ place: 'roster', placement: "You're on the roster as a Tank." });
    expect((await botRaid(2)).viewer).toMatchObject({ place: 'standby', placement: "Tanks are full. You're on stand-by; we'll message you if a slot opens." });
    // With the Healer and DPS slots taken too, nothing is left.
    await db.signup.update({ where: { raidId_userId: { raidId: 'raid', userId: 'u1' } }, data: { chosenRole: 'DPS' } });
    await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
    await db.signup.update({ where: { raidId_userId: { raidId: 'raid', userId: 'u2' } }, data: { standing: 'ROSTER' } });
    expect(await botRaid(1)).toMatchObject({ bars: { tank: 1, healer: 1, dps: 1 }, slotsLeft: false, viewer: { placement: "You're on the roster as DPS." } });
  });

  it('the calendar cards count the chosen role, and the viewer\'s card carries it', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
    const [card] = await loadRaidCards(new Date(0), id(1));
    expect(card).toMatchObject({ counts: { tank: 1, healer: 0, melee: 0, ranged: 0 }, signupRole: 'tank' });
  });

  it("the officers' lock-in summary counts the chosen role", async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
    expect(await lockInRaid({ id: 'raid', startsAt, lockInHours: 24, discordThreadId: 'thread' }, new Date())).toBe(true);
    const [post] = await jobs('raid.officers.post');
    expect(post).toMatchObject({ kind: 'lockin', roles: [{ role: 'tank', taken: 1, needed: 1 }, { role: 'healer', taken: 0, needed: 1 }, { role: 'dps', taken: 0, needed: 1 }] });
  });

  it("an answered core hold's slot is in the chosen role: the officers' post names it when the hold ends", async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
    await seed(2, { standing: 'BENCH', queuedAt: at(90) });
    as(9);
    expect((await MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ standing: 'BENCH' }) }), { params: Promise.resolve({ id: 'raid', userId: 'u1' }) })).status).toBe(200);
    expect(await jobs('raid.officers.post')).toEqual([{ raidId: 'raid', kind: 'core_slot', mentionOfficers: false, character: 'Sample Bark', role: 'tank', reason: 'moved_off', outcome: 'filled',
      filledBy: { character: 'Sample Two', name: 'Member 2', byOfficer: false } }]);
  });

  it("an unanswered core hold still holds the core character's own role for placement but isn't counted", async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { response: null, chosenRole: 'TANK' });
    const [card] = await loadRaidCards(new Date(0), id(1));
    expect(card.counts).toEqual({ tank: 0, healer: 0, melee: 0, ranged: 0 });
    // The Healer slot is held, so the Priest waits; the Tank slot is free for the Warrior.
    expect(await (await web(3, { response: 'accept' })).json()).toMatchObject({ place: 'standby' });
    expect(await (await web(2, { response: 'accept' })).json()).toMatchObject({ place: 'roster' });
  });

  it("answering a core hold in its chosen role fills the core character's own role, held until then", async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { response: null, chosenRole: 'TANK' });
    await seed(3, { standing: 'BENCH', queuedAt: at(90) });
    expect(await (await web(1, { response: 'accept' })).json()).toMatchObject({ place: 'roster', placement: "You're on the roster in your core slot with Sample Bark." });
    expect(await standing(3)).toBe('ROSTER');
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample Three', role: 'healer', byOfficer: false }]);
  });

  it("ignores a stored choice the character's class can't play", async () => {
    await seed(2, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'HEALER' });
    expect((await botRaid(2)).bars).toEqual({ tank: 1, healer: 0, dps: 0 });
  });

  describe("choosing a role through the raid page's character route (#717)", () => {
    const requirements = (r: { tank: number; healer: number; dps: number }) => db.raid.update({ where: { id: 'raid' }, data: { requirements: r } });
    const queued = async () => (await db.outboxJob.findMany({ orderBy: { createdAt: 'asc' } })).map((j) => j.type);

    it('a Druid healer choosing Tank with a free Tank slot moves the slot; the Healer slot fills from stand-by', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(3, { standing: 'BENCH', queuedAt: at(90) });
      const res = await choose(1, { role: 'tank' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ role: 'tank', roleChosen: true, place: 'roster', placement: "You're on the roster as a Tank.", removed: [] });
      const mine = await row(1);
      expect(mine).toMatchObject({ standing: 'ROSTER', chosenRole: 'TANK', characterId: 'c1' });
      expect(mine.queuedAt!.getTime()).toBeGreaterThan(at(1).getTime());
      expect(await standing(3)).toBe('ROSTER');
      expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample Three', role: 'healer', byOfficer: false }]);
      expect(await jobs('raid.update')).toHaveLength(1);
    });

    it('with Tanks full asks first and changes nothing; confirmed, it goes on Tank stand-by with its place reset', async () => {
      await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(3, { standing: 'BENCH', queuedAt: at(90) });
      const before = await row(1);
      const refused = await choose(1, { role: 'tank' });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "Tanks are full. Switching to Tank gives up your Healer slot, and you'll go on stand-by for Tanks.", needsConfirm: true });
      expect(await row(1)).toEqual(before);
      expect(await queued()).toEqual([]);
      const res = await choose(1, { role: 'tank', confirm: true });
      expect(await res.json()).toMatchObject({ role: 'tank', roleChosen: true, place: 'standby', placement: "Tanks are full. You're on stand-by; we'll message you if a slot opens." });
      const after = await row(1);
      expect(after).toMatchObject({ standing: 'BENCH', chosenRole: 'TANK' });
      expect(after.queuedAt!.getTime()).toBeGreaterThan(before.queuedAt!.getTime());
      expect(await standing(3)).toBe('ROSTER');
      expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(3), characterName: 'Sample Three', role: 'healer', byOfficer: false }]);
    });

    it("choosing the entry marked default clears the choice, whether sent as null or as the character's own role", async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      expect(await (await choose(1, { role: 'healer' })).json()).toMatchObject({ role: 'healer', roleChosen: false, place: 'roster', placement: "You're on the roster as a Healer." });
      expect((await row(1)).chosenRole).toBeNull();
      expect((await choose(1, { role: 'dps' })).status).toBe(200);
      expect(await (await choose(1, { role: null })).json()).toMatchObject({ role: 'healer', roleChosen: false });
      expect((await row(1)).chosenRole).toBeNull();
    });

    it("a choice that came to match the character's own role is cleared by the default entry, with nothing else changed or queued", async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'HEALER' });
      const before = await row(1);
      expect(await (await choose(1, { role: null })).json()).toMatchObject({ role: 'healer', roleChosen: false });
      expect(await row(1)).toMatchObject({ chosenRole: null, standing: 'ROSTER', queuedAt: before.queuedAt });
      expect(await queued()).toEqual([]);
      // An omitted role never clears it.
      await db.signup.update({ where: { id: before.id }, data: { chosenRole: 'HEALER' } });
      expect(await (await choose(1, {})).json()).toMatchObject({ role: 'healer', roleChosen: true });
      expect((await row(1)).chosenRole).toBe('HEALER');
    });

    it("refuses a role the class can't play, or that isn't a slot role, before any state check", async () => {
      // The Mage has no sign-up at all: the role is refused first.
      const res = await choose(5, { role: 'tank' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Sample Five is a Mage and can't play Tank." });
      for (const role of ['melee', 'Tank', 3]) expect((await choose(1, { role })).status).toBe(400);
      await seed(5, { standing: 'ROSTER', queuedAt: at(100) });
      expect((await choose(5, { role: 'healer' })).status).toBe(400);
      expect(await (await choose(5, { role: 'dps' })).json()).toMatchObject({ role: 'dps', roleChosen: false });
      expect((await row(5)).chosenRole).toBeNull();
    });

    it('the same choice again changes nothing and queues nothing, even after sign-ups close; a real change is refused then', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      const before = await row(1);
      expect(await (await choose(1, { role: 'tank' })).json()).toMatchObject({ role: 'tank', roleChosen: true, place: 'roster', removed: [] });
      expect(await row(1)).toEqual(before);
      expect(await queued()).toEqual([]);
      await db.raid.update({ where: { id: 'raid' }, data: { locksAt: at(1) } });
      expect((await choose(1, { role: 'tank' })).status).toBe(200);
      const refused = await choose(1, { role: 'dps', confirm: true });
      expect(refused.status).toBe(409);
      expect(await row(1)).toEqual(before);
      expect(await queued()).toEqual([]);
    });

    it('a switch to another character without a role clears the choice; a sign-up with no saved character saves the main with its role', async () => {
      await db.character.create({ data: { id: 'c1-alt', userId: 'u1', name: 'Sample Leaf', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false, rank: 'RAIDER' } });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'DPS' });
      await requirements({ tank: 1, healer: 2, dps: 1 });
      expect(await (await choose(1, { characterId: 'c1-alt', confirm: true })).json()).toMatchObject({ character: { id: 'c1-alt' }, role: 'healer', roleChosen: false, place: 'roster' });
      expect(await row(1)).toMatchObject({ characterId: 'c1-alt', chosenRole: null });
      // A switch with a role brings that character in it.
      expect(await (await choose(1, { characterId: 'c1', role: 'tank', confirm: true })).json()).toMatchObject({ role: 'tank', roleChosen: true });
      expect(await row(1)).toMatchObject({ characterId: 'c1', chosenRole: 'TANK' });
      // An answer that brings another character clears it too.
      expect(await (await web(1, { response: 'accept', characterId: 'c1-alt', confirm: true })).json()).toMatchObject({ role: 'healer', place: 'roster' });
      expect(await row(1)).toMatchObject({ characterId: 'c1-alt', chosenRole: null });

      await seed(4, { characterId: null, standing: 'ROSTER', queuedAt: at(100) });
      expect(await (await choose(4, { role: 'dps' })).json()).toMatchObject({ character: { id: 'c4' }, role: 'dps', roleChosen: true, place: 'roster' });
      expect(await row(4)).toMatchObject({ characterId: 'c4', chosenRole: 'DPS' });
    });

    it('a role-only change keeps every reserve, even one a character switch would remove', async () => {
      state.loot = true;
      await db.lootItem.create({ data: { id: 1, name: 'Sample Ring', source: 'CLASSIC', quality: 4, icon: 'sample', tooltipHtml: '', fetchedAt: new Date() } });
      await db.lootBoss.create({ data: { id: 'boss', templateId: 'tpl', name: 'Sample Boss', position: 0, entries: { create: { itemId: 1, position: 0 } } } });
      await db.lootReserveSetting.create({ data: { templateId: 'tpl', itemId: 1, blocked: true } });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await db.reserve.create({ data: { raidId: 'raid', userId: 'u1', characterId: 'c1', itemId: 1, kind: 'HR' } });
      const before = await db.reserve.findMany();
      expect(await (await choose(1, { role: 'tank' })).json()).toMatchObject({ role: 'tank', removed: [] });
      expect(await db.reserve.findMany()).toEqual(before);
    });

    it('two members racing for the last Tank slot: one gets it, the other goes on stand-by', async () => {
      await requirements({ tank: 1, healer: 2, dps: 1 });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(4, { standing: 'ROSTER', queuedAt: at(100) });
      const replies = await Promise.all([1, 4].map(async (n) => { as(n); return CHARACTER(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ characterId: `c${n}`, role: 'tank', confirm: true }) }), params); }));
      expect(replies.map((r) => r.status)).toEqual([200, 200]);
      expect((await Promise.all([1, 4].map(standing))).sort()).toEqual(['BENCH', 'ROSTER']);
      expect((await db.signup.findMany({ where: { chosenRole: 'TANK' } }))).toHaveLength(2);
    });

    it('a go-ahead is checked again when the request comes back with confirm', async () => {
      await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      expect((await choose(1, { role: 'tank' })).status).toBe(409);
      // The Tank leaves before the member confirms: the confirmed change now finds a free slot.
      expect((await web(2, { response: null })).status).toBe(200);
      expect(await (await choose(1, { role: 'tank', confirm: true })).json()).toMatchObject({ place: 'roster', placement: "You're on the roster as a Tank." });
    });

    describe('a core member', () => {
      beforeEach(async () => { await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } }); });

      it('keeps the hold choosing a role with a free slot; the held slot moves and the old one fills', async () => {
        await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
        await seed(3, { standing: 'BENCH', queuedAt: at(90) });
        expect(await (await choose(1, { role: 'tank' })).json()).toMatchObject({ role: 'tank', place: 'roster', placement: "You're on the roster in your core slot with Sample Bark." });
        expect((await db.raidCore.findFirstOrThrow()).releasedAt).toBeNull();
        expect(await standing(3)).toBe('ROSTER');
        expect(await jobs('raid.officers.post')).toEqual([]);
      });

      it('asks first for a full role; confirmed, the hold ends (SWITCHED) with one officers\' post, and a later answer is ordinary', async () => {
        await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
        await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
        await seed(3, { standing: 'BENCH', queuedAt: at(90) });
        const refused = await choose(1, { role: 'tank' });
        expect(await refused.json()).toEqual({ needsConfirm: true,
          error: "Switching to Tank gives up your core slot with Sample Bark. Tanks are full, so you'll go on stand-by for Tanks, and the core slot won't come back if you change your mind." });
        expect((await db.raidCore.findFirstOrThrow()).releasedAt).toBeNull();
        expect(await queued()).toEqual([]);

        expect(await (await choose(1, { role: 'tank', confirm: true })).json()).toMatchObject({ role: 'tank', place: 'standby' });
        expect(await db.raidCore.findFirstOrThrow()).toMatchObject({ releaseReason: 'SWITCHED', releasedAt: expect.any(Date) });
        expect(await standing(3)).toBe('ROSTER');
        expect(await jobs('raid.officers.post')).toEqual([{ raidId: 'raid', kind: 'core_slot', mentionOfficers: false, character: 'Sample Bark', role: 'healer', reason: 'role_changed', toRole: 'tank', outcome: 'filled',
          filledBy: { character: 'Sample Three', name: 'Member 3', byOfficer: false } }]);

        // Back to Healer, then Accept again: ordinary, so with Healers full they wait, and no more posts.
        expect(await (await choose(1, { role: null })).json()).toMatchObject({ role: 'healer', place: 'standby' });
        expect(await (await web(1, { response: 'accept' })).json()).toMatchObject({ place: 'standby' });
        expect(await jobs('raid.officers.post')).toHaveLength(1);
      });
    });

    it('a core Druid who answered as Tank and withdraws holds a Healer slot again: Healers over by 1, nobody moved, the Tank slot fills', async () => {
      // Sample Bark (core, Druid healer) answered as Tank; Sample Three then took the Healer slot.
      await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      await seed(3, { standing: 'ROSTER', queuedAt: at(95) });
      await seed(2, { standing: 'BENCH', queuedAt: at(90) });
      expect((await web(1, { response: null })).status).toBe(200);
      expect((await db.raidCore.findFirstOrThrow()).releasedAt).toBeNull();
      expect(await standing(3)).toBe('ROSTER');
      expect(await standing(2)).toBe('ROSTER');
      expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(2), characterName: 'Sample Two', role: 'tank', byOfficer: false }]);
      const over = await db.$transaction(async (tx) => {
        const rows = await slotRows(tx, 'raid');
        return overBy({ tank: 1, healer: 1, dps: 1 }, heldSlots(await coreHolds(tx, 'raid'), rows), rows);
      });
      expect(over).toEqual({ tank: 0, healer: 1, dps: 0 });
    });
  });

  describe("choosing a role through the bot's character route (#722)", () => {
    const bot = (n: number, body: Record<string, unknown>, key?: string) => BOT_CHARACTER(new Request('http://localhost/api/bot/raids/raid/character', {
      method: 'PUT', headers: { authorization: `Bearer ${SECRET}`, ...(key ? { 'Idempotency-Key': key } : {}) },
      body: JSON.stringify({ discordId: id(n), characterId: `c${n}`, ...body }),
    }), params);
    const everything = async () => ({ signups: await db.signup.findMany({ orderBy: { id: 'asc' } }), jobs: await db.outboxJob.findMany({ orderBy: { id: 'asc' } }), holds: await db.raidCore.findMany() });

    it('a Druid healer choosing Tank with a free Tank slot moves the slot; the Healer slot fills from stand-by', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(3, { standing: 'BENCH', queuedAt: at(90) });
      const res = await bot(1, { role: 'tank' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ character: { id: 'c1', raidRole: 'healer' }, removedReserves: [], role: 'tank', roleChosen: true, place: 'roster', placement: "You're on the roster as a Tank." });
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', chosenRole: 'TANK' });
      expect(await standing(3)).toBe('ROSTER');
    });

    it('with Tanks full answers needs_confirm and changes nothing; confirmed, it goes on Tank stand-by', async () => {
      await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      const before = await everything();
      const refused = await bot(1, { role: 'tank' });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ reason: 'needs_confirm', needsConfirm: true, error: "Tanks are full. Switching to Tank gives up your Healer slot, and you'll go on stand-by for Tanks." });
      expect(await everything()).toEqual(before);
      expect(await (await bot(1, { role: 'tank', confirm: true })).json()).toMatchObject({ role: 'tank', roleChosen: true, place: 'standby' });
      expect(await row(1)).toMatchObject({ standing: 'BENCH', chosenRole: 'TANK' });
    });

    it("refuses a role the class can't play, or that isn't a slot role, as invalid and changes nothing", async () => {
      await seed(5, { standing: 'ROSTER', queuedAt: at(100) });
      const before = await everything();
      const res = await bot(5, { role: 'tank' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ reason: 'invalid', error: "Sample Five is a Mage and can't play Tank." });
      for (const role of ['melee', 'Tank', 3, {}]) {
        const bad = await bot(5, { role });
        expect(bad.status).toBe(400);
        expect(await bad.json()).toEqual({ reason: 'invalid', error: 'role must be tank, healer, dps or null.' });
      }
      expect(await everything()).toEqual(before);
    });

    it('an omitted role keeps a chosen one on the same character; null goes back to the default', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'DPS' });
      expect(await (await bot(1, {})).json()).toMatchObject({ role: 'dps', roleChosen: true });
      expect(await (await bot(1, { role: null })).json()).toMatchObject({ role: 'healer', roleChosen: false, place: 'roster' });
      expect((await row(1)).chosenRole).toBeNull();
    });

    it('a replayed request returns the original body and changes nothing more', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      const first = await bot(1, { role: 'tank' }, 'role-key');
      const body = await first.json();
      const after = await everything();
      // Someone else takes the Tank slot meanwhile; the replay still answers as the first time did.
      const replay = await bot(1, { role: 'dps' }, 'role-key');
      expect(replay.headers.get('Idempotent-Replay')).toBe('true');
      // The replay leaves out the level, as for any switch (SYNC-SPEC §4).
      const character = Object.fromEntries(Object.entries(body.character).filter(([key]) => key !== 'level' && key !== 'underRaidLevel'));
      expect(await replay.json()).toEqual({ ...body, character });
      expect(await everything()).toEqual(after);
    });
  });

  // Sample Two (Warrior, Tank slot) switches with no role sent; DPS is full (Sample Five) and so is
  // Healers (Sample Three). Sample Claw (Druid, own role DPS) can tank; Sample Reed (Shaman healer) can't.
  describe('switching character with no role sent (#728; SYNC-SPEC §4 and §7, Chosen role)', () => {
    beforeEach(async () => {
      await db.character.create({ data: { id: 'c2-druid', userId: 'u2', name: 'Sample Claw', class: 'DRUID', spec: 'Feral', raidRole: 'MELEE', isMain: false, rank: 'RAIDER' } });
      await db.character.create({ data: { id: 'c2-shaman', userId: 'u2', name: 'Sample Reed', class: 'SHAMAN', spec: 'Restoration', raidRole: 'HEALER', isMain: false, rank: 'RAIDER' } });
      await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(5, { standing: 'ROSTER', queuedAt: at(100) });
    });
    const bot = (body: Record<string, unknown>) => BOT_CHARACTER(new Request('http://localhost/api/bot/raids/raid/character', {
      method: 'PUT', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ discordId: id(2), ...body }),
    }), params);

    it('own role full and the held role playable: keeps the held role as a choice and the slot, with no warning', async () => {
      const res = await choose(2, { characterId: 'c2-druid' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ character: { id: 'c2-druid' }, role: 'tank', roleChosen: true, place: 'roster', placement: "You're on the roster as a Tank." });
      expect(await row(2)).toMatchObject({ characterId: 'c2-druid', chosenRole: 'TANK', standing: 'ROSTER' });
      expect(await standing(5)).toBe('ROSTER');
    });

    it("the bot's route keeps it the same way", async () => {
      expect(await (await bot({ characterId: 'c2-druid' })).json()).toMatchObject({ role: 'tank', roleChosen: true, place: 'roster' });
      expect(await row(2)).toMatchObject({ characterId: 'c2-druid', chosenRole: 'TANK', standing: 'ROSTER' });
    });

    it("own role full and the held role not playable: the go-ahead warning, then the character's own role", async () => {
      const refused = await choose(2, { characterId: 'c2-shaman' });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "Healers are full. Bringing Sample Reed gives up your Tank slot, and you'll go on stand-by for Healers.", needsConfirm: true });
      expect(await row(2)).toMatchObject({ characterId: 'c2', chosenRole: null, standing: 'ROSTER' });
      expect(await (await choose(2, { characterId: 'c2-shaman', confirm: true })).json()).toMatchObject({ role: 'healer', roleChosen: false, place: 'standby' });
    });

    it('own role free: the switch brings the own role, giving the held slot up freely', async () => {
      await db.raid.update({ where: { id: 'raid' }, data: { requirements: { tank: 1, healer: 1, dps: 2 } } });
      expect(await (await choose(2, { characterId: 'c2-druid' })).json()).toMatchObject({ role: 'dps', roleChosen: false, place: 'roster' });
      expect(await row(2)).toMatchObject({ characterId: 'c2-druid', chosenRole: null });
    });

    it('a role sent is taken as sent: the own role, full, asks first', async () => {
      const refused = await choose(2, { characterId: 'c2-druid', role: 'dps' });
      expect(await refused.json()).toEqual({ error: "DPS are full. Bringing Sample Claw gives up your Tank slot, and you'll go on stand-by for DPS.", needsConfirm: true });
      expect(await (await bot({ characterId: 'c2-druid', role: null, confirm: true })).json()).toMatchObject({ role: 'dps', roleChosen: false, place: 'standby' });
      expect(await row(2)).toMatchObject({ characterId: 'c2-druid', chosenRole: null, standing: 'BENCH' });
    });

    it("an officer's change for someone else brings the character's own role, keeping the slot past the number", async () => {
      as(9);
      const res = await CHARACTER(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ characterId: 'c2-druid', forUserId: 'u2' }) }), params);
      expect(await res.json()).toMatchObject({ role: 'dps', roleChosen: false, place: 'roster' });
      expect(await row(2)).toMatchObject({ characterId: 'c2-druid', chosenRole: null, standing: 'ROSTER' });
    });

    it('leaving the core character still asks first with its own sentence; confirmed, the held role is kept', async () => {
      await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c2', userId: 'u2' } });
      const refused = await choose(2, { characterId: 'c2-druid' });
      expect(await refused.json()).toEqual({ needsConfirm: true,
        error: "Bringing Sample Claw gives up your core slot with Sample Two. Sample Claw signs up like anyone else, and the core slot won't come back if you change your mind." });
      expect(await (await choose(2, { characterId: 'c2-druid', confirm: true })).json()).toMatchObject({ role: 'tank', roleChosen: true, place: 'roster' });
      expect(await db.raidCore.findFirstOrThrow()).toMatchObject({ releaseReason: 'SWITCHED' });
    });
  });

  describe("the bot's viewer block carries each choice (#722)", () => {
    it('a lone Druid gets its character with every role it can play; a lone Mage gets none', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(5, { standing: 'ROSTER', queuedAt: at(100) });
      expect((await botRaid(1)).viewer).toMatchObject({ role: 'healer', roleChosen: false,
        characters: [{ id: 'c1', name: 'Sample Bark', wowClass: 'druid', spec: 'Restoration', raidRole: 'healer', isMain: true, roles: ['healer', 'tank', 'dps'] }] });
      const mage = (await botRaid(5)).viewer;
      expect(mage).toMatchObject({ role: 'dps', roleChosen: false });
      expect(mage).not.toHaveProperty('characters');
    });

    it('a member with alts gets every character with its roles, and the /respond reply carries the same', async () => {
      await db.character.create({ data: { id: 'c5-alt', userId: 'u5', name: 'Sample Shield', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false, rank: 'RAIDER', level: 54, levelCheckedAt: new Date() } });
      await seed(5, { standing: 'ROSTER', queuedAt: at(100) });
      // Each item carries its level, for the Discord character menu's " · Level N" (#728).
      const characters = [
        { id: 'c5', name: 'Sample Five', wowClass: 'mage', spec: 'Frost', raidRole: 'ranged', level: null, underRaidLevel: false, isMain: true, roles: ['dps'] },
        { id: 'c5-alt', name: 'Sample Shield', wowClass: 'warrior', spec: 'Protection', raidRole: 'tank', level: 54, underRaidLevel: true, isMain: false, roles: ['tank', 'dps'] },
      ];
      expect((await botRaid(5)).viewer.characters).toEqual(characters);
      const res = await BOT_RESPOND(new Request('http://localhost/api/bot/raids/raid/respond', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({ discordId: id(5), response: 'ACCEPT', characterId: 'c5-alt', confirm: true }) }), params);
      expect(res.status).toBe(200);
      expect((await res.json()).viewer).toMatchObject({ character: { id: 'c5-alt' }, role: 'tank', roleChosen: false, characters });
    });
  });

  describe('a deleted or changed character and the role chosen for it (#722)', () => {
    const edit = (n: number, character: string, input: Record<string, string>) => editCharacter(`u${n}`, character, input);

    it('deleting the brought character clears the choice: the sign-up loses its slot and waits in the main\'s own role', async () => {
      await db.character.create({ data: { id: 'c3-alt', userId: 'u3', name: 'Sample Leaf', class: 'DRUID', spec: 'Restoration', raidRole: 'HEALER', isMain: false, rank: 'RAIDER' } });
      await seed(3, { characterId: 'c3-alt', standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      // Healers are full, so the main (a Priest healer) waits on their line.
      await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
      await seed(2, { standing: 'BENCH', queuedAt: at(90) });
      const res = await BOT_DELETE_ALT(new Request('http://localhost', { method: 'DELETE', headers: { authorization: `Bearer ${SECRET}` } }),
        { params: Promise.resolve({ discordId: id(3), characterId: 'c3-alt' }) });
      expect(res.status).toBe(204);
      expect(await row(3)).toMatchObject({ characterId: null, chosenRole: null, standing: 'BENCH' });
      expect((await botRaid(3)).viewer).toMatchObject({ character: { id: 'c3' }, role: 'healer', roleChosen: false, place: 'standby' });
      // The Tank slot it held fills from stand-by.
      expect(await standing(2)).toBe('ROSTER');
    });

    it("a class change the choice no longer fits clears it, moving the slot without bumping anyone; the freed role fills", async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      await seed(3, { standing: 'ROSTER', queuedAt: at(95) });
      await seed(2, { standing: 'BENCH', queuedAt: at(90) });
      expect((await edit(1, 'c1', { name: 'Sample Bark', wowClass: 'priest', spec: 'Holy', role: 'healer' })).status).toBe(200);
      expect(await row(1)).toMatchObject({ chosenRole: null, standing: 'ROSTER' });
      expect(await standing(3)).toBe('ROSTER');
      expect(await standing(2)).toBe('ROSTER');
      expect((await botRaid(1)).viewer).toMatchObject({ role: 'healer', roleChosen: false });
    });

    it('a class change the choice still fits keeps it', async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'TANK' });
      const before = await row(1);
      expect((await edit(1, 'c1', { name: 'Sample Bark', wowClass: 'paladin', spec: 'Holy', role: 'healer' })).status).toBe(200);
      expect(await row(1)).toEqual({ ...before, updatedAt: expect.any(Date) });
      expect((await botRaid(1)).viewer).toMatchObject({ role: 'tank', roleChosen: true });
    });

    it("an edit of the character's own role keeps a chosen role, and moves a sign-up on the default as today", async () => {
      await seed(1, { standing: 'ROSTER', queuedAt: at(100), chosenRole: 'DPS' });
      await seed(4, { standing: 'ROSTER', queuedAt: at(100) });
      expect((await edit(1, 'c1', { name: 'Sample Bark', wowClass: 'druid', spec: 'Feral', role: 'tank' })).status).toBe(200);
      expect(await row(1)).toMatchObject({ chosenRole: 'DPS', standing: 'ROSTER' });
      expect((await botRaid(1)).viewer).toMatchObject({ role: 'dps', roleChosen: true });
      expect((await edit(4, 'c4', { name: 'Sample Four', wowClass: 'paladin', spec: 'Protection', role: 'tank' })).status).toBe(200);
      expect(await row(4)).toMatchObject({ chosenRole: null, standing: 'ROSTER' });
      expect((await botRaid(4)).viewer).toMatchObject({ role: 'tank', roleChosen: false });
    });
  });
});
