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
import { coreCandidates, editCoreList } from './core-list';

// Setting a raid's core list through Schedule a raid and Edit raid (#627, critique findings 5
// and 9), on a real PostgreSQL.
// CORE_LIST_INTEGRATION=1 npx vitest run lib/core-list.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;

describe.skipIf(process.env.CORE_LIST_INTEGRATION !== '1')('core-list edits on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=core_list_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/core_list_test` });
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

  // One Tank and one Healer slot. Raiders 1 (Healer main c1, Tank alt) and 2 (Healer c2); 3 a
  // view-only member's Healer; 9 an officer.
  const form = { templateId: 'tmpl', date: '2099-11-04', time: '19:00', durationMin: 180, requirements: { tank: 1, healer: 1, dps: 0 }, notes: '' };
  let raidId: string;
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob" CASCADE');
    await db.raidTemplate.create({ data: { id: 'tmpl', name: 'Sample Keep', short: 'SK', size: 2, requirements: { tank: 1, healer: 1, dps: 0 } } });
    const users: [number, 'MEMBER' | 'SOCIAL' | 'OFFICER', 'RAIDER' | 'SOCIAL' | 'OFFICER'][] = [[1, 'MEMBER', 'RAIDER'], [2, 'MEMBER', 'RAIDER'], [3, 'SOCIAL', 'SOCIAL'], [9, 'OFFICER', 'OFFICER']];
    for (const [n, role, rank] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Sample ${n}`, role, rank, inGuild: true,
        characters: { create: { id: `c${n}`, name: `Sample N${'abcdefghij'[n]}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank } } } });
    }
    await db.character.create({ data: { id: 'alt1', userId: 'u1', name: 'Sample Alt', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
    const res = await POST(new Request('http://localhost', { method: 'POST', body: JSON.stringify(form) }));
    expect(res.status).toBe(201);
    raidId = (await res.json()).id;
  });

  const edit = async (body: Record<string, unknown>) => {
    const res = await PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form, ...body }) }), { params: Promise.resolve({ id: raidId }) });
    return { status: res.status, body: await res.json() };
  };
  const answer = (n: number, data: Partial<Prisma.SignupUncheckedUpdateInput>) =>
    db.signup.upsert({ where: { raidId_userId: { raidId, userId: `u${n}` } }, create: { raidId, userId: `u${n}`, source: 'WEB', ...data } as Prisma.SignupUncheckedCreateInput, update: data });
  const row = (n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId, userId: `u${n}` } } });
  const core = () => db.raidCore.findMany({ where: { raidId }, orderBy: { characterId: 'asc' }, select: { characterId: true, releasedAt: true, releaseReason: true } });
  const given = () => db.outboxJob.findMany({ where: { type: 'raid.slot.given' }, orderBy: { createdAt: 'asc' } }).then((list) => list.map((j) => j.payload));

  it('schedules a raid with a core list and lock-in hours, and refuses what it must', async () => {
    const res = await POST(new Request('http://localhost', { method: 'POST', body: JSON.stringify({ ...form, date: '2099-11-11', core: ['c1'], lockInHours: 36 }) }));
    expect(res.status).toBe(201);
    const made = await db.raid.findUniqueOrThrow({ where: { id: (await res.json()).id }, select: { lockInHours: true, core: { select: { characterId: true, userId: true, releasedAt: true } } } });
    expect(made).toEqual({ lockInHours: 36, core: [{ characterId: 'c1', userId: 'u1', releasedAt: null }] });
    expect((await db.raid.findUniqueOrThrow({ where: { id: raidId } })).lockInHours).toBe(24);
    expect(await edit({ core: ['c1', 'alt1'] })).toEqual({ status: 400, body: { error: "Sample Nb and Sample Alt are both Sample 1's characters. Pick one character per member." } });
    expect(await edit({ core: ['c3'] })).toEqual({ status: 400, body: { error: "Sample Nd can't be core: Sample 3 can't sign up for raids." } });
    expect(await core()).toEqual([]);
  });

  it('adding a member who accepted with the character and waits on stand-by puts them on the roster with "You\'re in"', async () => {
    await answer(2, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'c2' });
    await answer(1, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c1', movedOffAt: new Date() });
    expect(await edit({ core: ['c1'] })).toMatchObject({ status: 200, body: { warnings: [] } });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', movedOffAt: null });
    // Core members always get in: the Healer already in a slot keeps it, over by 1.
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([{ raidId, discordId: id(1), characterName: 'Sample Nb', role: 'healer', byOfficer: true }]);
  });

  it('adding a member signed up with another character changes nothing, and warns', async () => {
    await answer(1, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'alt1' });
    const res = await edit({ core: ['c1'] });
    expect(res.body.warnings).toEqual([{ kind: 'other_character', characterId: 'c1', message: 'Signed up with Sample Alt. Holds no core slot unless they switch to Sample Nb before lock-in.' }]);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', characterId: 'alt1' });
    expect(await core()).toEqual([{ characterId: 'c1', releasedAt: null, releaseReason: null }]);
    expect(await given()).toEqual([]);
  });

  it('adding a member who declined changes nothing, and says they declined', async () => {
    await answer(1, { response: 'ABSENT', standing: 'ROSTER', characterId: 'c1' });
    expect((await edit({ core: ['c1'] })).body.warnings).toEqual([{ kind: 'declined', characterId: 'c1', message: 'Declined this raid. Stays declined unless they accept.' }]);
    expect(await row(1)).toMatchObject({ response: 'ABSENT', standing: 'ROSTER' });
  });

  it('removing an unanswered core character frees its slot, which fills', async () => {
    await edit({ core: ['c1'] });
    // The held Healer slot sends 2's Accept to stand-by.
    await answer(2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
    expect((await edit({ core: [] })).status).toBe(200);
    expect(await core()).toEqual([]);
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([{ raidId, discordId: id(2), characterName: 'Sample Nc', role: 'healer', byOfficer: false }]);
  });

  it('removing a core member who accepted leaves them on the roster as an ordinary Accept', async () => {
    await answer(1, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'c1' });
    await edit({ core: ['c1'] });
    expect((await edit({ core: [] })).body.warnings).toEqual([]);
    expect(await row(1)).toMatchObject({ response: 'ACCEPT', standing: 'ROSTER' });
    expect(await core()).toEqual([]);
  });

  it('removing a Tentative core member moves them to stand-by, warns, and fills the slot', async () => {
    await answer(1, { response: 'TENTATIVE', standing: 'ROSTER', characterId: 'c1', queuedAt: new Date() });
    await edit({ core: ['c1'] });
    await answer(2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
    expect((await edit({ core: [] })).body.warnings).toEqual([{ kind: 'tentative_removed', characterId: 'c1', message: 'Sample 1 is Tentative. Removing Sample Nb moved them to stand-by.' }]);
    expect(await row(1)).toMatchObject({ response: 'TENTATIVE', standing: 'BENCH' });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await given()).toEqual([{ raidId, discordId: id(2), characterName: 'Sample Nc', role: 'healer', byOfficer: false }]);
  });

  it('a raised role number and a new core character in one edit fill against the new core list', async () => {
    await answer(2, { response: 'ACCEPT', standing: 'ROSTER', characterId: 'c2', queuedAt: new Date() });
    await answer(9, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c9', queuedAt: new Date() });
    // The second Healer slot goes to the unanswered core character, not to 9 waiting on stand-by.
    expect((await edit({ requirements: { tank: 0, healer: 2, dps: 0 }, core: ['c1'] })).status).toBe(200);
    expect(await row(9)).toMatchObject({ standing: 'BENCH' });
    expect(await given()).toEqual([]);
  });

  it('replacing a character with another of the same member is a removal plus an addition', async () => {
    await edit({ core: ['c1'] });
    await answer(2, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c2', queuedAt: new Date() });
    expect((await edit({ core: ['alt1'] })).status).toBe(200);
    expect(await core()).toEqual([{ characterId: 'alt1', releasedAt: null, releaseReason: null }]);
    // The Healer slot c1 held opens and fills; the Tank alt now holds the Tank slot.
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
  });

  it('keeps an ended hold as it is while its character stays listed', async () => {
    await edit({ core: ['c1'] });
    await db.raidCore.updateMany({ where: { raidId }, data: { releasedAt: new Date(), releaseReason: 'DECLINED' } });
    await edit({ core: ['c1'], notes: 'again' });
    expect(await core()).toEqual([{ characterId: 'c1', releasedAt: expect.any(Date), releaseReason: 'DECLINED' }]);
  });

  it('after lock-in, a character whose member hasn\'t answered with it holds nothing', async () => {
    await db.raid.update({ where: { id: raidId }, data: { lockedInAt: new Date() } });
    await answer(2, { response: 'TENTATIVE', standing: 'BENCH', characterId: 'c2' });
    const res = await edit({ core: ['c1', 'c2'] });
    expect(res.body.warnings).toContainEqual({ kind: 'after_lock_in', characterId: 'c1', message: "Lock-in has passed and Sample 1 hasn't signed up with Sample Nb, so Sample Nb holds no core slot." });
    expect(await core()).toEqual([
      { characterId: 'c1', releasedAt: expect.any(Date), releaseReason: 'NO_ANSWER' },
      { characterId: 'c2', releasedAt: null, releaseReason: null },
    ]);
    // A Tentative with the character still gets the slot.
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
  });

  it('queues "You\'re in" in the same transaction as the change, so a failed edit sends nothing', async () => {
    await answer(1, { response: 'ACCEPT', standing: 'BENCH', characterId: 'c1' });
    const list = await coreCandidates(db, ['c1']);
    await expect(db.$transaction(async (tx) => {
      await editCoreList(tx, raidId, list);
      expect(await tx.outboxJob.count({ where: { type: 'raid.slot.given' } })).toBe(1);
      throw new Error('edit failed');
    })).rejects.toThrow('edit failed');
    expect(await given()).toEqual([]);
    expect(await row(1)).toMatchObject({ standing: 'BENCH' });
    expect(await core()).toEqual([]);
  });

  it('a core-list-only edit leaves a series raid attached; a lock-in edit detaches it', async () => {
    await db.raid.update({ where: { id: raidId }, data: { detached: false } });
    await edit({ core: ['c1'] });
    expect((await db.raid.findUniqueOrThrow({ where: { id: raidId } })).detached).toBe(false);
    await edit({ core: ['c1'], lockInHours: 48 });
    expect(await db.raid.findUniqueOrThrow({ where: { id: raidId } })).toMatchObject({ detached: true, lockInHours: 48 });
  });
});
