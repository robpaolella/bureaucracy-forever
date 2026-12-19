import 'server-only';

import type { Prisma } from '@/lib/generated/prisma/client';
import { db } from '@/lib/db';
import bossMaps from '@/prisma/loot-data/wowhead-boss-map.json';
import { GUILD_TIMEZONE } from '@/lib/config';
import { fetchForeverPage } from '@/lib/foreverchanges';
import { LOAD_TABLE_SELECT, mergePreview, writeMergePreview } from '@/lib/loot-load';
import { parseForeverDungeon, type ParsedTable } from '@/lib/loot-import';
import { lockReserveTier } from '@/lib/loot-blocks';
import { lootSourceFor } from '@/lib/loot-sources';
import { additionsFor, readAdditions } from '@/lib/loot-wowhead-additions';
import { pacificDay } from '@/lib/tick-rules';
import { zonedTimeToUtc } from '@/lib/time';

/** The Load history name every automatic run is recorded under. */
export const AUTOMATIC_UPDATE = 'Automatic update';
/** Outside requests in one tick: tier pages from foreverchanges.pro. Nothing is ever asked of Wowhead. */
export const PAGES_PER_TICK = 2;
/**
 * The bot waits 15 s for the whole tick (sync/api.py), so the step gets until 9 s after the tick began
 * and leaves the rest for the reply. A page read is cut off at PAGE_TIMEOUT_MS or what is left of that.
 */
export const WORKER_BUDGET_MS = 9_000;
const PAGE_TIMEOUT_MS = 3_000;

type Source = 'foreverchanges' | 'additions' | 'award';
const SOURCE_NAMES: Record<Source, string> = { foreverchanges: 'foreverchanges.pro', additions: 'checked-in Wowhead list', award: 'loot log' };
/** A drop and the boss row it belongs on; a null boss is the Trash row. */
type Candidate = { itemId: number; boss: string | null; source: Source };

export type LootWorkerDeps = {
  fetchPage?: typeof fetchForeverPage;
  /** Checked-in additions files by slug; the real ones by default. */
  additions?: (slug: string) => unknown;
  /** Epoch ms after which no outside request starts; the tick passes its own start plus WORKER_BUDGET_MS. */
  deadline?: number;
};

/** Below this much time left no step starts; unstarted work waits for a later tick. */
const MIN_STEP_MS = 500;
/** Publishing the first block must not be cut short by the deadline: it is what stops every other tick. */
const BLOCK_PUBLISH_MS = 1_500;
/** A read that never finished (a tick that died mid-request) stops holding the additions after this long. */
const STALE_READ_MS = 60_000;

/**
 * A transaction that cannot outlive `ms`: the statement timeout bounds a wait on the tier lock or any
 * query, and the transaction timeout rolls back everything, so no write lands after the tick has replied.
 */
