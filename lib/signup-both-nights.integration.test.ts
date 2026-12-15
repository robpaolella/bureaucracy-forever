import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { startTestDatabase } from '@/lib/test-db';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: 'member' as 'member' | 'officer' }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: state.role, name: 'Sample', role: state.role }) }));
import { answerBothNights, type BothNightsInput } from './signup-both-nights';
import { PUT } from '@/app/api/raids/[id]/signup/route';
import { REASONS } from './signup-rules';
import { lockRaidSlots } from './character-switch';
import { RESPONSE_NOTES } from '@/content/raid';

// SIGNUP_BOTH_NIGHTS_INTEGRATION=1 npx vitest run lib/signup-both-nights.integration.test.ts
// Each suite owns its loopback-only throwaway PostgreSQL, never an existing database.
describe.skipIf(process.env.SIGNUP_BOTH_NIGHTS_INTEGRATION !== '1')('linked-night answers on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const first = new Date('2099-06-01T20:00:00Z'), second = new Date('2099-06-02T20:00:00Z');
  const call = (overrides: Partial<BothNightsInput> = {}) => answerBothNights({ raidId: 'z-first', userId: 'member', actor: { role: 'member' }, response: 'accept', source: 'WEB', ...overrides });
  const put = (body: unknown = { response: 'accept', bothNights: true }, id = 'z-first') => PUT(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const row = (raidId: string) => db.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId, userId: 'member' } } });
  const snapshot = async () => ({ signups: await db.signup.findMany({ orderBy: { raidId: 'asc' } }), core: await db.raidCore.findMany(), jobs: await db.outboxJob.findMany() });
  beforeAll(async () => {
    const started = await startTestDatabase('both_nights_test'); container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/both_nights_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) execFileSync('docker', ['stop', container], { timeout: 120_000 }); });
  beforeEach(async () => {
    state.role = 'member';
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob" CASCADE');
    for (const id of ['member', 'officer']) await db.user.create({ data: { id, discordId: id, discordName: id, role: id === 'officer' ? 'OFFICER' : 'MEMBER', rank: 'RAIDER' } });
    for (const [id, isMain, role, wowClass] of [['main', true, 'TANK', 'WARRIOR'], ['alt', false, 'HEALER', 'DRUID']] as const) await db.character.create({ data: { id, userId: 'member', name: id, isMain, raidRole: role, class: wowClass, spec: 'Sample' } });
    for (const [id, startsAt] of [['z-first', first], ['a-follow', second]] as const) await db.raid.create({ data: { id, name: id, startsAt, locksAt: startsAt, requirements: { tank: 1, healer: 0, dps: 0 }, discordThreadId: `${id}-thread`, ...(id === 'a-follow' && { firstNightId: 'z-first' }) } });
  });

  it('saves both in start order even from the follow-up, carrying each previous answer', async () => {
    await db.signup.create({ data: { raidId: 'a-follow', userId: 'member', response: 'TENTATIVE', characterId: 'alt', chosenRole: 'TANK', source: 'WEB' } });
    const result = await call({ raidId: 'a-follow' });
    expect(result).toMatchObject({ kind: 'results', results: [
      { raidId: 'z-first', outcome: 'saved', response: 'accept', previousResponse: null, characterId: 'main', role: 'tank', place: 'roster', removedReserves: [] },
      { raidId: 'a-follow', outcome: 'saved', response: 'accept', previousResponse: 'tentative', characterId: 'alt', role: 'tank', place: 'roster' },
    ] });
    expect((await row('a-follow')).chosenRole).toBe('TANK');
  });

  it('breaks start ties by id and brings core on one night, default and stand-by on the other', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { startsAt: first } });
    await db.user.update({ where: { id: 'member' }, data: { defaultCharacterId: 'alt' } });
    await db.raidCore.create({ data: { raidId: 'z-first', userId: 'member', characterId: 'main' } });
    expect(await call({ confirmed: true })).toMatchObject({ kind: 'results', results: [
      { raidId: 'a-follow', characterId: 'alt', place: 'standby' },
      { raidId: 'z-first', characterId: 'main', place: 'roster', placement: expect.stringContaining('core slot') },
    ] });
  });

  it('an existing Decline keeps its saved character and role instead of bringing a later default', async () => {
    await db.signup.create({ data: { raidId: 'z-first', userId: 'member', characterId: 'alt', chosenRole: 'TANK', response: 'ABSENT', source: 'WEB' } });
    await db.user.update({ where: { id: 'member' }, data: { defaultCharacterId: 'main' } });
    expect(await call()).toMatchObject({ kind: 'results', results: [{ previousResponse: 'absent', characterId: 'alt', role: 'tank' }, { previousResponse: null, characterId: 'main' }] });
  });

  it('repeated Accept is unchanged with no new queue place, audit update or jobs', async () => {
    await call(); const before = await snapshot();
    expect(await call()).toMatchObject({ kind: 'results', results: [{ outcome: 'unchanged', previousResponse: 'accept' }, { outcome: 'unchanged', previousResponse: 'accept' }] });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['z-first', 'a-follow'])('a closed %s is skipped and named while the other saves', async (id) => {
    await db.raid.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date() } });
    const res = await put(); expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.results.find((r: { raidId: string }) => r.raidId === id)).toMatchObject({ outcome: 'skipped', name: id, reason: 'closed', message: REASONS.cancelled, removedReserves: [] });
    expect(result.results.find((r: { raidId: string }) => r.raidId !== id)).toMatchObject({ outcome: 'saved' });
  });

  it('a night with stand-by off refuses a member not on its core list and is skipped while the other saves (#868)', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { standbyAllowed: false } });
    const res = await put(); expect(res.status).toBe(200);
    const result = await res.json();
    expect(result.results.find((r: { raidId: string }) => r.raidId === 'a-follow')).toMatchObject({ outcome: 'skipped', reason: 'refused', message: REASONS.coreOnly });
    expect(result.results.find((r: { raidId: string }) => r.raidId === 'z-first')).toMatchObject({ outcome: 'saved', place: 'roster' });
    expect(await db.signup.findUnique({ where: { raidId_userId: { raidId: 'a-follow', userId: 'member' } } })).toBeNull();
    // An officer answering for them is never refused by it.
    state.role = 'officer';
    const officer = await (await put({ response: 'accept', bothNights: true, forUserId: 'member' })).json();
    expect(officer.results.find((r: { raidId: string }) => r.raidId === 'a-follow')).toMatchObject({ outcome: 'saved' });
  });

  it('two closed nights return 200 and preserve the skipped sign-up placement', async () => {
    await call();
    await db.raid.updateMany({ data: { status: 'LOCKED' } });
    const before = await snapshot();
    const res = await put(); expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [
      { outcome: 'skipped', reason: 'closed', place: 'roster', message: RESPONSE_NOTES.locked },
      { outcome: 'skipped', reason: 'closed', place: 'roster', message: RESPONSE_NOTES.locked },
    ] });
    expect(await snapshot()).toEqual(before);
  });

  it('combines overlap warnings in start order and writes neither until confirmation; confirmation still skips a newly closed night', async () => {
    for (const [id, startsAt] of [['over-first', first], ['over-second', second]] as const) {
      await db.raid.create({ data: { id, name: id, startsAt, locksAt: startsAt, requirements: {} } });
      await db.raidCore.create({ data: { raidId: id, userId: 'member', characterId: 'main' } });
    }
    const before = await snapshot(); const res = await put(); expect(res.status).toBe(409);
    const warning = await res.json(); expect(warning).toMatchObject({ needsConfirm: true, overlap: true });
    expect(warning.error).toMatch(/^z-first: .*over-first.*\na-follow: .*over-second/);
    expect(await snapshot()).toEqual(before);
    await db.raid.update({ where: { id: 'z-first' }, data: { status: 'DONE' } });
    const confirmed = await put({ response: 'accept', bothNights: true, confirm: true }); expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ results: [{ outcome: 'skipped', reason: 'closed' }, { outcome: 'saved' }] });
  });

  it('one warning stops the other open night, and the confirmation hook can save its replay atomically', async () => {
    await db.raid.create({ data: { id: 'overlap', name: 'Overlap', startsAt: first, locksAt: first, requirements: {} } });
    await db.raidCore.create({ data: { raidId: 'overlap', userId: 'member', characterId: 'main' } });
    const complete = vi.fn<NonNullable<BothNightsInput['complete']>>(async (tx, result) => {
      expect(result.kind).toBe('needs_confirm'); expect(await tx.signup.count()).toBe(0);
      await tx.user.update({ where: { id: 'member' }, data: { discordName: 'Confirmation recorded' } });
    });
    expect(await call({ complete })).toMatchObject({ kind: 'needs_confirm' });
    expect(complete).toHaveBeenCalledOnce(); expect(await db.signup.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: 'member' } })).discordName).toBe('Confirmation recorded');
  });

  it.each(['accept', 'tentative', 'absent'] as const)('an officer can answer %s for a member after both locks', async (response) => {
    await call();
    if (response === 'accept') await db.signup.updateMany({ data: { response: 'TENTATIVE' } });
    await db.raid.updateMany({ data: { status: 'LOCKED' } }); state.role = 'officer';
    const res = await put({ response, bothNights: true, forUserId: 'member', reason: 'Away' }); expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [{ outcome: 'saved', response, previousResponse: response === 'accept' ? 'tentative' : 'accept' }, { outcome: 'saved', response }] });
    for (const id of ['z-first', 'a-follow']) expect(await row(id)).toMatchObject({ response: response.toUpperCase(), setByUserId: 'officer', reason: response === 'absent' ? 'Away' : null });
  });

  it.each([{ response: 'tentative' }, { response: null }, { response: 'accept', characterId: 'alt' }, { response: 'accept', makeDefault: false }, { response: 'accept', keepCharacter: false }, { response: 'accept', bothNights: 'yes' }])('invalid pair request %j writes nothing', async (body) => {
    const res = await put({ bothNights: true, ...body }); expect(res.status).toBe(400); expect(await db.signup.count()).toBe(0);
  });

  it('returns web 400 for unlinked and 404 for missing, with distinct shared results', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { firstNightId: null } });
    expect(await call()).toEqual({ kind: 'not_linked' }); expect((await put()).status).toBe(400);
    expect(await call({ raidId: 'missing' })).toEqual({ kind: 'not_found' }); expect((await put(undefined, 'missing')).status).toBe(404);
  });

  it('rereads the link after waiting for the ordered locks', async () => {
    let pending: ReturnType<typeof call> | undefined;
    await db.$transaction(async (tx) => {
      await lockRaidSlots(tx, 'a-follow');
      await tx.raid.update({ where: { id: 'a-follow' }, data: { firstNightId: null } });
      pending = call();
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const locks = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = hashtext('a-follow')::oid`);
        if (locks.rowCount) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    });
    expect(await pending).toEqual({ kind: 'not_linked' });
    expect(await db.signup.count()).toBe(0);
  });

  it('two opposite-end requests at once equal one answer and one replay', async () => {
    const replies = await Promise.all([call(), call({ raidId: 'a-follow' })]);
    expect(replies.map((r) => r.kind)).toEqual(['results', 'results']);
    expect(await db.signup.count()).toBe(2);
    const before = await snapshot(); await call(); expect(await snapshot()).toEqual(before);
    expect(await db.outboxJob.count({ where: { type: 'raid.update' } })).toBe(2);
  });

  it('the completion hook shares the transaction and throwing rolls back both nights', async () => {
    await expect(call({ complete: async (tx, result) => {
      expect(result.kind).toBe('results'); expect(await tx.signup.count()).toBe(2);
      await tx.user.update({ where: { id: 'member' }, data: { discordName: 'Hook' } });
      throw new Error('Hook failure');
    } })).rejects.toThrow('Hook failure');
    expect(await db.signup.count()).toBe(0); expect(await db.outboxJob.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: 'member' } })).discordName).toBe('member');
  });

  it.each(['closed', 'refused'] as const)('a late %s refusal rolls back its insert and trigger changes but saves the other night', async (reason) => {
    await db.user.update({ where: { id: 'member' }, data: { defaultCharacterId: 'alt' } });
    await pool.query(`CREATE FUNCTION close_during_answer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."raidId" = 'a-follow' THEN ${reason === 'closed' ? `UPDATE "Raid" SET status = 'CANCELLED' WHERE id = 'a-follow';` : `UPDATE "User" SET role = 'SOCIAL' WHERE id = 'member';`} END IF; RETURN NEW; END $$;
      CREATE TRIGGER close_during_answer AFTER INSERT ON "Signup" FOR EACH ROW EXECUTE FUNCTION close_during_answer()`);
    try {
      expect(await call()).toMatchObject({ kind: 'results', results: [{ outcome: 'saved' }, { outcome: 'skipped', reason, message: reason === 'closed' ? REASONS.cancelled : REASONS.social, previousResponse: null }] });
      expect(await db.signup.count()).toBe(1); expect((await row('z-first')).characterId).toBe('alt');
      expect((await db.raid.findUniqueOrThrow({ where: { id: 'a-follow' } })).status).toBe('SCHEDULED');
    } finally { await pool.query('DROP TRIGGER close_during_answer ON "Signup"; DROP FUNCTION close_during_answer()'); }
  });
});
