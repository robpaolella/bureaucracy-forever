import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { startTestDatabase } from '@/lib/test-db';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: { discordId: '100000000000000001', name: 'Sample', role: 'officer' } }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
vi.mock('@/lib/character-level-refresh', () => ({ refreshCharacterLevels: async () => 0 }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { GET, POST } from '@/app/api/raids/route';
import { PUT as SIGNUP_PUT } from '@/app/api/raids/[id]/signup/route';
import { loadRaidCards } from '@/lib/raid-cards';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';
import { PATCH, DELETE } from '@/app/api/raids/[id]/route';
import { GET as BOT_GET } from '@/app/api/bot/raids/[id]/route';
import { runTick } from '@/lib/tick';
import { loadPostPing } from '@/lib/post-ping';
import { answerBothNights } from '@/lib/signup-both-nights';

// RAID_LINK_INTEGRATION=1 npx vitest run lib/raid-link.integration.test.ts
// Owns a fresh loopback-only PostgreSQL container; all records are synthetic.
describe.skipIf(process.env.RAID_LINK_INTEGRATION !== '1')('linked nights on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  beforeAll(async () => {
    const started = await startTestDatabase('raid_link_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/raid_link_test`, max: 10 });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect(); await pool?.end();
    if (container) execFileSync('docker', ['stop', container], { timeout: 120_000 });
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "OutboxJob", "BotRequest" CASCADE');
    await db.user.create({ data: { id: 'u1', discordId: state.session.discordId, discordName: 'Sample', role: 'MEMBER', rank: 'RAID_LEAD', inGuild: true,
      characters: { create: { id: 'c1', name: 'Sample Character', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank: 'RAID_LEAD' } } } });
    await db.raidTemplate.create({ data: { id: 't1', name: 'Sample Keep', short: 'SK', size: 2, requirements: { tank: 0, healer: 1, dps: 1 } } });
    state.session.role = 'officer';
  });
  const input = { templateId: 't1', date: '2099-12-15', time: '20:00', durationMin: 180, requirements: { tank: 0, healer: 1, dps: 1 }, notes: 'Shared notes', titleAddition: 'Key Run', reservesAllowed: false, closeBeforeStart: false, core: ['c1'], lockInHours: 36 };
  const post = (over: Record<string, unknown> = {}) => POST(new Request('http://localhost/api/raids', { method: 'POST', body: JSON.stringify({ ...input, ...over }) }));
  const schedule = async () => {
    const res = await post({ followUp: { date: '2099-12-17', time: '20:00' } });
    expect(res.status).toBe(201);
    return res.json();
  };
  const nights = () => db.raid.findMany({ orderBy: { startsAt: 'asc' }, include: { core: true, signups: true } });
  const detailLink = async (id: string) => linkedNight(await db.raid.findUniqueOrThrow({ where: { id }, select: LINKED_NIGHTS }));

  it('creates a pair for a Raid Lead with all shared fields, distinct core entries and initial roster rows', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-raid-lead-role');
    state.session.role = 'member';
    const reply = await schedule();
    const [first, second] = await nights();
    expect(first.firstNightId).toBeNull();
    expect(second.firstNightId).toBe(first.id);
    for (const night of [first, second]) {
      expect(night).toMatchObject({ templateId: 't1', seriesId: null, titleAddition: 'Key Run', durationMin: 180, requirements: input.requirements, notes: 'Shared notes', reservesAllowed: false, lockInHours: 36 });
      expect(night.locksAt).toEqual(night.startsAt);
      expect(night.core).toEqual([expect.objectContaining({ characterId: 'c1', userId: 'u1', releasedAt: null })]);
      expect(night.signups).toEqual([expect.objectContaining({ userId: 'u1', response: null, source: 'WEB' })]);
    }
    expect(first.core[0].id).not.toBe(second.core[0].id);
    expect(first.signups[0].id).not.toBe(second.signups[0].id);
    expect(reply).toEqual({ id: first.id, name: first.name, startsAt: first.startsAt.toISOString(), warnings: [], followUp: { id: second.id, name: second.name, startsAt: second.startsAt.toISOString(), warnings: [] } });
  });

  it('lets a Raid Lead save both locked nights for another member without replacing their stored character', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-raid-lead-role');
    state.session.role = 'member';
    await schedule();
    const [first, second] = await nights();
    await db.user.create({ data: {
      id: 'u2', discordId: '200000000000000002', discordName: 'Other member', role: 'MEMBER', rank: 'RAIDER', inGuild: true,
      characters: { create: [
        { id: 'c2', name: 'Other Default', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank: 'RAIDER' },
        { id: 'c3', name: 'Other Stored', class: 'PRIEST', spec: 'Shadow', raidRole: 'RANGED', isMain: false, rank: 'RAIDER' },
      ] },
    } });
    await db.user.update({ where: { id: 'u2' }, data: { defaultCharacterId: 'c2' } });
    await db.signup.createMany({ data: [
      { raidId: first.id, userId: 'u2', characterId: 'c3', response: 'TENTATIVE', source: 'WEB' },
      { raidId: second.id, userId: 'u2', characterId: 'c3', response: 'TENTATIVE', source: 'WEB' },
    ] });
    await db.raid.updateMany({ where: { id: { in: [first.id, second.id] } }, data: { status: 'LOCKED' } });

    const response = await SIGNUP_PUT(new Request('http://localhost/api/raids/' + first.id + '/signup', {
      method: 'PUT', body: JSON.stringify({ response: 'accept', bothNights: true, forUserId: 'u2' }),
    }), { params: Promise.resolve({ id: first.id }) });

    expect(response.status).toBe(200);
    expect((await response.json()).results).toEqual(expect.arrayContaining([
      expect.objectContaining({ raidId: first.id, outcome: 'saved', characterId: 'c3' }),
      expect.objectContaining({ raidId: second.id, outcome: 'saved', characterId: 'c3' }),
    ]));
    expect(await db.signup.findMany({ where: { userId: 'u2' }, select: { response: true, characterId: true, setByUserId: true } })).toEqual([
      { response: 'ACCEPT', characterId: 'c3', setByUserId: 'u1' },
      { response: 'ACCEPT', characterId: 'c3', setByUserId: 'u1' },
    ]);
  });

  it('keeps single scheduling unchanged and the close-before-start offset on both nights', async () => {
    const res = await post({ closeBeforeStart: true });
    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('followUp');
    expect(await db.raid.count()).toBe(1);
    expect((await nights())[0].firstNightId).toBeNull();
    await post({ closeBeforeStart: true, followUp: { date: '2099-12-17', time: '20:00' } });
    for (const night of await nights()) expect(night.startsAt.getTime() - night.locksAt.getTime()).toBe(120 * 60_000);
  });

  it.each(['19:00', '22:59', '23:00'])('refuses follow-up at %s with no rows created', async (time) => {
    const res = await post({ followUp: { date: input.date, time } });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'The follow-up night has to start after the first night ends (11:00 PM guild time).' });
    expect(await db.raid.count()).toBe(0);
    expect(await db.raidCore.count()).toBe(0);
  });

  it('refuses the next raid week, naming its reset, and allows the same week', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    try {
      const res = await post({ date: '2026-12-21', followUp: { date: '2026-12-23', time: '20:00' } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'The follow-up night has to be in the same raid week. Raids reset Tuesday, Dec 22 at 7:00 AM guild time.' });
      expect(await db.raid.count()).toBe(0);
      expect((await post({ date: '2026-12-15', followUp: { date: '2026-12-17', time: '20:00' } })).status).toBe(201);
    } finally { vi.useRealTimers(); }
  });

  it('rolls back the first raid, its core and roster if the second insert fails', async () => {
    // A temporary test-only DB trigger forces the second insert to fail after the first succeeded.
    await pool.query(`CREATE FUNCTION refuse_follow_up() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."firstNightId" IS NOT NULL THEN RAISE EXCEPTION 'test follow-up failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_refuse_follow_up BEFORE INSERT ON "Raid" FOR EACH ROW EXECUTE FUNCTION refuse_follow_up()`);
    try {
      await expect(schedule()).rejects.toThrow(/test follow-up failure/);
      expect(await db.raid.count()).toBe(0);
      expect(await db.raidCore.count()).toBe(0);
      expect(await db.signup.count()).toBe(0);
    } finally { await pool.query('DROP TRIGGER test_refuse_follow_up ON "Raid"; DROP FUNCTION refuse_follow_up()'); }
  });

  it('reports overlaps on each night separately', async () => {
    const standalone = await post(); const existing = await standalone.json();
    const reply = await schedule();
    expect(reply.warnings).toEqual([expect.objectContaining({ kind: 'overlap', raidId: existing.id })]);
    expect(reply.followUp.warnings).toEqual([]);
  });

  it('exposes both partner directions on calendar cards, GET and the detail projection, including cancellation', async () => {
    const reply = await schedule();
    const [first, second] = await nights();
    const expected = { id: second.id, name: second.name, startsAt: second.startsAt.toISOString(), durationMin: 180, cancelled: false, night: 'first' };
    const cardExpected = { ...expected, bothOpen: true, mine: null };
    const reverseExpected = { id: first.id, name: first.name, startsAt: first.startsAt.toISOString(), durationMin: 180, cancelled: false, night: 'follow_up' };
    const cards = await loadRaidCards(new Date(0), null);
    expect(cards[0].linked).toEqual(cardExpected);
    expect(cards[1].linked).toEqual({ ...reverseExpected, bothOpen: true, mine: null });
    expect(await detailLink(first.id)).toEqual(expected);
    expect(await detailLink(second.id)).toEqual(reverseExpected);
    expect((await (await GET()).json()).raids.map((r: { linked: unknown }) => r.linked)).toEqual(cards.map((r) => r.linked));
    await db.raid.update({ where: { id: second.id }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
    expect(await detailLink(first.id)).toEqual({ ...expected, cancelled: true });
    expect((await loadRaidCards(new Date(0), null))[0].linked).toEqual({ ...cardExpected, cancelled: true, bothOpen: false });
    expect((await db.raid.findUniqueOrThrow({ where: { id: reply.id } })).cancelledAt).toBeNull();
    expect((await db.raid.findUniqueOrThrow({ where: { id: second.id } })).firstNightId).toBe(first.id);
  });

  it.each(['first', 'follow_up'])('deleting %s unlinks the survivor without touching its answers', async (which) => {
    const reply = await schedule();
    const deleted = which === 'first' ? reply.id : reply.followUp.id;
    const survivor = which === 'first' ? reply.followUp.id : reply.id;
    await db.signup.update({ where: { raidId_userId: { raidId: survivor, userId: 'u1' } }, data: { response: 'ACCEPT' } });
    await db.raid.delete({ where: { id: deleted } });
    expect(await detailLink(survivor)).toBeNull();
    expect((await loadRaidCards(new Date(0), null))[0].linked).toBeNull();
    expect((await (await GET()).json()).raids[0].linked).toBeNull();
    expect(await db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId: survivor, userId: 'u1' } } })).toMatchObject({ response: 'ACCEPT' });
  });

  describe('linked post updates and pair ping (#814)', () => {
    const patch = (id: string, body: Record<string, unknown>) => PATCH(new Request('http://localhost/api/raids/' + id, { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
    const remove = (id: string) => DELETE(new Request('http://localhost/api/raids/' + id, { method: 'DELETE' }), { params: Promise.resolve({ id }) });
    const updates = (id: string) => db.outboxJob.findMany({ where: { type: 'raid.update', payload: { path: ['raidId'], equals: id } } });
    const pair = async () => {
      await schedule();
      const [first, second] = await nights();
      for (const raid of [first, second]) await db.raid.update({ where: { id: raid.id }, data: { discordThreadId: `sample-${raid.id}`, postedAt: new Date('2099-12-01'), lockedInAt: new Date('2099-12-01') } });
      return [first, second];
    };
    // Make only the partner's enqueue fail: the raid write must roll back with it.
    const failUpdates = async (id: string) => {
      await pool.query(`CREATE FUNCTION refuse_partner_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type = 'raid.update' AND NEW.payload->>'raidId' = '${id}' THEN RAISE EXCEPTION 'test partner failure'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER test_partner_failure BEFORE INSERT ON "OutboxJob" FOR EACH ROW EXECUTE FUNCTION refuse_partner_update()`);
    };
    const allowUpdates = () => pool.query('DROP TRIGGER test_partner_failure ON "OutboxJob"; DROP FUNCTION refuse_partner_update()');
    const tick = async (now: Date) => {
      await db.botRequest.upsert({ where: { key: 'tick:reconcile' }, create: { key: 'tick:reconcile', statusCode: 200, body: { at: now.toISOString() } }, update: { body: { at: now.toISOString() } } });
      return runTick(now);
    };

    it.each([true, false])('cancelled=%s refreshes once and rolls back with the partner job', async (cancelled) => {
      const [first, second] = await pair();
      if (!cancelled) await db.raid.update({ where: { id: first.id }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
      await failUpdates(second.id);
      try { await expect(patch(first.id, { cancelled })).rejects.toThrow(/test partner failure/); }
      finally { await allowUpdates(); }
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).cancelledAt !== null).toBe(!cancelled);
      expect(await updates(second.id)).toHaveLength(0);
      for (let i = 0; i < 2; i++) expect((await patch(first.id, { cancelled })).status).toBe(200);
      expect(await updates(second.id)).toHaveLength(1);
    });

    it.each([
      ['date', { date: '2099-12-16' }], ['start', { time: '19:00' }],
      ['length', { durationMin: 120 }], ['lock time', { closeBeforeStart: true }],
      ['name', { titleAddition: 'New Name' }], ['reopen', { notes: 'Reopened notes' }],
    ])('%s edit refreshes atomically with reopen', async (kind, changes) => {
      const [first, second] = await pair();
      if (kind === 'reopen') await db.raid.update({ where: { id: first.id }, data: { status: 'LOCKED', lockedAt: new Date() } });
      const before = await db.raid.findUniqueOrThrow({ where: { id: first.id } });
      const form = { ...input, ...changes, scope: 'this' };
      await failUpdates(second.id);
      try { await expect(patch(first.id, form)).rejects.toThrow(/test partner failure/); }
      finally { await allowUpdates(); }
      expect(await db.raid.findUniqueOrThrow({ where: { id: first.id } })).toEqual(before);
      expect(await updates(second.id)).toHaveLength(0);
      expect((await patch(first.id, form)).status).toBe(200);
      expect(await updates(second.id)).toHaveLength(1);
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('SCHEDULED');
    });

    it('refreshes the partner for a notes-only edit', async () => {
      const [first, second] = await pair();
      expect((await patch(first.id, { ...input, notes: 'Updated notes only', scope: 'this' })).status).toBe(200);
      expect(await updates(second.id)).toHaveLength(1);
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).notes).toBe('Updated notes only');
    });

    it.each([0, 1])('deleting night %i refreshes only the survivor, and rolls back on failure', async (index) => {
      const pairRaids = await pair(); const gone = pairRaids[index], survivor = pairRaids[1 - index];
      await db.outboxJob.createMany({ data: pairRaids.map((r) => ({ type: 'raid.update', payload: { raidId: r.id } })) });
      await failUpdates(survivor.id);
      try { await expect(remove(gone.id)).rejects.toThrow(/test partner failure/); }
      finally { await allowUpdates(); }
      expect(await db.raid.count()).toBe(2);
      expect(await detailLink(survivor.id)).not.toBeNull();
      expect((await remove(gone.id)).status).toBe(200);
      expect(await detailLink(survivor.id)).toBeNull();
      expect(await updates(survivor.id)).toHaveLength(2);
      expect((await updates(survivor.id)).every((j) => j.status === 'PENDING')).toBe(true);
      expect(await updates(gone.id)).toEqual([expect.objectContaining({ status: 'DONE' })]);
    });

    it('queues nothing for an unposted partner or an unlinked raid', async () => {
      const [first, second] = await pair();
      await db.raid.update({ where: { id: second.id }, data: { discordThreadId: null } });
      await patch(first.id, { cancelled: true });
      expect(await updates(second.id)).toHaveLength(0);
      await db.raid.delete({ where: { id: second.id } });
      await patch(first.id, { cancelled: false });
      expect(await db.outboxJob.count({ where: { type: 'raid.update' } })).toBe(0);
    });

    it.each(['lock', 'close'])('tick %s refreshes in the state transaction and only once', async (step) => {
      const [first, second] = await pair();
      if (step === 'close') await db.raid.update({ where: { id: first.id }, data: { status: 'LOCKED' } });
      const now = new Date(first.startsAt.getTime() + (step === 'close' ? 241 * 60_000 : 0));
      await failUpdates(second.id);
      try { await expect(tick(now)).rejects.toThrow(/test partner failure/); }
      finally { await allowUpdates(); }
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).status).toBe(step === 'close' ? 'LOCKED' : 'SCHEDULED');
      await tick(now); await tick(now);
      expect(await updates(second.id)).toHaveLength(1);
      expect(await db.outboxJob.count({ where: { type: step === 'close' ? 'raid.close' : 'raid.lock' } })).toBe(1);
    });

    it('a lock and a both-nights answer settle together without duplicate partner updates', async () => {
      const [first, second] = await pair();
      // The wall clock is before both nights; tick uses the closing instant.
      const [, answer] = await Promise.all([tick(first.startsAt), answerBothNights({ raidId: first.id, userId: 'u1', actor: { role: 'member' }, response: 'accept', source: 'WEB' })]);
      expect(answer.kind).toBe('results');
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('LOCKED');
      // One refresh from the answer, one from the separate lock transaction.
      expect(await updates(second.id)).toHaveLength(2);
    });

    const preparePing = async (full: boolean) => {
      const [first, second] = await pair();
      await db.raid.updateMany({ data: { postedAt: null, discordThreadId: null, lockedInAt: null, requirements: { tank: 0, healer: 1, dps: 0 } } });
      if (!full) await db.raid.update({ where: { id: second.id }, data: { requirements: { tank: 0, healer: 1, dps: 1 } } });
      return [first, second];
    };
    it.each([true, false])('full=%s: overlapping ticks record one pair ping, retry does not decide again', async (full) => {
      const [first, second] = await preparePing(full);
      const now = new Date(first.startsAt.getTime() - 10 * 86_400_000);
      await db.botRequest.create({ data: { key: 'tick:reconcile', statusCode: 200, body: { at: now.toISOString() } } });
      const results = await Promise.all([runTick(now), runTick(now)]);
      expect(results.reduce((n, c) => n + c.posted, 0)).toBe(2);
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).postPing).toBe(full ? 'CORE' : 'RAIDER');
      expect((await db.raid.findUniqueOrThrow({ where: { id: second.id } })).postPing).toBe('NONE');
      expect(await db.outboxJob.count({ where: { type: 'raid.post' } })).toBe(2);
      expect((await tick(now)).posted).toBe(0);
      const expected = { postPing: full ? 'core' : 'raider', postPingDiscordIds: full ? [state.session.discordId] : [], postPingPair: full };
      expect(await loadPostPing(db, first.id)).toEqual(expected);
      vi.stubEnv('BOT_SHARED_SECRET', 'linked-ping-test-secret');
      try {
        const response = await BOT_GET(new Request('http://localhost/api/bot/raids/' + first.id, { headers: { authorization: 'Bearer linked-ping-test-secret' } }), { params: Promise.resolve({ id: first.id }) });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject(expected);
      } finally { vi.unstubAllEnvs(); }
    });

    it('a moved follow-up posts first and owns the pair ping', async () => {
      const [first, second] = await preparePing(true);
      await db.raid.update({ where: { id: second.id }, data: { startsAt: new Date(first.startsAt.getTime() - 86_400_000) } });
      await tick(new Date(first.startsAt.getTime() - 10 * 86_400_000));
      expect((await db.raid.findUniqueOrThrow({ where: { id: second.id } })).postPing).toBe('CORE');
      expect((await db.raid.findUniqueOrThrow({ where: { id: first.id } })).postPing).toBe('NONE');
    });

    it('decides alone when the other night is cancelled, including an already queued post', async () => {
      const [first, second] = await preparePing(false);
      await db.raid.update({ where: { id: second.id }, data: { status: 'CANCELLED', cancelledAt: new Date(), postedAt: new Date() } });
      await tick(new Date(first.startsAt.getTime() - 10 * 86_400_000));
      expect(await loadPostPing(db, first.id)).toEqual({ postPing: 'core', postPingDiscordIds: [state.session.discordId], postPingPair: false });
    });

    it.each([true, false])('restored follow-up decides alone (full=%s), without mentioning the earlier night again', async (full) => {
      const [first, second] = await preparePing(full);
      await db.user.create({ data: { id: 'u2', discordId: '200000000000000002', discordName: 'Sample Two', characters: { create: { id: 'c2', name: 'Sample Second', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER' } } } });
      await db.user.update({ where: { id: 'u2' }, data: { inGuild: true, rank: 'RAIDER' } });
      await db.raidCore.updateMany({ where: { raidId: second.id }, data: { userId: 'u2', characterId: 'c2' } });
      const now = new Date(first.startsAt.getTime() - 10 * 86_400_000);
      await db.raid.update({ where: { id: second.id }, data: { status: 'CANCELLED', cancelledAt: now } });
      await tick(now);
      expect(await db.raid.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ postPing: 'CORE', postPingAlone: true });
      expect(await db.raid.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ postedAt: null, postPingAlone: false });
      await db.raid.update({ where: { id: second.id }, data: { status: 'SCHEDULED', cancelledAt: null } });
      await tick(now);
      expect(await db.raid.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({ postPing: full ? 'CORE' : 'RAIDER', postPingAlone: true });
      expect(await loadPostPing(db, second.id)).toEqual({ postPing: full ? 'core' : 'raider', postPingDiscordIds: full ? ['200000000000000002'] : [], postPingPair: false });
      expect(await loadPostPing(db, first.id)).toEqual({ postPing: 'core', postPingDiscordIds: [state.session.discordId], postPingPair: false });
      expect((await tick(now)).posted).toBe(0);
      expect(await db.outboxJob.count({ where: { type: 'raid.post' } })).toBe(2);
    });

    it('loads both active lists in global entry order, deduplicates, and falls back after cancel or delete', async () => {
      const [first, second] = await preparePing(true);
      await db.user.create({ data: { id: 'u2', discordId: '200000000000000002', discordName: 'Sample Two', characters: { create: { id: 'c2', name: 'Sample Second', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER' } } } });
      await db.raidCore.updateMany({ data: { createdAt: new Date('2099-01-02') } });
      await db.raidCore.create({ data: { id: 'oldest', raidId: second.id, userId: 'u2', characterId: 'c2', createdAt: new Date('2099-01-01') } });
      await db.raid.update({ where: { id: first.id }, data: { postPing: 'CORE' } });
      expect((await loadPostPing(db, first.id))?.postPingDiscordIds).toEqual(['200000000000000002', state.session.discordId]);
      await db.raidCore.update({ where: { id: 'oldest' }, data: { releasedAt: new Date() } });
      expect((await loadPostPing(db, first.id))?.postPingDiscordIds).toEqual([state.session.discordId]);
      await db.raidCore.update({ where: { id: 'oldest' }, data: { releasedAt: null } });
      await db.raid.update({ where: { id: second.id }, data: { cancelledAt: new Date() } });
      expect((await loadPostPing(db, first.id))?.postPingDiscordIds).toEqual([state.session.discordId]);
      await db.raid.delete({ where: { id: second.id } });
      expect((await loadPostPing(db, first.id))?.postPingDiscordIds).toEqual([state.session.discordId]);
    });
  });

  it('rejects a self-link and a second follow-up in the database', async () => {
    const reply = await schedule();
    await expect(db.raid.update({ where: { id: reply.id }, data: { firstNightId: reply.id } })).rejects.toThrow();
    const res = await post(); const single = await res.json();
    await expect(db.raid.update({ where: { id: single.id }, data: { firstNightId: reply.id } })).rejects.toThrow();
    expect(await detailLink(single.id)).toBeNull();
  });
});
