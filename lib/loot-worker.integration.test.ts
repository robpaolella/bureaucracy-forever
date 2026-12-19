import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import type { PageResult } from '@/lib/foreverchanges';
import hyjal from '@/prisma/loot-data/hyjal-summit-wowhead-additions.json';

const holder = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ get db() { return holder.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => true, openUntilStart: () => false }));
import { POST as TICK } from '@/app/api/bot/tick/route';
import { PAGES_PER_TICK, runLootWorker, type LootWorkerDeps } from './loot-worker';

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
    await db.lootAward.deleteMany(); await db.raid.deleteMany(); await db.user.deleteMany();
    await db.lootTableFind.deleteMany(); await db.lootTableLoad.deleteMany(); await db.botRequest.deleteMany();
    await db.raidTemplate.deleteMany(); await db.lootItem.deleteMany();
    pages = {};
    fetchPage = vi.fn(async (path: string) => pages[path] ?? { ok: false as const, reason: 'unreachable' as const });
    // Wowhead is never asked: any request but foreverchanges.pro's (which the tests stub through fetchPage) fails the test.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('the loot update made an outside request'); }));
    await cache(1, 2, 3, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24);
  });
  afterEach(() => vi.unstubAllGlobals());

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
    expect(fetchPage).toHaveBeenCalledTimes(PAGES_PER_TICK);
    await runLootWorker(now, deps());
    expect(fetchPage).toHaveBeenCalledTimes(3);
    await runLootWorker(now, deps());
    expect(fetchPage).toHaveBeenCalledTimes(3);
    await runLootWorker(nextDay, deps());
    expect(fetchPage).toHaveBeenCalledTimes(3 + PAGES_PER_TICK);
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
    const candidates = hyjal.bosses.flatMap((boss) => boss.items.map((id) => ({ id, boss: boss.name === 'Bandalar' ? 'Bandalar' : 'Trash' }))).filter(({ id }) => id !== 278202).sort((x, y) => x.id - y.id);
    const cached = candidates.slice(0, 3);
    await cache(278202, ...cached.map((c) => c.id));
    await tier('hs', 'Hyjal Summit', [{ name: 'Bandalar', items: [278202] }, { name: 'Trash', trash: true, items: [] }]);
    expect(await runLootWorker(now, deps())).toBe(3);
    expect((await entries('hs')).filter((e) => e.itemId !== 278202).map((e) => ({ id: e.itemId, boss: e.boss.name })).sort((x, y) => x.id - y.id)).toEqual(cached);
    expect(await db.lootBoss.count()).toBe(2);
    expect(await db.lootTableFind.count({ where: { status: 'waiting' } })).toBe(candidates.length - 3);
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
      expect(urls).toHaveLength(PAGES_PER_TICK);
      expect(urls.every((url) => url.startsWith('https://foreverchanges.pro/'))).toBe(true);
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
