import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: null as { discordId: string; role: string } | null, failOn: null as string | null }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session && { ...state.session, name: 'Sample' } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('@/lib/armory-store', () => ({ queueLevelLookup: () => {} }));
vi.mock('@/lib/character-level-refresh', () => ({ refreshCharacterLevels: async () => 0 }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: (run: () => unknown) => run() }));
// Fails the transaction at a chosen job, to show every post lands with its change or not at all.
vi.mock('@/lib/outbox', async (orig) => {
  const real = await orig<typeof import('@/lib/outbox')>();
  return { ...real, enqueue: async (...args: Parameters<typeof real.enqueue>) => {
    if (args[0] === state.failOn) throw new Error('enqueue failed');
    return real.enqueue(...args);
  } };
});
import { PUT as WEB } from '@/app/api/raids/[id]/signup/route';
import { PUT as WEB_CHARACTER } from '@/app/api/raids/[id]/signup/character/route';
import { PATCH as MOVE } from '@/app/api/raids/[id]/signups/[userId]/route';
import { PATCH as RAID_PATCH, DELETE as RAID_DELETE } from '@/app/api/raids/[id]/route';
import { DELETE as MEMBER_DELETE } from '@/app/api/me/characters/[characterId]/route';
import { GET as BOT_RAID } from '@/app/api/bot/raids/[id]/route';
import { coreCandidates, editCoreList, editSeriesCore } from './core-list';
import { ackJob, claimJobs } from './outbox';
import { runTick } from './tick';

// The officers' raid thread (#619; SYNC-SPEC §8, Officers' raid threads) and tick's sweep of
// members who left the guild (#646), on a real PostgreSQL.
// OFFICER_THREAD_INTEGRATION=1 npx vitest run lib/officer-thread.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
const HOUR = 3_600_000;
const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;

