import 'server-only';

import type { Prisma } from '@/lib/generated/prisma/client';
import { db } from '@/lib/db';
import bossMaps from '@/prisma/loot-data/wowhead-boss-map.json';
import { GUILD_TIMEZONE } from '@/lib/config';
import { fetchForeverPage } from '@/lib/foreverchanges';
import { mergePreview, writeMergePreview, type LoadTableState } from '@/lib/loot-load';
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
 * The bot waits 15 s for the whole tick (sync/api.py), so every step of the worker, database and page
 * requests alike, ends by 9 s after the tick began and leaves the rest for the reply. A page read is cut off
 * at PAGE_TIMEOUT_MS or what is left of that.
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
  /** Epoch ms by which every database step and page read has ended; the tick passes its own start plus WORKER_BUDGET_MS. */
  deadline?: number;
};

/** Below this much time left no step starts; unstarted work waits for a later tick. */
const MIN_STEP_MS = 500;
/** Below this much time left no single database call starts inside a step. */
const MIN_CALL_MS = 50;
/** Extra time admission requires, since the request starts after its commit. */
const ADMIT_SLACK_MS = 300;
/** Left over after a page arrives, for recording its drops and committing. */
const FINISH_MS = 700;
/** An open admission this old belongs to a tick that died. Reads stay closed for the day, and the tiers that were never read stop holding their additions back (the dead tick's own tier keeps holding them). */
const STALE_OPEN_MS = 60_000;
/** One tier's placement holds the tier lock no longer than this, so an officer's save or void waiting on it still succeeds. */
const PLACE_MS = 3_000;

class OutOfTime extends Error {}

/** A request is sent only with room for it and for saving its answer, and on the Pacific day its claim is for. */
const canSend = (deadline: number, day: string) => deadline - Date.now() - FINISH_MS >= MIN_STEP_MS + ADMIT_SLACK_MS && pacificDay(new Date()) <= day;

/**
 * Every database step of the worker runs in one of these: it cannot outlive `deadline`. Waiting for a
 * connection and running share the one remaining budget (the wait is at most half of it). PostgreSQL
 * restarts a statement timeout for each statement, so it is set again from the time left before every
 * database call the step makes (the model and raw calls on `tx`), and the transaction timeout rolls back
 * the whole step: no wait and no write goes past the tick's reply. Unstarted steps wait for a later tick.
 */
function boundedTx<T>(deadline: number, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  const limit = Math.floor(deadline - Date.now());
  if (limit < MIN_STEP_MS) throw new OutOfTime();
  const wait = Math.min(1_000, Math.floor(limit / 2));
  return db.$transaction(async (base) => {
    const arm = async () => {
      const left = Math.floor(deadline - Date.now());
      if (left < MIN_CALL_MS) throw new OutOfTime();
      await base.$executeRawUnsafe(`SET LOCAL statement_timeout = ${left}`);
    };
    await arm();
    return fn(armedBefore(base, arm) as Prisma.TransactionClient);
  }, { isolationLevel: 'ReadCommitted', timeout: limit - wait, maxWait: wait });
}

const UNARMED = Symbol('unarmed');
/** The step's own client, for the one call that must run in a failed transaction, where setting a timeout is refused: rolling back to a savepoint. */
const unarmed = (tx: Prisma.TransactionClient) => (tx as unknown as Record<symbol, Prisma.TransactionClient>)[UNARMED];

/** `target` with `before` awaited ahead of each function called on it or on its model delegates. */
function armedBefore<T extends object>(target: T, before: () => Promise<void>): T {
  return new Proxy(target, {
    get(t, key) {
      if (key === UNARMED) return t;
      const value = Reflect.get(t, key, t);
      if (typeof value === 'function') return async (...args: unknown[]) => { await before(); return value.apply(t, args); };
      return value !== null && typeof value === 'object' ? armedBefore(value, before) : value;
    },
  });
}

