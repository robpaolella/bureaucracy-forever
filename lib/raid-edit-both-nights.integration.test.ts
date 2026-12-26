import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { startTestDatabase } from '@/lib/test-db';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: 'officer' }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ role: state.role }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
import { PATCH } from '@/app/api/raids/[id]/route';
import { lockRaidSlots } from './character-switch';
import { editLinkedNights, NO_LONGER_LINKED } from './raid-edit-both-nights';

// RAID_EDIT_BOTH_NIGHTS_INTEGRATION=1 npx vitest run lib/raid-edit-both-nights.integration.test.ts
// Own loopback-only throwaway PostgreSQL; never uses an existing database.
describe.skipIf(process.env.RAID_EDIT_BOTH_NIGHTS_INTEGRATION !== '1')('linked raid edits on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const first = new Date('2099-06-03T03:00:00Z'), second = new Date('2099-06-05T03:00:00Z');
  const form = { date: '2099-06-02', time: '20:00', durationMin: 180, requirements: { tank: 1, healer: 1, dps: 8 }, notes: '', core: [] as string[], closeBeforeStart: true, lockInHours: 24, reservesAllowed: true, titleAddition: null };
  const patch = (over: Record<string, unknown> = {}, id = 'z-first') => PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form, ...over }) }), { params: Promise.resolve({ id }) });
  const raid = (id = 'z-first') => db.raid.findUniqueOrThrow({ where: { id } });
  const snapshot = async () => ({ raids: await db.raid.findMany({ orderBy: { id: 'asc' } }), cores: await db.raidCore.findMany({ orderBy: { raidId: 'asc' } }), jobs: await db.outboxJob.findMany() });
  beforeAll(async () => {
    const started = await startTestDatabase('raid_edit_pair_test'); container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/raid_edit_pair_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) execFileSync('docker', ['stop', container], { timeout: 120_000 }); });
  beforeEach(async () => {
    state.role = 'officer';
    await pool.query('TRUNCATE "User", "Raid", "RaidTemplate", "LootItem", "OutboxJob" CASCADE');
    await db.raidTemplate.create({ data: { id: 'tier', name: 'Onyxia', short: 'ONY', size: 10, requirements: form.requirements } });
    for (const id of ['member', 'other']) {
      await db.user.create({ data: { id, discordId: id, discordName: id, role: 'MEMBER', rank: 'RAIDER', inGuild: true } });
      await db.character.create({ data: { id, userId: id, name: `${id} Sample`, isMain: true, raidRole: 'TANK', class: 'WARRIOR', spec: 'Sample' } });
    }
    for (const [id, startsAt] of [['z-first', first], ['a-follow', second]] as const) await db.raid.create({ data: { id, templateId: 'tier', name: `Onyxia — ${id === 'z-first' ? 'Tue Jun 2' : 'Thu Jun 4'}`, startsAt, durationMin: 180, locksAt: new Date(startsAt.getTime() - 120 * 60_000), lockInHours: 24, requirements: form.requirements, discordThreadId: `${id}-thread`, ...(id === 'a-follow' && { firstNightId: 'z-first' }) } });
  });

  const changes = [
    ['titleAddition', 'Progression', 'titleAddition', 'Progression'],
    ['durationMin', 240, 'durationMin', 240],
    ['requirements', { tank: 2, healer: 1, dps: 7 }, 'requirements', { tank: 2, healer: 1, dps: 7 }],
    ['notes', 'Bring flasks.', 'notes', 'Bring flasks.'],
    ['reservesAllowed', false, 'reservesAllowed', false],
    ['standbyAllowed', false, 'standbyAllowed', false],
    ['closeBeforeStart', false, 'locksAt', second],
    ['lockInHours', 36, 'lockInHours', 36],
    ['core', ['member'], 'core', ['member']],
  ] as const;
  for (const scope of ['both', 'this']) it.each(changes)(`%s uses the ${scope} scope`, async (key, value, storedKey, expected) => {
    const before = await raid('a-follow');
    const res = await patch({ [key]: value, scope }); expect(res.status).toBe(200);
    const reply = await res.json();
    expect(reply).toMatchObject({ id: 'z-first', warnings: [], results: scope === 'both' ? [{ raidId: 'z-first', outcome: 'saved', reason: null, message: null }, { raidId: 'a-follow', outcome: 'saved', reason: null, message: null }] : [{ raidId: 'z-first', outcome: 'saved' }] });
    if (storedKey === 'core') {
      expect((await db.raidCore.findMany({ where: { raidId: 'a-follow' } })).map((c) => c.characterId)).toEqual(scope === 'both' ? expected : []);
      expect((await db.raidCore.findMany({ where: { raidId: 'z-first' } })).map((c) => c.characterId)).toEqual(expected);
    } else {
      expect((await raid('a-follow'))[storedKey]).toEqual(scope === 'both' ? expected : before[storedKey]);
      expect((await raid())[storedKey]).toEqual(storedKey === 'locksAt' ? first : expected);
    }
    const jobs = await db.outboxJob.findMany({ where: { type: 'raid.update' } });
    expect(jobs.map((j) => (j.payload as { raidId: string }).raidId).sort()).toEqual(['a-follow', 'z-first']);
  });

  it.each(changes)('a changed %s without scope refuses the entire save', async (key, value) => {
    const before = await snapshot(); const res = await patch({ [key]: value });
    expect(res.status).toBe(400); expect(await res.json()).toEqual({ error: 'Choose whether to change both nights or this night only.' }); expect(await snapshot()).toEqual(before);
  });
  it('keeps a different untouched list, notes and lock-in on the partner', async () => {
    await db.raidCore.create({ data: { raidId: 'a-follow', userId: 'other', characterId: 'other' } });
    await db.raid.update({ where: { id: 'a-follow' }, data: { notes: 'Different', lockInHours: 48 } });
    expect((await patch({ titleAddition: 'Progression', scope: 'both' })).status).toBe(200);
    expect(await raid('a-follow')).toMatchObject({ notes: 'Different', lockInHours: 48 });
    expect(await db.raidCore.findMany()).toMatchObject([{ raidId: 'a-follow', characterId: 'other' }]);
  });
  it('no shared change keeps today’s reply even with a scope; date changes only this night', async () => {
    const res = await patch({ date: '2099-06-03', scope: 'both' }); expect(res.status).toBe(200);
    expect(Object.keys(await res.json()).sort()).toEqual(['id', 'name', 'startsAt', 'warnings']);
    expect((await raid()).startsAt).toEqual(new Date('2099-06-04T03:00:00Z')); expect((await raid('a-follow')).startsAt).toEqual(second);
  });
  it('a repeated unchanged save returns the old reply and queues nothing', async () => {
    expect((await patch()).status).toBe(200); expect(await db.outboxJob.count()).toBe(0);
  });
  it('both changes length on both before checking order, and refuses everything on overlap', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { startsAt: new Date(first.getTime() + 210 * 60_000) } });
    const before = await snapshot(); const res = await patch({ durationMin: 240, scope: 'both' });
    expect(res.status).toBe(400); expect((await res.json()).error).toContain('This night has to end before the follow-up night starts'); expect(await snapshot()).toEqual(before);
  });
  it('refuses a follow-up move before the first ends, including equality', async () => {
    const before = await snapshot(); const res = await patch({ date: '2099-06-02', time: '23:00' }, 'a-follow');
    expect(res.status).toBe(400); expect(await res.json()).toEqual({ error: 'The follow-up night has to start after the first night ends (11:00 PM guild time).' }); expect(await snapshot()).toEqual(before);
  });
  it('refuses crossing the weekly reset, names it, and rolls back all shared changes', async () => {
    const before = await snapshot(); const res = await patch({ date: '2099-06-09', notes: 'Changed', scope: 'both' }, 'a-follow');
    expect(res.status).toBe(400); expect(await res.json()).toEqual({ error: 'Both nights have to be in the same raid week. Raids reset Tuesday, Jun 9 at 7:00 AM guild time.' }); expect(await snapshot()).toEqual(before);
  });
  it('does not recheck a legacy pair’s week for a title or duration-only change', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { startsAt: new Date('2099-06-10T03:00Z') } });
    expect((await patch({ titleAddition: 'Progression', durationMin: 240, scope: 'both' })).status).toBe(200);
  });
  it('allows a within-week move across daylight saving', async () => {
    await db.raid.update({ where: { id: 'z-first' }, data: { startsAt: new Date('2099-03-07T04:00Z'), locksAt: new Date('2099-03-07T02:00Z') } });
    await db.raid.update({ where: { id: 'a-follow' }, data: { startsAt: new Date('2099-03-08T04:00Z'), locksAt: new Date('2099-03-08T02:00Z') } });
    const res = await patch({ date: '2099-03-08' }, 'a-follow'); expect(res.status).toBe(200); expect((await raid('a-follow')).startsAt).toEqual(new Date('2099-03-09T03:00Z'));
  });
  it.each(['cancelled', 'ended'])('skips the %s partner with its sentence and saves the requested night', async (closed) => {
    await db.raid.update({ where: { id: 'z-first' }, data: closed === 'cancelled' ? { cancelledAt: new Date(), status: 'CANCELLED' } : { startsAt: new Date('2000-01-01'), status: 'DONE' } });
    const before = await raid(); const res = await patch({ date: '2099-06-04', notes: 'Changed', scope: 'both' }, 'a-follow');
    expect(res.status).toBe(200); expect(await res.json()).toMatchObject({ id: 'a-follow', results: [{ raidId: 'z-first', outcome: 'skipped', reason: 'closed', message: expect.stringMatching(/wasn't changed: (it was cancelled while you were editing|it has ended)\./), warnings: [] }, { raidId: 'a-follow', outcome: 'saved' }] }); expect(await raid()).toEqual(before);
  });
  it('can skip the requested closed night and still save the other', async () => {
    await db.raid.update({ where: { id: 'z-first' }, data: { cancelledAt: new Date() } });
    const res = await patch({ notes: 'Changed', scope: 'both' }); expect(res.status).toBe(200); expect(await res.json()).toMatchObject({ results: [{ outcome: 'skipped', reason: 'closed' }, { outcome: 'saved' }] });
  });
  it('queues one refresh per posted night when one night is refused and the other saves', async () => {
    await db.raid.update({ where: { id: 'z-first' }, data: { cancelledAt: new Date() } });
    expect((await patch({ notes: 'Changed', scope: 'both' })).status).toBe(200);
    const jobs = await db.outboxJob.findMany({ where: { type: 'raid.update' } });
    expect(jobs.map((j) => (j.payload as { raidId: string }).raidId).sort()).toEqual(['a-follow', 'z-first']);
  });
  it('queues no refresh when neither night changed, and none for a night without a post', async () => {
    expect((await patch({ scope: 'both' })).status).toBe(200);
    expect(await db.outboxJob.count({ where: { type: 'raid.update' } })).toBe(0);
    await db.raid.update({ where: { id: 'a-follow' }, data: { discordThreadId: null } });
    expect((await patch({ notes: 'Changed', scope: 'both' })).status).toBe(200);
    const jobs = await db.outboxJob.findMany({ where: { type: 'raid.update' } });
    expect(jobs.map((j) => (j.payload as { raidId: string }).raidId)).toEqual(['z-first']);
  });
  it('a partner’s own lock-in refusal skips it rather than changing the single-night rules', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { locksAt: new Date(second.getTime() - 36 * 3600_000), lockInHours: 48 } });
    const res = await patch({ lockInHours: 30, scope: 'both' }); expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ results: [{ outcome: 'saved' }, { outcome: 'skipped', reason: 'refused', message: expect.stringContaining("lock-in can't be later") }] }); expect((await raid('a-follow')).lockInHours).toBe(48);
  });
  it('copies a changed core list, with each night’s own warnings', async () => {
    await db.raidCore.create({ data: { raidId: 'a-follow', userId: 'other', characterId: 'other' } });
    await db.signup.create({ data: { raidId: 'a-follow', userId: 'member', characterId: 'member', response: 'ABSENT', source: 'WEB' } });
    const res = await patch({ core: ['member'], scope: 'both' }); expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ warnings: [], results: [{ warnings: [] }, { warnings: [{ kind: 'declined', characterId: 'member' }] }] });
    expect((await db.raidCore.findMany({ orderBy: { raidId: 'asc' } })).map((c) => c.characterId)).toEqual(['member', 'member']);
  });
  it('an unchanged partner field is reported unchanged, and results stay in start order from the follow-up', async () => {
    await db.raid.update({ where: { id: 'z-first' }, data: { notes: 'Changed' } });
    const res = await patch({ date: '2099-06-04', notes: 'Changed', scope: 'both' }, 'a-follow');
    expect(await res.json()).toMatchObject({ id: 'a-follow', results: [{ raidId: 'z-first', outcome: 'unchanged' }, { raidId: 'a-follow', outcome: 'saved' }] });
  });
  it('unlinked edits keep today’s reply; both on an unlinked raid refuses without saving', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { firstNightId: null } });
    const before = await snapshot(); const res = await patch({ notes: 'Changed', scope: 'both' }); expect(res.status).toBe(400); expect(await res.json()).toEqual({ error: NO_LONGER_LINKED }); expect(await snapshot()).toEqual(before);
    const single = await patch({ notes: 'Changed' }); expect(single.status).toBe(200); expect(Object.keys(await single.json()).sort()).toEqual(['id', 'name', 'startsAt', 'warnings']);
  });
  it('keeps single-night validation status if the link disappeared before a this-only edit', async () => {
    await db.raid.update({ where: { id: 'a-follow' }, data: { firstNightId: null } });
    const before = await snapshot();
    const res = await editLinkedNights('z-first', { ...form, scope: 'this', core: ['member'], lockInHours: 1 });
    expect(res).toEqual({ status: 400, body: { error: "Lock-in can't be later than sign-ups close, 2 hours before the start. Use 2 hours or more." } });
    expect(await snapshot()).toEqual(before);
    await db.raid.update({ where: { id: 'z-first' }, data: { startsAt: new Date('2000-01-01'), cancelledAt: new Date() } });
    expect(await editLinkedNights('z-first', { ...form, scope: 'this' })).toEqual({ status: 409, body: { error: 'This raid has already happened.' } });
  });
  it('rechecks the link after waiting for both slot locks', async () => {
    let pending: ReturnType<typeof editLinkedNights> | undefined;
    await db.$transaction(async (tx) => {
      await lockRaidSlots(tx, 'a-follow');
      await tx.raid.update({ where: { id: 'a-follow' }, data: { firstNightId: null } });
      pending = editLinkedNights('z-first', { ...form, notes: 'Changed', scope: 'both' });
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const locks = await pool.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = hashtext('a-follow')::oid`);
        if (locks.rowCount) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    });
    expect(await pending).toEqual({ status: 400, body: { error: NO_LONGER_LINKED } }); expect((await raid()).notes).toBeNull();
  });
  it('opposite-end core edits finish without deadlock and leave one complete list on both nights', async () => {
    const responses = await Promise.all([patch({ core: ['member'], scope: 'both' }), patch({ date: '2099-06-04', core: ['other'], scope: 'both' }, 'a-follow')]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const lists = await db.raidCore.findMany({ orderBy: { raidId: 'asc' } }); expect(lists).toHaveLength(2); expect(lists[0].characterId).toBe(lists[1].characterId);
  });
  it('respects officer authorization before any paired write', async () => {
    state.role = 'member'; const before = await snapshot(); expect((await patch({ notes: 'Changed', scope: 'both' })).status).toBe(403); expect(await snapshot()).toEqual(before);
  });
  describe('shared reserves', () => {
    beforeEach(async () => { await db.raid.updateMany({ data: { sharedReserves: true } }); });
    it('sets the reserve count on both nights even when the scope is this night only', async () => {
      expect((await patch({ reserveCount: 4, scope: 'this' })).status).toBe(200);
      expect((await db.raid.findMany({ orderBy: { id: 'asc' }, select: { id: true, reserveCount: true } }))).toEqual([{ id: 'a-follow', reserveCount: 4 }, { id: 'z-first', reserveCount: 4 }]);
    });
    it('turns reserves off for both nights from the follow-up night', async () => {
      expect((await patch({ date: '2099-06-04', reservesAllowed: false, scope: 'this' }, 'a-follow')).status).toBe(200);
      expect((await db.raid.findMany({ select: { reservesAllowed: true } })).map((r) => r.reservesAllowed)).toEqual([false, false]);
    });
    it('refuses lowering the count under saved picks, naming the holder, and changes nothing', async () => {
      await db.lootItem.createMany({ data: [100, 101, 102].map((id) => ({ id, name: `Item ${id}`, quality: 4, icon: 'sample', tooltipHtml: '', source: 'FOREVER' as const, fetchedAt: new Date() })) });
      await db.reserve.createMany({ data: ['HR', 'SR', 'SLOT_3'].map((kind, i) => ({ raidId: 'z-first', userId: 'member', characterId: 'member', itemId: 100 + i, kind: kind as 'HR' })) });
      await patch({ reserveCount: 3, scope: 'both' });
      const res = await patch({ reserveCount: 2, scope: 'both' });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe('Can’t lower to 2 yet. These members hold 3 reserves: member. Ask them to remove one, or keep 3.');
      expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([3, 3]);
    });
  });

  // Review findings: refusals are atomic, an older pair's nights are judged one by one, and a skipped night writes no shared setting.
  describe('reserve settings edge cases', () => {
    const picks = async (raidId: string, n: number, base: number) => {
      await db.lootItem.createMany({ data: Array.from({ length: n }, (_, i) => ({ id: base + i, name: `Item ${base + i}`, quality: 4, icon: 'sample', tooltipHtml: '', source: 'FOREVER' as const, fetchedAt: new Date() })) });
      await db.reserve.createMany({ data: ['HR', 'SR', 'SLOT_3'].slice(0, n).map((kind, i) => ({ raidId, userId: 'member', characterId: 'member', itemId: base + i, kind: kind as 'HR' })) });
    };
    it('a refused lowering writes nothing else from the same single-raid edit', async () => {
      const startsAt = new Date('2099-07-08T03:00:00Z');
      await db.raid.create({ data: { id: 'solo', templateId: 'tier', name: 'Onyxia — Tue Jul 7', startsAt, durationMin: 180, locksAt: new Date(startsAt.getTime() - 120 * 60_000), lockInHours: 24, requirements: form.requirements, reserveCount: 3 } });
      await picks('solo', 3, 200);
      const before = await raid('solo');
      const res = await PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form, date: '2099-07-07', notes: 'Changed under refusal', durationMin: 240, reserveCount: 2 }) }), { params: Promise.resolve({ id: 'solo' }) });
      expect(res.status).toBe(409);
      expect(await raid('solo')).toEqual(before);
    });
    it('an older pair judges each night alone: two picks on each night do not add up to three', async () => {
      await db.raid.updateMany({ data: { reserveCount: 3 } });
      await picks('z-first', 2, 300); await picks('a-follow', 2, 310);
      const res = await patch({ reserveCount: 2, scope: 'both' });
      expect(res.status).toBe(200);
      expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([2, 2]);
    });
    it('an older pair refuses only the night that holds more than the new number, and changes neither', async () => {
      await db.raid.updateMany({ data: { reserveCount: 3 } });
      await picks('a-follow', 3, 320);
      const res = await patch({ reserveCount: 2, scope: 'both' });
      expect(res.status).toBe(409);
      // Names the night that blocks it and does not advise keeping one night's count for both.
      const error: string = (await res.json()).error;
      expect(error).toMatch(/^Can’t lower to 2 yet on [A-Z][a-z]+day, [A-Z][a-z]{2} \d+\. These members hold more than 2 reserves that night: /);
      expect(error).not.toContain('keep');
      expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([3, 3]);
    });
    it('a shared pair edit on a cancelled night is refused and writes no pair setting', async () => {
      await db.raid.updateMany({ data: { sharedReserves: true } });
      await db.raid.update({ where: { id: 'z-first' }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
      const res = await patch({ reserveCount: 4, scope: 'this' });
      expect(res.status).toBe(409);
      expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([2, 2]);
    });
    it('a scoped shared edit whose requested night is skipped writes no pair setting', async () => {
      await db.raid.updateMany({ data: { sharedReserves: true } });
      await db.raid.update({ where: { id: 'z-first' }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
      const res = await patch({ notes: 'Changed', reserveCount: 4, scope: 'this' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ results: [{ raidId: 'z-first', outcome: 'skipped' }] });
      expect((await db.raid.findMany({ select: { reserveCount: true } })).map((r) => r.reserveCount)).toEqual([2, 2]);
    });
    it.each(['this', 'both'] as const)('a shared pair edit of notes and the count together (%s) leaves both nights on the new count', async (scope) => {
      await db.raid.updateMany({ data: { sharedReserves: true } });
      const res = await patch({ notes: 'Bring flasks', reserveCount: 3, scope });
      expect(res.status).toBe(200);
      expect((await db.raid.findMany({ select: { reserveCount: true }, orderBy: { id: 'asc' } })).map((r) => r.reserveCount)).toEqual([3, 3]);
      expect((await raid('z-first')).notes).toBe('Bring flasks');
    });
    it('switching reserves off from the follow-up with a note on this night only switches both nights off', async () => {
      await db.raid.updateMany({ data: { sharedReserves: true } });
      const res = await patch({ notes: 'Changed', reservesAllowed: false, scope: 'this', date: '2099-06-04' }, 'a-follow');
      expect(res.status).toBe(200);
      expect((await db.raid.findMany({ select: { reservesAllowed: true } })).map((r) => r.reservesAllowed)).toEqual([false, false]);
      const refreshed = (await db.outboxJob.findMany({ where: { type: 'raid.update' } })).map((j) => (j.payload as { raidId: string }).raidId).sort();
      expect(refreshed).toEqual(['a-follow', 'z-first']);
    });
    it('a settings edit finishes when the posting tick holds the slot lock and then writes the raid row', async () => {
      const startsAt = new Date('2099-07-08T03:00:00Z');
      await db.raid.create({ data: { id: 'solo', templateId: 'tier', name: 'Onyxia — Tue Jul 7', startsAt, durationMin: 180, locksAt: new Date(startsAt.getTime() - 120 * 60_000), lockInHours: 24, requirements: { tank: 1, healer: 1, dps: 8 } } });
      let editing!: Promise<Response>;
      const tick = db.$transaction(async (tx) => {
        await lockRaidSlots(tx, 'solo');
        editing = PATCH(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ ...form, date: '2099-07-07', reserveCount: 3 }) }), { params: Promise.resolve({ id: 'solo' }) });
        // The edit must be queued behind this transaction's slot lock before the tick writes the row; a timeout fails the test.
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        let blocked = 0;
        for (let i = 0; i < 200 && blocked < 1; i++) {
          blocked = (await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`, [pid])).rows[0].n;
          if (blocked < 1) await new Promise((r) => setTimeout(r, 25));
        }
        expect(blocked).toBeGreaterThanOrEqual(1);
        await tx.raid.update({ where: { id: 'solo' }, data: { postedAt: new Date() } });
      }, { timeout: 20_000 });
      // Whatever the tick does, the edit is drained after the lock is released so it cannot run on into the next test.
      try { await tick; } finally { await editing?.catch(() => undefined); }
      expect((await editing).status).toBe(200);
      expect((await raid('solo')).reserveCount).toBe(3);
    });
    it('a Both nights edit whose requested night is skipped saves the partner\'s note and no reserve setting', async () => {
      await db.raid.updateMany({ data: { sharedReserves: true } });
      await db.raid.update({ where: { id: 'z-first' }, data: { cancelledAt: new Date(), status: 'CANCELLED' } });
      const res = await patch({ notes: 'Changed', reserveCount: 4, reservesAllowed: false, scope: 'both' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ results: [{ raidId: 'z-first', outcome: 'skipped' }, { raidId: 'a-follow', outcome: 'saved' }] });
      expect((await raid('a-follow')).notes).toBe('Changed');
      expect((await db.raid.findMany({ select: { reserveCount: true, reservesAllowed: true } }))).toEqual([{ reserveCount: 2, reservesAllowed: true }, { reserveCount: 2, reservesAllowed: true }]);
    });
    it('a pair-wide change queues a post refresh for both nights even when scoped to one', async () => {
      await db.raid.updateMany({ data: { sharedReserves: true } });
      await patch({ reserveCount: 4, scope: 'this' });
      const jobs = await db.outboxJob.findMany({ where: { type: 'raid.update' } });
      expect(jobs.map((j) => (j.payload as { raidId: string }).raidId).sort()).toEqual(['a-follow', 'z-first']);
    });
  });
});
