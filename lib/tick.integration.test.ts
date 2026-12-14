import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { notifyVoiceJoin, runTick } from './tick';
import { GET as BOT_SIGNUPS } from '@/app/api/bot/raids/[id]/signups/route';
import { lockRaidSlots, removeSignup, withdrawSignup } from './character-switch';
import { settleSignups } from './signup-fill';
import { refreshCharacterLevels } from './character-level-refresh';
import type { ArmoryClient, ArmoryResult } from './armory';

// TICK_INTEGRATION=1 npx vitest run lib/tick.integration.test.ts
// Like characters.integration.test.ts, owns a disposable loopback-only Postgres, never an existing DB.
describe.skipIf(process.env.TICK_INTEGRATION !== '1')('interview tick steps on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const start = new Date('2099-06-01T20:00:00.000Z');
  const at = (min: number) => new Date(start.getTime() + min * 60_000);
  const jobs = async (type: string) => db.outboxJob.findMany({ where: { type } });

  async function interview(id: string, data: Record<string, unknown>) {
    await db.user.create({ data: { id: `u-${id}`, discordId: `d-${id}`, discordName: id, rank: 'OFFICER' } });
    await db.application.create({ data: { id: `app-${id}`, discordId: `d-app-${id}`, discordName: id, character: id, path: 'RAIDER', answers: {} } });
    return db.interview.create({ data: { id, applicationId: `app-${id}`, attempt: 1, activeKey: `app-${id}`, requestedById: `u-${id}`, windowStart: at(-60), windowEnd: at(60 * 24), ...data } as never });
  }

  beforeAll(async () => {
    const started = await startTestDatabase('tick_test');
    container = started.container;
    const binding = started.binding;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/tick_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
    state.db = db;
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect();
    await pool?.end();
    if (container) docker('stop', container);
  });

  // Each test starts clean, so one test's interview is not counted by another's ticks.
  beforeEach(async () => {
    await db.application.deleteMany();
    await db.user.deleteMany();
    await db.outboxJob.deleteMany();
  });

  it('two overlapping ticks send one reminder', async () => {
    await interview('remind', { status: 'BOOKED', bookedStart: start, bookedById: 'u-remind' });
    const counts = await Promise.all([runTick(at(-2)), runTick(at(-2))]);
    expect(counts.reduce((n, c) => n + c.interviewsReminded, 0)).toBe(1);
    expect(await jobs('interview.remind')).toHaveLength(1);
    expect((await db.interview.findUniqueOrThrow({ where: { id: 'remind' } })).remindedAt).not.toBeNull();
    expect((await runTick(at(-1))).interviewsReminded).toBe(0);
  });
  it('two overlapping ticks expire one request once, with no heads-up', async () => {
    await interview('expire', { status: 'AWAITING_TIMES', requestedAt: new Date(start.getTime() - 8 * 86_400_000) });
    const counts = await Promise.all([runTick(start), runTick(start)]);
    expect(counts.reduce((n, c) => n + c.interviewsExpired, 0)).toBe(1);
    expect(counts.reduce((n, c) => n + c.interviewsHeadsUp, 0)).toBe(0);
    expect(await jobs('interview.ended')).toHaveLength(1);
    expect(await db.interview.findUniqueOrThrow({ where: { id: 'expire' } })).toMatchObject({ status: 'NO_TIME', endReason: 'EXPIRED', activeKey: null, endedAt: start });
  });
  it('two overlapping ticks send one heads-up', async () => {
    await interview('headsup', { status: 'AWAITING_TIMES', requestedAt: new Date(start.getTime() - 4 * 86_400_000) });
    const counts = await Promise.all([runTick(start), runTick(start)]);
    expect(counts.reduce((n, c) => n + c.interviewsHeadsUp, 0)).toBe(1);
    expect(await jobs('interview.headsup')).toHaveLength(1);
  });
  it('two overlapping ticks lapse one proposal once', async () => {
    await interview('lapse', { status: 'PROPOSED', proposedStart: start });
    const counts = await Promise.all([runTick(start), runTick(start)]);
    expect(counts.reduce((n, c) => n + c.interviewsLapsed, 0)).toBe(1);
    expect((await jobs('interview.ended')).filter((j) => (j.payload as { outcome: string }).outcome === 'lapsed')).toHaveLength(1);
    expect(await db.interview.findUniqueOrThrow({ where: { id: 'lapse' } })).toMatchObject({ status: 'NO_TIME', endReason: 'PROPOSAL_LAPSED', activeKey: null });
  });
  it('two overlapping ticks finish one booking once, with no message', async () => {
    await interview('done', { status: 'BOOKED', bookedStart: start, remindedAt: start });
    const counts = await Promise.all([runTick(at(60)), runTick(at(60))]);
    expect(counts.reduce((n, c) => n + c.interviewsDone, 0)).toBe(1);
    expect(await db.interview.findUniqueOrThrow({ where: { id: 'done' } })).toMatchObject({ status: 'DONE', activeKey: null });
    expect(await db.outboxJob.count({ where: { payload: { path: ['interviewId'], equals: 'done' } } })).toBe(0);
  });
  it('two overlapping ticks queue one application reminder, once per Pacific day', async () => {
    // Created two days before, ticked at 6 PM Pacific on 2099-06-01 (PDT).
    const evening = new Date('2099-06-02T01:00:00.000Z');
    await db.application.create({ data: { id: 'app-rem', discordId: 'd-rem', discordName: 'rem', character: 'rem', path: 'SOCIAL', answers: {}, createdAt: new Date('2099-05-30T20:00:00.000Z') } });
    const counts = await Promise.all([runTick(evening), runTick(evening)]);
    expect(counts.reduce((n, c) => n + c.remindersQueued, 0)).toBe(1);
    const key = '2099-05-30T20:00:00.000Z@2099-06-01';
    expect((await jobs('application.nudge')).map((j) => j.payload)).toEqual([{ applicationId: 'app-rem', key }]);
    expect(await db.application.findUniqueOrThrow({ where: { id: 'app-rem' } })).toMatchObject({ reminderTriedOn: '2099-06-01', reminderKey: key, nudgedAt: null });
    expect((await runTick(new Date(evening.getTime() + 60_000))).remindersQueued).toBe(0);
  });
  it('two overlapping ticks enqueue one interview digest for the Pacific date', async () => {
    // 2099-07-01 15:00 UTC is 08:00 PDT; the interview starts at 13:00 PDT, booked the day before.
    const morning = new Date('2099-07-01T15:00:00.000Z');
    await interview('digest', { status: 'BOOKED', bookedStart: new Date('2099-07-01T20:00:00.000Z'), bookedAt: new Date('2099-06-30T20:00:00.000Z'), bookedById: 'u-digest', remindedAt: morning });
    // The test clock is far ahead of the real row times, so keep the hourly trim from deleting the date's row.
    await db.botRequest.upsert({ where: { key: 'tick:reconcile' }, create: { key: 'tick:reconcile', statusCode: 200, body: { at: morning.toISOString() } }, update: { body: { at: morning.toISOString() } } });
    const counts = await Promise.all([runTick(morning), runTick(morning)]);
    expect(counts.reduce((n, c) => n + c.interviewDigests, 0)).toBe(1);
    expect((await jobs('interview.digest')).map((j) => j.payload)).toEqual([{
      date: '2099-07-01',
      interviews: [{ interviewId: 'digest', applicationId: 'app-digest', startsAt: '2099-07-01T20:00:00.000Z', characterName: 'digest', bookedBy: { discordId: 'd-digest', name: 'digest' }, threadId: null }],
    }]);
    expect((await runTick(new Date(morning.getTime() + 60_000))).interviewDigests).toBe(0);
    expect(await jobs('interview.digest')).toHaveLength(1);
  });
  it('two overlapping voice joins announce once', async () => {
    await interview('join', { status: 'BOOKED', bookedStart: start });
    const results = await Promise.all([notifyVoiceJoin('d-app-join', at(-5)), notifyVoiceJoin('d-app-join', at(-5))]);
    expect(results.filter((r) => r.notified)).toEqual([{ notified: true, interviewId: 'join' }]);
    expect(await jobs('interview.joined')).toHaveLength(1);
    expect(await notifyVoiceJoin('d-app-join', at(-4))).toEqual({ notified: false });
  });
  describe('roster rows are core members only (#731)', () => {
    const now = new Date('2099-05-30T12:00:00.000Z');
    const SECRET = 'tick-roster-secret';
    const listed = async () => (await db.signup.findMany({ where: { raidId: 'rr' }, select: { userId: true }, orderBy: { userId: 'asc' } })).map((r) => r.userId);
    async function members() {
      for (const [n, rank] of [['officer', 'OFFICER'], ['core', 'RAIDER'], ['other', 'RAIDER'], ['trial', 'TRIAL'], ['released', 'RAIDER']] as const) {
        await db.user.create({ data: { id: `r-${n}`, discordId: `${n === 'officer' ? '9' : '1'}0000000000000${n.length}${n.charCodeAt(0)}`.padEnd(18, '0'), discordName: n, role: n === 'officer' ? 'OFFICER' : 'MEMBER', rank, inGuild: true, characters: { create: { id: `rc-${n}`, name: `Sample ${n}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank } } } });
      }
      await db.raid.create({ data: { id: 'rr', name: 'Roster raid', startsAt: new Date('2099-06-03T20:00:00.000Z'), locksAt: new Date('2099-06-03T18:00:00.000Z'), requirements: { tank: 1, healer: 1, dps: 1 }, core: { create: [{ userId: 'r-core', characterId: 'rc-core' }, { userId: 'r-released', characterId: 'rc-released', releasedAt: now, releaseReason: 'OFFICER' }] } } });
    }
    beforeEach(async () => { await db.raid.deleteMany(); vi.stubEnv('BOT_SHARED_SECRET', SECRET); });

    it('tops up core members only, removes non-core unanswered rows, keeps the rest, and settles after one tick', async () => {
      await members();
      await db.signup.createMany({ data: [
        { raidId: 'rr', userId: 'r-other', standing: 'ROSTER', source: 'WEB' },
        { raidId: 'rr', userId: 'r-trial', standing: 'ROSTER', response: 'ACCEPT', source: 'WEB' },
        { raidId: 'rr', userId: 'r-officer', standing: 'ROSTER', response: 'ABSENT', source: 'WEB' },
      ] });
      await runTick(now);
      // The unanswered non-core row is gone; the core and released-core members have theirs; answered and absent rows stay.
      expect(await listed()).toEqual(['r-core', 'r-officer', 'r-released', 'r-trial']);
      await runTick(now);
      expect(await listed()).toEqual(['r-core', 'r-officer', 'r-released', 'r-trial']);
    });

    it('leaves rows on a LOCKED raid and a past raid alone', async () => {
      await members();
      await db.raid.update({ where: { id: 'rr' }, data: { status: 'LOCKED' } });
      await db.signup.create({ data: { raidId: 'rr', userId: 'r-other', standing: 'ROSTER', source: 'WEB' } });
      await runTick(now);
      expect(await listed()).toEqual(['r-other']);
      await db.raid.update({ where: { id: 'rr' }, data: { status: 'SCHEDULED', startsAt: new Date('2099-05-01T20:00:00.000Z') } });
      await runTick(now);
      expect(await listed()).toEqual(['r-other']);
    });

    it('a non-core member who withdraws loses the row; a core member keeps an unanswered one', async () => {
      await members();
      await db.signup.createMany({ data: [{ raidId: 'rr', userId: 'r-other', standing: 'ROSTER', response: 'ACCEPT', source: 'WEB' }, { raidId: 'rr', userId: 'r-core', standing: 'ROSTER', response: 'ACCEPT', source: 'WEB' }] });
      for (const userId of ['r-other', 'r-core']) await db.$transaction((tx) => withdrawSignup(tx, 'rr', userId, null));
      expect(await listed()).toEqual(['r-core']);
      expect(await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: 'rr', userId: 'r-core' } } })).toMatchObject({ standing: 'ROSTER', response: null });
    });

    it("a non-core member an officer moved to stand-by is not left as a No response row after withdrawing, so the bot's list never returns them", async () => {
      await members();
      await db.signup.create({ data: { raidId: 'rr', userId: 'r-other', standing: 'BENCH', response: 'ACCEPT', movedOffAt: now, queuedAt: now, source: 'WEB' } });
      await db.$transaction((tx) => withdrawSignup(tx, 'rr', 'r-other', null));
      await runTick(now);
      const officer = (await db.user.findUniqueOrThrow({ where: { id: 'r-officer' } })).discordId;
      const other = (await db.user.findUniqueOrThrow({ where: { id: 'r-other' } })).discordId;
      const res = await BOT_SIGNUPS(new Request(`http://localhost/api/bot/raids/rr/signups?byDiscordId=${officer}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'rr' }) });
      const { signups } = (await res.json()) as { signups: { discordId: string }[] };
      expect(signups.find((s) => s.discordId === other)).toBeUndefined();
    });

    it("the bot's signups list returns an unanswered core member and no unanswered non-core member (so /broadcast No response matches only core)", async () => {
      await members();
      await db.signup.create({ data: { raidId: 'rr', userId: 'r-other', standing: 'ROSTER', source: 'WEB' } });
      await runTick(now);
      const officer = (await db.user.findUniqueOrThrow({ where: { id: 'r-officer' } })).discordId;
      const res = await BOT_SIGNUPS(new Request(`http://localhost/api/bot/raids/rr/signups?byDiscordId=${officer}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'rr' }) });
      expect(res.status).toBe(200);
      const { signups } = (await res.json()) as { signups: { discordId: string; response: string | null; standing: string }[] };
      const core = (await db.user.findUniqueOrThrow({ where: { id: 'r-core' } })).discordId;
      const other = (await db.user.findUniqueOrThrow({ where: { id: 'r-other' } })).discordId;
      expect(signups.find((s) => s.discordId === core)).toEqual({ discordId: core, response: null, standing: 'ROSTER' });
      expect(signups.find((s) => s.discordId === other)).toBeUndefined();
    });
  });

  describe("the tick's core rows and an officer's Remove (#757)", () => {
    const now = new Date('2099-05-30T12:00:00.000Z');
    const row = (userId: string) => db.signup.findUnique({ where: { raidId_userId: { raidId: 'rr', userId } } });
    beforeEach(async () => {
      await db.raid.deleteMany();
      for (const n of ['core', 'other']) {
        await db.user.create({ data: { id: `r-${n}`, discordId: `d-${n}`, discordName: n, rank: 'RAIDER', inGuild: true, characters: { create: { id: `rc-${n}`, name: `Sample ${n}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank: 'RAIDER' } } } });
      }
      await db.raid.create({ data: { id: 'rr', name: 'Roster raid', startsAt: new Date('2099-06-03T20:00:00.000Z'), locksAt: new Date('2099-06-03T18:00:00.000Z'), requirements: { healer: 1 }, core: { create: { userId: 'r-core', characterId: 'rc-core' } } } });
    });
    /** A transaction that runs `step`, then stays open until released. */
    function holdOpen(step: (tx: Prisma.TransactionClient) => Promise<unknown>) {
      let ran!: () => void, release!: () => void;
      const ready = new Promise<void>((resolve) => { ran = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const done = db.$transaction(async (tx) => { await step(tx); ran(); await gate; }, { timeout: 10_000 });
      return { ready, release, done };
    }
    /** Resolves once some query waits on another transaction's lock. */
    async function blocked() {
      for (let attempt = 0; attempt < 250; attempt++) {
        const r = await pool.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0) AS waiting');
        if (r.rows[0].waiting) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    it('a Remove committing after the tick read the core list leaves the removed member no row', async () => {
      // The Remove has deleted the core entry but not committed when the tick reads the raid.
      const removal = holdOpen((tx) => removeSignup(tx, { raidId: 'rr', userId: 'r-core' }));
      await removal.ready;
      const tick = runTick(now);
      await Promise.race([tick, blocked()]);
      removal.release();
      await removal.done;
      await tick;
      expect(await db.raidCore.count({ where: { raidId: 'rr' } })).toBe(0);
      expect(await row('r-core')).toBeNull();
    });
    it('a settle holding the raid waits the tick out, and the tick adds the row after it', async () => {
      await db.signup.create({ data: { raidId: 'rr', userId: 'r-other', response: 'ACCEPT', source: 'WEB' } });
      const settle = holdOpen((tx) => settleSignups(tx, ['r-other'], async () => {}, { now }));
      await settle.ready;
      const tick = runTick(now);
      await Promise.race([tick, blocked()]);
      settle.release();
      await Promise.all([settle.done, tick]);
      expect(await row('r-core')).toMatchObject({ response: null, standing: 'ROSTER', characterId: 'rc-core' });
    });
    it('a settle arriving while the tick holds the raid waits for it', async () => {
      await db.signup.create({ data: { raidId: 'rr', userId: 'r-other', response: 'ACCEPT', source: 'WEB' } });
      // The tick has its slot lock and has added the row, uncommitted, when the settle starts.
      let reached!: () => void, release!: () => void;
      const paused = new Promise<void>((resolve) => { reached = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      state.db = db.$extends({ query: { signup: { async createMany({ args, query }) { const result = await query(args); reached(); await gate; return result; } } } }) as unknown as PrismaClient;
      try {
        const tick = runTick(now);
        await paused;
        state.db = db;
        const settle = db.$transaction((tx) => settleSignups(tx, ['r-other'], async () => {}, { now }), { timeout: 10_000 });
        await Promise.race([settle, blocked()]);
        release();
        await Promise.all([tick, settle]);
      } finally { state.db = db; }
      expect(await row('r-core')).toMatchObject({ response: null, standing: 'ROSTER' });
    });
  });
  describe('character levels', () => {
    const now = new Date('2099-06-01T12:00:00.000Z');
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const DAY = 86_400_000;
    const character = (name: string, data: Record<string, unknown> = {}) => db.character.create({ data: { id: name, name, userId: 'u-lvl', class: 'WARRIOR', spec: 'Arms', raidRole: 'MELEE', isMain: false, ...data } as never });
    const fake = (results: Record<string, ArmoryResult>): ArmoryClient & { asked: string[] } => {
      const asked: string[] = [];
      return { asked, checkKeys: async () => true, lookupLevel: async (name) => { asked.push(name); return results[name] ?? { kind: 'failed', status: 429 }; } };
    };
    beforeEach(async () => {
      await db.character.deleteMany();
      await db.user.create({ data: { id: 'u-lvl', discordId: 'd-lvl', discordName: 'lvl', rank: 'RAIDER' } });
    });

    it('a failing character goes to the back, so the next tick reaches the others', async () => {
      await character('Aaa Failing', { levelAttemptedAt: ago(3 * DAY) });
      await character('Bbb Working', { levelAttemptedAt: ago(2 * DAY) });
      const client = fake({ 'Bbb Working': { kind: 'found', level: 40, status: 200 } });
      // Tick 1: the failing one is first (oldest attempt), fails, and stops the step.
      expect(await refreshCharacterLevels(now, client)).toBe(0);
      expect(client.asked).toEqual(['Aaa Failing']);
      // Tick 2: its attempt time moved it behind the other, which is refreshed.
      expect(await refreshCharacterLevels(new Date(now.getTime() + 60_000), client)).toBe(1);
      expect(client.asked).toEqual(['Aaa Failing', 'Bbb Working', 'Aaa Failing']);
      expect(await db.character.findUniqueOrThrow({ where: { id: 'Bbb Working' } })).toMatchObject({ level: 40 });
    });

    it('selects only due characters, never-attempted first, and no more than five', async () => {
      await character('Fresh Sixty', { level: 60, levelCheckedAt: ago(10 * DAY), levelAttemptedAt: ago(10 * DAY) });
      await character('Old Sixty', { level: 60, levelCheckedAt: ago(26 * DAY), levelAttemptedAt: ago(26 * DAY) });
      await character('Low Stale', { level: 30, levelCheckedAt: ago(2 * DAY), levelAttemptedAt: ago(2 * DAY) });
      await character('Low Recent', { level: 30, levelCheckedAt: ago(DAY / 2), levelAttemptedAt: ago(DAY / 2) });
      await character('Never Asked');
      for (const n of ['Extra One', 'Extra Two', 'Extra Three', 'Extra Four']) await character(n, { levelAttemptedAt: ago(40 * DAY) });
      const client = fake({});
      await refreshCharacterLevels(now, client);
      // The first lookup fails and stops the step, so only the head of the queue is asked.
      expect(client.asked).toEqual(['Never Asked']);
      const found = fake(Object.fromEntries(['Never Asked', 'Extra One', 'Extra Two', 'Extra Three', 'Extra Four', 'Old Sixty', 'Low Stale'].map((n) => [n, { kind: 'found', level: 61, status: 200 } as ArmoryResult])));
      expect(await refreshCharacterLevels(now, found)).toBe(5);
      expect(found.asked).toHaveLength(5);
      expect(found.asked).not.toContain('Fresh Sixty');
      expect(found.asked).not.toContain('Low Recent');
    });

    it('clears a level last confirmed over 30 days ago, with no Blizzard keys', async () => {
      await character('Expired One', { level: 55, levelCheckedAt: ago(31 * DAY) });
      await character('Kept One', { level: 55, levelCheckedAt: ago(29 * DAY) });
      expect(await refreshCharacterLevels(now)).toBe(0);
      expect(await db.character.findUniqueOrThrow({ where: { id: 'Expired One' } })).toMatchObject({ level: null, levelCheckedAt: null });
      expect(await db.character.findUniqueOrThrow({ where: { id: 'Kept One' } })).toMatchObject({ level: 55 });
    });
  });

  describe('who the first post pings (#808)', () => {
    const now = new Date('2099-05-30T12:00:00.000Z');
    const slots = { tank: 1, healer: 1, dps: 1 };
    const decided = async (id: string) => (await db.raid.findUniqueOrThrow({ where: { id }, select: { postPing: true } })).postPing;
    const posts = async (raidId: string) => (await jobs('raid.post')).filter((j) => (j.payload as { raidId: string }).raidId === raidId);
    async function members(n: number) {
      for (let i = 1; i <= n; i += 1) {
        await db.user.create({ data: { id: `p-${i}`, discordId: `30000000000000000${i}`, discordName: `ping ${i}`, role: 'MEMBER', rank: 'RAIDER', inGuild: true, characters: { create: { id: `pc-${i}`, name: `Sample Ping${'abcdef'[i]}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true } } } });
      }
    }
    const raid = (id: string, core: number[], released: number[] = []) => db.raid.create({ data: { id, name: id, startsAt: new Date('2099-06-03T20:00:00.000Z'), locksAt: new Date('2099-06-03T18:00:00.000Z'), requirements: slots,
      core: { create: [...core.map((i) => ({ userId: `p-${i}`, characterId: `pc-${i}` })), ...released.map((i) => ({ userId: `p-${i}`, characterId: `pc-${i}`, releasedAt: now, releaseReason: 'OFFICER' as const }))] } } });
    beforeEach(async () => { await db.raid.deleteMany(); await db.raidSeries.deleteMany(); });

    it('two overlapping ticks queue one post and record core once; a later core list edit changes nothing', async () => {
      await members(3);
      await raid('full', [1, 2, 3]);
      const counts = await Promise.all([runTick(now), runTick(now)]);
      expect(counts.reduce((n, c) => n + c.posted, 0)).toBe(1);
      expect(await posts('full')).toHaveLength(1);
      expect(await decided('full')).toBe('CORE');
      await db.raidCore.updateMany({ where: { raidId: 'full', userId: 'p-3' }, data: { releasedAt: now, releaseReason: 'OFFICER' } });
      await runTick(new Date(now.getTime() + 60_000));
      expect(await decided('full')).toBe('CORE');
      expect(await posts('full')).toHaveLength(1);
    });

    it("an officer's edit committed while tick waits for the slot lock decides the ping, not the slots tick first read", async () => {
      await members(3);
      await raid('raced', [1, 2, 3]);
      // Answered rows, so step 1b has no core member to top up and takes no lock before posting.
      await db.signup.createMany({ data: [1, 2, 3].map((i) => ({ raidId: 'raced', userId: `p-${i}`, response: 'ACCEPT' as const, standing: 'ROSTER' as const, source: 'WEB' as const })) });
      let release!: () => void;
      let locked!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
      // The officer raises the raid from 3 slots to 6 under the slot lock, and has not committed yet.
      const edit = db.$transaction(async (tx) => {
        await lockRaidSlots(tx, 'raced');
        await tx.raid.update({ where: { id: 'raced' }, data: { requirements: { tank: 2, healer: 2, dps: 2 } } });
        locked();
        await held;
      }, { timeout: 30_000 });
      await lockTaken;
      const tick = runTick(now);
      const waiting = async () => Number((await pool.query("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].count);
      while ((await waiting()) === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await edit;
      expect((await tick).posted).toBe(1);
      expect(await decided('raced')).toBe('RAIDER');
    });

    it('a released core entry does not count, so one short keeps the Raider ping', async () => {
      await members(3);
      await raid('short', [1, 2], [3]);
      await runTick(now);
      expect(await decided('short')).toBe('RAIDER');
      expect(await posts('short')).toHaveLength(1);
    });

    it('a weekly series raid is decided from the core list copied from its series', async () => {
      await members(3);
      await db.raidTemplate.upsert({ where: { id: 'ping-tpl' }, create: { id: 'ping-tpl', name: 'Ping template', short: 'PT', size: 3, requirements: slots }, update: {} });
      await db.raidSeries.create({ data: { id: 'ping-series', templateId: 'ping-tpl', weekday: 3, startTime: '20:00', durationMin: 180, horizonWeeks: 1, createdById: 'p-1',
        core: { create: [1, 2, 3].map((i) => ({ userId: `p-${i}`, characterId: `pc-${i}` })) } } });
      expect((await runTick(now)).generated).toBe(1);
      const made = await db.raid.findFirstOrThrow({ where: { seriesId: 'ping-series' }, select: { id: true, postPing: true, _count: { select: { core: true } } } });
      expect(made).toMatchObject({ postPing: 'CORE', _count: { core: 3 } });
      expect(await posts(made.id)).toHaveLength(1);
    });
  });
});
