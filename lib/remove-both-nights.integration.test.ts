import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { startTestDatabase } from '@/lib/test-db';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { answerBothNights } from './signup-both-nights';
import { removeBothNights } from './remove-both-nights';

// REMOVE_BOTH_NIGHTS_INTEGRATION=1 npx vitest run lib/remove-both-nights.integration.test.ts
// The suite owns a fresh loopback-only PostgreSQL container with synthetic data.
describe.skipIf(process.env.REMOVE_BOTH_NIGHTS_INTEGRATION !== '1')('linked-night removal on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const first = new Date('2099-06-01T20:00:00Z');
  const follow = new Date('2099-06-03T20:00:00Z');
  const remove = () => removeBothNights({ raidId: 'first', userId: 'member' });
  const signup = (raidId: string, userId = 'member') => db.signup.findUnique({ where: { raidId_userId: { raidId, userId } } });

  beforeAll(async () => {
    const started = await startTestDatabase('remove_both_nights_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/remove_both_nights_test`, max: 20 });
    for (const folder of readdirSync('prisma/migrations').filter((name) => /^\d/.test(name)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
    state.db = db;
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) execFileSync('docker', ['stop', container], { timeout: 120_000 }); });

  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob" CASCADE');
    for (const user of ['member', 'first-waiter', 'follow-waiter']) {
      await db.user.create({ data: {
        id: user, discordId: user, discordName: user, role: 'MEMBER', rank: 'RAIDER', inGuild: true,
        characters: { create: { id: `${user}-main`, name: user, isMain: true, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER' } },
      } });
    }
    await db.raid.create({ data: { id: 'first', name: 'Tuesday', startsAt: first, locksAt: first, requirements: { tank: 0, healer: 1, dps: 0 } } });
    await db.raid.create({ data: { id: 'follow', name: 'Thursday', startsAt: follow, locksAt: follow, requirements: { tank: 0, healer: 1, dps: 0 }, firstNightId: 'first' } });
  });

  const accepted = (raidId: string, userId = 'member', standing: 'ROSTER' | 'BENCH' = 'ROSTER') => db.signup.create({
    data: { raidId, userId, characterId: `${userId}-main`, response: 'ACCEPT', standing, source: 'WEB', queuedAt: new Date('2099-01-01') },
  });

  it('removes both nights in start order and fills a held slot on each', async () => {
    await accepted('first'); await accepted('follow');
    await accepted('first', 'first-waiter', 'BENCH'); await accepted('follow', 'follow-waiter', 'BENCH');
    const result = await remove();
    expect(result).toEqual({ kind: 'results', results: [
      { raidId: 'first', name: 'Tuesday', startsAt: first.toISOString(), outcome: 'saved', reason: null, message: null },
      { raidId: 'follow', name: 'Thursday', startsAt: follow.toISOString(), outcome: 'saved', reason: null, message: null },
    ] });
    expect(await signup('first')).toBeNull();
    expect(await signup('follow')).toBeNull();
    expect(await signup('first', 'first-waiter')).toMatchObject({ standing: 'ROSTER' });
    expect(await signup('follow', 'follow-waiter')).toMatchObject({ standing: 'ROSTER' });
  });

  it.each([
    ['first', { status: 'CANCELLED' as const, cancelledAt: new Date() }],
    ['follow', { status: 'DONE' as const }],
  ])('skips a closed %s but removes the open night', async (closed, data) => {
    await accepted('first'); await accepted('follow');
    await db.raid.update({ where: { id: closed }, data });
    const result = await remove();
    expect(result).toMatchObject({ kind: 'results', results: [
      ...(closed === 'first' ? [{ raidId: 'first', outcome: 'skipped', reason: 'closed', message: 'This raid is over.' }] : [{ raidId: 'first', outcome: 'saved' }]),
      ...(closed === 'follow' ? [{ raidId: 'follow', outcome: 'skipped', reason: 'closed', message: 'This raid is over.' }] : [{ raidId: 'follow', outcome: 'saved' }]),
    ] });
    expect(await signup(closed)).not.toBeNull();
    expect(await signup(closed === 'first' ? 'follow' : 'first')).toBeNull();
  });

  it('reports the other night unchanged when the member is only on one night', async () => {
    await accepted('first');
    expect(await remove()).toMatchObject({ kind: 'results', results: [
      { raidId: 'first', outcome: 'saved' }, { raidId: 'follow', outcome: 'unchanged' },
    ] });
  });

  it('refuses an unlinked raid without removing either night', async () => {
    await accepted('first'); await accepted('follow');
    await db.raid.update({ where: { id: 'follow' }, data: { firstNightId: null } });
    expect(await remove()).toEqual({ kind: 'not_linked' });
    expect(await signup('first')).not.toBeNull();
    expect(await signup('follow')).not.toBeNull();
  });

  it('serializes simultaneous removals and leaves both nights consistently removed', async () => {
    await accepted('first'); await accepted('follow');
    const results = await Promise.all([remove(), remove()]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'results' }), expect.objectContaining({ kind: 'results' }),
    ]));
    expect(await signup('first')).toBeNull();
    expect(await signup('follow')).toBeNull();
  });

  it('does not deadlock against an answer-both-nights and leaves a consistent pair', async () => {
    const answer = () => answerBothNights({ raidId: 'follow', userId: 'member', actor: { role: 'member' }, response: 'accept', source: 'WEB', confirmed: true });
    const [removed, answered] = await Promise.all([remove(), answer()]);
    expect(removed.kind).toBe('results');
    expect(answered.kind).toBe('results');
    const rows = await Promise.all(['first', 'follow'].map((id) => signup(id)));
    expect(rows.every((row) => row === null) || rows.every((row) => row?.response === 'ACCEPT')).toBe(true);
  }, 30_000);
});