function boundedTx<T>(ms: number, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const limit = Math.max(1, Math.floor(ms));
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${limit}`);
    return fn(tx);
  }, { isolationLevel: 'ReadCommitted', timeout: limit, maxWait: Math.min(limit, 2_000) });
}

const readKey = (day: string, templateId: string) => `tick:loot-read:${day}:${templateId}`;
const blockKey = (day: string) => `tick:loot-block:${day}`;
/** Serialises deciding to read a page with publishing the first block, across every tick. */
const takeAdmissionLock = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('loot-worker-read-admission'))::text`;
/** The key is the claim: an insert that finds the key already there adds nothing and returns false. */
const claimIn = async (tx: Prisma.TransactionClient, key: string, now: Date) =>
  (await tx.botRequest.createMany({ data: [{ key, statusCode: 200, body: { at: now.toISOString() } }], skipDuplicates: true })).count === 1;
const isBlocked = async (day: string) => (await db.botRequest.findUnique({ where: { key: blockKey(day) }, select: { key: true } })) !== null;

/**
 * Decides whether this tick may start a page read for the tier, and claims it, in one step under the
 * admission lock: a read is admitted only while no block is recorded, and a block published after it
 * cannot be followed by another start. BotRequest rows are trimmed by the hourly reconcile after 14 days.
 */
async function admit(day: string, templateId: string, now: Date, ms: number): Promise<'go' | 'blocked' | 'taken'> {
  return boundedTx(ms, async (tx) => {
    await takeAdmissionLock(tx);
    if (await tx.botRequest.findUnique({ where: { key: blockKey(day) }, select: { key: true } })) return 'blocked';
    return (await claimIn(tx, readKey(day, templateId), now)) ? 'go' : 'taken';
  });
}

const publishBlock = (day: string, now: Date) => boundedTx(BLOCK_PUBLISH_MS, async (tx) => { await takeAdmissionLock(tx); await claimIn(tx, blockKey(day), now); });

/** Marks a read finished, whatever its outcome, so the tier's checked-in additions stop waiting for its page. */
const finishRead = (key: string, now: Date) => db.botRequest.updateMany({ where: { key }, data: { body: { at: now.toISOString(), done: true } } }).catch(() => undefined);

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
 * Wowhead additions, and items awarded on the tier's raids that are on none of its bosses, and only
 * ones whose details (the LootItem cache) the site already has; Wowhead is never asked. An item goes
 * under the tier's boss of the same name, else on its Trash row. Never creates a boss, fills an empty tier, or
 * removes, moves or reorders an entry. Returns how many items it added.
 */
export async function runLootWorker(now: Date, deps: LootWorkerDeps = {}): Promise<number> {
  const day = pacificDay(now);
  const [year, month, dayOfMonth] = day.split('-').map(Number);
  const dayStart = zonedTimeToUtc(year, month, dayOfMonth, 0, 0, GUILD_TIMEZONE);
  const deadline = deps.deadline ?? Date.now() + WORKER_BUDGET_MS;
  const left = () => deadline - Date.now();
  const additions = deps.additions ?? additionsFor;
  const tiers = await db.raidTemplate.findMany({ where: { lootBosses: { some: { entries: { some: {} } } } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
  const mapped = tiers.flatMap((tier) => { const source = lootSourceFor(tier.name); return source ? [{ ...tier, source }] : []; });

  // 1. The checked-in additions need no request, so a web failure or block never holds them back.
  for (const tier of mapped) {
    if (left() < MIN_STEP_MS) return 0;
    await recordCandidates(tier.id, additionCandidates(tier.source.slug, additions), now, false);
  }

  // 2. Pages: at most PAGES_PER_TICK tiers that have not been read today.
  const fetchPage = deps.fetchPage ?? fetchForeverPage;
  const readRows = () => db.botRequest.findMany({ where: { key: { startsWith: `tick:loot-read:${day}:` } }, select: { key: true, body: true, createdAt: true } });
  const claimed = new Set((await readRows()).map((row) => row.key));
  for (const tier of mapped.filter((t) => !claimed.has(readKey(day, t.id))).slice(0, PAGES_PER_TICK)) {
    if (left() < MIN_STEP_MS) return 0;
    const key = readKey(day, tier.id);
    const admitted = await admit(day, tier.id, now, left());
    if (admitted === 'blocked') break;
    if (admitted === 'taken') continue;
    // Time is read again here, at dispatch: the lookups above may have used some of it. A tier that cannot be read gives its claim back.
    const room = left();
    if (room < MIN_STEP_MS) { await db.botRequest.deleteMany({ where: { key } }); break; }
    try {
      const page = await fetchPage(`/${tier.source.section}/${tier.source.slug}`, Math.min(PAGE_TIMEOUT_MS, room));
      if ((!page.ok && page.reason === 'blocked') || (page.ok && looksBlocked(page.html))) { await publishBlock(day, now); break; }
      if (!page.ok) continue;
      try { await recordCandidates(tier.id, tableCandidates(parseForeverDungeon(page.html), 'foreverchanges'), now, true); }
      catch { /* A page this site cannot read (Barrow Deeps today) adds nothing; its other sources and other tiers go on. */ }
    } finally { await finishRead(key, now); }
  }

  // 3. Awards, then placing. Only items whose details the site already holds are added; the rest wait
  // until something else (an officer's load, an award) saves them. No outside request.
  // A tier whose page is still to come keeps its checked-in additions waiting, so the page's boss wins as in the Load table's merge.
  const finished = new Set((await readRows()).filter((row) => (row.body as { done?: boolean }).done === true || Date.now() - row.createdAt.getTime() > STALE_READ_MS).map((row) => row.key));
  const pending = (await isBlocked(day)) ? [] : mapped.filter((t) => !finished.has(readKey(day, t.id))).map((t) => t.id);
  return placeAll(now, dayStart, pending, deadline);
}

/**
 * Notes drops not on the tier's table and not found before as waiting finds. `pageFirst`: a page's
 * placement replaces an additions placement still waiting, as in the Load table's merge.
 */
async function recordCandidates(templateId: string, candidates: Candidate[], now: Date, pageFirst: boolean): Promise<void> {
  if (candidates.length === 0) return;
  const ids = [...new Set(candidates.map((c) => c.itemId))];
  const onTable = new Set((await db.lootTableEntry.findMany({ where: { boss: { templateId }, itemId: { in: ids } }, select: { itemId: true } })).map((e) => e.itemId));
  const seen = new Set<number>();
  const fresh = candidates.filter((c) => !onTable.has(c.itemId) && !seen.has(c.itemId) && seen.add(c.itemId));
  if (fresh.length === 0) return;
  await db.lootTableFind.createMany({ data: fresh.map((c) => ({ templateId, itemId: c.itemId, bossName: c.boss, source: c.source, firstSeenAt: now, statusAt: now })), skipDuplicates: true });
  if (!pageFirst) return;
  const replaced = new Map<string | null, number[]>();
  for (const c of fresh) replaced.set(c.boss, [...(replaced.get(c.boss) ?? []), c.itemId]);
  for (const [bossName, itemIds] of replaced) await db.lootTableFind.updateMany({ where: { templateId, status: 'waiting', source: 'additions', itemId: { in: itemIds } }, data: { bossName, source: 'foreverchanges' } });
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

/**
 * Tiers with something to place or to notice: new award drops, due finds whose details are saved,
 * or an added item gone from its table (even an emptied one). Chosen in the database, so a long
 * history of added finds is never read into the tick. `pending` lists tiers whose page is still to
 * be read: their checked-in additions wait. Each tier is its own bounded transaction; tiers not
 * reached by the deadline wait for a later tick.
 */
async function placeAll(now: Date, dayStart: Date, pending: string[], deadline: number): Promise<number> {
  const awards = new Map<string, { itemId: number; boss: string | null }[]>();
  for (const row of await awardCandidates()) awards.set(row.templateId, [...(awards.get(row.templateId) ?? []), { itemId: row.itemId, boss: row.boss }]);
  const due = await db.$queryRaw<{ templateId: string }[]>`
    SELECT "templateId" FROM "LootTableFind" f
    WHERE (f."status" = 'waiting' AND (f."lastTriedAt" IS NULL OR f."lastTriedAt" < ${dayStart})
        AND NOT (f."source" = 'additions' AND f."templateId" = ANY(${pending}::text[]))
        AND EXISTS (SELECT 1 FROM "LootItem" i WHERE i."id" = f."itemId" AND i."source" = 'FOREVER'))
      OR (f."status" IN ('added', 'on_trash')
        AND NOT EXISTS (SELECT 1 FROM "LootTableEntry" e JOIN "LootBoss" b ON b."id" = e."bossId" WHERE b."templateId" = f."templateId" AND e."itemId" = f."itemId"))
    GROUP BY "templateId"`;
  let added = 0;
  for (const templateId of new Set([...awards.keys(), ...due.map((row) => row.templateId)])) {
    const room = deadline - Date.now();
    if (room < MIN_STEP_MS) break;
    try { added += await boundedTx(room, (tx) => placeTier(tx, templateId, awards.get(templateId) ?? [], now, dayStart, pending.includes(templateId))); }
    catch (error) { console.error(`loot update: tier ${templateId} failed`, error); }
  }
  return added;
}

/**
 * One tier under the tier lock apply, reserve saves and award voids take, so an overlapping tick or an
 * officer's edit waits instead of racing. Everything is read again inside the lock, and the finds are
 * written in the same transaction as the table, so a crash leaves neither half.
 */
async function placeTier(tx: Prisma.TransactionClient, templateId: string, awards: { itemId: number; boss: string | null }[], now: Date, dayStart: Date, holdAdditions: boolean): Promise<number> {
  await lockReserveTier(tx, templateId);
  const state = await tx.raidTemplate.findUnique({ where: { id: templateId }, select: LOAD_TABLE_SELECT });
  if (!state) return 0;
  const onTable = new Set(state.lootBosses.flatMap((boss) => boss.entries.map((entry) => entry.itemId)));

  // An item the worker added that an officer has since taken off stays off, even when it was the table's last item.
  const gone = await tx.lootTableFind.findMany({ where: { templateId, status: { in: ['added', 'on_trash'] }, itemId: { notIn: [...onTable] } }, select: { id: true } });
  if (gone.length) await tx.lootTableFind.updateMany({ where: { id: { in: gone.map((find) => find.id) } }, data: { status: 'removed', statusAt: now } });
  // An emptied tier gets nothing added.
  if (onTable.size === 0) return 0;

  // Awards were found by a read outside the lock; keep only what is still on none of the tier's bosses.
  const known = new Set((await tx.lootTableFind.findMany({ where: { templateId, itemId: { in: awards.map((a) => a.itemId) } }, select: { itemId: true } })).map((f) => f.itemId));
  const fresh = awards.filter((a) => !onTable.has(a.itemId) && !known.has(a.itemId));
  if (fresh.length) await tx.lootTableFind.createMany({ data: fresh.map((a) => ({ templateId, itemId: a.itemId, bossName: a.boss, source: 'award', firstSeenAt: now, statusAt: now })), skipDuplicates: true });

  const waiting = await tx.lootTableFind.findMany({ where: { templateId, status: 'waiting', OR: [{ lastTriedAt: null }, { lastTriedAt: { lt: dayStart } }] }, select: { id: true, itemId: true, bossName: true, source: true }, orderBy: [{ firstSeenAt: 'asc' }, { itemId: 'asc' }] });
  // Put on the table meanwhile by an officer: nothing to find.
  const already = waiting.filter((f) => onTable.has(f.itemId)).map((f) => f.id);
  // An award find stands on the newest award still counting (not voided on the site or by the add-on, not practice): its boss is that award's.
  const counting = await tx.lootAward.findMany({
    where: { raid: { templateId }, itemId: { in: waiting.filter((f) => f.source === 'award').map((f) => f.itemId) }, voidedAt: null, practice: false },
    select: { itemId: true, bossName: true, boss: { select: { name: true } } }, orderBy: { createdAt: 'desc' },
  });
  const awardBoss = new Map<number, string | null>();
  for (const award of counting) if (!awardBoss.has(award.itemId)) awardBoss.set(award.itemId, award.boss?.name ?? award.bossName);
  const voided = waiting.filter((f) => f.source === 'award' && !awardBoss.has(f.itemId)).map((f) => f.id);
  if (already.length || voided.length) await tx.lootTableFind.deleteMany({ where: { id: { in: [...already, ...voided] } } });
  const open = waiting
    .filter((f) => !already.includes(f.id) && !voided.includes(f.id) && !(holdAdditions && f.source === 'additions'))
    .map((f) => ({ ...f, bossName: f.source === 'award' ? awardBoss.get(f.itemId) ?? null : f.bossName }));
  const ready = new Set((await tx.lootItem.findMany({ where: { id: { in: open.map((f) => f.itemId) }, source: 'FOREVER' }, select: { id: true } })).map((i) => i.id));

  const trash = state.lootBosses.find((boss) => boss.isTrash);
  const placements = new Map<string, { isTrash: boolean; ids: number[]; finds: string[]; sources: Source[] }>();
  const stuck: string[] = [];
  for (const find of open.filter((f) => ready.has(f.itemId))) {
    const boss = find.bossName === null ? undefined : state.lootBosses.find((b) => !b.isTrash && b.name === find.bossName);
    const target = boss ?? trash;
    if (!target) { stuck.push(find.id); continue; }
    const entry = placements.get(target.name) ?? { isTrash: target.isTrash, ids: [], finds: [], sources: [] };
    entry.ids.push(find.itemId); entry.finds.push(find.id); entry.sources.push(find.source as Source);
    placements.set(target.name, entry);
  }
  // No boss and no Trash row to put it on: wait for a later day; never create a boss.
  if (stuck.length) await tx.lootTableFind.updateMany({ where: { id: { in: stuck } }, data: { lastTriedAt: now } });
  if (placements.size === 0) return 0;

  const file: ParsedTable = { skipped: [], bosses: [...placements].map(([name, { isTrash, ids }]) => ({ name, isTrash, itemIds: ids })) };
  const sources = [...new Set([...placements.values()].flatMap((p) => p.sources.map((s) => SOURCE_NAMES[s])))].join(', ');
  // The state is locked and read just above and every id is a cached Forever item, so the append writes the preview directly.
  const result = await writeMergePreview(tx, state, mergePreview(state, file, ready), { templateId, sourceName: sources, officerId: 'automatic', officerName: AUTOMATIC_UPDATE });
  for (const [name, placed] of placements) {
    await tx.lootTableFind.updateMany({ where: { id: { in: placed.finds } }, data: { status: placed.isTrash ? 'on_trash' : 'added', bossName: name, addedAt: now, statusAt: now } });
  }
  return result.added;
}
