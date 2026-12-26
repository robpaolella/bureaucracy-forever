import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: '100000000000000009', role: 'officer', name: 'Sample' }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => true, openUntilStart: () => false }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: () => {} }));
import { POST } from '@/app/api/raids/route';
import { PATCH } from '@/app/api/raids/[id]/route';
import { PATCH as patchSeries } from '@/app/api/raid-series/[id]/route';
import { generateInstances } from './tick';

// Captain's ask (BUF-42): choose how many reserves per raid; a two-night raid shares one set.
// RESERVE_COUNT_CREATE_INTEGRATION=1 npx vitest run lib/reserve-count-create.integration.test.ts
// Owns a fresh loopback-only container, never an existing database. All data is synthetic.
describe.skipIf(process.env.RESERVE_COUNT_CREATE_INTEGRATION !== '1')('reserve count on create, edit and series generation', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const form = (date: string, extra: Record<string, unknown> = {}) => ({ templateId: 'tmpl', date, time: '19:00', durationMin: 180, requirements: { tank: 0, healer: 1, dps: 0 }, notes: '', ...extra });
  const send = (fn: typeof POST | typeof PATCH, body: unknown, id?: string) =>
    (fn as (r: Request, c?: unknown) => Promise<Response>)(new Request('http://localhost', { method: fn === POST ? 'POST' : 'PATCH', body: JSON.stringify(body) }), id ? { params: Promise.resolve({ id }) } : undefined);

  beforeAll(async () => {
    const started = await startTestDatabase('reserve_create_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/reserve_create_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
    await db.raidTemplate.create({ data: { id: 'tmpl', name: 'Sample Keep', short: 'SK', size: 1, requirements: { tank: 0, healer: 1, dps: 0 } } });
    await db.user.create({ data: { id: 'u9', discordId: '100000000000000009', discordName: 'Sample 9', role: 'OFFICER', rank: 'OFFICER', inGuild: true,
      characters: { create: { id: 'c9', name: 'Sample Nj', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: true, rank: 'OFFICER' } } } });
  }, 120_000);
  afterAll(async () => { await db?.$disconnect(); await pool?.end(); if (container) docker('stop', container); });

  it('creating a two-night raid with a count of 3 stores it on both nights, shared', async () => {
    const res = await send(POST, form('2099-03-04', { reserveCount: 3, followUp: { date: '2099-03-06', time: '19:00' } }));
    expect(res.status).toBe(201);
    const body = await res.json();
    const rows = await db.raid.findMany({ where: { id: { in: [body.id, body.followUp.id] } }, select: { id: true, reserveCount: true, sharedReserves: true, firstNightId: true } });
    expect(rows.map((r) => [r.reserveCount, r.sharedReserves])).toEqual([[3, true], [3, true]]);
    expect(rows.find((r) => r.id === body.followUp.id)?.firstNightId).toBe(body.id);
  });

  it('an officer edit of the count on this night is read back as the new count', async () => {
    const created = await (await send(POST, form('2099-04-01', { reserveCount: 2 }))).json();
    const res = await send(PATCH, form('2099-04-01', { reserveCount: 4 }), created.id);
    expect(res.status).toBe(200);
    expect((await db.raid.findUniqueOrThrow({ where: { id: created.id } })).reserveCount).toBe(4);
  });

  it('a series edit leaves an existing raid unchanged while a newly generated raid inherits the new count', async () => {
    await db.raidSeries.create({ data: { id: 's1', templateId: 'tmpl', weekday: 3, startTime: '19:00', durationMin: 180, horizonWeeks: 3, createdById: 'u9', reserveCount: 2 } });
    const made = await (await send(POST, form('2099-05-06', { reserveCount: 2 }))).json();
    const old = await db.raid.update({ where: { id: made.id }, data: { seriesId: 's1' } });
    const res = await patchSeries(new Request('http://localhost', { method: 'PATCH', body: JSON.stringify({ reserveCount: 4 }) }), { params: Promise.resolve({ id: 's1' }) });
    expect(res.status).toBe(200);
    expect((await db.raidSeries.findUniqueOrThrow({ where: { id: 's1' } })).reserveCount).toBe(4);
    expect((await db.raid.findUniqueOrThrow({ where: { id: old.id } })).reserveCount).toBe(2);
    const generated = await generateInstances(new Date('2099-05-01T00:00:00Z'), [], 's1');
    expect(generated).toBeGreaterThan(0);
    const fresh = await db.raid.findMany({ where: { seriesId: 's1', id: { not: old.id } }, select: { reserveCount: true } });
    expect(fresh.length).toBeGreaterThan(0);
    for (const r of fresh) expect(r.reserveCount).toBe(4);
  });
});
