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
import { PUT as CHARACTER } from '@/app/api/raids/[id]/signup/character/route';
import { ackJob, claimJobs } from './outbox';
import { coreHolds, lockRaidSlots, slotRows, switchCharacter, switchCharacterInTransaction } from './character-switch';
import { heldSlots } from './core-hold';
import { overBy } from './signup-slots';
import { REASONS } from './signup-rules';

// An officer changing the character and role someone else brings (#718; SYNC-SPEC §7, Chosen role,
// and §5, `raid.signup.changed`), on a real PostgreSQL.
// OFFICER_CHANGE_INTEGRATION=1 npx vitest run lib/signup-officer-change.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;

describe.skipIf(process.env.OFFICER_CHANGE_INTEGRATION !== '1')('officer changes to a sign-up on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=officer_change_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/officer_change_test`, max: 20 });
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

  // Raider 1 brings Ink Well (Shaman, Healer), with the alts Ink Quill (Mage) and Ink Balm (Priest
  // Healer). Raiders 2 and 4 are Healers, 3 a Mage, 8 a Warrior Tank; 9 is an officer with a
  // Warrior alt. One slot per role.
  beforeEach(async () => {
    state.session = null;
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob" CASCADE');
    const users: [number, 'RAIDER' | 'OFFICER', string, string, 'TANK' | 'HEALER' | 'RANGED', string][] = [
      [1, 'RAIDER', 'Ink Well', 'SHAMAN', 'HEALER', 'Restoration'], [2, 'RAIDER', 'Paper Trail', 'PRIEST', 'HEALER', 'Holy'], [3, 'RAIDER', 'Sample Three', 'MAGE', 'RANGED', 'Frost'],
      [4, 'RAIDER', 'Red Tape', 'DRUID', 'HEALER', 'Restoration'], [8, 'RAIDER', 'Wax Seal', 'WARRIOR', 'TANK', 'Protection'], [9, 'OFFICER', 'Sample Nine', 'PRIEST', 'HEALER', 'Holy'],
    ];
    for (const [n, rank, name, cls, raidRole, spec] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Member ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name, class: cls as 'MAGE', spec, raidRole, isMain: true } } } });
    }
    await db.character.create({ data: { id: 'q1', userId: 'u1', name: 'Ink Quill', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED', isMain: false } });
    await db.character.create({ data: { id: 'b1', userId: 'u1', name: 'Ink Balm', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false } });
    await db.character.create({ data: { id: 't9', userId: 'u9', name: 'Nine Blade', class: 'WARRIOR', spec: 'Protection', raidRole: 'TANK', isMain: false } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    await db.raid.create({ data: { id: 'raid', name: 'Sample Keep — Thu', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 1 }, discordThreadId: 'thread', postedAt: new Date() } });
  });

  const as = (n: number) => { state.session = { discordId: id(n), role: n === 9 ? 'officer' : 'member' }; };
  const params = { params: Promise.resolve({ id: 'raid' }) };
  /** `by` changes `n`'s sign-up through the raid page's character route. */
  const change = async (by: number, n: number, body: Record<string, unknown>) => {
    as(by);
    return CHARACTER(new Request('http://localhost', { method: 'PUT', body: JSON.stringify({ characterId: `c${n}`, ...(by !== n || n === 9 ? { forUserId: `u${n}` } : {}), ...body }) }), params);
  };
  const officer = (n: number, body: Record<string, unknown>) => change(9, n, body);
  const row = (n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } });
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, characterId: `c${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const jobs = (type: string) => db.outboxJob.findMany({ where: { type }, orderBy: { createdAt: 'asc' } }).then((js) => js.map((j) => j.payload));
  const over = async () => { const rows = await slotRows(db, 'raid'); return overBy({ tank: 1, healer: 1, dps: 1 }, heldSlots(await coreHolds(db, 'raid'), rows), rows); };
  const dm = (n: number, fields: Record<string, unknown>) => ({ raidId: 'raid', discordId: id(n), removedReserves: [], slotGiven: false, ...fields });

  it('moves a Shaman healer to DPS with DPS full: keeps the slot over the number, the Healer slot fills, one DM', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(3, { standing: 'ROSTER', queuedAt: at(90) });
    await seed(2, { standing: 'BENCH', queuedAt: at(80) });
    const res = await officer(1, { role: 'dps' });
    expect(res.status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', chosenRole: 'DPS', response: 'ACCEPT', source: 'WEB', movedOffAt: null });
    expect((await row(1)).queuedAt!.getTime()).toBeGreaterThan(at(1).getTime());
    expect(await over()).toEqual({ tank: 0, healer: 0, dps: 1 });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await jobs('raid.slot.given')).toEqual([{ raidId: 'raid', discordId: id(2), characterName: 'Paper Trail', role: 'healer', byOfficer: false }]);
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'c1', characterName: 'Ink Well', role: 'dps', place: 'roster' })]);
    expect(await jobs('raid.update')).toHaveLength(1);
  });

  it('moves a stand-by Accept to a role with a free slot: the fill gives it, and the one DM says so', async () => {
    await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(1, { standing: 'BENCH', queuedAt: at(90) });
    expect((await officer(1, { role: 'dps' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', chosenRole: 'DPS' });
    expect(await jobs('raid.slot.given')).toEqual([]);
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'c1', characterName: 'Ink Well', role: 'dps', place: 'roster', slotGiven: true })]);
  });

  it('moves a stand-by Accept into a full role: the new line, place reset, still on stand-by', async () => {
    await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(1, { standing: 'BENCH', queuedAt: at(90) });
    expect((await officer(1, { role: 'dps' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', chosenRole: 'DPS' });
    expect((await row(1)).queuedAt!.getTime()).toBeGreaterThan(at(1).getTime());
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'c1', characterName: 'Ink Well', role: 'dps', place: 'standby' })]);
  });

  it.each([
    ['a member an officer moved off', { movedOffAt: at(30) }],
    ['a Tentative', { response: 'TENTATIVE' as const }],
  ])('leaves %s on stand-by in a role with a free slot', async (_label, data) => {
    await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(1, { standing: 'BENCH', queuedAt: at(90), ...data });
    expect((await officer(1, { role: 'dps' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', chosenRole: 'DPS' });
    expect(await jobs('raid.slot.given')).toEqual([]);
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'c1', characterName: 'Ink Well', role: 'dps', place: 'standby' })]);
  });

  it('keeps standing and place for another character in the same role', async () => {
    await seed(2, { standing: 'ROSTER', queuedAt: at(100) });
    const place = at(90);
    await seed(1, { standing: 'BENCH', queuedAt: place });
    await seed(4, { standing: 'BENCH', queuedAt: at(80) });
    expect((await officer(1, { characterId: 'b1' })).status).toBe(200);
    expect(await row(1)).toMatchObject({ standing: 'BENCH', characterId: 'b1', queuedAt: place });
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'b1', characterName: 'Ink Balm', role: 'healer', place: 'standby' })]);
    // A slot holder keeps the slot the same way.
    expect((await officer(2, { characterId: 'c2', role: 'dps' })).status).toBe(200);
    expect(await row(2)).toMatchObject({ standing: 'ROSTER', chosenRole: 'DPS' });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER' });
  });

  it('queues nothing for a no-op or a refusal', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    const before = await row(1);
    expect((await officer(1, {})).status).toBe(200);
    expect((await officer(1, { role: 'healer' })).status).toBe(200);
    // Ink Quill is a Mage, who can't heal.
    expect((await officer(1, { characterId: 'q1', role: 'healer' })).status).toBe(400);
    expect((await officer(1, { characterId: 'c2' })).status).toBe(403);
    await db.signup.update({ where: { id: before.id }, data: { response: 'ABSENT' } });
    expect((await officer(1, { role: 'dps' })).status).toBe(409);
    expect(await row(1)).toMatchObject({ characterId: 'c1', chosenRole: null, standing: 'ROSTER' });
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('takes the hold off a core member moved to an alt, who keeps an ordinary slot; one officers\' post', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { standing: 'ROSTER', response: 'TENTATIVE', queuedAt: at(100) });
    await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(2, { standing: 'BENCH', queuedAt: at(90) });
    expect((await officer(1, { characterId: 'q1' })).status).toBe(200);
    expect(await db.raidCore.findFirstOrThrow({ where: { userId: 'u1' } })).toMatchObject({ releasedAt: expect.any(Date), releaseReason: 'SWITCHED' });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', response: 'TENTATIVE', characterId: 'q1' });
    expect(await row(2)).toMatchObject({ standing: 'ROSTER' });
    expect(await jobs('raid.officers.post')).toEqual([expect.objectContaining({ kind: 'core_slot', character: 'Ink Well', role: 'healer', reason: 'switched', outcome: 'filled' })]);
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'q1', characterName: 'Ink Quill', role: 'dps', place: 'roster' })]);
  });

  it('keeps the hold on a core member\'s role change, the held slot in the new role', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
    expect((await officer(1, { role: 'dps' })).status).toBe(200);
    expect(await db.raidCore.findFirstOrThrow({ where: { userId: 'u1' } })).toMatchObject({ releasedAt: null, releaseReason: null });
    expect(await row(1)).toMatchObject({ standing: 'ROSTER', chosenRole: 'DPS' });
    expect(await over()).toEqual({ tank: 0, healer: 0, dps: 1 });
    expect(await jobs('raid.officers.post')).toEqual([]);
    expect(await jobs('raid.signup.changed')).toHaveLength(1);
  });

  it('gives an officer\'s own row the member rules: the go-ahead, and no DM', async () => {
    await seed(8, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(9, { standing: 'ROSTER', queuedAt: at(100) });
    const res = await officer(9, { characterId: 't9' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ needsConfirm: true });
    expect((await officer(9, { characterId: 't9', confirm: true })).status).toBe(200);
    expect(await row(9)).toMatchObject({ standing: 'BENCH', characterId: 't9' });
    expect(await jobs('raid.signup.changed')).toEqual([]);
  });

  it('warns a core officer changing their own row into a full role with the core wording; Confirm gives up the core slot, with no DM', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c9', userId: 'u9' } });
    await seed(9, { standing: 'ROSTER', queuedAt: at(100) });
    await seed(3, { standing: 'ROSTER', queuedAt: at(100) });
    const res = await officer(9, { role: 'dps' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Switching to DPS gives up your core slot with Sample Nine. DPS are full, so you'll go on stand-by for DPS, and the core slot won't come back if you change your mind.", needsConfirm: true });
    // Keep my slot sends nothing: the row and the hold are as they were.
    expect(await row(9)).toMatchObject({ standing: 'ROSTER', chosenRole: null });
    expect(await db.raidCore.findFirstOrThrow({ where: { userId: 'u9' } })).toMatchObject({ releasedAt: null });
    expect((await officer(9, { role: 'dps', confirm: true })).status).toBe(200);
    expect(await row(9)).toMatchObject({ standing: 'BENCH', chosenRole: 'DPS' });
    expect(await db.raidCore.findFirstOrThrow({ where: { userId: 'u9' } })).toMatchObject({ releasedAt: expect.any(Date) });
    expect(await jobs('raid.signup.changed')).toEqual([]);
  });

  it('refuses a member sending forUserId', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    expect((await change(2, 1, { role: 'dps' })).status).toBe(403);
    expect(await row(1)).toMatchObject({ chosenRole: null });
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('works after sign-ups close and is refused from the start', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    await db.raid.update({ where: { id: 'raid' }, data: { locksAt: at(10), status: 'LOCKED' } });
    expect((await officer(1, { role: 'dps' })).status).toBe(200);
    await db.raid.update({ where: { id: 'raid' }, data: { startsAt: at(5) } });
    const res = await officer(1, { role: 'healer' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: REASONS.started });
    expect(await row(1)).toMatchObject({ chosenRole: 'DPS' });
    expect(await jobs('raid.signup.changed')).toHaveLength(1);
  });

  it('keeps one DM when the bot\'s job fails and is retried', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    expect((await officer(1, { role: 'dps' })).status).toBe(200);
    // Only one job per raid is handed out at a time, so leave the DM alone in the queue.
    await db.outboxJob.deleteMany({ where: { type: { not: 'raid.signup.changed' } } });
    const [first] = await claimJobs(10);
    expect(first.type).toBe('raid.signup.changed');
    await ackJob(first.id, { ok: false, error: 'Discord was down' });
    await db.outboxJob.update({ where: { id: first.id }, data: { runAfter: new Date() } });
    const again = await claimJobs(10);
    expect(again.map((j) => j.id)).toContain(first.id);
    expect(await db.outboxJob.count({ where: { type: 'raid.signup.changed' } })).toBe(1);
  });

  it('serialises a member\'s own change and an officer\'s change to one sign-up', async () => {
    await seed(1, { standing: 'ROSTER', queuedAt: at(100) });
    let officerChange: ReturnType<typeof switchCharacter> | undefined;
    // The member's change holds the raid's slot lock; the officer's waits for it, then builds on its result.
    await db.$transaction(async (tx) => {
      await lockRaidSlots(tx, 'raid');
      officerChange = switchCharacter({ raidId: 'raid', userId: 'u1', characterId: 'c1', role: 'dps', actor: { role: 'officer' }, officerOverride: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await pool.query('SELECT "chosenRole" FROM "Signup" WHERE "userId" = $1', ['u1'])).rows).toEqual([{ chosenRole: null }]);
      expect(await switchCharacterInTransaction(tx, { raidId: 'raid', userId: 'u1', characterId: 'b1', actor: { role: 'member' }, goAhead: { confirmed: false } })).toMatchObject({ ok: true });
    }, { isolationLevel: 'ReadCommitted' });
    expect(await officerChange).toMatchObject({ ok: true, removed: [] });
    expect(await row(1)).toMatchObject({ characterId: 'c1', chosenRole: 'DPS', standing: 'ROSTER' });
    expect(await jobs('raid.signup.changed')).toEqual([dm(1, { characterId: 'c1', characterName: 'Ink Well', role: 'dps', place: 'roster' })]);
  });
});
