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
import { PATCH as MOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { GET as BOT_RAID } from '@/app/api/bot/raids/[id]/route';
import { lockInRaid } from './core-lockin';
import { loadRaidCards } from './raid-cards';

// The role a sign-up counts in (#716; SYNC-SPEC §3, Chosen role data): a stored choice is followed
// by every reader, on a real PostgreSQL. Nothing sets a choice yet, so the tests store it directly.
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
    state.session = null;
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob", "BotRequest" CASCADE');
    const users: [number, 'RAIDER' | 'OFFICER', string, 'DRUID' | 'WARRIOR' | 'PRIEST', 'TANK' | 'HEALER'][] = [
      [1, 'RAIDER', 'Sample Bark', 'DRUID', 'HEALER'], [2, 'RAIDER', 'Sample Two', 'WARRIOR', 'TANK'], [3, 'RAIDER', 'Sample Three', 'PRIEST', 'HEALER'], [9, 'OFFICER', 'Sample Nine', 'PRIEST', 'HEALER'],
    ];
    for (const [n, rank, name, cls, raidRole] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Member ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name, class: cls, spec: raidRole === 'TANK' ? 'Protection' : cls === 'DRUID' ? 'Restoration' : 'Holy', raidRole, isMain: true, rank } } } });
    }
    await db.raidTemplate.create({ data: { id: 'tpl', name: 'Sample Keep', short: 'SK', size: 3, requirements: { tank: 1, healer: 1, dps: 1 } } });
    await db.raid.create({ data: { id: 'raid', name: 'Sample Keep — Thu', templateId: 'tpl', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 1 }, discordThreadId: 'thread', postedAt: new Date() } });
  });

  const as = (n: number) => { state.session = { discordId: id(n), role: n === 9 ? 'officer' : 'member' }; };
  const params = { params: Promise.resolve({ id: 'raid' }) };
  const web = async (n: number, body: Record<string, unknown>) => { as(n); return WEB(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), params); };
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

  it("an unanswered core hold counts in the core character's own role, whatever the sign-up chose", async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { response: null, chosenRole: 'TANK' });
    const [card] = await loadRaidCards(new Date(0), id(1));
    expect(card.counts).toEqual({ tank: 0, healer: 1, melee: 0, ranged: 0 });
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
});
