import 'server-only';
import { canStoredUserAccessOfficerArea } from '@/lib/raid-lead';

import { db } from '@/lib/db';
import type { LootOperationType, Prisma } from '@/lib/generated/prisma/client';
import { lockReserveTier } from '@/lib/loot-blocks';
import type { ItemSource } from '@/lib/loot-rules';
import { sanitizeTooltip } from '@/lib/tooltip-sanitize';
import { fetchItem, throttled, type WowheadItem } from '@/lib/wowhead';
import { applyOperation, keyOf, samePayload, type AwardOperation, type Change, type LootState, type Operation, type Outcome, type RejectCode, type SiteEnv } from '@/lib/addon-operations';

/**
 * Stores a batch of the add-on's operations for one raid in one transaction (ADDON-SPEC
 * section 5), answering per operation in the batch's order. The caller has already parsed the
 * operations and checked that the officer is a current one; this trusts the id it is given.
 *
 * Safe with several helpers at once: a batch takes the tier lock (as the loot log does, so an
 * award and a table edit never interleave), then the raid's row, so two batches for one raid
 * run one after the other and the second sees the first's records. Keys are unique across
 * raids, so it then locks each id and key it names, in order: a batch for another raid naming
 * one waits, including for a held replacement's new key, which no unique index guards. A key
 * typed into the loot log meanwhile fails the unique index; the batch then runs again.
 *
 * An award's item off the raid's table is recorded too, if it is a Forever item (section 5).
 * Wowhead is asked about uncached ones first, outside the transaction, so no lock waits on it.
 */
export async function writeOperationBatch(input: BatchInput): Promise<BatchResult[]> {
  const looked = await lookUpUnlisted(input);
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction((tx) => writeBatch(tx, input, looked), { isolationLevel: 'ReadCommitted', timeout: 30_000 });
    } catch (error) {
      const retry = error instanceof RaidChanged || ['P2002', 'P2034'].includes((error as { code?: string }).code ?? '');
      if (!retry || attempt === ATTEMPTS) throw error;
    }
  }
}

export type BatchInput = { raidId: string; operations: Operation[]; env: SiteEnv; officerId: string; receivedAt: Date;
  /** How the batch reached the site, kept on the awards it stores. Required, so a new caller must say. */
  via: 'helper' | 'import' };
export type BatchResult = { id: string } & Outcome;

const ATTEMPTS = 3;
/** Fresh Wowhead lookups per batch, about 1.1 s each; an award past them is told to try again. */
export const LOOKUPS = 10;
/** How long an item-not-forever refusal on the raid stands in for asking Wowhead about that item again. */
export const NOT_FOREVER_REUSE_MS = 24 * 60 * 60 * 1000;
const TYPES: Record<Operation['type'], LootOperationType> = { award: 'AWARD', confirm: 'CONFIRM', 'not-confirmed': 'NOT_CONFIRMED', void: 'VOID', replace: 'REPLACE' };
const gameTime = (at: number) => new Date(at * 1000);
const json = (op: Operation) => op as unknown as Prisma.InputJsonValue;

/** The raid's loot table moved to another tier between reading it and locking that tier, or an item was cached as Classic meanwhile. */
class RaidChanged extends Error {}

/**
 * Wowhead's answer by item id: the item; `none` when it just said Forever has no such item; or,
 * when a recent item-not-forever refusal stood in for asking, the time Wowhead last said so.
 * An id not answered is absent.
 */
type Looked = Map<number, WowheadItem | 'none' | Date>;
const found = (answer: WowheadItem | 'none' | Date | undefined) => (answer === undefined || answer === 'none' || answer instanceof Date ? null : answer);

const awardsIn = (operations: Operation[]) => operations.flatMap((o) => (o.type === 'award' ? [o] : o.type === 'replace' ? [o.award] : []));

/**
 * Asks Wowhead about the items of awards that could be recorded with an item off the table: not
 * on it, not cached, and not already received (a recorded award sent again is never checked).
 * The transaction checks everything again; this only decides what to ask.
 */
