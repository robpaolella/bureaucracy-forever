import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { PATCH as MEMBER_EDIT, DELETE as MEMBER_DELETE } from '@/app/api/me/characters/[characterId]/route';
import { PATCH as OFFICER_EDIT, DELETE as OFFICER_DELETE } from '@/app/api/roster/[characterId]/route';
import { PATCH as OFFICER_RANK } from '@/app/api/roster/members/[userId]/route';
import { PUT as BOT_MAIN } from '@/app/api/bot/members/[discordId]/main/route';
import { DELETE as BOT_DELETE } from '@/app/api/bot/members/[discordId]/characters/[characterId]/route';
import { POST as BOT_SYNC } from '@/app/api/bot/members/sync/route';
import { runTick } from '@/lib/tick';

// Character role changes, deleted characters, leaving the guild and rank changes move or fill
// slots (SYNC-SPEC §7, #624), through every write path, on a real PostgreSQL.
// ROSTER_CHANGES_INTEGRATION=1 npx vitest run lib/signup-roster-changes.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const HOUR = 3_600_000;
const SECRET = 'roster-changes-secret';
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const ROLES = { officer: '200000000000000001', member: '200000000000000002', raider: '200000000000000003', trial: '200000000000000004', social: '200000000000000005' };

describe.skipIf(process.env.ROSTER_CHANGES_INTEGRATION !== '1')('slots after roster changes on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=roster_changes_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/roster_changes_test`, max: 20 });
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

  // Members: 1 a raider with a Restoration Druid main and a Warrior tank alt; 2 a raider healer;
  // 3 and 4 raider tanks; 5 a social healer; 9 an officer healer. One slot per role.
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  // The clock stands still in each test, so a place in line can be compared exactly.
  afterEach(() => vi.useRealTimers());
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    vi.stubEnv('BOT_SHARED_SECRET', SECRET);
    vi.stubEnv('DISCORD_ROLE_OFFICER', ROLES.officer); vi.stubEnv('DISCORD_ROLE_MEMBER', ROLES.member);
    vi.stubEnv('DISCORD_ROLE_RAIDER', ROLES.raider); vi.stubEnv('DISCORD_ROLE_TRIAL', ROLES.trial); vi.stubEnv('DISCORD_ROLE_SOCIAL', ROLES.social);
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob" CASCADE');
    const users: [number, 'RAIDER' | 'SOCIAL' | 'OFFICER', 'DRUID' | 'PRIEST' | 'WARRIOR'][] = [[1, 'RAIDER', 'DRUID'], [2, 'RAIDER', 'PRIEST'], [3, 'RAIDER', 'WARRIOR'], [4, 'RAIDER', 'WARRIOR'], [5, 'SOCIAL', 'PRIEST'], [9, 'OFFICER', 'PRIEST']];
    for (const [n, rank, cls] of users) {
      const spec = cls === 'WARRIOR' ? 'Protection' : cls === 'DRUID' ? 'Restoration' : 'Holy';
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample N${'abcdefghij'[n]}`, class: cls, spec, raidRole: cls === 'WARRIOR' ? 'TANK' : 'HEALER', isMain: true, rank } } } });
    }
    await db.character.create({ data: { id: 'alt1', userId: 'u1', name: 'Sample Alt', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    await db.raid.create({ data: { id: 'raid', name: 'Sample raid', startsAt, locksAt: new Date(startsAt.getTime() - 24 * HOUR), requirements: { tank: 1, healer: 1, dps: 0 }, discordThreadId: 'thread' } });
    const past = new Date(Date.now() - HOUR);
    await db.raid.create({ data: { id: 'past', name: 'Started raid', startsAt: past, locksAt: new Date(past.getTime() - 24 * HOUR), status: 'LOCKED', requirements: { tank: 1, healer: 1, dps: 0 } } });
    state.session = null;
  });

  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>, raidId = 'raid') => db.signup.create({ data: { raidId, userId: `u${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
  const row = (n: number, raidId = 'raid') => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId, userId: `u${n}` } } });
  const given = () => db.outboxJob.findMany({ where: { type: 'raid.slot.given' }, orderBy: { createdAt: 'asc' } }).then((list) => list.map((j) => j.payload));
  const updates = () => db.outboxJob.count({ where: { type: 'raid.update', payload: { equals: { raidId: 'raid' } } } });
  const json = (method: string, body?: unknown, headers: Record<string, string> = {}) => new Request('http://localhost', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const asMember = (n: number) => { state.session = { discordId: id(n), role: 'member' }; };
  const asOfficer = () => { state.session = { discordId: id(9), role: 'officer' }; };
  const bot = (method: string, body?: unknown) => json(method, body, { authorization: `Bearer ${SECRET}` });
  const druid = (spec: 'Restoration' | 'Feral', role: 'healer' | 'tank') => ({ name: 'Sample Nb', wowClass: 'druid', spec, role });
  const member = (n: number, roles: string[]) => ({ discordId: id(n), name: `Sample ${n}`, roles });
  const snapshot = (overrides: Record<number, string[] | null>, full = true) => {
    const base: Record<number, string[]> = { 1: [ROLES.member, ROLES.raider], 2: [ROLES.member, ROLES.raider], 3: [ROLES.member, ROLES.raider], 4: [ROLES.member, ROLES.raider], 5: [ROLES.member, ROLES.social], 9: [ROLES.officer, ROLES.member] };
    const members = Object.entries({ ...base, ...overrides }).filter(([, roles]) => roles !== null).map(([n, roles]) => member(Number(n), roles as string[]));
    return BOT_SYNC(new Request('http://localhost', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ members, full }) }));
  };

  /** Raider 1 holds the Healer slot with the Druid; 2 waits for Healer; 3 holds the Tank slot; 4 waits for Tank. */
  const druidHealing = async () => {
    await seed(1, { standing: 'ROSTER', characterId: 'c1', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', characterId: 'c2', queuedAt: at(90) });
    await seed(3, { standing: 'ROSTER', characterId: 'c3', queuedAt: at(80) });
    await seed(4, { standing: 'BENCH', characterId: 'c4', queuedAt: at(70) });
  };
  const roleChanged = async () => {
    // The slot follows the Druid to Tank without bumping 3 (over by 1); the Healer slot goes to 2.
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(100) });
    expect(await row(3)).toMatchObject({ standing: 'ROSTER' });
    expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT' });
    expect(await given()).toEqual([{ raidId: 'raid', discordId: id(2), characterName: 'Sample Nc', role: 'healer', byOfficer: false }]);
    // One refresh of the raid post.
    expect(await updates()).toBe(1);
  };

  describe('a character\'s role changes', () => {

    it('through the members\' Manage characters route', async () => {
      await druidHealing();
      asMember(1);
      expect((await MEMBER_EDIT(json('PATCH', druid('Feral', 'tank')), { params: Promise.resolve({ characterId: 'c1' }) })).status).toBe(200);
      await roleChanged();
    });

    it('through the officers\' roster route', async () => {
      await druidHealing();
      asOfficer();
      expect((await OFFICER_EDIT(json('PATCH', { ...druid('Feral', 'tank'), rank: 'raider' }), { params: Promise.resolve({ characterId: 'c1' }) })).status).toBe(200);
      await roleChanged();
    });

    it('through the bot\'s "Set my main"', async () => {
      await druidHealing();
      const res = await BOT_MAIN(bot('PUT', { firstName: 'Sample', secondName: 'Nb', wowClass: 'druid', spec: 'Feral', raidRole: 'tank' }), { params: Promise.resolve({ discordId: id(1) }) });
      expect(res.status).toBe(200);
      await roleChanged();
    });

    it('moves a stand-by row to the new role\'s line, where a free slot takes it', async () => {
      await seed(3, { standing: 'ROSTER', characterId: 'c3', queuedAt: at(80) });
      await seed(2, { standing: 'ROSTER', characterId: 'c2', queuedAt: at(90) });
      await seed(1, { standing: 'BENCH', characterId: 'c1', queuedAt: at(100) });
      await db.signup.update({ where: { raidId_userId: { raidId: 'raid', userId: 'u3' } }, data: { response: 'ABSENT' } });
      asMember(1);
      expect((await MEMBER_EDIT(json('PATCH', druid('Feral', 'tank')), { params: Promise.resolve({ characterId: 'c1' }) })).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', queuedAt: at(100) });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(1), characterName: 'Sample Nb', role: 'tank', byOfficer: false }]);
    });

    it('changes nothing in a raid that has started', async () => {
      await seed(1, { standing: 'ROSTER', characterId: 'c1', queuedAt: at(100) }, 'past');
      await seed(2, { standing: 'BENCH', characterId: 'c2', queuedAt: at(90) }, 'past');
      asMember(1);
      expect((await MEMBER_EDIT(json('PATCH', druid('Feral', 'tank')), { params: Promise.resolve({ characterId: 'c1' }) })).status).toBe(200);
      expect(await row(2, 'past')).toMatchObject({ standing: 'BENCH' });
      expect(await given()).toEqual([]);
    });
  });

  describe('a brought character is deleted', () => {
    /** Raider 1 holds the Tank slot with the alt; 4 waits for Tank; 2 holds the Healer slot. */
    const altTanking = async () => {
      await seed(1, { standing: 'ROSTER', characterId: 'alt1', queuedAt: at(100) });
      await seed(4, { standing: 'BENCH', characterId: 'c4', queuedAt: at(70) });
      await seed(2, { standing: 'ROSTER', characterId: 'c2', queuedAt: at(90) });
    };
    const deleted = async () => {
      // The sign-up keeps its Accept, brings the main (Healer, full) and waits there, placed now.
      const own = await row(1);
      expect(own).toMatchObject({ standing: 'BENCH', response: 'ACCEPT', characterId: null });
      expect(own.queuedAt).toEqual(at(0));
      expect(await row(4)).toMatchObject({ standing: 'ROSTER' });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(4), characterName: 'Sample Ne', role: 'tank', byOfficer: false }]);
      // One refresh of the raid post, queued with the change.
      expect(await updates()).toBe(1);
    };

    it('through the members\' Manage characters route', async () => {
      await altTanking();
      asMember(1);
      expect((await MEMBER_DELETE(json('DELETE'), { params: Promise.resolve({ characterId: 'alt1' }) })).status).toBe(200);
      await deleted();
    });

    it('through the officers\' roster route', async () => {
      await altTanking();
      asOfficer();
      expect((await OFFICER_DELETE(json('DELETE'), { params: Promise.resolve({ characterId: 'alt1' }) })).status).toBe(200);
      await deleted();
    });

    it('through the bot\'s character route', async () => {
      await altTanking();
      expect((await BOT_DELETE(bot('DELETE'), { params: Promise.resolve({ discordId: id(1), characterId: 'alt1' }) })).status).toBe(204);
      await deleted();
    });

    it('leaves a sign-up with no character on stand-by when an officer deletes a lone main', async () => {
      await seed(3, { standing: 'ROSTER', characterId: 'c3', queuedAt: at(80) });
      await seed(4, { standing: 'BENCH', characterId: 'c4', queuedAt: at(70) });
      asOfficer();
      expect((await OFFICER_DELETE(json('DELETE'), { params: Promise.resolve({ characterId: 'c3' }) })).status).toBe(200);
      expect(await row(3)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT', characterId: null, queuedAt: at(0) });
      expect(await row(4)).toMatchObject({ standing: 'ROSTER' });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(4), characterName: 'Sample Ne', role: 'tank', byOfficer: false }]);
    });

    it('gives the member a free slot in the main\'s role when they are next in line', async () => {
      await seed(1, { standing: 'ROSTER', characterId: 'alt1', queuedAt: at(100) });
      asMember(1);
      expect((await MEMBER_DELETE(json('DELETE'), { params: Promise.resolve({ characterId: 'alt1' }) })).status).toBe(200);
      expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT', characterId: null });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(1), characterName: 'Sample Nb', role: 'healer', byOfficer: false }]);
    });
  });

  describe('a member leaves the guild', () => {
    /** Raider 1 holds the Healer slot here and in the started raid; 2 waits for Healer in both. */
    const holding = async () => {
      await seed(1, { standing: 'ROSTER', characterId: 'c1', queuedAt: at(100) });
      await seed(2, { standing: 'BENCH', characterId: 'c2', queuedAt: at(90) });
      await seed(1, { standing: 'ROSTER', characterId: 'c1', queuedAt: at(100) }, 'past');
      await seed(2, { standing: 'BENCH', characterId: 'c2', queuedAt: at(90) }, 'past');
    };
    const left = async () => {
      expect(await db.user.findUniqueOrThrow({ where: { id: 'u1' } })).toMatchObject({ inGuild: false });
      expect(await row(1)).toMatchObject({ standing: 'BENCH', response: 'ACCEPT', queuedAt: at(100) });
      expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
      expect(await row(1, 'past')).toMatchObject({ standing: 'ROSTER' });
      expect(await row(2, 'past')).toMatchObject({ standing: 'BENCH' });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(2), characterName: 'Sample Nc', role: 'healer', byOfficer: false }]);
    };

    it('missing from the bot\'s full snapshot', async () => {
      await holding();
      const res = await snapshot({ 1: null });
      expect(await res.json()).toMatchObject({ left: 1 });
      await left();
    });

    it('listed by the bot without a guild role', async () => {
      await holding();
      expect((await snapshot({ 1: [] }, false)).status).toBe(200);
      await left();
    });

    it('caught by tick step 1b when no sync freed the slot', async () => {
      await holding();
      await db.user.update({ where: { id: 'u1' }, data: { inGuild: false } });
      await runTick(new Date());
      await left();
      // A second tick changes nothing more.
      await runTick(new Date());
      expect(await given()).toHaveLength(1);
    });
  });

  describe('a rank change', () => {
    /** Social 5 waits alone for the free Healer slot; raider 3 holds the Tank slot. */
    const socialWaiting = async () => {
      await seed(5, { standing: 'BENCH', characterId: 'c5', queuedAt: at(60) });
      await seed(3, { standing: 'ROSTER', characterId: 'c3', queuedAt: at(80) });
      await seed(4, { standing: 'BENCH', characterId: 'c4', queuedAt: at(70) });
    };
    const promoted = async () => {
      expect(await row(5)).toMatchObject({ standing: 'ROSTER', response: 'ACCEPT', queuedAt: at(60) });
      expect(await given()).toEqual([{ raidId: 'raid', discordId: id(5), characterName: 'Sample Nf', role: 'healer', byOfficer: false }]);
    };
    const demoted = async () => {
      // A slot holder who becomes a social keeps the slot; their place is unchanged.
      expect(await row(3)).toMatchObject({ standing: 'ROSTER', queuedAt: at(80) });
      expect(await row(4)).toMatchObject({ standing: 'BENCH' });
    };

    it('through the officers\' rank route', async () => {
      await socialWaiting();
      asOfficer();
      expect((await OFFICER_RANK(json('PATCH', { rank: 'raider' }), { params: Promise.resolve({ userId: 'u5' }) })).status).toBe(200);
      await promoted();
      expect((await OFFICER_RANK(json('PATCH', { rank: 'social' }), { params: Promise.resolve({ userId: 'u3' }) })).status).toBe(200);
      await demoted();
      expect(await given()).toHaveLength(1);
    });

    it('through the bot\'s members sync', async () => {
      await socialWaiting();
      const res = await snapshot({ 5: [ROLES.member, ROLES.raider], 3: [ROLES.member, ROLES.social] });
      expect(await res.json()).toMatchObject({ rankChanged: 2 });
      await promoted();
      await demoted();
    });

    it('leaves a social who becomes a raider on stand-by when the role is full, in their place', async () => {
      await socialWaiting();
      await seed(2, { standing: 'ROSTER', characterId: 'c2', queuedAt: at(90) });
      asOfficer();
      expect((await OFFICER_RANK(json('PATCH', { rank: 'trial' }), { params: Promise.resolve({ userId: 'u5' }) })).status).toBe(200);
      expect(await row(5)).toMatchObject({ standing: 'BENCH', queuedAt: at(60) });
      expect(await given()).toEqual([]);
    });
  });
});
