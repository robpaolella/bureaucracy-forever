import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('@/lib/armory-store', () => ({ queueLevelLookup: () => {} }));
import { POST as SCHEDULE } from '@/app/api/raids/route';
import { PATCH as OFFICER_RANK } from '@/app/api/roster/members/[userId]/route';
import { POST as BOT_SYNC } from '@/app/api/bot/members/sync/route';
import { canAccessOfficerArea, canStoredUserAccessOfficerArea } from '@/lib/raid-lead';
import { loadCoreOptions } from '@/lib/core-options';
import { loadNotSubmitted } from '@/lib/roster-availability';
import { rosterUserIds } from '@/lib/tick';

// The Raid Lead rank (#802) on a real PostgreSQL: the migration, the editor and Discord both ways,
// the unset-id rule, scheduling, and counting as a raider.
// RAID_LEAD_INTEGRATION=1 npx vitest run lib/raid-lead.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const SECRET = 'raid-lead-secret';
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
const ROLES = { officer: '200000000000000001', member: '200000000000000002', raider: '200000000000000003', trial: '200000000000000004', social: '200000000000000005', raidLead: '200000000000000006' };

describe.skipIf(process.env.RAID_LEAD_INTEGRATION !== '1')('Raid Lead rank on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    const started = await startTestDatabase('raid_lead_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/raid_lead_test`, max: 10 });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { vi.unstubAllEnvs(); await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  // 1 a Raid Lead, 2 a Raider, 3 a Social, 9 an officer; every one a Holy Priest main.
  beforeEach(async () => {
    vi.unstubAllEnvs();
    vi.stubEnv('BOT_SHARED_SECRET', SECRET);
    vi.stubEnv('DISCORD_ROLE_OFFICER', ROLES.officer); vi.stubEnv('DISCORD_ROLE_MEMBER', ROLES.member);
    vi.stubEnv('DISCORD_ROLE_RAIDER', ROLES.raider); vi.stubEnv('DISCORD_ROLE_TRIAL', ROLES.trial); vi.stubEnv('DISCORD_ROLE_SOCIAL', ROLES.social);
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', ROLES.raidLead);
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob" CASCADE');
    const users: [number, 'RAID_LEAD' | 'RAIDER' | 'SOCIAL' | 'OFFICER'][] = [[1, 'RAID_LEAD'], [2, 'RAIDER'], [3, 'SOCIAL'], [9, 'OFFICER']];
    for (const [n, rank] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample N${'abcdefghij'[n]}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank } } } });
    }
    await db.raidTemplate.create({ data: { id: 'tmpl', name: 'Sample Keep', short: 'SK', size: 2, requirements: { tank: 1, healer: 1, dps: 0 } } });
    state.session = null;
  });

  const json = (method: string, body?: unknown, headers: Record<string, string> = {}) => new Request('http://localhost', { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const rank = (n: number) => db.user.findUniqueOrThrow({ where: { id: `u${n}` }, select: { rank: true, characters: { where: { isMain: true }, select: { rank: true } } } });
  const setRank = (n: number, value: string) => { state.session = { discordId: id(9), role: 'officer' }; return OFFICER_RANK(json('PATCH', { rank: value }), { params: Promise.resolve({ userId: `u${n}` }) }); };
  const roleJobs = () => db.outboxJob.findMany({ where: { type: 'member.roles.sync' }, orderBy: { createdAt: 'asc' } }).then((list) => list.map((j) => j.payload));
  const snapshot = (roles: Record<number, string[]>) => BOT_SYNC(json('POST', { members: Object.entries(roles).map(([n, r]) => ({ discordId: id(Number(n)), name: `Sample ${n}`, roles: r })), full: false }, { authorization: `Bearer ${SECRET}` }));
  const schedule = (n: number, role: string) => {
    state.session = { discordId: id(n), role };
    return SCHEDULE(json('POST', { templateId: 'tmpl', date: '2099-06-01', time: '20:00', durationMin: 180, requirements: { tank: 1, healer: 1, dps: 0 }, notes: '' }));
  };

  it('stores the new rank, after OFFICER in the enum order', async () => {
    const { rows } = await pool.query<{ labels: string[] }>(`SELECT enum_range(NULL::"Rank")::text[] AS labels`);
    expect(rows[0].labels).toEqual(['OFFICER', 'RAID_LEAD', 'RAIDER', 'TRIAL', 'SOCIAL']);
    expect(await rank(1)).toEqual({ rank: 'RAID_LEAD', characters: [{ rank: 'RAID_LEAD' }] });
  });

  it('sets Raid Lead from the editor with Raider and Raid Lead in Discord, and takes Raid Lead off again', async () => {
    expect((await setRank(2, 'raid_lead')).status).toBe(200);
    expect(await rank(2)).toEqual({ rank: 'RAID_LEAD', characters: [{ rank: 'RAID_LEAD' }] });
    expect((await setRank(2, 'raider')).status).toBe(200);
    expect(await roleJobs()).toEqual([
      { discordId: id(2), add: [ROLES.raider, ROLES.raidLead], remove: [ROLES.trial, ROLES.social] },
      { discordId: id(2), add: [ROLES.raider], remove: [ROLES.trial, ROLES.social, ROLES.raidLead] },
    ]);
  });

  it('without the Raid Lead id, the editor refuses Raid Lead and the sync keeps a stored one but syncs everyone else', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    expect((await setRank(2, 'raid_lead')).status).toBe(400);
    expect(await roleJobs()).toEqual([]);
    const res = await snapshot({ 1: [ROLES.member, ROLES.raider], 2: [ROLES.member, ROLES.social] });
    expect(await res.json()).toMatchObject({ rankChanged: 1 });
    expect((await rank(1)).rank).toBe('RAID_LEAD');
    expect((await rank(2)).rank).toBe('SOCIAL');
  });

  it('reads Raid Lead from Discord, Officer above it, and drops it when the role goes', async () => {
    await snapshot({ 2: [ROLES.member, ROLES.raider, ROLES.raidLead], 3: [ROLES.officer, ROLES.raidLead], 1: [ROLES.member, ROLES.raider] });
    expect((await rank(2)).rank).toBe('RAID_LEAD');
    expect((await rank(3)).rank).toBe('OFFICER');
    expect((await rank(1)).rank).toBe('RAIDER');
  });

  it('lets an officer and a Raid Lead schedule a raid, and nobody else; losing the rank loses it', async () => {
    expect((await schedule(9, 'officer')).status).toBe(201);
    expect((await schedule(1, 'member')).status).toBe(201);
    expect((await schedule(2, 'member')).status).toBe(403);
    expect((await schedule(3, 'member')).status).toBe(403);
    await snapshot({ 1: [ROLES.member, ROLES.raider] });
    expect((await schedule(1, 'member')).status).toBe(403);
    expect(await db.raid.count()).toBe(2);
  });

  it('answers officer-area access from the stored row, both ways, as rank, guild and the setting change', async () => {
    const both = async (n: number, role: 'member' | 'officer' | 'social') => [await canAccessOfficerArea({ discordId: id(n), role }), await canStoredUserAccessOfficerArea(id(n))];
    expect(await both(9, 'officer')).toEqual([true, true]);
    expect(await both(1, 'member')).toEqual([true, true]);
    expect(await both(2, 'member')).toEqual([false, false]);
    expect(await both(3, 'social')).toEqual([false, false]);
    expect(await both(77, 'member')).toEqual([false, false]);
    expect(await canAccessOfficerArea(null)).toBe(false);
    await db.user.update({ where: { id: 'u1' }, data: { inGuild: false } });
    expect(await both(1, 'member')).toEqual([false, false]);
    await db.user.update({ where: { id: 'u1' }, data: { inGuild: true } });
    await snapshot({ 1: [ROLES.member, ROLES.raider] });
    expect(await both(1, 'member')).toEqual([false, false]);
    await db.user.update({ where: { id: 'u2' }, data: { rank: 'RAID_LEAD' } });
    expect(await both(2, 'member')).toEqual([true, true]);
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    expect(await both(2, 'member')).toEqual([false, false]);
    expect(await both(9, 'officer')).toEqual([true, true]);
  });

  it('counts a Raid Lead as a raider: roster, core options and availability', async () => {
    expect((await rosterUserIds()).sort()).toEqual(['u1', 'u2', 'u9']);
    const options = await loadCoreOptions(null, null);
    expect(options!.characters.map((c) => [c.id, c.rank])).toEqual([['c1', 'raid_lead'], ['c2', 'raider'], ['c9', 'officer']]);
    expect((await loadNotSubmitted()).map((u) => u.discordName).sort()).toEqual(['Sample 1', 'Sample 2', 'Sample 9']);
  });
});