describe.skipIf(process.env.OFFICER_THREAD_INTEGRATION !== '1')("officers' raid threads on PostgreSQL", () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();

  beforeAll(async () => {
    const started = await startTestDatabase('officer_thread_test');
    container = started.container;
    const binding = started.binding;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/officer_thread_test`, max: 20 });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  // Raider 1's Tank main Sample Red is core; Sample Paper is their Healer alt. Raider 2 brings a
  // Tank, raider 3 a Healer, 5 a social-rank member with a Tank, 9 an officer. One Tank and one Healer slot.
  const startsAt = new Date(Date.now() + 72 * HOUR);
  const lockIn = new Date(startsAt.getTime() - 24 * HOUR);
  beforeEach(async () => {
    state.session = null;
    state.failOn = null;
    await pool.query('TRUNCATE "User", "Raid", "RaidSeries", "RaidTemplate", "OutboxJob", "BotRequest" CASCADE');
    const users: [number, 'RAIDER' | 'OFFICER' | 'SOCIAL', string, 'WARRIOR' | 'PRIEST'][] = [[1, 'RAIDER', 'Sample Red', 'WARRIOR'], [2, 'RAIDER', 'Sample Two', 'WARRIOR'], [3, 'RAIDER', 'Sample Three', 'PRIEST'], [5, 'SOCIAL', 'Sample Five', 'WARRIOR'], [9, 'OFFICER', 'Sample Nine', 'PRIEST']];
    for (const [n, rank, name, cls] of users) {
      await db.user.create({ data: { id: `u${n}`, discordId: id(n), discordName: `Member ${n}`, role: rank === 'OFFICER' ? 'OFFICER' : 'MEMBER', rank, inGuild: true,
        characters: { create: { id: `c${n}`, name, class: cls, spec: cls === 'WARRIOR' ? 'Protection' : 'Holy', raidRole: cls === 'WARRIOR' ? 'TANK' : 'HEALER', isMain: true, rank } } } });
    }
    await db.character.create({ data: { id: 'alt1', userId: 'u1', name: 'Sample Paper', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false } });
    await db.raidTemplate.create({ data: { id: 'tpl', name: 'Sample Keep', short: 'SK', size: 2, requirements: { tank: 1, healer: 1, dps: 0 } } });
    await db.raidSeries.create({ data: { id: 's1', templateId: 'tpl', weekday: 4, startTime: '20:00', durationMin: 180, createdById: 'u9', active: false } });
    await db.raid.create({ data: { id: 'raid', name: 'Sample Keep — Thu', seriesId: 's1', templateId: 'tpl', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 0 }, discordThreadId: 'thread', postedAt: new Date() } });
    await db.raidCore.create({ data: { raidId: 'raid', characterId: 'c1', userId: 'u1' } });
    await db.raidSeriesCore.create({ data: { seriesId: 's1', characterId: 'c1', userId: 'u1' } });
  });

  const as = (n: number) => { state.session = { discordId: id(n), role: n === 9 ? 'officer' : 'member' }; };
  const put = (body: Record<string, unknown>) => new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) });
  const params = { params: Promise.resolve({ id: 'raid' }) };
  const web = (n: number, body: Record<string, unknown>) => { as(n); return WEB(put(body), params); };
  const move = (userId: string, body: Record<string, unknown>) => { as(9); return MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid', userId }) }); };
  const seed = (n: number, data: Partial<Prisma.SignupUncheckedCreateInput>) => db.signup.create({ data: { raidId: 'raid', userId: `u${n}`, source: 'WEB', response: 'ACCEPT', ...data } });
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const posts = () => db.outboxJob.findMany({ where: { type: 'raid.officers.post' }, orderBy: { createdAt: 'asc' } }).then((jobs) => jobs.map((j) => j.payload));
  const hold = () => db.raidCore.findUnique({ where: { raidId_userId: { raidId: 'raid', userId: 'u1' } }, select: { releasedAt: true, releaseReason: true } });
  const lockedIn = () => db.raid.update({ where: { id: 'raid' }, data: { lockedInAt: new Date() } });
  /** Raider 2 waits for the Tank slot the core hold keeps. */
  const tankWaiting = () => seed(2, { characterId: 'c2', standing: 'BENCH', queuedAt: at(90) });
  const coreSlot = (over: Record<string, unknown>) => ({ raidId: 'raid', kind: 'core_slot', mentionOfficers: false, character: 'Sample Red', role: 'tank', filledBy: null, ...over });
  const twoGotIt = { outcome: 'filled', filledBy: { character: 'Sample Two', name: 'Member 2', byOfficer: false } };

  describe('a core slot given up: one post per way a hold ends, in the change\'s transaction', () => {
    it('a decline: names who got the slot', async () => {
      await tankWaiting();
      expect((await web(1, { response: 'absent', confirm: true })).status).toBe(200);
      expect(await posts()).toEqual([coreSlot({ reason: 'declined', ...twoGotIt })]);
    });

    it('a switch to another character in another role: the slot fills', async () => {
      await tankWaiting();
      await web(1, { response: 'accept' });
      as(1);
      expect((await WEB_CHARACTER(put({ characterId: 'alt1', confirm: true }), params)).status).toBe(200);
      expect(await posts()).toEqual([coreSlot({ reason: 'switched', ...twoGotIt })]);
    });

    it('a withdrawal after lock-in, with nobody to take the slot: open, and @Officer', async () => {
      await web(1, { response: 'accept' });
      await lockedIn();
      expect((await web(1, { response: null })).status).toBe(200);
      expect(await hold()).toMatchObject({ releaseReason: 'NO_ANSWER' });
      expect(await posts()).toEqual([coreSlot({ reason: 'withdrew', outcome: 'open', mentionOfficers: true })]);
    });

    it('a withdrawal before lock-in keeps the hold and posts nothing', async () => {
      await web(1, { response: 'accept' });
      await web(1, { response: null });
      expect(await posts()).toEqual([]);
    });

    it("an officer's move to stand-by, with a chosen replacement", async () => {
      await web(1, { response: 'accept' });
      await tankWaiting();
      expect((await move('u1', { standing: 'BENCH', replacementUserId: 'u2' })).status).toBe(200);
      expect(await posts()).toEqual([coreSlot({ reason: 'moved_off', outcome: 'filled', filledBy: { character: 'Sample Two', name: 'Member 2', byOfficer: true } })]);
    });

    it.each(['officer', 'raid-lead'])('an unanswered core move by %s leaves the slot open and posts', async (role) => {
      await tankWaiting();
      as(9);
      if (role === 'raid-lead') {
        vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'local-raid-lead');
        await db.user.update({ where: { id: 'u9' }, data: { role: 'MEMBER', rank: 'RAID_LEAD' } });
        state.session!.role = 'member';
      }
      const result = await MOVE(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ standing: 'BENCH' }) }), { params: Promise.resolve({ id: 'raid', userId: 'u1' }) });
      vi.unstubAllEnvs();
      expect(result.status).toBe(200);
      expect(await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: 'u2' } } })).toMatchObject({ standing: 'BENCH' });
      expect(await posts()).toEqual([coreSlot({ reason: 'moved_off', outcome: 'open' })]);
    });

    it.each([null, 'absent'])('an officer changing the answer to %s leaves the core slot open and posts after lock-in', async (response) => {
      await web(1, { response: 'accept' });
      await tankWaiting();
      await lockedIn();
      expect((await web(9, { forUserId: 'u1', response })).status).toBe(200);
      expect(await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: 'u2' } } })).toMatchObject({ standing: 'BENCH' });
      expect(await posts()).toEqual([coreSlot({ reason: response === null ? 'withdrew' : 'declined', outcome: 'open', mentionOfficers: true })]);
    });

    it('an officer freeing an ordinary slot still queues slot_free for a waiting social', async () => {
      await db.raidCore.deleteMany();
      await seed(1, { characterId: 'c1', standing: 'ROSTER', queuedAt: at(100) });
      await seed(5, { characterId: 'c5', standing: 'BENCH', queuedAt: at(80) });
      await lockedIn();
      expect((await web(9, { forUserId: 'u1', response: null })).status).toBe(200);
      expect(await posts()).toEqual([{ raidId: 'raid', kind: 'slot_free', mentionOfficers: true, role: 'tank', waiting: [{ character: 'Sample Five', tentative: false, social: true }] }]);
    });

    it('taken off the core list: an accepted member keeps an ordinary slot', async () => {
      await web(1, { response: 'accept' });
      await db.$transaction((tx) => editCoreList(tx, 'raid', []));
      expect(await posts()).toEqual([coreSlot({ reason: 'removed', outcome: 'kept' })]);
    });

    it('taken off the list and replaced by a member waiting with their core character: an officer gave the slot', async () => {
      await tankWaiting();
      await db.$transaction(async (tx) => editCoreList(tx, 'raid', await coreCandidates(tx, ['c2'])));
      expect(await posts()).toEqual([coreSlot({ reason: 'removed', outcome: 'filled', filledBy: { character: 'Sample Two', name: 'Member 2', byOfficer: true } })]);
    });

    it("taken off the series' list reaches the raid too", async () => {
      await tankWaiting();
      await db.$transaction((tx) => editSeriesCore(tx, 's1', new Date(), []));
      expect(await posts()).toEqual([coreSlot({ reason: 'removed', outcome: 'open' })]);
    });

    it('a pending hold ending, or one added after lock-in, posts nothing', async () => {
      await db.raidCore.deleteMany();
      await seed(1, { characterId: 'alt1', standing: 'ROSTER', queuedAt: at(80) });
      await db.$transaction(async (tx) => editCoreList(tx, 'raid', await coreCandidates(tx, ['c1'])));
      await db.$transaction(async (tx) => editCoreList(tx, 'raid', []));
      expect(await posts()).toEqual([]);
      await lockedIn();
      await db.$transaction(async (tx) => editCoreList(tx, 'raid', await coreCandidates(tx, ['c2'])));
      expect(await posts()).toEqual([]);
    });

    it('the character deleted', async () => {
      await db.raidCore.deleteMany();
      await db.raidCore.create({ data: { raidId: 'raid', characterId: 'alt1', userId: 'u1' } });
      await seed(3, { characterId: 'c3', standing: 'BENCH', queuedAt: at(80) });
      as(1);
      expect((await MEMBER_DELETE(new Request('http://localhost', { method: 'DELETE' }), { params: Promise.resolve({ characterId: 'alt1' }) })).status).toBe(200);
      expect(await posts()).toEqual([coreSlot({ character: 'Sample Paper', role: 'healer', reason: 'deleted', outcome: 'filled', filledBy: { character: 'Sample Three', name: 'Member 3', byOfficer: false } })]);
    });

    it('the member leaving the guild, found by the next tick (#646)', async () => {
      await tankWaiting();
      await db.user.update({ where: { id: 'u1' }, data: { inGuild: false } });
      await runTick();
      expect(await hold()).toMatchObject({ releaseReason: 'LEFT_GUILD' });
      expect(await posts()).toEqual([coreSlot({ reason: 'left_guild', ...twoGotIt })]);
    });

    it('a failed post rolls the change back', async () => {
      await tankWaiting();
      state.failOn = 'raid.officers.post';
      await web(1, { response: 'absent', confirm: true }).catch(() => null);
      expect(await hold()).toEqual({ releasedAt: null, releaseReason: null });
      expect(await db.outboxJob.count()).toBe(0);
      expect(await db.signup.count({ where: { userId: 'u1' } })).toBe(0);
    });
  });

  describe("tick's sweep of members who left the guild (#646)", () => {
    const leave = (n: number) => db.user.update({ where: { id: `u${n}` }, data: { inGuild: false } });
    const standing = (n: number) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'raid', userId: `u${n}` } } }).then((s) => s.standing);

    it('ends an unanswered hold with no sign-up (LEFT_GUILD), and the slot fills on the same tick', async () => {
      await tankWaiting();
      await leave(1);
      await runTick();
      expect(await hold()).toMatchObject({ releaseReason: 'LEFT_GUILD' });
      expect(await standing(2)).toBe('ROSTER');
    });

    it('leaves a member still in the guild, and a hold already released, alone', async () => {
      await tankWaiting();
      await runTick();
      expect(await hold()).toEqual({ releasedAt: null, releaseReason: null });
      const released = new Date('2026-01-01T00:00:00Z');
      await db.raidCore.updateMany({ data: { releasedAt: released, releaseReason: 'OFFICER' } });
      await leave(1);
      await runTick();
      expect(await hold()).toEqual({ releasedAt: released, releaseReason: 'OFFICER' });
    });

    it.each([['started', { startsAt: new Date(Date.now() - HOUR) }], ['cancelled', { status: 'CANCELLED' as const, cancelledAt: new Date() }]])('leaves a hold on a %s raid alone', async (_, data) => {
      await db.raid.update({ where: { id: 'raid' }, data });
      await leave(1);
      await runTick();
      // A started raid may lock in, but nothing ends a hold for leaving.
      expect(await hold()).not.toMatchObject({ releaseReason: 'LEFT_GUILD' });
    });

    it('settles a member with both a slot and a hold once', async () => {
      await db.raidCore.deleteMany();
      await db.raid.create({ data: { id: 'other', name: 'Other', startsAt, locksAt: new Date(startsAt.getTime() - 2 * HOUR), requirements: { tank: 1, healer: 1, dps: 0 } } });
      await db.raidCore.create({ data: { raidId: 'other', characterId: 'c1', userId: 'u1' } });
      await seed(1, { characterId: 'c1', standing: 'ROSTER', queuedAt: at(100) });
      await tankWaiting();
      await leave(1);
      await runTick();
      expect(await standing(1)).toBe('BENCH');
      expect(await standing(2)).toBe('ROSTER');
      expect(await db.raidCore.findFirst({ where: { raidId: 'other' } })).toMatchObject({ releaseReason: 'LEFT_GUILD' });
      // One "You're in" for raider 2, one stand-by row: each change happened once.
      expect(await db.outboxJob.count({ where: { type: 'raid.slot.given' } })).toBe(1);
    });
  });

  describe('lock-in summary', () => {
    it('queues one summary with the counts and released slots, once', async () => {
      await tankWaiting();
      await seed(3, { characterId: 'c3', standing: 'ROSTER', queuedAt: at(80) });
      await runTick(lockIn);
      await runTick(new Date(lockIn.getTime() + 60_000));
      expect(await posts()).toEqual([{
        raidId: 'raid', kind: 'lockin', mentionOfficers: false,
        roles: [{ role: 'tank', taken: 1, needed: 1 }, { role: 'healer', taken: 1, needed: 1 }, { role: 'dps', taken: 0, needed: 0 }],
        released: [{ character: 'Sample Red', role: 'tank' }], coreTentative: [], waiting: [],
      }]);
    });

    it('pings for a core member still Tentative', async () => {
      await web(1, { response: 'tentative' });
      await runTick(lockIn);
      expect(await posts()).toMatchObject([{ kind: 'lockin', mentionOfficers: true, coreTentative: [{ character: 'Sample Red', role: 'tank' }] }]);
    });

    it('pings for a free slot with only a social waiting', async () => {
      await seed(5, { characterId: 'c5', standing: 'BENCH', queuedAt: at(80) });
      await runTick(lockIn);
      expect(await posts()).toMatchObject([{ kind: 'lockin', mentionOfficers: true, waiting: [{ character: 'Sample Five', role: 'tank', tentative: false, social: true }] }]);
    });

    it('pings for a role over its number', async () => {
      await web(1, { response: 'accept' });
      await seed(2, { characterId: 'c2', standing: 'ROSTER', queuedAt: at(80) });
      await runTick(lockIn);
      expect(await posts()).toMatchObject([{ kind: 'lockin', mentionOfficers: true, roles: [{ role: 'tank', taken: 2, needed: 1 }, { role: 'healer', taken: 0, needed: 1 }, { role: 'dps', taken: 0, needed: 0 }] }]);
    });
  });

  describe('a free slot after lock-in that only an officer can fill', () => {
    it('posts once per change, and a second tick posts nothing', async () => {
      await web(1, { response: 'accept' });
      await seed(5, { characterId: 'c5', standing: 'BENCH', queuedAt: at(80) });
      await runTick(lockIn);
      const summary = (await posts()).length;
      await web(1, { response: 'absent', confirm: true });
      const slotFree = { raidId: 'raid', kind: 'slot_free', mentionOfficers: true, role: 'tank', waiting: [{ character: 'Sample Five', tentative: false, social: true }] };
      expect((await posts()).slice(summary)).toEqual([coreSlot({ reason: 'declined', outcome: 'open', mentionOfficers: true }), slotFree]);
      await runTick(new Date(lockIn.getTime() + HOUR));
      await runTick(new Date(lockIn.getTime() + 2 * HOUR));
      expect((await posts()).slice(summary)).toHaveLength(2);
      // The social answering again changes nothing; a raider Tentative joining the line does.
      expect((await web(5, { response: 'accept' })).status).toBe(200);
      expect((await posts()).slice(summary)).toHaveLength(2);
      await web(2, { response: 'tentative', characterId: 'c2' });
      expect((await posts()).slice(summary + 2)).toEqual([{ ...slotFree, waiting: [{ character: 'Sample Two', tentative: true, social: false }, ...slotFree.waiting] }]);
    });

    it('posts nothing before lock-in, or when a raider fills the slot', async () => {
      await web(1, { response: 'accept' });
      await seed(5, { characterId: 'c5', standing: 'BENCH', queuedAt: at(80) });
      await web(1, { response: 'absent', confirm: true });
      expect((await posts()).map((p) => (p as { kind: string }).kind)).toEqual(['core_slot']);
    });
  });

  describe('the closing line', () => {
    const cancel = () => { as(9); return RAID_PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ cancelled: true, reason: 'Sample' }) }), params); };
    const closing = async () => (await posts()).filter((p) => (p as { kind: string }).kind === 'closed');

    it('goes out on cancel only for a raid with a thread', async () => {
      expect((await cancel()).status).toBe(200);
      expect(await closing()).toEqual([]);
      await db.raid.update({ where: { id: 'raid' }, data: { cancelledAt: null, status: 'SCHEDULED', officerThreadId: 'officers' } });
      expect((await cancel()).status).toBe(200);
      expect(await closing()).toEqual([{ raidId: 'raid', kind: 'closed', mentionOfficers: false, outcome: 'cancelled' }]);
    });

    it('goes out once when two cancels race, and once when two ticks close the raid together', async () => {
      await db.raid.update({ where: { id: 'raid' }, data: { officerThreadId: 'officers' } });
      const [a, b] = await Promise.all([cancel(), cancel()]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(await closing()).toHaveLength(1);
      // raid.cancel is queued after the response (next/server `after`).
      await vi.waitFor(async () => expect(await db.outboxJob.count({ where: { type: 'raid.cancel' } })).toBe(1));
      await db.outboxJob.deleteMany();
      await db.raid.update({ where: { id: 'raid' }, data: { cancelledAt: null, status: 'LOCKED' } });
      const done = new Date(startsAt.getTime() + 5 * HOUR);
      const counts = await Promise.all([runTick(done), runTick(done)]);
      expect(counts[0].closed + counts[1].closed).toBe(1);
      expect(await closing()).toHaveLength(1);
      expect(await db.outboxJob.count({ where: { type: 'raid.close' } })).toBe(1);
    });

    it('goes out when the raid finishes, after a post that opens the thread, even before its ack', async () => {
      await runTick(lockIn);
      await runTick(new Date(startsAt.getTime() + 5 * HOUR));
      expect(await closing()).toEqual([{ raidId: 'raid', kind: 'closed', mentionOfficers: false, outcome: 'finished' }]);
    });
  });

  describe('the ack', () => {
    it('stores the first thread id and never overwrites it', async () => {
      await web(1, { response: 'accept' });
      await runTick(lockIn);
      await web(1, { response: 'absent', confirm: true });
      const [first, second] = await db.outboxJob.findMany({ where: { type: 'raid.officers.post' }, orderBy: { createdAt: 'asc' } });
      expect(await ackJob(first.id, { ok: true, result: { threadId: 'officers-1', messageId: 'm1' } })).toMatchObject({ status: 'DONE' });
      expect(await ackJob(second.id, { ok: true, result: { threadId: 'officers-2', messageId: 'm2' } })).toMatchObject({ status: 'DONE' });
      expect((await db.raid.findUniqueOrThrow({ where: { id: 'raid' } })).officerThreadId).toBe('officers-1');
      // The bot reads it from GET /raids/:id when the next post runs.
      vi.stubEnv('BOT_SHARED_SECRET', 'officer-thread-secret');
      const view = await BOT_RAID(new Request('http://localhost', { headers: { authorization: 'Bearer officer-thread-secret' } }), params);
      vi.unstubAllEnvs();
      expect(await view.json()).toMatchObject({ officerThreadId: 'officers-1' });
    });

    it('swaps the thread when the bot reports the stored one gone, and only then', async () => {
      await web(1, { response: 'accept' });
      await runTick(lockIn);
      await web(1, { response: 'absent', confirm: true });
      const [first, second] = await db.outboxJob.findMany({ where: { type: 'raid.officers.post' }, orderBy: { createdAt: 'asc' } });
      const stored = async () => (await db.raid.findUniqueOrThrow({ where: { id: 'raid' } })).officerThreadId;
      await ackJob(first.id, { ok: true, result: { threadId: 'officers-1', messageId: 'm1' } });
      // A stale replacement (not the stored id) changes nothing.
      await db.outboxJob.updateMany({ where: { id: second.id }, data: { status: 'RUNNING', lockedAt: new Date() } });
      expect(await ackJob(second.id, { ok: true, result: { threadId: 'officers-2', messageId: 'm2', replacesThreadId: 'officers-0' } })).toEqual({ status: 'DONE', applied: 'officers thread already stored' });
      expect(await stored()).toBe('officers-1');
      await db.outboxJob.updateMany({ where: { id: second.id }, data: { status: 'RUNNING', lockedAt: new Date() } });
      expect(await ackJob(second.id, { ok: true, result: { threadId: 'officers-2', messageId: 'm2', replacesThreadId: 'officers-1' } })).toEqual({ status: 'DONE', applied: 'officers thread replaced' });
      expect(await stored()).toBe('officers-2');
      // The bot reads the new id from GET /raids/:id when the next post runs.
      vi.stubEnv('BOT_SHARED_SECRET', 'officer-thread-secret');
      const view = await BOT_RAID(new Request('http://localhost', { headers: { authorization: 'Bearer officer-thread-secret' } }), params);
      vi.unstubAllEnvs();
      expect(await view.json()).toMatchObject({ officerThreadId: 'officers-2' });
    });

    it('a later post waits for the first one, even backed off after a failure, so it sees the thread', async () => {
      await web(1, { response: 'accept' });
      await runTick(lockIn);
      await web(1, { response: 'absent', confirm: true });
      // Only the two posts, so the raid's other jobs don't hold its turn.
      await db.outboxJob.deleteMany({ where: { type: { not: 'raid.officers.post' } } });
      const [first, second] = await db.outboxJob.findMany({ where: { type: 'raid.officers.post' }, orderBy: { createdAt: 'asc' } });
      const claimedPosts = async () => (await claimJobs(50)).filter((j) => j.type === 'raid.officers.post').map((j) => j.id);
      expect(await claimedPosts()).toEqual([first.id]);
      expect(await ackJob(first.id, { ok: false, error: 'Discord was down' })).toMatchObject({ status: 'PENDING' });
      expect(await claimedPosts()).toEqual([]);
      await db.outboxJob.update({ where: { id: first.id }, data: { runAfter: new Date() } });
      expect(await claimedPosts()).toEqual([first.id]);
      await ackJob(first.id, { ok: true, result: { threadId: 'officers-1', messageId: 'm1' } });
      expect(await claimedPosts()).toEqual([second.id]);
    });

    it('keeps the order of posts queued at the same moment, even one job at a time', async () => {
      const createdAt = new Date();
      const [a, b] = ['z-second', 'a-first'].sort();
      for (const id of [b, a]) await db.outboxJob.create({ data: { id, type: 'raid.officers.post', payload: { raidId: 'raid', kind: 'core_slot' }, createdAt } });
      expect((await claimJobs(1)).map((j) => j.id)).toEqual([a]);
      await ackJob(a, { ok: true, result: { threadId: 'officers-1', messageId: 'm1' } });
      expect((await claimJobs(1)).map((j) => j.id)).toEqual([b]);
    });

    it('archives a thread the bot made for a raid deleted while it posted', async () => {
      await runTick(lockIn);
      const [post] = await db.outboxJob.findMany({ where: { type: 'raid.officers.post' } });
      await db.outboxJob.updateMany({ where: { id: post.id }, data: { status: 'RUNNING', lockedAt: new Date() } });
      as(9);
      expect((await RAID_DELETE(new Request('http://localhost', { method: 'DELETE' }), params)).status).toBe(200);
      await db.outboxJob.deleteMany({ where: { type: 'raid.delete' } });
      expect(await ackJob(post.id, { ok: true, result: { threadId: 'officers-late', messageId: 'm1' } })).toEqual({ status: 'DONE', applied: 'raid gone, officers thread archived' });
      expect((await db.outboxJob.findMany({ where: { type: 'raid.delete' } })).map((j) => j.payload)).toEqual([{ raidId: 'raid', threadId: null, messageId: null, officerThreadId: 'officers-late' }]);
    });

    it('keeps a thread id stored while a delete is under way', async () => {
      // Another transaction holds the raid's row, so the delete reads the raid, then waits to delete it.
      const blocker = await pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM "Raid" WHERE id = $1 FOR UPDATE', ['raid']);
        as(9);
        const deleting = RAID_DELETE(new Request('http://localhost', { method: 'DELETE' }), params);
        await vi.waitFor(async () => {
          const { rows } = await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE 'DELETE FROM "public"."Raid"%'`);
          expect(rows[0].n).toBe(1);
        }, { timeout: 10_000 });
        // The first post's ack lands in between.
        await blocker.query('UPDATE "Raid" SET "officerThreadId" = $1 WHERE id = $2', ['officers-mid', 'raid']);
        await blocker.query('COMMIT');
        expect((await deleting).status).toBe(200);
      } finally {
        blocker.release();
      }
      const [job] = await db.outboxJob.findMany({ where: { type: 'raid.delete' } });
      expect(job.payload).toEqual({ raidId: 'raid', threadId: 'thread', messageId: null, officerThreadId: 'officers-mid' });
    });

    it('sends the thread id with raid.delete', async () => {
      await db.raid.update({ where: { id: 'raid' }, data: { officerThreadId: 'officers-1' } });
      as(9);
      expect((await RAID_DELETE(new Request('http://localhost', { method: 'DELETE' }), params)).status).toBe(200);
      const [job] = await db.outboxJob.findMany({ where: { type: 'raid.delete' } });
      expect(job.payload).toEqual({ raidId: 'raid', threadId: 'thread', messageId: null, officerThreadId: 'officers-1' });
    });
  });
});