const readKey = (day: string, templateId: string) => `tick:loot-read:${day}:${templateId}`;
const blockKey = (day: string) => `tick:loot-block:${day}`;
/** Present from the committed admission of a page read until its answer is saved. */
const openKey = (day: string) => `tick:loot-open:${day}`;
/** One lock for admitting a read and for saving its answer, so a block is never recorded between another tick's check and its admission. */
const takeAdmissionLock = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('loot-worker-read-admission'))::text`;
/** The key is the claim: an insert that finds the key already there adds nothing and returns false. */
const claimIn = async (tx: Prisma.TransactionClient, key: string, now: Date, unsaved = false) =>
  (await tx.botRequest.createMany({ data: [{ key, statusCode: 200, body: unsaved ? { at: now.toISOString(), unsaved: true } : { at: now.toISOString() } }], skipDuplicates: true })).count === 1;
const isBlockedIn = async (tx: Prisma.TransactionClient, day: string) => (await tx.botRequest.findUnique({ where: { key: blockKey(day) }, select: { key: true } })) !== null;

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
  const additions = deps.additions ?? additionsFor;
  const fetchPage = deps.fetchPage ?? fetchForeverPage;
  try {
    // 1. The checked-in additions need no request. They are noted here; whether a tier's are placed yet waits on its page (see `pending` below), because the page's boss wins.
    const { mapped, claimed } = await boundedTx(deadline, async (tx) => {
      const tiers = await tx.raidTemplate.findMany({ where: { lootBosses: { some: { entries: { some: {} } } } }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
      const mapped = tiers.flatMap((tier) => { const source = lootSourceFor(tier.name); return source ? [{ ...tier, source }] : []; });
      for (const tier of mapped) await recordCandidates(tx, tier.id, additionCandidates(tier.source.slug, additions), now, false);
      const rows = await tx.botRequest.findMany({ where: { key: { startsWith: `tick:loot-read:${day}:` } }, select: { key: true } });
      return { mapped, claimed: new Set(rows.map((row) => row.key)) };
    });

    // 2. Pages: at most PAGES_PER_TICK tiers that have not been read today.
    for (const tier of mapped.filter((t) => !claimed.has(readKey(day, t.id))).slice(0, PAGES_PER_TICK)) {
      if (deadline - Date.now() < MIN_STEP_MS) break;
      // A page step that fails with time left must not hold back the inputs that need no page (awards, checked-in additions).
      try { if ((await readPage(day, tier, now, deadline, fetchPage)) === 'blocked') break; }
      catch (error) { console.error(`loot update: page step for tier ${tier.id} failed`, error); break; }
    }

    // 3. Awards, then placing. Only items whose details the site already holds are added; the rest wait
    // until something else (an officer's load, an award) saves them. No outside request.
    // A tier whose page may still come keeps its checked-in additions waiting, so the page's boss wins as in the Load table's merge.
    // A tier's daily claim is committed, marked as not yet saved, before its request is sent; saving the answer clears only that mark (the claim stays, so the page is not asked again today). A tier whose request is out, whose answer was lost or whose drops could not be saved keeps its additions waiting.
    // A new Pacific day starts a new set of pending pages (read rows are per day), so a tier whose page is unresolved holds its additions until that day's read or block.
    // Once blocked, or once an open admission is old enough to belong to a dead tick, no read will start, so tiers never read stop waiting.
    const pending = await boundedTx(deadline, async (tx) => {
      // The block is read before the read rows: resolution commits the block, the read row and the removal of the open row together, so seeing a block means seeing every row that came with it.
      const blocked = await isBlockedIn(tx, day);
      const rows = await tx.botRequest.findMany({ where: { key: { startsWith: `tick:loot-read:${day}:` } }, select: { key: true, body: true } });
      const open = await tx.botRequest.findUnique({ where: { key: openKey(day) }, select: { body: true } });
      const stuck = open !== null && now.getTime() - Date.parse((open.body as { at: string }).at) > STALE_OPEN_MS;
      const read = new Set(rows.map((row) => row.key));
      const unsaved = new Set(rows.filter((row) => (row.body as { unsaved?: boolean }).unsaved === true).map((row) => row.key));
      return mapped.filter((t) => unsaved.has(readKey(day, t.id)) || (!blocked && !stuck && !read.has(readKey(day, t.id)))).map((t) => t.id);
    });
    return await placeAll(now, dayStart, pending, deadline);
  } catch (error) {
    if (error instanceof OutOfTime) return 0;
    throw error;
  }
}

/**
 * Reads one tier's page, in three steps. Admission, one transaction under the admission lock: no block
 * recorded and no other read open, then the day's claim for the tier (marked as a result not yet
 * saved) and one shared "open" row are committed, before anything is sent. The request itself holds
 * no lock or transaction. Resolution, one transaction under the same lock: the open row is removed,
 * a block is recorded if the answer is one, and the page's drops are noted. While the open row is
 * there no tick starts a read, so a request whose answer was never saved (a failed or late
 * resolution, a tick that died) leaves reads closed for the day and its tier's checked-in additions
 * waiting, never a second request. A request that fails or times out keeps the day's claim. An admission
 * that fails rolls back and the tier is tried again by a later tick; one that committed but finds no time
 * or a new Pacific day left sends nothing and leaves its claim and open row (closing that day's reads).
 * A block answered after midnight is recorded for the new day as well, and an open row of the previous
 * day closes admission while it is fresh.
 */
async function readPage(day: string, tier: { id: string; source: { slug: string; section: string } }, now: Date, deadline: number, fetchPage: typeof fetchForeverPage): Promise<'blocked' | 'taken' | 'read'> {
  try {
    const admitted = await boundedTx(deadline, async (tx) => {
      await takeAdmissionLock(tx);
      if ((await isBlockedIn(tx, day)) || (await tx.botRequest.findUnique({ where: { key: openKey(day) }, select: { key: true } }))) return 'blocked' as const;
      // A read another tick sent just before midnight is still out under the previous day's open row: its answer, perhaps a block, is not in yet.
      const earlier = await tx.botRequest.findMany({ where: { key: { startsWith: 'tick:loot-open:', not: openKey(day) } }, select: { body: true } });
      if (earlier.some((row) => Date.now() - Date.parse((row.body as { at: string }).at) < STALE_OPEN_MS)) return 'blocked' as const;
      // Time and the day are read again here, at dispatch: the lock wait may have used some of the budget or crossed midnight.
      if (!canSend(deadline, day)) throw new OutOfTime();
      if (!(await claimIn(tx, readKey(day, tier.id), now, true))) return 'taken' as const;
      await claimIn(tx, openKey(day), now);
      return 'admitted' as const;
    });
    if (admitted !== 'admitted') return admitted;
  } catch (error) {
    if (error instanceof OutOfTime) return 'blocked';
    throw error;
  }

  // Committed above; if the time or the day ran out meanwhile nothing is sent. The claim and open row then stay, which only closes reads for `day` (a past day's keys end with it).
  if (!canSend(deadline, day)) return 'blocked';
  const page = await fetchPage(`/${tier.source.section}/${tier.source.slug}`, Math.min(PAGE_TIMEOUT_MS, deadline - Date.now() - FINISH_MS));
  const isBlock = (!page.ok && page.reason === 'blocked') || (page.ok && looksBlocked(page.html));
  let found: Candidate[] | null = null;
  // A page this site cannot read (Barrow Deeps today) adds nothing; its other sources and other tiers go on.
  if (page.ok && !isBlock) { try { found = tableCandidates(parseForeverDungeon(page.html), 'foreverchanges'); } catch { /* unreadable */ } }
  try {
    await boundedTx(deadline, async (tx) => {
      await takeAdmissionLock(tx);
      await tx.botRequest.deleteMany({ where: { key: openKey(day) } });
      if (isBlock) {
        await claimIn(tx, blockKey(day), now);
        // An answer that came after midnight stops the new day too, not only the day it was admitted on.
        const today = pacificDay(new Date());
        if (today > day) await claimIn(tx, blockKey(today), now);
      }
      let saved = true;
      if (found) {
        // The claim must outlive a failed write of the drops, so they are written under a savepoint.
        await tx.$executeRawUnsafe('SAVEPOINT page_drops');
        try { await recordCandidates(tx, tier.id, found, now, true); await tx.$executeRawUnsafe('RELEASE SAVEPOINT page_drops'); }
        catch (error) {
          if (error instanceof OutOfTime) throw error;
          await unarmed(tx).$executeRawUnsafe('ROLLBACK TO SAVEPOINT page_drops');
          console.error(`loot update: page drops for tier ${tier.id} not saved`, error);
          saved = false;
        }
      }
      // A readable page whose result was lost is not a finished one: the tier's checked-in additions keep waiting for it today.
      if (saved) await tx.botRequest.updateMany({ where: { key: readKey(day, tier.id) }, data: { body: { at: now.toISOString() } } });
    });
  } catch (error) {
    // The answer could not be saved: the open row and the unsaved claim stay, which closes reads for the day.
    console.error(`loot update: could not save the answer for tier ${tier.id}; reads stay closed for the day`, error);
    return 'blocked';
  }
  return isBlock ? 'blocked' : 'read';
}

/**
 * Notes drops not on the tier's table and not found before as waiting finds. `pageFirst`: a page's
 * placement replaces an additions placement still waiting, as in the Load table's merge.
 */
async function recordCandidates(tx: Prisma.TransactionClient, templateId: string, candidates: Candidate[], now: Date, pageFirst: boolean): Promise<void> {
  if (candidates.length === 0) return;
  const ids = [...new Set(candidates.map((c) => c.itemId))];
  const onTable = new Set((await tx.lootTableEntry.findMany({ where: { boss: { templateId }, itemId: { in: ids } }, select: { itemId: true } })).map((e) => e.itemId));
  const seen = new Set<number>();
  const fresh = candidates.filter((c) => !onTable.has(c.itemId) && !seen.has(c.itemId) && seen.add(c.itemId));
  if (fresh.length === 0) return;
  await tx.lootTableFind.createMany({ data: fresh.map((c) => ({ templateId, itemId: c.itemId, bossName: c.boss, source: c.source, firstSeenAt: now, statusAt: now })), skipDuplicates: true });
  if (!pageFirst) return;
  const replaced = new Map<string | null, number[]>();
  for (const c of fresh) replaced.set(c.boss, [...(replaced.get(c.boss) ?? []), c.itemId]);
  for (const [bossName, itemIds] of replaced) await tx.lootTableFind.updateMany({ where: { templateId, status: 'waiting', source: 'additions', itemId: { in: itemIds } }, data: { bossName, source: 'foreverchanges' } });
}

/** Awards whose item is on none of the tier's bosses, one per tier and item. Only ids: placement chooses the boss under the lock. */
const awardCandidates = (tx: Prisma.TransactionClient) => tx.$queryRaw<{ templateId: string; itemId: number }[]>`
    SELECT DISTINCT r."templateId" AS "templateId", a."itemId" AS "itemId"
    FROM "LootAward" a
    JOIN "Raid" r ON r."id" = a."raidId"
    WHERE a."voidedAt" IS NULL AND a."practice" = false AND r."templateId" IS NOT NULL
      AND EXISTS (SELECT 1 FROM "LootBoss" lb JOIN "LootTableEntry" le ON le."bossId" = lb."id" WHERE lb."templateId" = r."templateId")
      AND NOT EXISTS (SELECT 1 FROM "LootTableEntry" e JOIN "LootBoss" lb ON lb."id" = e."bossId" WHERE lb."templateId" = r."templateId" AND e."itemId" = a."itemId")
      AND NOT EXISTS (SELECT 1 FROM "LootTableFind" f WHERE f."templateId" = r."templateId" AND f."itemId" = a."itemId")`;

/**
 * Tiers with something to place or to notice: new award drops, due finds whose details are saved,
 * or an added item gone from its table (even an emptied one). Chosen in the database, so a long
 * history of added finds is never read into the tick. `pending` lists tiers whose page is still to
 * be read: their checked-in additions wait. Each tier is its own bounded transaction; tiers not
 * reached by the deadline wait for a later tick.
 */
async function placeAll(now: Date, dayStart: Date, pending: string[], deadline: number): Promise<number> {
  const { awards, due } = await boundedTx(deadline, async (tx) => {
    const awards = new Map<string, number[]>();
    for (const row of await awardCandidates(tx)) awards.set(row.templateId, [...(awards.get(row.templateId) ?? []), row.itemId]);
    const due = await tx.$queryRaw<{ templateId: string }[]>`
      SELECT "templateId" FROM "LootTableFind" f
      WHERE (f."status" = 'waiting' AND (f."lastTriedAt" IS NULL OR f."lastTriedAt" < ${dayStart})
          AND NOT (f."source" = 'additions' AND f."templateId" = ANY(${pending}::text[]))
          AND EXISTS (SELECT 1 FROM "LootItem" i WHERE i."id" = f."itemId" AND i."source" = 'FOREVER'))
        OR (f."status" IN ('added', 'on_trash')
          AND NOT EXISTS (SELECT 1 FROM "LootTableEntry" e JOIN "LootBoss" b ON b."id" = e."bossId" WHERE b."templateId" = f."templateId" AND e."itemId" = f."itemId"))
      GROUP BY "templateId"`;
    return { awards, due };
  });
  let added = 0;
  for (const templateId of new Set([...awards.keys(), ...due.map((row) => row.templateId)])) {
    if (deadline - Date.now() < MIN_STEP_MS) break;
    try { added += await boundedTx(Math.min(deadline, Date.now() + PLACE_MS), (tx) => placeTier(tx, templateId, awards.get(templateId) ?? [], now, dayStart, pending.includes(templateId))); }
    catch (error) { console.error(`loot update: tier ${templateId} failed`, error); }
  }
  return added;
}

/**
 * The same state as LOAD_TABLE_SELECT, read as one statement per table: Prisma runs that nested select as
 * several statements without the relation-joins feature, and each statement would get the step's original
 * time limit, not what is left of the deadline.
 */
async function readTableState(tx: Prisma.TransactionClient, templateId: string): Promise<LoadTableState | null> {
  if (!(await tx.raidTemplate.findUnique({ where: { id: templateId }, select: { id: true } }))) return null;
  const bosses = await tx.lootBoss.findMany({ where: { templateId }, orderBy: [{ position: 'asc' }, { id: 'asc' }], select: { id: true, name: true, position: true, isTrash: true } });
  const entries = await tx.lootTableEntry.findMany({ where: { boss: { templateId } }, orderBy: [{ position: 'asc' }, { itemId: 'asc' }], select: { bossId: true, itemId: true, position: true } });
  const reserveSettings = await tx.lootReserveSetting.findMany({ where: { templateId }, orderBy: { itemId: 'asc' }, select: { itemId: true, blocked: true, winLimit: true } });
  return { id: templateId, lootBosses: bosses.map((boss) => ({ ...boss, entries: entries.filter((e) => e.bossId === boss.id).map(({ itemId, position }) => ({ itemId, position })) })), reserveSettings };
}

/**
 * One tier under the tier lock apply, reserve saves and award voids take, so an overlapping tick or an
 * officer's edit waits instead of racing. Everything is read again inside the lock, and the finds are
 * written in the same transaction as the table, so a crash leaves neither half.
 */
async function placeTier(tx: Prisma.TransactionClient, templateId: string, awards: number[], now: Date, dayStart: Date, holdAdditions: boolean): Promise<number> {
  await lockReserveTier(tx, templateId);
  const state = await readTableState(tx, templateId);
  if (!state) return 0;
  const onTable = new Set(state.lootBosses.flatMap((boss) => boss.entries.map((entry) => entry.itemId)));

  // An item the worker added that an officer has since taken off stays off, even when it was the table's last item.
  const gone = await tx.lootTableFind.findMany({ where: { templateId, status: { in: ['added', 'on_trash'] }, itemId: { notIn: [...onTable] } }, select: { id: true } });
  if (gone.length) await tx.lootTableFind.updateMany({ where: { id: { in: gone.map((find) => find.id) } }, data: { status: 'removed', statusAt: now } });
  // An emptied tier gets nothing added.
  if (onTable.size === 0) return 0;

  // Awards were found by a read outside the lock; keep only what is still on none of the tier's bosses.
  const known = new Set((await tx.lootTableFind.findMany({ where: { templateId, itemId: { in: awards } }, select: { itemId: true } })).map((f) => f.itemId));
  const fresh = awards.filter((itemId) => !onTable.has(itemId) && !known.has(itemId));
  if (fresh.length) await tx.lootTableFind.createMany({ data: fresh.map((itemId) => ({ templateId, itemId, bossName: null, source: 'award', firstSeenAt: now, statusAt: now })), skipDuplicates: true });

  const waiting = await tx.lootTableFind.findMany({ where: { templateId, status: 'waiting', OR: [{ lastTriedAt: null }, { lastTriedAt: { lt: dayStart } }] }, select: { id: true, itemId: true, bossName: true, source: true }, orderBy: [{ firstSeenAt: 'asc' }, { itemId: 'asc' }] });
  // Put on the table meanwhile by an officer: nothing to find.
  const already = waiting.filter((f) => onTable.has(f.itemId)).map((f) => f.id);
  // An award find stands on the newest award still counting (not voided on the site or by the add-on, not practice): its boss is that award's.
  const awardIds = waiting.filter((f) => f.source === 'award').map((f) => f.itemId);
  const counting = awardIds.length === 0 ? [] : await tx.$queryRaw<{ itemId: number; boss: string | null }[]>`
    SELECT DISTINCT ON (a."itemId") a."itemId" AS "itemId", COALESCE(b."name", a."bossName") AS "boss"
    FROM "LootAward" a JOIN "Raid" r ON r."id" = a."raidId" LEFT JOIN "LootBoss" b ON b."id" = a."bossId"
    WHERE r."templateId" = ${templateId} AND a."itemId" = ANY(${awardIds}::int[]) AND a."voidedAt" IS NULL AND a."practice" = false
    ORDER BY a."itemId", a."createdAt" DESC, a."awardedAt" DESC NULLS LAST, a."id" DESC`;
  const awardBoss = new Map(counting.map((row) => [row.itemId, row.boss]));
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
