import 'server-only';

import { db } from '@/lib/db';
import bossMaps from '@/prisma/loot-data/wowhead-boss-map.json';
import { fetchForeverPage } from '@/lib/foreverchanges';
import { refreshItems } from '@/lib/loot-items';
import { LOAD_TABLE_SELECT, applyLootTableIn, tableStateToken } from '@/lib/loot-load';
import { parseForeverDungeon, type ParsedTable } from '@/lib/loot-import';
import { lockReserveTier } from '@/lib/loot-blocks';
import { lootSourceFor } from '@/lib/loot-sources';
import { additionsFor, readAdditions } from '@/lib/loot-wowhead-additions';
import { pacificDay } from '@/lib/tick-rules';

/** The Load history name every automatic run is recorded under. */
export const AUTOMATIC_UPDATE = 'Automatic update';
/** Outside requests in one tick: tier pages from foreverchanges.pro, then item details from Wowhead. */
export const PAGES_PER_TICK = 2;
export const ITEMS_PER_TICK = 3;
/** No item request starts after this long into the step, so a slow Wowhead cannot hold the tick. */
const ITEM_BUDGET_MS = 6_000;

type Source = 'foreverchanges' | 'additions' | 'award';
const SOURCE_NAMES: Record<Source, string> = { foreverchanges: 'foreverchanges.pro', additions: 'checked-in Wowhead list', award: 'loot log' };
/** A drop and the boss row it belongs on; a null boss is the Trash row. */
type Candidate = { itemId: number; boss: string | null; source: Source };

export type LootWorkerDeps = {
  fetchPage?: typeof fetchForeverPage;
  refresh?: typeof refreshItems;
  /** Checked-in additions files by slug; the real ones by default. */
  additions?: (slug: string) => unknown;
  gapMs?: number;
};