async function lookUpUnlisted({ raidId, operations, receivedAt }: BatchInput): Promise<Looked> {
  const looked: Looked = new Map();
  const raid = await db.raid.findUnique({ where: { id: raidId }, select: { templateId: true, cancelledAt: true } });
  if (!raid || raid.cancelledAt) return looked;
  const received = new Set((await db.lootOperation.findMany({ where: { opId: { in: operations.map((o) => o.id) } }, select: { opId: true } })).map((r) => r.opId));
  const wanted = [...new Set(operations.filter((o) => !received.has(o.id)).flatMap((o) => awardsIn([o])).map((a) => a.item))];
  if (!wanted.length) return looked;
  const listed = raid.templateId ? await db.lootTableEntry.findMany({ where: { itemId: { in: wanted }, boss: { templateId: raid.templateId } }, select: { itemId: true } }) : [];
  const cached = await db.lootItem.findMany({ where: { id: { in: wanted } }, select: { id: true } });
  const known = new Set([...listed.map((e) => e.itemId), ...cached.map((i) => i.id)]);
  // An item refused item-not-forever on this raid lately is taken as Wowhead's answer, so a paste
  // full of unknown items can't spend every lookup on them again and keep the rest waiting.
  const refused = await db.lootOperationRejection.findMany({ where: { raidId, code: 'item-not-forever', receivedAt: { gte: new Date(receivedAt.getTime() - NOT_FOREVER_REUSE_MS) } }, select: { payload: true, receivedAt: true } });
  for (const r of refused) {
    for (const { item } of awardsIn([r.payload as unknown as Operation])) {
      const last = looked.get(item);
      if (wanted.includes(item) && !known.has(item) && !(last instanceof Date && last >= r.receivedAt)) looked.set(item, r.receivedAt);
    }
  }
  // Once Wowhead fails to answer, the rest aren't asked: each could wait out the timeout.
  let down = false;
  await throttled(wanted.filter((id) => !known.has(id) && !looked.has(id)).slice(0, LOOKUPS), async (id) => {
    if (down) return 'skip' as const;
    const res = await fetchItem(id, 'FOREVER');
    if (res.ok) looked.set(id, res.item);
    else if (res.notFound) looked.set(id, 'none');
    else down = true;
  });
  return looked;
}

type Tx = Prisma.TransactionClient;
type Names = { bosses: Map<string, string>; characters: Map<string, { id: string; name: string; userId: string; officer: boolean }>; users: Set<string> };

