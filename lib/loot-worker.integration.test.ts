import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import type { PageResult } from '@/lib/foreverchanges';

const holder = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return holder.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => true, openUntilStart: () => false }));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ role: 'officer' }) }));
vi.mock('@/lib/users', () => ({ ensureUser: async () => ({ id: 'officer-user' }) }));
import { POST as TICK } from '@/app/api/bot/tick/route';
import { PATCH as VOID_AWARD } from '@/app/api/raids/[id]/loot/[awardId]/route';
import { runLootWorker, type LootWorkerDeps } from './loot-worker';
import { writeOperationBatch } from './addon-batch';
import { parseOperation } from './addon-operations';

// LOOT_WORKER_INTEGRATION=1 npx vitest run lib/loot-worker.integration.test.ts
// Owns a new loopback-only database; never connects to existing data or a settings file.
// Source: the loot-worker brief (#883): every rule below is one sentence of it.
describe.skipIf(process.env.LOOT_WORKER_INTEGRATION !== '1')('automatic loot-table update on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const now = new Date('2026-12-20T18:00:00Z');
  const nextDay = new Date(now.getTime() + 24 * 3_600_000);

  /** foreverchanges.pro's page shape: the boss data inside a streamed Next.js payload. */
  const page = (bosses: { name: string; kind: string; items: { i: number; q: number }[] }[]): PageResult => ({
    ok: true, html: `<html><script>self.__next_f.push(${JSON.stringify([1, JSON.stringify({ bosses })])})</script></html>`,
  });
  const epic = (...ids: number[]) => ids.map((i) => ({ i, q: 4 }));

  let pages: Record<string, PageResult>;
  let fetchPage: ReturnType<typeof vi.fn<(path: string) => Promise<PageResult>>>;
  const deps = (extra: Partial<LootWorkerDeps> = {}): LootWorkerDeps => ({ fetchPage, ...extra });
  const cache = (...ids: number[]) => db.lootItem.createMany({ data: ids.map((id) => ({ id, name: `Item ${id}`, quality: 4, icon: 'sample', tooltipHtml: '', source: 'FOREVER' as const, fetchedAt: now })), skipDuplicates: true });

  const entries = (templateId: string) => db.lootTableEntry.findMany({ where: { boss: { templateId } }, orderBy: [{ boss: { position: 'asc' } }, { position: 'asc' }], select: { itemId: true, position: true, boss: { select: { name: true } } } });
  const find = (templateId: string, itemId: number) => db.lootTableFind.findUnique({ where: { templateId_itemId: { templateId, itemId } } });

  async function tier(id: string, name: string, bosses: { name: string; trash?: boolean; items: number[] }[]) {
    await db.raidTemplate.create({ data: { id, name, short: id, size: 5, requirements: {}, lootBosses: { create: bosses.map((boss, position) => ({ id: `${id}-${boss.name}`, name: boss.name, isTrash: boss.trash ?? false, position: position * 2, entries: { create: boss.items.map((itemId, n) => ({ itemId, position: (n + 1) * 3 })) } })) } } });
  }

  beforeAll(async () => {
    const started = await startTestDatabase('loot_worker_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/loot_worker_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); holder.db = db;
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect(); await pool?.end();
    if (container) docker('stop', container);
  });
  beforeEach(async () => {
    await db.lootOperationRejection.deleteMany(); await db.lootOperation.deleteMany(); await db.lootAward.deleteMany(); await db.raid.deleteMany(); await db.user.deleteMany();
    await db.lootTableFind.deleteMany(); await db.lootTableLoad.deleteMany(); await db.botRequest.deleteMany();
    await db.raidTemplate.deleteMany(); await db.lootItem.deleteMany();
    pages = {};
    fetchPage = vi.fn(async (path: string) => pages[path] ?? { ok: false as const, reason: 'unreachable' as const });
    // Wowhead is never asked: any request but foreverchanges.pro's (which the tests stub through fetchPage) fails the test.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('the loot update made an outside request'); }));
    await cache(1, 2, 3, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24);
    // The worker reads the clock for the day a request starts on, so the tests run on the tick's day, advancing in real time.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(now);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('adds new page items under the boss of the same name, and under Trash when the boss is unknown, appending only', async () => {
    await tier('dme', 'Dire Maul East', [{ name: 'Zevrim', items: [1] }, { name: 'Trash', trash: true, items: [2] }]);
    await db.lootReserveSetting.create({ data: { templateId: 'dme', itemId: 1, blocked: true, winLimit: 3 } });
    pages['/dungeons/dire-maul-east'] = page([
      { name: 'Zevrim', kind: 'boss', items: epic(1, 10) },
      { name: 'Hydrospawn', kind: 'boss', items: epic(11) },
      { name: 'Wolf', kind: 'trash', items: epic(12) },
    ]);
    expect(await runLootWorker(now, deps())).toBe(3);
    expect(await entries('dme')).toEqual([
      { itemId: 1, position: 3, boss: { name: 'Zevrim' } },
      { itemId: 10, position: 4, boss: { name: 'Zevrim' } },
      { itemId: 2, position: 3, boss: { name: 'Trash' } },
      { itemId: 11, position: 4, boss: { name: 'Trash' } },
      { itemId: 12, position: 5, boss: { name: 'Trash' } },
    ]);
    expect(await db.lootBoss.count({ where: { templateId: 'dme' } })).toBe(2);
    expect(await db.lootReserveSetting.findMany({ where: { templateId: 'dme' }, select: { itemId: true, blocked: true, winLimit: true } })).toEqual([{ itemId: 1, blocked: true, winLimit: 3 }]);
    expect(await db.lootTableLoad.findMany({ select: { officerName: true, mode: true, added: true, removed: true, sourceName: true } })).toEqual([{ officerName: 'Automatic update', mode: 'merge', added: 3, removed: 0, sourceName: 'foreverchanges.pro' }]);
    expect((await find('dme', 10))?.status).toBe('added');
    expect((await find('dme', 11))?.status).toBe('on_trash');
  });

  it('reads a tier’s page once a day and a few pages a tick', async () => {
    for (const [id, name] of [['a', 'Sunken Temple'], ['b', 'Scholomance'], ['c', 'Blackmaw Hold']]) await tier(id, name, [{ name: 'Boss', items: [1] }]);
    await runLootWorker(now, deps());
    expect(fetchPage).toHaveBeenCalledTimes(2);
    await runLootWorker(now, deps());
    expect(fetchPage).toHaveBeenCalledTimes(3);
    await runLootWorker(now, deps());
    expect(fetchPage).toHaveBeenCalledTimes(3);
    await runLootWorker(nextDay, deps());
    expect(fetchPage).toHaveBeenCalledTimes(5);
  });

  it('leaves an item whose details the site does not hold waiting, never asks Wowhead, and adds it once the details are saved', async () => {
    await tier('dme', 'Dire Maul East', [{ name: 'Zevrim', items: [1] }]);
    pages['/dungeons/dire-maul-east'] = page([{ name: 'Zevrim', kind: 'boss', items: epic(10, 30) }]);
    expect(await runLootWorker(now, deps())).toBe(1);
    expect(fetch).not.toHaveBeenCalled();
    expect((await find('dme', 30))?.status).toBe('waiting');
    await cache(30);
    expect(await runLootWorker(now, deps())).toBe(1);
    expect((await entries('dme')).map((e) => e.itemId)).toEqual([1, 10, 30]);
    expect((await find('dme', 30))?.status).toBe('added');
  });

  it('never creates a boss or fills an empty tier', async () => {
    await tier('dme', 'Dire Maul East', [{ name: 'Zevrim', items: [] }]);
    await tier('dmn', 'Dire Maul North', [{ name: 'Guard', items: [1] }]);
    pages['/dungeons/dire-maul-east'] = page([{ name: 'Zevrim', kind: 'boss', items: epic(10) }]);
    pages['/dungeons/dire-maul-north'] = page([{ name: 'Stomper', kind: 'boss', items: epic(11) }]);
    expect(await runLootWorker(now, deps())).toBe(0);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(await entries('dme')).toEqual([]);
    expect(await entries('dmn')).toEqual([{ itemId: 1, position: 3, boss: { name: 'Guard' } }]);
    expect((await find('dmn', 11))?.status).toBe('waiting');
    expect(await db.lootBoss.count()).toBe(2);
  });

  it('does not re-add an item it added that an officer then removed', async () => {
    await tier('dme', 'Dire Maul East', [{ name: 'Zevrim', items: [1] }]);
    pages['/dungeons/dire-maul-east'] = page([{ name: 'Zevrim', kind: 'boss', items: epic(10) }]);
    expect(await runLootWorker(now, deps())).toBe(1);
    await db.lootTableEntry.deleteMany({ where: { itemId: 10 } });
    expect(await runLootWorker(nextDay, deps())).toBe(0);
    expect(await entries('dme')).toEqual([{ itemId: 1, position: 3, boss: { name: 'Zevrim' } }]);
    expect((await find('dme', 10))?.status).toBe('removed');
    expect(await db.lootTableLoad.count()).toBe(1);
  });

  it('puts unlisted awards under their boss, else on Trash, ignoring voided, practice and other tiers’ awards', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }, { name: 'Trash', trash: true, items: [] }]);
    await tier('other', 'Other Tier', [{ name: 'Boss', items: [2] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    const raid = (id: string, templateId: string) => db.raid.create({ data: { id, name: id, templateId, startsAt: now, locksAt: now, requirements: {} } });
    await raid('r1', 'dme'); await raid('r2', 'other');
    const award = (raidId: string, itemId: number, bossName: string, extra: Record<string, unknown> = {}) => db.lootAward.create({ data: { raidId, itemId, bossName, characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer', ...extra } });
    await award('r1', 20, 'Zevrim'); await award('r1', 21, 'Not on the table'); await award('r1', 22, 'Zevrim', { voidedAt: now }); await award('r1', 23, 'Zevrim', { practice: true });
    await award('r2', 24, 'Boss');
    expect(await runLootWorker(now, deps())).toBe(3);
    expect(fetchPage).not.toHaveBeenCalled();
    expect(await entries('dme')).toEqual([{ itemId: 1, position: 3, boss: { name: 'Zevrim' } }, { itemId: 20, position: 4, boss: { name: 'Zevrim' } }, { itemId: 21, position: 0, boss: { name: 'Trash' } }]);
    expect(await entries('other')).toEqual([{ itemId: 2, position: 3, boss: { name: 'Boss' } }, { itemId: 24, position: 4, boss: { name: 'Boss' } }]);
    expect((await db.lootTableLoad.findMany({ select: { sourceName: true } })).map((l) => l.sourceName)).toEqual(['loot log', 'loot log']);
    expect(await find('dme', 22)).toBeNull();
    expect(await find('dme', 23)).toBeNull();
    expect(await runLootWorker(now, deps())).toBe(0);
  });

  it('leaves an item waiting when its tier has neither the boss nor a Trash row', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Elsewhere', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    expect(await runLootWorker(now, deps())).toBe(0);
    expect(await db.lootBoss.count()).toBe(1);
    expect((await find('dme', 20))?.status).toBe('waiting');
  });

  it('stops every outside request for the day on a 429, and resumes the next day', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
    pages['/dungeons/scholomance'] = { ok: false, reason: 'blocked' };
    pages['/dungeons/sunken-temple'] = page([{ name: 'Boss', kind: 'boss', items: epic(10) }]);
    await runLootWorker(now, deps());
    // Scholomance sorts first; it is blocked, so Sunken Temple is never asked for.
    expect(fetchPage.mock.calls.map(([path]) => path)).toEqual(['/dungeons/scholomance']);
    await runLootWorker(new Date(now.getTime() + 3_600_000), deps());
    expect(fetchPage).toHaveBeenCalledTimes(1);
    pages['/dungeons/scholomance'] = page([{ name: 'Boss', kind: 'boss', items: epic(11) }]);
    expect(await runLootWorker(nextDay, deps())).toBe(2);
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('treats a 200 page with no site data as a block page', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
    pages['/dungeons/scholomance'] = { ok: true, html: '<html><title>Just a moment...</title></html>' };
    await runLootWorker(now, deps());
    await runLootWorker(now, deps());
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('skips Barrow Deeps’ unreadable page without blocking other tiers, and still adds its awards', async () => {
    await tier('bd', 'Barrow Deeps', [{ name: 'Ravus', items: [1] }, { name: 'Trash', trash: true, items: [] }]);
    await tier('dme', 'Dire Maul East', [{ name: 'Zevrim', items: [1] }]);
    pages['/raids/barrow-deeps'] = page([{ name: 'Boss not known yet', kind: 'unplaced', items: epic(10) }, { name: 'Ravus', kind: 'boss', items: epic(11) }]);
    pages['/dungeons/dire-maul-east'] = page([{ name: 'Zevrim', kind: 'boss', items: epic(12) }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'bd', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Ravus', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    expect(await runLootWorker(now, deps())).toBe(2);
    expect((await entries('dme')).map((e) => e.itemId)).toEqual([1, 12]);
    expect((await entries('bd')).map((e) => e.itemId)).toEqual([1, 20]);
    expect(await find('bd', 11)).toBeNull();
  });

  it('adds the checked-in Hyjal additions whose details are cached without needing the page, each under the boss the file names', async () => {
    // The file lists 278206 and 278211 under Bandalar, 278413 under Old Gloomlurker (not a boss of this table) and 278520 under Trash.
    await cache(278202, 278206, 278211, 278413, 278520);
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Trash', trash: true, items: [] }]);
    expect(await runLootWorker(now, deps())).toBe(4);
    expect(await entries('hs')).toEqual([
      { itemId: 278202, position: 3, boss: { name: 'Bandalar' } },
      { itemId: 278206, position: 4, boss: { name: 'Bandalar' } },
      { itemId: 278211, position: 5, boss: { name: 'Bandalar' } },
      { itemId: 278413, position: 0, boss: { name: 'Trash' } },
      { itemId: 278520, position: 1, boss: { name: 'Trash' } },
    ]);
    expect(await db.lootBoss.count()).toBe(2);
    expect((await find('hs', 278217))?.status).toBe('waiting');
    expect((await db.lootTableLoad.findMany({ select: { sourceName: true } }))[0].sourceName).toBe('checked-in Wowhead list');
  });

  it('still adds cached checked-in additions on a day foreverchanges.pro blocked', async () => {
    await db.lootItem.createMany({ data: [278202, 278206].map((id) => ({ id, name: `Item ${id}`, quality: 4, icon: 'sample', tooltipHtml: '', source: 'FOREVER' as const, fetchedAt: now })) });
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Trash', trash: true, items: [] }]);
    await db.botRequest.create({ data: { key: 'tick:loot-block:2026-12-20', statusCode: 200, body: {} } });
    expect(await runLootWorker(now, deps())).toBe(1);
    expect(fetchPage).not.toHaveBeenCalled();
    expect((await entries('hs')).filter((e) => e.itemId === 278206)).toEqual([{ itemId: 278206, position: 4, boss: { name: 'Bandalar' } }]);
  });

  it('puts an item both sources name where the page puts it, as the Load table’s merge does', async () => {
    await cache(278202, 278206);
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Old Gloomlurker', items: [] }, { name: 'Trash', trash: true, items: [] }]);
    // The additions file has 278206 under Bandalar; the page says Old Gloomlurker.
    pages['/raids/hyjal-summit'] = page([{ name: 'Old Gloomlurker', kind: 'boss', items: epic(278206) }]);
    await runLootWorker(now, deps());
    expect((await entries('hs')).filter((e) => e.itemId === 278206).map((e) => e.boss.name)).toEqual(['Old Gloomlurker']);
  });

  it('does not place an award that was voided while it waited for a Trash row', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    const award = await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Elsewhere', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    await runLootWorker(now, deps());
    expect((await find('dme', 20))?.status).toBe('waiting');
    await db.lootAward.update({ where: { id: award.id }, data: { voidedAt: now } });
    await db.lootBoss.create({ data: { templateId: 'dme', name: 'Trash', isTrash: true, position: 9 } });
    expect(await runLootWorker(nextDay, deps())).toBe(0);
    expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
    expect(await find('dme', 20)).toBeNull();
  });

  it('records the removal of the last item on a table, and adds nothing to the emptied tier', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [] }, { name: 'Trash', trash: true, items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    expect(await runLootWorker(now, deps())).toBe(1);
    await db.lootTableEntry.deleteMany({});
    expect(await runLootWorker(nextDay, deps())).toBe(0);
    expect((await find('dme', 20))?.status).toBe('removed');
    expect(await entries('dme')).toEqual([]);
  });

  it('keeps a tier’s checked-in additions waiting while its page is deferred behind two other tiers, then lets the page place them', async () => {
    await cache(278202, 278206);
    await tier('x', 'Blackmaw Hold', [{ name: 'Boss', items: [1] }]);
    await tier('y', 'Dire Maul East', [{ name: 'Boss', items: [1] }]);
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Old Gloomlurker', items: [] }, { name: 'Trash', trash: true, items: [] }]);
    // The additions file has 278206 under Bandalar; the page, read on a later tick, says Old Gloomlurker.
    pages['/raids/hyjal-summit'] = page([{ name: 'Old Gloomlurker', kind: 'boss', items: epic(278206) }]);
    expect(await runLootWorker(now, deps())).toBe(0);
    expect(fetchPage.mock.calls.map(([path]) => path)).toEqual(['/dungeons/blackmaw-hold', '/dungeons/dire-maul-east']);
    expect(await entries('hs')).toEqual([{ itemId: 278202, position: 3, boss: { name: 'Bandalar' } }]);
    expect(await runLootWorker(now, deps())).toBe(1);
    expect((await entries('hs')).filter((e) => e.itemId === 278206).map((e) => e.boss.name)).toEqual(['Old Gloomlurker']);
  });

  it('starts no page read in a second tick while the first tick’s request is out, and none after it has come back blocked', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = vi.fn(async (): Promise<PageResult> => { await gate; return { ok: false, reason: 'blocked' }; });
    const second = vi.fn(async (): Promise<PageResult> => ({ ok: true, html: '' }));
    const a = runLootWorker(now, { fetchPage: first, deadline: Date.now() + 120_000 });
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    // The second tick starts while the first tick's request is still out; its admission finds the open one and sends nothing.
    const b = runLootWorker(now, { fetchPage: second });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(second).not.toHaveBeenCalled();
    release();
    await Promise.all([a, b]);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(await db.botRequest.findMany({ where: { key: { startsWith: 'tick:loot-' } }, select: { key: true }, orderBy: { key: 'asc' } })).toEqual([{ key: 'tick:loot-block:2026-12-20' }, { key: expect.stringMatching(/^tick:loot-read:2026-12-20:b$/) }]);
  });

  it('starts no read of a different tier in a second tick while the first tick’s request for another tier is out, and none after it has come back blocked', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = vi.fn(async (): Promise<PageResult> => { await gate; return { ok: false, reason: 'blocked' }; });
    const second = vi.fn(async (): Promise<PageResult> => ({ ok: true, html: '' }));
    const a = runLootWorker(now, { fetchPage: first, deadline: Date.now() + 120_000 });
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    // Scholomance only gains a table while Sunken Temple's request is out, so the second tick's first pick is a tier the first tick never claimed.
    await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
    const b = runLootWorker(now, { fetchPage: second });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(second).not.toHaveBeenCalled();
    release();
    await Promise.all([a, b]);
    expect(first.mock.calls).toHaveLength(1);
    expect(second).not.toHaveBeenCalled();
    expect(await db.botRequest.findMany({ where: { key: { startsWith: 'tick:loot-' } }, select: { key: true }, orderBy: { key: 'asc' } })).toEqual([{ key: 'tick:loot-block:2026-12-20' }, { key: 'tick:loot-read:2026-12-20:a' }]);
  });

  it('places a tier’s additions under the page’s boss when another tick’s read of that page is still out', async () => {
    await cache(278202, 278206);
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Old Gloomlurker', items: [] }, { name: 'Trash', trash: true, items: [] }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = vi.fn(async (): Promise<PageResult> => { await gate; return page([{ name: 'Old Gloomlurker', kind: 'boss', items: epic(278206) }]); });
    const a = runLootWorker(now, { fetchPage: slow });
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(1));
    const b = runLootWorker(now, deps());
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await entries('hs')).toEqual([{ itemId: 278202, position: 3, boss: { name: 'Bandalar' } }]);
    release();
    await Promise.all([a, b]);
    expect((await entries('hs')).filter((e) => e.itemId === 278206).map((e) => e.boss.name)).toEqual(['Old Gloomlurker']);
  });

  it('keeps a tier’s checked-in additions waiting when its page was read but not saved and a later tier in the same tick is blocked', async () => {
    await cache(278202, 278206);
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Old Gloomlurker', items: [] }, { name: 'Trash', trash: true, items: [] }]);
    await tier('sc', 'Scholomance', [{ name: 'Boss', items: [1] }]);
    pages['/raids/hyjal-summit'] = page([{ name: 'Old Gloomlurker', kind: 'boss', items: epic(278206) }]);
    pages['/dungeons/scholomance'] = { ok: false, reason: 'blocked' };
    await db.$executeRawUnsafe(`ALTER TABLE "LootTableFind" ADD CONSTRAINT "refuse_page_finds" CHECK ("source" <> 'foreverchanges') NOT VALID`);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runLootWorker(now, deps())).toBe(0);
      expect(fetchPage.mock.calls.map(([path]) => path)).toEqual(['/raids/hyjal-summit', '/dungeons/scholomance']);
      expect(await db.botRequest.findUnique({ where: { key: 'tick:loot-block:2026-12-20' } })).not.toBeNull();
      expect(await entries('hs')).toEqual([{ itemId: 278202, position: 3, boss: { name: 'Bandalar' } }]);
      expect((await find('hs', 278206))?.status).toBe('waiting');
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "LootTableFind" DROP CONSTRAINT "refuse_page_finds"'); error.mockRestore();
    }
  });

  it('keeps reads closed for the day, and the page’s tier waiting, when the answer to a request already sent cannot be saved before the deadline', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lock = await pool.connect();
    try {
      // The admission is committed before the request; the request's answer then cannot be saved because BotRequest is locked.
      const sent = vi.fn(async (): Promise<PageResult> => {
        await lock.query('BEGIN');
        await lock.query('LOCK TABLE "BotRequest" IN ACCESS EXCLUSIVE MODE');
        return { ok: false, reason: 'blocked' };
      });
      const started = Date.now();
      await runLootWorker(now, { fetchPage: sent, deadline: started + 2_000 }).catch(() => undefined);
      expect(Date.now() - started).toBeLessThan(3_500);
      await lock.query('COMMIT');
      expect(sent).toHaveBeenCalledTimes(1);
      // The block was never saved, but the open admission and the unsaved claim were committed before the request, so nothing else may be sent today.
      expect((await db.botRequest.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key)).toEqual(['tick:loot-open:2026-12-20', 'tick:loot-read:2026-12-20:a']);
      expect((await db.botRequest.findUnique({ where: { key: 'tick:loot-read:2026-12-20:a' } }))?.body).toMatchObject({ unsaved: true });
      await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
      await runLootWorker(now, deps());
      expect(fetchPage).not.toHaveBeenCalled();
    } finally {
      lock.release(); error.mockRestore();
    }
  });

  it('still adds awards when the page step fails with time left', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    // A tier the page list knows, so a page step starts, and a table that makes its claim insert fail.
    await tier('st', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    await db.$executeRawUnsafe(`ALTER TABLE "BotRequest" ADD CONSTRAINT "refuse_loot_reads" CHECK ("key" NOT LIKE 'tick:loot-read:%') NOT VALID`);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runLootWorker(now, deps())).toBe(1);
      expect((await entries('dme')).map((e) => e.itemId)).toEqual([1, 20]);
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "BotRequest" DROP CONSTRAINT "refuse_loot_reads"'); error.mockRestore();
    }
  });

  it('keeps a tier’s checked-in additions waiting when its page was read but its drops could not be saved', async () => {
    await cache(278202, 278206);
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Old Gloomlurker', items: [] }, { name: 'Trash', trash: true, items: [] }]);
    pages['/raids/hyjal-summit'] = page([{ name: 'Old Gloomlurker', kind: 'boss', items: epic(278206) }]);
    await db.$executeRawUnsafe(`ALTER TABLE "LootTableFind" ADD CONSTRAINT "refuse_page_finds" CHECK ("source" <> 'foreverchanges') NOT VALID`);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // The additions file says Bandalar for 278206; the page, which could not be saved, says Old Gloomlurker.
      expect(await runLootWorker(now, deps())).toBe(0);
      expect(await entries('hs')).toEqual([{ itemId: 278202, position: 3, boss: { name: 'Bandalar' } }]);
      expect((await find('hs', 278206))?.status).toBe('waiting');
      expect((await db.botRequest.findUnique({ where: { key: 'tick:loot-read:2026-12-20:hs' } }))?.body).toMatchObject({ unsaved: true });
    } finally {
      await db.$executeRawUnsafe('ALTER TABLE "LootTableFind" DROP CONSTRAINT "refuse_page_finds"'); error.mockRestore();
    }
  });

  it('spends a slow connection acquisition and a blocked query from one deadline', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Every pooled connection is taken: the first one holds the tier lock, the rest are freed after a delay.
    const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
    try {
      await held[0].query('BEGIN');
      // The worker's very first query waits on this, so the whole wait falls after the delayed connection.
      await held[0].query('LOCK TABLE "RaidTemplate" IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      const run = runLootWorker(now, deps({ deadline: started + 3_000 }));
      await new Promise((resolve) => setTimeout(resolve, 900));
      for (const client of held.slice(1)) client.release();
      await run.catch(() => undefined);
      expect(Date.now() - started).toBeLessThan(3_600);
      await held[0].query('COMMIT');
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
    } finally {
      held[0].release(); error.mockRestore();
    }
  });

  it('ends a step at the deadline when an early statement used most of the time and a later one blocks', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const early = await pool.connect();
    const late = await pool.connect();
    try {
      // The step that finds awards reads LootAward first and LootItem second: the first read waits 1.6 s of the 3 s, the second waits until the test ends it.
      await early.query('BEGIN');
      await early.query('LOCK TABLE "LootAward" IN ACCESS EXCLUSIVE MODE');
      await late.query('BEGIN');
      await late.query('LOCK TABLE "LootItem" IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      const run = runLootWorker(now, deps({ deadline: started + 3_000 }));
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      await early.query('COMMIT');
      await run.catch(() => undefined);
      expect(Date.now() - started).toBeLessThan(3_600);
      await late.query('COMMIT');
      expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
    } finally {
      for (const client of [early, late]) { await client.query('ROLLBACK').catch(() => undefined); client.release(); } error.mockRestore();
    }
  });

  it('sends no page request when the tick began on an earlier Pacific day, and starts none under the old day’s keys', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    // The tick began on 2026-12-20 (Pacific); the clock now reads 2026-12-21.
    vi.setSystemTime(new Date('2026-12-21T09:00:00Z'));
    await runLootWorker(now, deps({ deadline: Date.now() + 9_000 }));
    expect(fetchPage).not.toHaveBeenCalled();
    expect(await db.botRequest.count()).toBe(0);
    // The next tick, on the new day, reads the page once under the new day's key.
    await runLootWorker(new Date('2026-12-21T09:00:00Z'), deps({ deadline: Date.now() + 9_000 }));
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect((await db.botRequest.findMany({ select: { key: true } })).map((r) => r.key)).toEqual(['tick:loot-read:2026-12-21:a']);
  });

  /** Makes the admission's own insert of the open row take `seconds`, so time and the clock pass between its commit and the request. */
  const slowOpenRow = async (seconds: number) => {
    await db.$executeRawUnsafe(`CREATE FUNCTION slow_open() RETURNS trigger AS $$ BEGIN IF NEW."key" LIKE 'tick:loot-open:%' THEN PERFORM pg_sleep(${seconds}); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe('CREATE TRIGGER slow_open BEFORE INSERT ON "BotRequest" FOR EACH ROW EXECUTE FUNCTION slow_open()');
  };
  const normalOpenRow = async () => { await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS slow_open ON "BotRequest"'); await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS slow_open()'); };

  it('sends no page request when too little time is left after the admission committed, and keeps that day’s reads closed', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    await slowOpenRow(2.75);
    try {
      // Enough time at admission (4 s); the open-row insert then takes 2.75 s, leaving less than the page request and its saving need.
      await runLootWorker(now, deps({ deadline: Date.now() + 4_000 }));
      expect(fetchPage).not.toHaveBeenCalled();
      expect((await db.botRequest.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key)).toEqual(['tick:loot-open:2026-12-20', 'tick:loot-read:2026-12-20:a']);
    } finally { await normalOpenRow(); }
  });

  it('sends no page request when the Pacific day ends after the admission committed, and starts none under the old day’s keys', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    const lastSecond = new Date('2026-12-21T07:59:59.200Z');
    vi.setSystemTime(lastSecond);
    await slowOpenRow(1.5);
    try {
      // The tick began on 2026-12-20 (Pacific); the open-row insert carries the clock past midnight before the request would go out.
      await runLootWorker(new Date('2026-12-21T07:59:59Z'), deps({ deadline: Date.now() + 9_000 }));
      expect(fetchPage).not.toHaveBeenCalled();
      expect((await db.botRequest.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key)).toEqual(['tick:loot-open:2026-12-20', 'tick:loot-read:2026-12-20:a']);
    } finally { await normalOpenRow(); }
  });

  it('stops the new Pacific day too when a request sent before midnight comes back blocked after it, and sends nothing from a tick that starts meanwhile', async () => {
    await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
    vi.setSystemTime(new Date('2026-12-21T07:59:50Z'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = vi.fn(async (): Promise<PageResult> => { await gate; return { ok: false, reason: 'blocked' }; });
    const second = vi.fn(async (): Promise<PageResult> => ({ ok: true, html: '' }));
    const a = runLootWorker(new Date('2026-12-21T07:59:50Z'), { fetchPage: first, deadline: Date.now() + 120_000 });
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    vi.setSystemTime(new Date('2026-12-21T08:00:30Z'));
    await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
    await runLootWorker(new Date('2026-12-21T08:00:30Z'), { fetchPage: second });
    expect(second).not.toHaveBeenCalled();
    release();
    await a;
    await runLootWorker(new Date('2026-12-21T08:00:31Z'), { fetchPage: second });
    expect(second).not.toHaveBeenCalled();
    expect((await db.botRequest.findMany({ select: { key: true }, orderBy: { key: 'asc' } })).map((r) => r.key)).toEqual(['tick:loot-block:2026-12-20', 'tick:loot-block:2026-12-21', 'tick:loot-read:2026-12-20:a']);
  });

  it('ends a nested tier read at the deadline when its first statement used most of the time and a later one blocks', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const officer = await pool.connect();
    const early = await pool.connect();
    const late = await pool.connect();
    try {
      // Placement waits on the tier lock, then reads the tier's bosses (held until 2.6 s) and then its entries (held to the end), one statement each.
      await officer.query('BEGIN');
      await officer.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      const started = Date.now();
      const run = runLootWorker(now, deps({ deadline: started + 3_200 }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      await early.query('BEGIN');
      await early.query('LOCK TABLE "LootBoss" IN ACCESS EXCLUSIVE MODE');
      await late.query('BEGIN');
      await late.query('LOCK TABLE "LootTableEntry" IN ACCESS EXCLUSIVE MODE');
      await officer.query('COMMIT');
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      await early.query('COMMIT');
      await run.catch(() => undefined);
      expect(Date.now() - started).toBeLessThan(3_900);
      await late.query('COMMIT');
    } finally {
      for (const client of [officer, early, late]) { await client.query('ROLLBACK').catch(() => undefined); client.release(); } error.mockRestore();
    }
  });

  it('breaks a tie between awards recorded together by the game time, then by key', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }, { name: 'Mid', items: [] }, { name: 'Late', items: [] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    const award = (itemId: number, bossName: string, awardedAt: Date) => db.lootAward.create({ data: { raidId: 'r1', itemId, bossName, createdAt: now, awardedAt, characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    // One batch stored both awards with the same receipt time; the later game time names Late.
    await award(20, 'Late', new Date('2026-12-20T17:59:00Z')); await award(20, 'Mid', new Date('2026-12-20T17:58:00Z'));
    expect(await runLootWorker(now, deps())).toBe(1);
    expect(await entries('dme')).toEqual([{ itemId: 1, position: 3, boss: { name: 'Zevrim' } }, { itemId: 20, position: 3, boss: { name: 'Late' } }].map((e) => (e.itemId === 20 ? { ...e, position: 0 } : e)));
  });

  it('does not place an award the add-on’s batch writer voided while the update waited for the tier lock', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'lb_zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'u_ana', discordId: 'sample-ana', discordName: 'Ana', characters: { create: { id: 'ana', name: 'Ana Vale', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.user.create({ data: { id: 'u_rae', discordId: 'sample-rae', discordName: 'Rae', role: 'OFFICER', characters: { create: { id: 'rae', name: 'Rae Quill', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'cm9xr2k4a0001', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    const operation = (input: Record<string, unknown>) => { const parsed = parseOperation(input); if (!parsed.ok) throw new Error(parsed.error); return parsed.value; };
    const base = { formatVersion: 1, raid: 'cm9xr2k4a0001', env: 'staging' };
    const run = (inputs: Record<string, unknown>[]) => writeOperationBatch({ raidId: 'cm9xr2k4a0001', operations: inputs.map(operation), env: 'staging', officerId: 'u_rae', receivedAt: now, via: 'helper' });
    const award = { ...base, type: 'award', id: 'aw-7f3k2m9q', boss: 'dme-lb_zevrim', item: 20, char: 'Ana Vale', user: 'u_ana', method: 'MAIN_SPEC', roll: 91, sender: 'Rae Quill', at: 1792001200 };
    expect((await run([award]))[0].status).toBe('recorded');
    expect(await db.lootAward.count({ where: { voidedAt: null } })).toBe(1);
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      // The batch queues for the tier lock first, then the worker's run.
      const voided = run([{ ...base, type: 'void', id: 'vd-5b2n8c1w', key: award.id, reason: 'wrong winner', at: 1792001260 }]);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const worker = runLootWorker(now, deps());
      await new Promise((resolve) => setTimeout(resolve, 400));
      await lock.query('COMMIT');
      await voided;
      expect(await worker).toBe(0);
      expect(await db.lootAward.count({ where: { voidedAt: { not: null } } })).toBe(1);
    } finally {
      lock.release();
    }
    expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
  });

  it('gives up at its deadline while an officer holds the tier lock, and writes nothing afterwards', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      const started = Date.now();
      expect(await runLootWorker(now, deps({ deadline: started + 1_500 }))).toBe(0);
      expect(Date.now() - started).toBeLessThan(2_500);
      await lock.query('COMMIT');
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
      expect(await db.lootTableLoad.count()).toBe(0);
    } finally {
      lock.release(); error.mockRestore();
    }
  });

  it('does not place an award the site’s void route voided while the update waited for the tier lock, and takes the boss from the award still counting', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }, { name: 'Mid', items: [] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    const award = (itemId: number, bossName: string, createdAt: Date) => db.lootAward.create({ data: { raidId: 'r1', itemId, bossName, createdAt, characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const only = await award(20, 'Zevrim', new Date(now.getTime() - 3_000));
    // Item 21 was awarded twice; the newer award names Mid and is voided while the update waits, so the older award's boss must win.
    await award(21, 'Zevrim', new Date(now.getTime() - 2_000));
    const newer = await award(21, 'Mid', new Date(now.getTime() - 1_000));
    const voidIt = (awardId: string) => VOID_AWARD(new Request('http://localhost/', { method: 'PATCH', body: '{}' }), { params: Promise.resolve({ id: 'r1', awardId }) });
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      // The void requests queue for the tier lock first, then the worker's run.
      const voids = [voidIt(only.id), voidIt(newer.id)];
      await new Promise((resolve) => setTimeout(resolve, 400));
      const run = runLootWorker(now, deps());
      await new Promise((resolve) => setTimeout(resolve, 400));
      await lock.query('COMMIT');
      expect((await Promise.all(voids)).map((res) => res.status)).toEqual([200, 200]);
      expect(await run).toBe(1);
    } finally {
      lock.release();
    }
    expect(await entries('dme')).toEqual([{ itemId: 1, position: 3, boss: { name: 'Zevrim' } }, { itemId: 21, position: 4, boss: { name: 'Zevrim' } }]);
    expect(await find('dme', 20)).toBeNull();
  });

  it('does not place an award the add-on’s void path voided while the update waited for the tier lock', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    const award = await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const lock = await pool.connect();
    try {
      // The add-on's batch takes the tier lock and voids with `voidedAt: null` (lib/addon-batch.ts); this stands in for it with the same two statements.
      await lock.query('BEGIN');
      await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      const run = runLootWorker(now, deps());
      await new Promise((resolve) => setTimeout(resolve, 500));
      await lock.query('UPDATE "LootAward" SET "voidedAt" = now() WHERE "id" = $1 AND "voidedAt" IS NULL', [award.id]);
      await lock.query('COMMIT');
      expect(await run).toBe(0);
    } finally {
      lock.release();
    }
    expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
  });

  it('makes the site’s void of an award wait for the tier lock the automatic update takes', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    const award = await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      const voided = VOID_AWARD(new Request('http://localhost/', { method: 'PATCH', body: '{}' }), { params: Promise.resolve({ id: 'r1', awardId: award.id }) });
      const raced = await Promise.race([voided.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 600))]);
      expect(raced).toBe('waiting');
      expect((await db.lootAward.findUnique({ where: { id: award.id } }))?.voidedAt).toBeNull();
      await lock.query('COMMIT');
      expect((await voided).status).toBe(200);
      expect((await db.lootAward.findUnique({ where: { id: award.id } }))?.voidedAt).not.toBeNull();
    } finally {
      lock.release();
    }
  });

  it('leaves every existing reserve and reserve setting exactly as it was when it appends', async () => {
    await tier('dme', 'Dire Maul East', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.reserve.create({ data: { raidId: 'r1', userId: 'member', characterId: 'char', itemId: 1, kind: 'HR', setById: 'officer' } });
    await db.lootReserveSetting.create({ data: { templateId: 'dme', itemId: 1, blocked: true, winLimit: 2 } });
    const before = { reserves: await db.reserve.findMany(), settings: await db.lootReserveSetting.findMany() };
    pages['/dungeons/dire-maul-east'] = page([{ name: 'Zevrim', kind: 'boss', items: epic(10) }]);
    expect(await runLootWorker(now, deps())).toBe(1);
    expect({ reserves: await db.reserve.findMany(), settings: await db.lootReserveSetting.findMany() }).toEqual(before);
  });

  describe('through the bot’s tick route', () => {
    const tick = async () => TICK(new Request('http://localhost/api/bot/tick', { method: 'POST', headers: { authorization: 'Bearer test-secret-test-secret-test-secret' } }));
    beforeEach(() => vi.stubEnv('BOT_SHARED_SECRET', 'test-secret-test-secret-test-secret'));
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    it('replies with lootItemsAdded', async () => {
      await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
      await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
      await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
      await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
      const res = await tick();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ lootItemsAdded: 1 });
    });

    it('answers inside the bot’s 15 seconds when foreverchanges.pro never answers', async () => {
      await tier('a', 'Sunken Temple', [{ name: 'Boss', items: [1] }]);
      await tier('b', 'Scholomance', [{ name: 'Boss', items: [1] }]);
      const urls: string[] = [];
      vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => new Promise((_, reject) => {
        urls.push(String(url));
        init?.signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError')));
      }));
      const started = Date.now();
      const res = await tick();
      expect(Date.now() - started).toBeLessThan(9_500);
      expect(await res.json()).toMatchObject({ lootItemsAdded: 0 });
      expect(urls).toHaveLength(2);
      expect(urls.every((url) => url.startsWith('https://foreverchanges.pro/'))).toBe(true);
    }, 30_000);

    it('answers inside the bot’s 15 seconds while an officer holds a tier lock, and writes nothing after the reply', async () => {
      await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
      await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
      await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
      await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const lock = await pool.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
        const started = Date.now();
        const res = await tick();
        expect(Date.now() - started).toBeLessThan(10_500);
        expect(await res.json()).toMatchObject({ lootItemsAdded: 0 });
        await lock.query('COMMIT');
        await new Promise((resolve) => setTimeout(resolve, 800));
        expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
      } finally {
        lock.release(); error.mockRestore();
      }
    }, 30_000);

    it('answers inside the bot’s 15 seconds when a late statement of the update blocks after an early one used most of the time', async () => {
      await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
      await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
      await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
      await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const officer = await pool.connect();
      const early = await pool.connect();
      const late = await pool.connect();
      try {
        // Placement waits for the tier lock, then reads the tier's bosses (held until 2.6 s, near the 3 s a tier's placement may hold the lock) and then its entries (held to the end).
        await officer.query('BEGIN');
        await officer.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
        const started = Date.now();
        const reply = tick();
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await early.query('BEGIN');
        await early.query('LOCK TABLE "LootBoss" IN ACCESS EXCLUSIVE MODE');
        await late.query('BEGIN');
        await late.query('LOCK TABLE "LootTableEntry" IN ACCESS EXCLUSIVE MODE');
        await officer.query('COMMIT');
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        await early.query('COMMIT');
        const res = await reply;
        expect(Date.now() - started).toBeLessThan(4_500);
        expect(await res.json()).toMatchObject({ lootItemsAdded: 0 });
        await late.query('COMMIT');
        expect((await entries('dme')).map((e) => e.itemId)).toEqual([1]);
      } finally {
        for (const client of [officer, early, late]) { await client.query('ROLLBACK').catch(() => undefined); client.release(); } error.mockRestore();
      }
    }, 30_000);
  });

  it('two overlapping runs add each item once and write one history row', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }, { name: 'Trash', trash: true, items: [] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    for (const itemId of [20, 21]) await db.lootAward.create({ data: { raidId: 'r1', itemId, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const added = await Promise.all([runLootWorker(now, deps()), runLootWorker(now, deps()), runLootWorker(now, deps())]);
    expect(added.reduce((sum, n) => sum + n, 0)).toBe(2);
    expect((await entries('dme')).map((e) => e.itemId)).toEqual([1, 20, 21]);
    expect(await db.lootTableLoad.count()).toBe(1);
    expect(await db.lootTableFind.count()).toBe(2);
  });

  it('waits for the tier lock an officer’s save holds, then adds what is still missing', async () => {
    await tier('dme', 'Custom Tier', [{ name: 'Zevrim', items: [1] }]);
    await db.user.create({ data: { id: 'member', discordId: 'sample-member', discordName: 'Sample', characters: { create: { id: 'char', name: 'Sample', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await db.raid.create({ data: { id: 'r1', name: 'r1', templateId: 'dme', startsAt: now, locksAt: now, requirements: {} } });
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 20, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    // The officer's save adds item 21 meanwhile, so the worker must read the table again once it holds the lock.
    await db.lootAward.create({ data: { raidId: 'r1', itemId: 21, bossName: 'Zevrim', characterId: 'char', characterName: 'Sample', method: 'MAIN_SPEC', recordedById: 'officer' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT "id" FROM "RaidTemplate" WHERE "id" = $1 FOR NO KEY UPDATE', ['dme']);
      await lock.query('INSERT INTO "LootTableEntry" ("bossId", "itemId", "position") VALUES ($1, 21, 5)', ['dme-Zevrim']);
      const run = runLootWorker(now, deps());
      const raced = await Promise.race([run.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 700))]);
      expect(raced).toBe('waiting');
      await lock.query('COMMIT');
      expect(await run).toBe(1);
      expect(error).not.toHaveBeenCalled();
      expect((await entries('dme')).map((e) => e.itemId)).toEqual([1, 21, 20]);
      expect(await find('dme', 21)).toBeNull();
    } finally {
      lock.release();
    }
  });
});