const isUniqueViolation = (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002';

/**
 * Takes a once-a-day claim. The key is the claim: a second overlapping tick's insert hits the
 * primary key and loses, so each page is read once a day however many ticks race for it.
 * BotRequest rows are trimmed by the hourly reconcile after 14 days.
 */
async function claim(key: string, now: Date): Promise<boolean> {
  try {
    await db.botRequest.create({ data: { key, statusCode: 200, body: { at: now.toISOString() } } });
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

const readKey = (day: string, templateId: string) => `tick:loot-read:${day}:${templateId}`;
const blockKey = (day: string) => `tick:loot-block:${day}`;

/** A page that is not foreverchanges.pro's own (no Next.js data at all) is a block or challenge page, not a layout change. */
const looksBlocked = (html: string) => !html.includes('self.__next_f.push');

/** Drops from the checked-in additions file of a slug; the Wowhead boss names go through the boss map. */
function additionCandidates(slug: string, additions: (slug: string) => unknown): Candidate[] {
  const file = additions(slug);
  if (file === undefined) return [];
  try {
    const { table, unplaced } = readAdditions(file);
    const mapped = (bossMaps as Record<string, { bosses: Record<string, string> }>)[slug]?.bosses ?? {};
    return [
      ...tableCandidates(table, 'additions'),
      ...unplaced.map((drop) => ({ itemId: drop.id, boss: mapped[drop.wowheadBoss] ?? null, source: 'additions' as const })),
    ];
  } catch {
    return [];
  }
}

function tableCandidates(table: ParsedTable, source: Source): Candidate[] {
  return table.bosses.flatMap((boss) => boss.itemIds.map((itemId) => ({ itemId, boss: boss.isTrash ? null : boss.name, source })));
}

/**
 * SYNC-SPEC §6 step 17, called from the tick. Keeps every live loot table current, adding only:
 * items on foreverchanges.pro's page for the tier (read once a day), items in the checked-in
 * Wowhead additions, and items awarded on the tier's raids that are on none of its bosses. An item goes
 * under the tier's boss of the same name, else on its Trash row. Never creates a boss, fills an empty tier, or
 * removes, moves or reorders an entry. Returns how many items it added.
 */
export async function runLootWorker(now: Date, deps: LootWorkerDeps = {}): Promise<number> {
  const day = pacificDay(now);
  const fetchPage = deps.fetchPage ?? fetchForeverPage;
  const additions = deps.additions ?? additionsFor;
  const tiers = await db.raidTemplate.findMany({ where: { lootBosses: { some: { entries: { some: {} } } } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  if (tiers.length === 0) return 0;

  let blocked = (await db.botRequest.findUnique({ where: { key: blockKey(day) }, select: { key: true } })) !== null;
  const stop = async () => {
    blocked = true;
    await claim(blockKey(day), now);
  };

  // 1. Pages: at most PAGES_PER_TICK tiers that have not been read today.
  if (!blocked) {
    const done = new Set((await db.botRequest.findMany({ where: { key: { startsWith: `tick:loot-read:${day}:` } }, select: { key: true } })).map((row) => row.key));
    const due = tiers.filter((tier) => lootSourceFor(tier.name) && !done.has(readKey(day, tier.id))).slice(0, PAGES_PER_TICK);
    for (const tier of due) {
      if (blocked) break;
      if (!(await claim(readKey(day, tier.id), now))) continue;
      const source = lootSourceFor(tier.name)!;
      const candidates = additionCandidates(source.slug, additions);
      const page = await fetchPage(`/${source.section}/${source.slug}`);
      if (!page.ok && page.reason === 'blocked') await stop();
      else if (page.ok && looksBlocked(page.html)) await stop();
      else if (page.ok) {
        try { candidates.push(...tableCandidates(parseForeverDungeon(page.html), 'foreverchanges')); }
        catch { /* A page this site cannot read (Barrow Deeps today) adds nothing; its other sources and other tiers go on. */ }
      }
      await recordCandidates(tier.id, candidates, now);
    }
  }

  // 2. Item details for waiting finds, a few a tick; Wowhead is asked about no other item.
  if (!blocked) await fetchWaitingItems(now, day, deps, stop);

  // 3. Awards, then placing: no outside request.
  return placeAll(now, day);
}

/** Notes drops not on the tier's table and not found before as waiting finds. */
async function recordCandidates(templateId: string, candidates: Candidate[], now: Date): Promise<void> {
  if (candidates.length === 0) return;
  const ids = [...new Set(candidates.map((c) => c.itemId))];
  const onTable = new Set((await db.lootTableEntry.findMany({ where: { boss: { templateId }, itemId: { in: ids } }, select: { itemId: true } })).map((e) => e.itemId));
  const seen = new Set<number>();
  const data = candidates.filter((c) => !onTable.has(c.itemId) && !seen.has(c.itemId) && seen.add(c.itemId)).map((c) => ({ templateId, itemId: c.itemId, bossName: c.boss, source: c.source, firstSeenAt: now, statusAt: now }));
  if (data.length) await db.lootTableFind.createMany({ data, skipDuplicates: true });
}

/** The same Wowhead block signs the item refresh reports as an error string. */
const isBlockedError = (error: string) => /answered (403|429)\./.test(error);

async function fetchWaitingItems(now: Date, day: string, deps: LootWorkerDeps, stop: () => Promise<void>): Promise<void> {
  const waiting = await db.lootTableFind.findMany({ where: { status: 'waiting', source: { not: 'award' } }, select: { itemId: true, lastTriedAt: true }, orderBy: [{ firstSeenAt: 'asc' }, { itemId: 'asc' }] });
  const eligible = [...new Set(waiting.filter((f) => !f.lastTriedAt || pacificDay(f.lastTriedAt) !== day).map((f) => f.itemId))];
  if (eligible.length === 0) return;
  const cached = new Set((await db.lootItem.findMany({ where: { id: { in: eligible } }, select: { id: true } })).map((i) => i.id));
  const targets = eligible.filter((id) => !cached.has(id)).slice(0, ITEMS_PER_TICK).map((id) => ({ id, source: 'FOREVER' as const }));
  if (targets.length === 0) return;
  const result = await (deps.refresh ?? refreshItems)(db, targets, { gapMs: deps.gapMs, deadline: Date.now() + ITEM_BUDGET_MS });
  if (result.failed.length) await db.lootTableFind.updateMany({ where: { status: 'waiting', itemId: { in: result.failed.map((f) => f.id) } }, data: { lastTriedAt: now } });
  if (result.failed.some((f) => isBlockedError(f.error))) await stop();
}

/** Awards whose item is on none of the tier's bosses, one per tier and item, the newest award's boss name winning. */
async function awardCandidates(): Promise<{ templateId: string; itemId: number; boss: string | null }[]> {
  return db.$queryRaw`
    SELECT DISTINCT ON (r."templateId", a."itemId") r."templateId" AS "templateId", a."itemId" AS "itemId", COALESCE(b."name", a."bossName") AS "boss"
    FROM "LootAward" a
    JOIN "Raid" r ON r."id" = a."raidId"
    LEFT JOIN "LootBoss" b ON b."id" = a."bossId"
    WHERE a."voidedAt" IS NULL AND a."practice" = false AND r."templateId" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "LootBoss" lb JOIN "LootTableEntry" le ON le."bossId" = lb."id" WHERE lb."templateId" = r."templateId")
      AND NOT EXISTS (SELECT 1 FROM "LootTableEntry" e JOIN "LootBoss" lb ON lb."id" = e."bossId" WHERE lb."templateId" = r."templateId" AND e."itemId" = a."itemId")
      AND NOT EXISTS (SELECT 1 FROM "LootTableFind" f WHERE f."templateId" = r."templateId" AND f."itemId" = a."itemId")
    ORDER BY r."templateId", a."itemId", a."createdAt" DESC`;
}

/** Tiers with something to place or to notice: new award drops, finds whose details are saved, or an added item gone from its table. */
async function tiersToPlace(day: string): Promise<{ awards: Map<string, { itemId: number; boss: string | null }[]>; tiers: Set<string> }> {
  const awards = new Map<string, { itemId: number; boss: string | null }[]>();
  for (const row of await awardCandidates()) awards.set(row.templateId, [...(awards.get(row.templateId) ?? []), { itemId: row.itemId, boss: row.boss }]);
  const tiers = new Set(awards.keys());
  const waiting = await db.lootTableFind.findMany({ where: { status: 'waiting' }, select: { templateId: true, itemId: true, lastTriedAt: true } });
  const eligible = waiting.filter((f) => !f.lastTriedAt || pacificDay(f.lastTriedAt) !== day);
  const cached = new Set((await db.lootItem.findMany({ where: { id: { in: [...new Set(eligible.map((f) => f.itemId))] }, source: 'FOREVER' }, select: { id: true } })).map((i) => i.id));
  for (const f of eligible) if (cached.has(f.itemId)) tiers.add(f.templateId);
  const placed = await db.lootTableFind.findMany({ where: { status: { in: ['added', 'on_trash'] } }, select: { templateId: true, itemId: true } });
  if (placed.length) {
    const present = await db.lootTableEntry.findMany({ where: { OR: [...new Set(placed.map((f) => f.templateId))].map((templateId) => ({ boss: { templateId }, itemId: { in: placed.filter((f) => f.templateId === templateId).map((f) => f.itemId) } })) }, select: { itemId: true, boss: { select: { templateId: true } } } });
    const have = new Set(present.map((e) => `${e.boss.templateId}:${e.itemId}`));
    for (const f of placed) if (!have.has(`${f.templateId}:${f.itemId}`)) tiers.add(f.templateId);
  }
  return { awards, tiers };
}

async function placeAll(now: Date, day: string): Promise<number> {
  const { awards, tiers } = await tiersToPlace(day);
  let added = 0;
  for (const templateId of tiers) {
    try { added += await placeTier(templateId, awards.get(templateId) ?? [], now, day); }
    catch (error) { console.error(`loot update: tier ${templateId} failed`, error); }
  }
  return added;
}

/**
 * One tier under the tier lock apply and reserve saves take, so an overlapping tick or an officer's
 * edit waits instead of racing. Everything is read again inside the lock, and the finds are
 * written in the same transaction as the table, so a crash leaves neither half.
 */
async function placeTier(templateId: string, awards: { itemId: number; boss: string | null }[], now: Date, day: string): Promise<number> {
  return db.$transaction(async (tx) => {
    await lockReserveTier(tx, templateId);
    const state = await tx.raidTemplate.findUnique({ where: { id: templateId }, select: LOAD_TABLE_SELECT });
    if (!state || !state.lootBosses.some((boss) => boss.entries.length > 0)) return 0;
    const onTable = new Set(state.lootBosses.flatMap((boss) => boss.entries.map((entry) => entry.itemId)));

    // An item the worker added that an officer has since taken off stays off.
    const gone = await tx.lootTableFind.findMany({ where: { templateId, status: { in: ['added', 'on_trash'] } }, select: { id: true, itemId: true } });
    const removed = gone.filter((find) => !onTable.has(find.itemId)).map((find) => find.id);
    if (removed.length) await tx.lootTableFind.updateMany({ where: { id: { in: removed } }, data: { status: 'removed', statusAt: now } });

    // Awards were found by a read outside the lock; keep only what is still on none of the tier's bosses.
    const known = new Set((await tx.lootTableFind.findMany({ where: { templateId, itemId: { in: awards.map((a) => a.itemId) } }, select: { itemId: true } })).map((f) => f.itemId));
    const fresh = awards.filter((a) => !onTable.has(a.itemId) && !known.has(a.itemId));
    if (fresh.length) await tx.lootTableFind.createMany({ data: fresh.map((a) => ({ templateId, itemId: a.itemId, bossName: a.boss, source: 'award', firstSeenAt: now, statusAt: now })), skipDuplicates: true });

    const waiting = await tx.lootTableFind.findMany({ where: { templateId, status: 'waiting' }, select: { id: true, itemId: true, bossName: true, source: true, lastTriedAt: true }, orderBy: [{ firstSeenAt: 'asc' }, { itemId: 'asc' }] });
    const eligible = waiting.filter((f) => !f.lastTriedAt || pacificDay(f.lastTriedAt) !== day);
    const ready = new Set((await tx.lootItem.findMany({ where: { id: { in: eligible.map((f) => f.itemId) }, source: 'FOREVER' }, select: { id: true } })).map((i) => i.id));
    // Put on the table meanwhile by an officer: nothing to find.
    const already = eligible.filter((f) => onTable.has(f.itemId)).map((f) => f.id);
    if (already.length) await tx.lootTableFind.deleteMany({ where: { id: { in: already } } });

    const trash = state.lootBosses.find((boss) => boss.isTrash);
    const placements = new Map<string, { isTrash: boolean; ids: number[] }>();
    const placedFinds: { id: string; trash: boolean; boss: string; source: Source }[] = [];
    const stuck: string[] = [];
    for (const find of eligible.filter((f) => ready.has(f.itemId) && !onTable.has(f.itemId))) {
      const boss = find.bossName === null ? undefined : state.lootBosses.find((b) => !b.isTrash && b.name === find.bossName);
      const target = boss ?? trash;
      if (!target) { stuck.push(find.id); continue; }
      const entry = placements.get(target.name) ?? { isTrash: target.isTrash, ids: [] };
      entry.ids.push(find.itemId);
      placements.set(target.name, entry);
      placedFinds.push({ id: find.id, trash: target.isTrash, boss: target.name, source: find.source as Source });
    }
    // No boss and no Trash row to put it on: wait for a later day; never create a boss.
    if (stuck.length) await tx.lootTableFind.updateMany({ where: { id: { in: stuck } }, data: { lastTriedAt: now } });
    if (placedFinds.length === 0) return 0;

    const file: ParsedTable = { skipped: [], bosses: [...placements].map(([name, { isTrash, ids }]) => ({ name, isTrash, itemIds: ids })) };
    const sources = [...new Set(placedFinds.map((f) => SOURCE_NAMES[f.source]))].join(', ');
    const result = await applyLootTableIn(tx, { templateId, file, source: 'FOREVER', token: tableStateToken(state), sourceName: sources, officerId: 'automatic', officerName: AUTOMATIC_UPDATE });
    if (!result.ok) throw new Error(result.error);
    for (const find of placedFinds) {
      await tx.lootTableFind.update({ where: { id: find.id }, data: { status: find.trash ? 'on_trash' : 'added', bossName: find.boss, addedAt: now, statusAt: now } });
    }
    return result.added;
  }, { isolationLevel: 'ReadCommitted' });
}