async function writeBatch(tx: Tx, { raidId, operations, env, officerId, receivedAt, via }: BatchInput, looked: Looked): Promise<BatchResult[]> {
  const raid = await lockRaid(tx, raidId);
  const results: BatchResult[] = [];
  if (!raid) {
    for (const op of operations) {
      const code = op.env !== env ? 'wrong-environment' : 'unknown-raid';
      await keepRejection(tx, op, code, officerId, receivedAt);
      results.push({ id: op.id, status: 'rejected', code });
    }
    return results;
  }

  // Sorted, so two batches never wait on each other's keys in a circle.
  for (const key of [...new Set(operations.flatMap((o) => [o.id, keyOf(o), ...(o.type === 'replace' ? [o.award.id] : [])]))].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`addon-key:${key}`}, 0))`;
  }
  const state = await loadState(tx, raidId, operations);
  const items = new Set(raid.templateId ? (await tx.lootTableEntry.findMany({ where: { boss: { templateId: raid.templateId } }, select: { itemId: true } })).map((e) => e.itemId) : []);
  const unlisted = [...new Set(awardsIn(operations).map((a) => a.item).filter((id) => !items.has(id)))];
  const cache = new Map((await tx.lootItem.findMany({ where: { id: { in: unlisted } }, select: { id: true, source: true } })).map((i) => [i.id, i.source]));
  const names = await loadNames(tx, raid.templateId, operations, state);
  // An item off the table: a cached Forever item, or one Wowhead Forever has.
  const itemProblem = (id: number): RejectCode | null => {
    if (items.has(id) || cache.get(id) === 'FOREVER') return null;
    if (cache.has(id)) return 'item-not-forever';
    if (!looked.has(id)) return 'item-lookup-failed';
    return found(looked.get(id)) ? null : 'item-not-forever';
  };
  // Resolved the way the loot log does; the winner is not checked against sign-ups or reserves.
  const check = (award: AwardOperation): RejectCode | null => {
    if (raid.cancelledAt) return 'raid-cancelled';
    const itemCode = itemProblem(award.item);
    if (itemCode) return itemCode;
    if (!names.bosses.has(award.boss)) return 'unknown-boss';
    if (award.char !== null) {
      const character = names.characters.get(award.char);
      if (!character) return 'unknown-character';
      if (award.user !== null && award.user !== character.userId) return 'user-mismatch';
    }
    // Section 7.2: the sender is a character whose account has officer access now.
    return names.characters.get(award.sender)?.officer ? null : 'unknown-sender';
  };

  // The awards this batch itself carries, by identity: another award with the same id (a refused clash) is not one, and a
  // replacement held from an earlier batch comes from that batch's stored copy.
  // A replacement names its winner by character only when it has no `user`: pin the account that owns the
  // character now, so a replacement held for a later original never goes to whoever owns that name then.
  // The same award arriving on its own while such a replacement is held takes that pinned account.
  const heldWinners = new Map([...state.receipts.values()].flatMap((r) => (r.op.type === 'replace' && r.op.award.user !== null ? [[r.op.award.id, r.op.award.user] as const] : [])));
  const pinned = operations.map((o): Operation => {
    if (o.type === 'award' && o.user === null && heldWinners.has(o.id)) return { ...o, user: heldWinners.get(o.id)! };
    // One already received keeps its stored winner; sent again, it is compared as sent.
    const owner = o.type === 'replace' && o.award.user === null && o.award.char !== null && !state.receipts.has(o.id) ? names.characters.get(o.award.char)?.userId : undefined;
    return o.type === 'replace' && owner ? { ...o, award: { ...o.award, user: owner } } : o;
  });
  const carried = new Set(pinned.flatMap((o) => (o.type === 'award' ? [o] : o.type === 'replace' ? [o.award] : [])));
  for (const op of pinned) {
    const { outcome, changes } = applyOperation(state, op, { env, check }, { officerId, now: receivedAt });
    if (outcome.status === 'rejected') {
      // A refusal's time is when Wowhead last said the item isn't Forever's: now when it just said so
      // (moving an earlier listing on), or the reused refusal's, so reusing one never extends its day.
      const answer = outcome.code === 'item-not-forever' ? awardsIn([op]).map((a) => looked.get(a.item))[0] : undefined;
      const at = answer instanceof Date ? answer : receivedAt;
      await keepRejection(tx, op, outcome.code, officerId, at, answer === 'none');
    }
    // Cached before the award that references it, even for a replacement held pending; never for a refused one.
    else if (op.type === 'award' || op.type === 'replace') await cacheItem(tx, op.type === 'award' ? op.item : op.award.item, items, cache, looked);
    for (const change of changes) await save(tx, raidId, change, names, receivedAt, change.kind === 'award' && !carried.has(change.award) ? null : via);
    results.push({ id: op.id, ...outcome });
  }
  return results;
}

/** Saves an item Wowhead answered for, as the loot log does for an unlisted drop. */
async function cacheItem(tx: Tx, id: number, listed: Set<number>, cache: Map<number, ItemSource>, looked: Looked) {
  const item = found(looked.get(id));
  if (listed.has(id) || cache.has(id) || !item) return;
  const data = { name: item.name, quality: item.quality, icon: item.icon, tooltipHtml: sanitizeTooltip(item.tooltip), fetchedAt: new Date() };
  // The source predicate keeps a Classic row saved meanwhile from being overwritten; the batch then runs again and refuses it.
  const saved = await tx.lootItem.upsert({ where: { id, source: 'FOREVER' }, create: { id, source: 'FOREVER', ...data }, update: data });
  if (!saved) throw new RaidChanged();
  cache.set(id, 'FOREVER');
}

async function lockRaid(tx: Tx, raidId: string) {
  const raid = await tx.raid.findUnique({ where: { id: raidId }, select: { templateId: true } });
  if (!raid) return null;
  if (raid.templateId) await lockReserveTier(tx, raid.templateId);
  // FOR NO KEY UPDATE also makes a cancellation wait, so the check below stays true until commit.
  const [locked] = await tx.$queryRaw<{ templateId: string | null; cancelledAt: Date | null }[]>`SELECT "templateId", "cancelledAt" FROM "Raid" WHERE "id" = ${raidId} FOR NO KEY UPDATE`;
  if (!locked || locked.templateId !== raid.templateId) throw new RaidChanged();
  return locked;
}

/**
 * The raid's keyed awards and receipts, plus any held on other raids under the batch's ids and
 * keys, including a replacement elsewhere that carries one of its ids as its new award.
 */
async function loadState(tx: Tx, raidId: string, operations: Operation[]): Promise<LootState> {
  const ids = operations.flatMap((op) => (op.type === 'replace' ? [op.id, op.award.id] : [op.id]));
  const keys = [...new Set([...ids, ...operations.map(keyOf)])];
  const siteIds = keys.flatMap((key) => siteAwardId(key) ?? []);
  const carrying = await tx.$queryRaw<{ opId: string }[]>`SELECT "opId" FROM "LootOperation" WHERE "type" = 'REPLACE' AND "payload"->'award'->>'id' = ANY(${ids})`;
  const found = await tx.lootAward.findMany({
    where: { OR: [{ raidId, requestKey: { not: null } }, { requestKey: { in: keys } }, { raidId, requestKey: null, id: { in: siteIds } }] },
    select: { id: true, requestKey: true, raidId: true, voidedAt: true, confirmation: true, confirmedAt: true },
  });
  // Hand-recorded awards first, so an award really keyed `site-…` wins the key.
  const awards = [...found.filter((a) => a.requestKey === null), ...found.filter((a) => a.requestKey !== null)];
  const receipts = await tx.lootOperation.findMany({
    where: { OR: [{ raidId }, { opId: { in: [...ids, ...carrying.map((r) => r.opId)] } }] },
    select: { opId: true, payload: true, status: true, deliveredById: true, receivedAt: true },
    // Arrival order: a batch's records share receivedAt and were created in order (cuid ids increase).
    orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
  });
  return {
    raidId,
    awards: new Map(awards.map((a) => [a.requestKey ?? `site-${a.id}`, {
      raidId: a.raidId, voided: a.voidedAt !== null, confirmation: a.confirmation,
      confirmedAt: a.confirmedAt && Math.floor(a.confirmedAt.getTime() / 1000),
    }])),
    receipts: new Map(receipts.map((r) => [r.opId, { op: r.payload as unknown as Operation, status: r.status, deliveredById: r.deliveredById, receivedAt: r.receivedAt }])),
  };
}

/** The tier's bosses, and every character and user an award in the batch or a held replacement names. */
async function loadNames(tx: Tx, templateId: string | null, operations: Operation[], state: LootState): Promise<Names> {
  const awards = [...operations, ...[...state.receipts.values()].map((r) => r.op)]
    .flatMap((op) => (op.type === 'award' ? [op] : op.type === 'replace' ? [op.award] : []));
  const wanted = [...new Set(awards.flatMap((a) => (a.char ? [a.char, a.sender] : [a.sender])))];
  const bosses = templateId ? await tx.lootBoss.findMany({ where: { templateId }, select: { id: true, name: true } }) : [];
  const found = await tx.character.findMany({ where: { name: { in: wanted } }, select: { id: true, name: true, userId: true, user: { select: { discordId: true } } } });
  const access = new Map(await Promise.all([...new Set(found.map((c) => c.user.discordId))].map(async (id) => [id, await canStoredUserAccessOfficerArea(id)] as const)));
  const characters = found.map(({ user, ...c }) => ({ ...c, officer: access.get(user.discordId) === true }));
  const users = await tx.user.findMany({ where: { id: { in: awards.flatMap((a) => (a.user ? [a.user] : [])) } }, select: { id: true } });
  return { bosses: new Map(bosses.map((b) => [b.id, b.name])), characters: new Map(characters.map((c) => [c.name, c])), users: new Set(users.map((u) => u.id)) };
}

/**
 * A hand-recorded award has no request key; the snapshot and catch-up name it `site-<award id>`
 * (lib/addon-snapshot.ts), and the add-on may void it by that key. Only on the batch's own raid.
 */
const siteAwardId = (key: string) => /^site-(.+)$/.exec(key)?.[1];

/** The award a key names: its request key, else the hand-recorded award of this raid it stands for. */
async function awardByKey(tx: Tx, raidId: string, key: string): Promise<Prisma.LootAwardWhereInput> {
  const id = siteAwardId(key);
  if (!id || (await tx.lootAward.count({ where: { requestKey: key } })) > 0) return { requestKey: key };
  return { id, raidId, requestKey: null };
}

/**
 * `via` is how this batch arrived. A replacement held from an earlier batch arrived some way that
 * nothing stores, so it gets null here.
 */
async function save(tx: Tx, raidId: string, change: Change, names: Names, now: Date, via: BatchInput['via'] | null) {
  switch (change.kind) {
    case 'receipt': {
      const { op, status, deliveredById, receivedAt } = change.receipt;
      await tx.lootOperation.create({ data: { opId: op.id, raidId, type: TYPES[op.type], key: keyOf(op), payload: json(op), at: gameTime(op.at), status, deliveredById, receivedAt, appliedAt: status === 'APPLIED' ? now : null } });
      return;
    }
    case 'applied':
      await tx.lootOperation.update({ where: { opId: change.opId }, data: { status: 'APPLIED', appliedAt: now } });
      return;
    case 'award': {
      const { award } = change;
      // A replacement held since an earlier batch was checked then. If its name has gone, or now
      // belongs to another account, the name is kept as sent and the winner stays the user checked.
      const found = award.char ? names.characters.get(award.char) : undefined;
      const character = found && (award.user === null || found.userId === award.user) ? found : undefined;
      await tx.lootAward.create({ data: {
        raidId,
        bossId: names.bosses.has(award.boss) ? award.boss : null,
        bossName: names.bosses.get(award.boss) ?? null,
        itemId: award.item,
        characterId: character?.id ?? null,
        characterName: character?.name ?? award.char,
        userId: character?.userId ?? (award.user && names.users.has(award.user) ? award.user : null),
        method: award.method,
        roll: award.roll,
        note: award.note,
        recordedById: change.recordedById,
        requestKey: award.id,
        source: 'ADDON',
        awardedAt: gameTime(award.at),
        handedOutByName: award.sender,
        handedOutById: names.characters.get(award.sender)?.userId ?? null,
        deliveredVia: via === null ? null : via === 'helper' ? 'HELPER' : 'IMPORT',
        confirmation: 'ANNOUNCED',
        practice: award.practice,
      } });
      return;
    }
    case 'void':
      // voidedAt: null, so a void typed into the loot log meanwhile keeps its reason and time.
      await tx.lootAward.updateMany({ where: { ...(await awardByKey(tx, raidId, change.key)), voidedAt: null }, data: { voidedAt: change.voidedAt, voidedById: change.voidedById, voidReason: change.reason } });
      return;
    case 'confirmation':
      await tx.lootAward.updateMany({ where: await awardByKey(tx, raidId, change.key), data: { confirmation: change.confirmation, confirmedAt: gameTime(change.confirmedAt) } });
  }
}

/**
 * Kept for the raid's problems list (section 7.4); the same record refused again is listed once.
 * `renew` moves that listing's time to now, when the refusal was just confirmed afresh.
 */
async function keepRejection(tx: Tx, op: Operation, code: RejectCode, deliveredById: string, receivedAt: Date, renew = false) {
  const earlier = (await tx.lootOperationRejection.findMany({ where: { opId: op.id, code }, select: { id: true, payload: true } }))
    .filter((r) => samePayload(r.payload as unknown as Operation, op));
  if (earlier.length) {
    if (renew) await tx.lootOperationRejection.updateMany({ where: { id: { in: earlier.map((r) => r.id) } }, data: { receivedAt } });
    return;
  }
  await tx.lootOperationRejection.create({ data: { raidId: op.raid, opId: op.id, code, payload: json(op), deliveredById, receivedAt } });
}
