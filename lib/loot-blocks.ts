import 'server-only';

import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import { loadPair, membersOverCount, overCountMessage, pairRaidIds, type ReservePair } from '@/lib/reserve-pair';
import { reserveLockMinutes, type ReserveKind, type WinLimits } from '@/lib/loot-rules';

/**
 * Shared tier lock for loot-table edits, loads, reserve saves and setting changes.
 * Acquire before reading merge-sensitive state/settings/holders, and hold through all writes.
 * READ COMMITTED ensures a waiter sees the previous owner's committed state.
 * A save ordered before a block becomes a holder the officer hasn't seen,
 * which refuses the block; a block only removes the holders the officer confirmed.
 */
export async function lockReserveTier(tx: Prisma.TransactionClient, templateId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "RaidTemplate" WHERE "id" = ${templateId} FOR NO KEY UPDATE`;
}

/** Missing settings mean unblocked. Pass the locked transaction when enforcing a save. */
export async function blockedItemIds(templateId: string, client: Pick<Prisma.TransactionClient, 'lootReserveSetting'> = db): Promise<Set<number>> {
  const rows = await client.lootReserveSetting.findMany({ where: { templateId, blocked: true }, select: { itemId: true } });
  return new Set(rows.map((row) => row.itemId));
}

/** Items whose win limit is above 1; missing settings mean limit 1. Pass the locked transaction when enforcing a save. */
export async function winLimits(templateId: string, client: Pick<Prisma.TransactionClient, 'lootReserveSetting'> = db): Promise<WinLimits> {
  const rows = await client.lootReserveSetting.findMany({ where: { templateId, winLimit: { gt: 1 } }, select: { itemId: true, winLimit: true } });
  return Object.fromEntries(rows.map((row) => [row.itemId, row.winLimit]));
}

/** One item's win limit, 1 when it has no setting. */
export async function itemWinLimit(templateId: string, itemId: number): Promise<number> {
  const row = await db.lootReserveSetting.findUnique({ where: { templateId_itemId: { templateId, itemId } }, select: { winLimit: true } });
  return row?.winLimit ?? 1;
}

/**
 * Server-only; callers must authorize officers and validate the limit (lib/loot-rules.ts
 * parseWinLimit). Takes the tier lock, so a reserve save sees the old limit or the new one,
 * never a mix. Keeps `blocked` as it is, and removes no reserves, even when lowering: a saved
 * reserve past the new limit stays, and drop resolution skips it.
 */
export async function setItemWinLimit(templateId: string, itemId: number, winLimit: number): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockReserveTier(tx, templateId);
    await tx.lootReserveSetting.upsert({
      where: { templateId_itemId: { templateId, itemId } },
      create: { templateId, itemId, winLimit },
      update: { winLimit },
    });
  }, { isolationLevel: 'ReadCommitted' });
}

/**
 * Server-only; callers must authorize officers. Turns a raid's reserves on or off under its
 * tier's lock, so a reserve save commits before the switch or reads it off and is refused.
 * Removes no reserves: switching back on shows the stored ones again. False when no such raid.
 */
export async function setReservesAllowed(raidId: string, allowed: boolean): Promise<boolean> {
  return (await setReserveSettings(raidId, { allowed })).ok;
}

export type ReserveSettingsResult = { ok: true } | { ok: false; status: 404 | 409; error: string };

/**
 * Server-only; callers must authorize officers. Sets the reserves switch and the reserves per
 * member under the tier's lock, on both nights of a shared pair (lib/reserve-pair.ts) and on
 * this raid alone otherwise. Lowering the count is refused, naming the members, while anyone
 * holds more picks than the new number; nothing is removed.
 */
export async function setReserveSettings(raidId: string, settings: { allowed?: boolean; count?: number }): Promise<ReserveSettingsResult> {
  return db.$transaction((tx) => applyReserveSettings(tx, raidId, settings), { isolationLevel: 'ReadCommitted' });
}

/**
 * The refusal half of applyReserveSettings, for a caller that must take raid-slot locks before writing Raid rows (the
 * posting tick takes a slot lock, then the row). The tier lock comes before the pair and its count are read: a waiting
 * edit judges the count and picks the owner before it left. Nothing is written.
 */
export async function checkReserveSettings(tx: Prisma.TransactionClient, raidId: string, settings: { allowed?: boolean; count?: number }): Promise<{ ok: true; pair: ReservePair } | Extract<ReserveSettingsResult, { ok: false }>> {
  const head = await tx.raid.findUnique({ where: { id: raidId }, select: { templateId: true } });
  if (!head) return { ok: false, status: 404, error: 'No such raid.' };
  if (head.templateId) await lockReserveTier(tx, head.templateId);
  const pair = await loadPair(raidId, tx);
  if (!pair) return { ok: false, status: 404, error: 'No such raid.' };
  if (settings.count !== undefined && settings.count < pair.reserveCount) {
    const over = await membersOverCount(tx, [pair.homeId], settings.count);
    if (over.length > 0) return { ok: false, status: 409, error: overCountMessage(over, settings.count) };
  }
  return { ok: true, pair };
}

/** Writes what checkReserveSettings cleared, on every night of the pair. */
export async function writeReserveSettings(tx: Prisma.TransactionClient, pair: ReservePair, settings: { allowed?: boolean; count?: number }) {
  const data = { ...(settings.allowed === undefined ? {} : { reservesAllowed: settings.allowed }), ...(settings.count === undefined ? {} : { reserveCount: settings.count }) };
  await tx.raid.updateMany({ where: { id: { in: pairRaidIds(pair) } }, data });
}

/** setReserveSettings inside the caller's transaction, so a refusal can roll back the caller's other writes. */
export async function applyReserveSettings(tx: Prisma.TransactionClient, raidId: string, settings: { allowed?: boolean; count?: number }): Promise<ReserveSettingsResult> {
  const checked = await checkReserveSettings(tx, raidId, settings);
  if (!checked.ok) return checked;
  await writeReserveSettings(tx, checked.pair, settings);
  return { ok: true };
}

/**
 * Reserves on this tier's raids (a shared pair counts as its first night) whose reserve lock hasn't passed, cancelled raids included
 * (they could be un-cancelled). Locked and past raids keep their reserves, and so do raids with
 * reserves off, whose reserves are hidden until they're switched back on.
 */
function unlockedWhere(templateId: string, itemId: number, now: Date) {
  const lockedBefore = new Date(now.getTime() + reserveLockMinutes() * 60_000);
  // A shared pair's picks sit on its first night, but its lock counts from the first night that isn't cancelled.
  const later = { sharedReserves: true, cancelledAt: { not: null }, followUp: { is: { cancelledAt: null, startsAt: { gt: lockedBefore } } } };
  return { itemId, raid: { templateId, reservesAllowed: true, OR: [{ startsAt: { gt: lockedBefore } }, later] } };
}

/**
 * One reserve a block would remove. `key` names the raid, character and slot rather than the
 * row, because a save can delete and re-create a pick under a new row; unchanged picks keep their row, but the officer confirms the slot they saw.
 */
export type Holder = { key: string; character: string; kind: ReserveKind; raid: { id: string; name: string; startsAt: string; cancelled: boolean } };

export async function unlockedHolders(client: Pick<Prisma.TransactionClient, 'reserve'>, templateId: string, itemId: number, now: Date): Promise<Holder[]> {
  const rows = await client.reserve.findMany({
    where: unlockedWhere(templateId, itemId, now),
    select: { raidId: true, characterId: true, kind: true, character: { select: { name: true } }, raid: { select: { name: true, startsAt: true, cancelledAt: true } } },
    orderBy: [{ raid: { startsAt: 'asc' } }, { raidId: 'asc' }, { character: { name: 'asc' } }],
  });
  return rows.map((r) => ({
    key: `${r.raidId}:${r.characterId}:${r.kind}`,
    character: r.character.name,
    kind: r.kind,
    raid: { id: r.raidId, name: r.raid.name, startsAt: r.raid.startsAt.toISOString(), cancelled: r.raid.cancelledAt !== null },
  }));
}

export type BlockResult = { ok: true; removed: number } | { ok: false; holders: Holder[] };

/**
 * Server-only; callers must authorize officers. Blocks the item and removes its reserves on
 * unlocked raids in one transaction under the tier lock, but only if the officer saw every one:
 * each is among `confirmed` (holder keys; none for a direct block). Otherwise writes nothing and
 * returns the current holders, so a reserve saved meanwhile is never removed unseen.
 */
export async function blockItem(templateId: string, itemId: number, confirmed: readonly string[], now = new Date()): Promise<BlockResult> {
  return db.$transaction(async (tx) => {
    await lockReserveTier(tx, templateId);
    const holders = await unlockedHolders(tx, templateId, itemId, now);
    const seen = new Set(confirmed);
    // Reserves dropped since don't matter; one the officer hasn't seen refuses the block.
    if (holders.some((h) => !seen.has(h.key))) return { ok: false, holders };
    const { count } = holders.length ? await tx.reserve.deleteMany({ where: unlockedWhere(templateId, itemId, now) }) : { count: 0 };
    await tx.lootReserveSetting.upsert({
      where: { templateId_itemId: { templateId, itemId } },
      create: { templateId, itemId, blocked: true },
      update: { blocked: true },
    });
    return { ok: true, removed: count } as const;
  }, { isolationLevel: 'ReadCommitted' });
}

/**
 * Blocking here is a direct block (no holders confirmed): refused, with a holder count, while
 * anyone holds the item on a raid that hasn't locked. Unblocking never restores anything.
 */
export async function setItemBlocked(templateId: string, itemId: number, blocked: boolean, now = new Date()): Promise<{ ok: true } | { ok: false; holders: number }> {
  if (blocked) {
    const result = await blockItem(templateId, itemId, [], now);
    return result.ok ? { ok: true } : { ok: false, holders: result.holders.length };
  }
  return db.$transaction(async (tx) => {
    await lockReserveTier(tx, templateId);
    await tx.lootReserveSetting.upsert({
      where: { templateId_itemId: { templateId, itemId } },
      create: { templateId, itemId, blocked: false },
      update: { blocked: false },
    });
    return { ok: true } as const;
  }, { isolationLevel: 'ReadCommitted' });
}
