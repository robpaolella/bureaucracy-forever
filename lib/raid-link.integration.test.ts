import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { startTestDatabase } from '@/lib/test-db';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, session: { discordId: '100000000000000001', role: 'officer' } }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => state.session }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { GET, POST } from '@/app/api/raids/route';
import { loadRaidCards } from '@/lib/raid-cards';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';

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
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate" CASCADE');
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
    const cards = await loadRaidCards(new Date(0), null);
    expect(cards[0].linked).toEqual(expected);
    expect(cards[1].linked).toEqual({ id: first.id, name: first.name, startsAt: first.startsAt.toISOString(), durationMin: 180, cancelled: false, night: 'follow_up' });
    expect(await detailLink(first.id)).toEqual(expected);
    expect(await detailLink(second.id)).toEqual(cards[1].linked);
    expect((await (await GET()).json()).raids.map((r: { linked: unknown }) => r.linked)).toEqual(cards.map((r) => r.linked));
    await db.raid.update({ where: { id: second.id }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
    expect(await detailLink(first.id)).toEqual({ ...expected, cancelled: true });
    expect((await loadRaidCards(new Date(0), null))[0].linked).toEqual({ ...expected, cancelled: true });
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

  it('rejects a self-link and a second follow-up in the database', async () => {
    const reply = await schedule();
    await expect(db.raid.update({ where: { id: reply.id }, data: { firstNightId: reply.id } })).rejects.toThrow();
    const res = await post(); const single = await res.json();
    await expect(db.raid.update({ where: { id: single.id }, data: { firstNightId: reply.id } })).rejects.toThrow();
    expect(await detailLink(single.id)).toBeNull();
  });
});
