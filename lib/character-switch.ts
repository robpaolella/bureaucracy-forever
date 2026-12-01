import 'server-only';

import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import { COMPOSITION_ROLES, type CompositionRole, type Role } from '@/lib/design/class-colors';
import { lootEnabled } from '@/lib/flags';
import { blockedItemIds, lockReserveTier, winLimits } from '@/lib/loot-blocks';
import { hrAwardsFor, signupAnswer } from '@/lib/loot-data';
import { hrBlocked, REASONS, winLimitOf, type Refusal, type ReserveKind } from '@/lib/loot-rules';
import { enqueue } from '@/lib/outbox';
import { heldSlots, type CoreHold } from '@/lib/core-hold';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { goAheadWarning, placement, type Place } from '@/lib/signup-placement';
import { characterToBring, countsForBars, raidClosed, REASONS as SIGNUP_REASONS, type Actor, type Outcome, type Standing } from '@/lib/signup-rules';
import { freeSlots, holdsSlot, isRaider, nextInLine, nextQueuedAt, placeAnswer, slotRole, standbyLine, type QueueRow } from '@/lib/signup-slots';
import { toComposition, type Composition, type RaidResponse } from '@/lib/raids';

/**
 * The member's go-ahead (SYNC-SPEC §7, Go-ahead). Omitted: no check (officers, `/bench`, the
 * reserves save). Given and not confirmed: a change that gives up the member's slot is refused.
 */
export type GoAhead = { confirmed: boolean };
type SwitchInput = { raidId: string; userId: string; characterId: string; actor: Actor; officerOverride?: boolean; goAhead?: GoAhead };
/** A change refused for want of the go-ahead; `reason` is the warning text (§8). */
export type NeedsConfirm = { ok: false; status: 409; reason: string; needsConfirm: true };
export type RemovedReserve = { kind: ReserveKind; itemId: number; itemName: string; reason: string };
type Tx = Prisma.TransactionClient;

/**
 * Slot changes for one raid happen one at a time (SYNC-SPEC §7: two Accepts for the last slot
 * end with one slot and one stand-by). Lock order everywhere: the member's sign-up lock
 * (`lockSignup`), the reserve tier lock, this raid slot lock, then the sign-up rows.
 */
export async function lockRaidSlots(tx: Tx, raidId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext(${raidId}))`;
}

const SLOT_ROW = {
  id: true, userId: true, standing: true, response: true, queuedAt: true, movedOffAt: true,
  character: { select: { id: true, name: true, raidRole: true } },
  user: { select: { discordId: true, rank: true, inGuild: true, characters: { where: { isMain: true }, take: 1, select: { id: true, name: true, raidRole: true } } } },
} as const;
/** A sign-up as the slot rules see it; `characterId` is the brought character's (the main by fallback). */
export type SlotRow = QueueRow & { userId: string; discordId: string; characterId: string | null; characterName: string | null };
export type SlotRaid = { id: string; requirements: Prisma.JsonValue; startsAt: Date; status: string; cancelledAt: Date | null; discordThreadId: string | null };

function slotRow(s: Prisma.SignupGetPayload<{ select: typeof SLOT_ROW }>): SlotRow {
  const c = characterBrought(s);
  return {
    id: s.id, userId: s.userId, standing: s.standing, response: signupAnswer(s.response).response, role: c ? (c.raidRole.toLowerCase() as Role) : null,
    rank: s.user.rank, queuedAt: s.queuedAt, movedOffAt: s.movedOffAt, inGuild: s.user.inGuild, discordId: s.user.discordId, characterId: c?.id ?? null, characterName: c?.name ?? null,
  };
}
const ownRow = async (tx: Tx, raidId: string, userId: string) => {
  const s = await tx.signup.findUnique({ where: { raidId_userId: { raidId, userId } }, select: SLOT_ROW });
  return s ? slotRow(s) : null;
};
// One query at a time: a transaction's client runs them in turn.
export const slotRows = async (tx: Tx, raidId: string) => (await tx.signup.findMany({ where: { raidId }, select: SLOT_ROW })).map(slotRow);
/** The raid's core rows, each with its character's role now (SYNC-SPEC §7, Core characters). */
export const coreHolds = async (tx: Tx, raidId: string): Promise<CoreHold[]> =>
  (await tx.raidCore.findMany({ where: { raidId }, select: { userId: true, characterId: true, releasedAt: true, character: { select: { raidRole: true } } } }))
    .map((c) => ({ userId: c.userId, characterId: c.characterId, releasedAt: c.releasedAt, role: c.character.raidRole.toLowerCase() as Role }));
/** Slots held for core characters per role, leaving out `exceptUserId`'s own hold when placing their answer. */
const heldFor = async (tx: Tx, raidId: string, rows: SlotRow[], exceptUserId?: string): Promise<Composition> => heldSlots(await coreHolds(tx, raidId), rows, exceptUserId);
export const slotRaid = (tx: Tx, raidId: string): Promise<SlotRaid> =>
  tx.raid.findUniqueOrThrow({ where: { id: raidId }, select: { id: true, requirements: true, startsAt: true, status: true, cancelledAt: true, discordThreadId: true } });

/**
 * A fill (SYNC-SPEC §7, When a slot opens): each free slot in `roles` goes to the next in line,
 * who moves to the roster with a "You're in" job. From the raid's creation until its start,
 * never for a cancelled or finished one. Updates `rows` as it goes.
 */
export async function fillSlots(tx: Tx, raid: SlotRaid, rows: SlotRow[], roles: (CompositionRole | null)[], now: Date): Promise<number> {
  if (raid.cancelledAt || raid.status === 'CANCELLED' || raid.status === 'DONE' || now.getTime() >= raid.startsAt.getTime()) return 0;
  const requirements = toComposition(raid.requirements);
  // Moving rows in from stand-by changes no answer, so the held slots stay as they are.
  const held = await heldFor(tx, raid.id, rows);
  let given = 0;
  for (const role of new Set(roles)) {
    if (!role) continue;
    for (let next = nextInLine(rows, role); next && freeSlots(requirements, held, rows)[role] > 0; next = nextInLine(rows, role)) {
      await tx.signup.update({ where: { id: next.id }, data: { standing: 'ROSTER' } });
      next.standing = 'ROSTER';
      await enqueue('raid.slot.given', { raidId: raid.id, discordId: next.discordId, characterName: next.characterName, role, byOfficer: false }, tx);
      given++;
    }
  }
  return given;
}

/** A fill for `roles` after a change outside a member's answer, such as a raised role number. Call under the raid slot lock. */
export async function fillRoles(tx: Tx, raidId: string, roles: CompositionRole[]): Promise<number> {
  return fillSlots(tx, await slotRaid(tx, raidId), await slotRows(tx, raidId), roles, new Date());
}

export const MOVE_REASONS = {
  over: 'This raid is over.',
  noRow: 'That member has no row on this raid.',
  notAnswered: 'Only someone who accepted or is tentative can go on stand-by.',
  replacement: 'Pick someone waiting on stand-by for the same role.',
};
export type MoveResult = { ok: true; changed: boolean } | { ok: false; status: 404 | 409; reason: string };

/**
 * An officer's move (SYNC-SPEC §7, When a slot opens), until the raid is over. Onto the roster:
 * anyone on stand-by gets a slot, even past the role's number, with "You're in". To stand-by:
 * a slot holder gets `movedOffAt` and "moved to stand-by", and their slot goes to
 * `replacementUserId` (anyone on that role's stand-by, with "You're in") or, left out, to a fill,
 * which picks the next in line only while the role has a free slot and the raid hasn't started.
 * Moving someone already there changes nothing. Takes the raid slot lock.
 */
export async function moveSignup(tx: Tx, input: { raidId: string; userId: string; standing: Standing; replacementUserId: string | null }): Promise<MoveResult> {
  await lockRaidSlots(tx, input.raidId);
  const raid = await slotRaid(tx, input.raidId);
  if (raid.cancelledAt || raid.status === 'DONE' || raid.status === 'CANCELLED') return { ok: false, status: 409, reason: MOVE_REASONS.over };
  const rows = await slotRows(tx, input.raidId);
  const row = rows.find((r) => r.userId === input.userId);
  if (!row) return { ok: false, status: 404, reason: MOVE_REASONS.noRow };
  const giveSlot = async (to: SlotRow) => {
    await tx.signup.update({ where: { id: to.id }, data: { standing: 'ROSTER', movedOffAt: null } });
    to.standing = 'ROSTER';
    to.movedOffAt = null;
    await enqueue('raid.slot.given', { raidId: raid.id, discordId: to.discordId, characterName: to.characterName, role: slotRole(to.role), byOfficer: true }, tx);
  };
  if (input.standing === 'ROSTER') {
    if (row.standing === 'ROSTER') return { ok: true, changed: false };
    await giveSlot(row);
    return { ok: true, changed: true };
  }
  if (!holdsSlot(row)) {
    if (row.standing === 'BENCH') return { ok: true, changed: false };
    return { ok: false, status: 409, reason: MOVE_REASONS.notAnswered };
  }
  const role = slotRole(row.role);
  const replacement = input.replacementUserId ? standbyLine(rows, role).find((r) => r.userId === input.replacementUserId) : null;
  if (input.replacementUserId && !replacement) return { ok: false, status: 409, reason: MOVE_REASONS.replacement };
  const now = new Date();
  await tx.signup.update({ where: { id: row.id }, data: { standing: 'BENCH', movedOffAt: now } });
  row.standing = 'BENCH';
  row.movedOffAt = now;
  await enqueue('raid.standby.moved', { raidId: raid.id, discordId: row.discordId, characterName: row.characterName, role }, tx);
  if (replacement) await giveSlot(replacement);
  else await fillSlots(tx, raid, rows, [role], now);
  return { ok: true, changed: true };
}

/**
 * The go-ahead check: the refusal when this change, placed as placeSignup will place it, gives up
 * the slot `before` holds. Call under the raid slot lock with the row before the change, before
 * any write, so a refusal changes nothing.
 */
async function needsGoAhead(tx: Tx, raidId: string, before: SlotRow | null, response: RaidResponse, character: { name: string; role: Role | null }): Promise<NeedsConfirm | null> {
  if (!before || !holdsSlot(before) || !slotRole(before.role)) return null;
  const raid = await slotRaid(tx, raidId);
  const role = slotRole(character.role);
  const rows = await slotRows(tx, raidId);
  const free = role ? freeSlots(toComposition(raid.requirements), await heldFor(tx, raidId, rows, before.userId), rows.filter((r) => r.userId !== before.userId))[role] : 0;
  const standing = placeAnswer({ response, rank: before.rank, role: character.role, current: before, free });
  const reason = goAheadWarning({ before, response, standing, character });
  return reason ? { ok: false, status: 409, reason, needsConfirm: true } : null;
}

/**
 * Places a member's row after their own answer or switch (placeAnswer, nextQueuedAt) and fills
 * any slot it gave up. Call under the raid slot lock, with the row as it stood before the change
 * (null for a new one). `movedOffAt` is left alone.
 */
async function placeSignup(tx: Tx, raidId: string, userId: string, before: SlotRow | null) {
  const now = new Date();
  const raid = await slotRaid(tx, raidId);
  const rows = await slotRows(tx, raidId);
  const own = rows.find((r) => r.userId === userId);
  if (!own?.response) throw new Error('placeSignup needs an answered row');
  const role = slotRole(own.role);
  const free = role ? freeSlots(toComposition(raid.requirements), await heldFor(tx, raidId, rows, userId), rows.filter((r) => r !== own))[role] : 0;
  const standing = placeAnswer({ response: own.response, rank: own.rank, role: own.role, current: before, free });
  const queuedAt = nextQueuedAt(before, { response: own.response, role: own.role }, now);
  if (standing !== own.standing || queuedAt?.getTime() !== own.queuedAt?.getTime()) {
    await tx.signup.update({ where: { id: own.id }, data: { standing, queuedAt } });
  }
  own.standing = standing;
  own.queuedAt = queuedAt;
  const filled = await fillSlots(tx, raid, rows, [slotRole(before?.role ?? null), role], now);
  return { standing, changed: standing !== before?.standing || filled > 0, ...placement(own) };
}

/**
 * Withdrawing an answer (SYNC-SPEC §7): a raider's row, or one an officer moved off, goes back
 * to ROSTER with no answer (`movedOffAt` kept); anyone else's row goes. A slot it held fills.
 * Call under the member's sign-up lock.
 */
export async function withdrawSignup(tx: Tx, raidId: string, userId: string, setByUserId: string | null) {
  await lockRaidSlots(tx, raidId);
  const before = await ownRow(tx, raidId, userId);
  if (!before) return;
  if (before.movedOffAt || isRaider(before.rank)) {
    await tx.signup.update({ where: { id: before.id }, data: { standing: 'ROSTER', response: null, reason: null, setByUserId, source: 'WEB' } });
  } else {
    await tx.signup.delete({ where: { id: before.id } });
  }
  if (!holdsSlot(before)) return;
  const raid = await slotRaid(tx, raidId);
  const rows = await slotRows(tx, raidId);
  await fillSlots(tx, raid, rows, [slotRole(before.role)], new Date());
}

/** Standalone entry point. Call the transaction form when composing with a reserve save. */
export async function switchCharacter(input: SwitchInput) {
  return db.$transaction((tx) => switchCharacterInTransaction(tx, input), { isolationLevel: 'ReadCommitted' });
}

/**
 * Caller authorizes the target user. Use READ COMMITTED; acquire the tier lock before
 * any reserve reads/writes, including in callers composing a save. Refusals write nothing.
 * The sign-up row lock also serializes switches on raids without a loot tier. The switch
 * places the row in the new character's role and fills a slot it gives up (SYNC-SPEC §7).
 */
export async function switchCharacterInTransaction(tx: Tx, input: SwitchInput) {
  return bringCharacter(tx, input, true);
}

/** `place: false` leaves placing the row to the caller (answerSignup places it once, after the answer). */
async function bringCharacter(tx: Tx, input: SwitchInput, place: boolean) {
  const refuse = (status: Refusal['status'], reason: string): Refusal => ({ ok: false, status, reason });
  if (input.actor.role === 'social') return refuse(403, SIGNUP_REASONS.social);
  const raid = await tx.raid.findUnique({ where: { id: input.raidId } });
  if (!raid) return refuse(404, 'No such raid.');
  if (raid.templateId) await lockReserveTier(tx, raid.templateId);
  await lockRaidSlots(tx, raid.id);
  await tx.$queryRaw`SELECT "id" FROM "Signup" WHERE "raidId" = ${input.raidId} AND "userId" = ${input.userId} FOR UPDATE`;
  const signup = await tx.signup.findUnique({
    where: { raidId_userId: { raidId: input.raidId, userId: input.userId } },
    include: { character: { select: MAIN_CHARACTER.select }, user: { select: { role: true, rank: true, characters: MAIN_CHARACTER } } },
  });
  if (!signup || !signupAnswer(signup.response).eligible) return refuse(409, REASONS.notEligible);
  if (signup.user.role === 'SOCIAL') return refuse(403, SIGNUP_REASONS.social);
  const character = await tx.character.findFirst({ where: { id: input.characterId, userId: input.userId }, select: MAIN_CHARACTER.select });
  if (!character) return refuse(403, REASONS.notYourCharacter);
  const previous = characterBrought(signup);
  const removed: RemovedReserve[] = [];
  // A legacy null already bringing the main is a true no-op, even after the lock.
  if (previous?.id === character.id) {
    const role = previous.raidRole.toLowerCase() as Role;
    return { ok: true as const, character, removed, ...placement({ ...signup, response: signupAnswer(signup.response).response, role, rank: signup.user.rank }) };
  }
  const now = new Date();
  const status = raid.cancelledAt ? 'CANCELLED' : raid.startsAt.getTime() + raid.durationMin * 60_000 < now.getTime() ? 'DONE' : raid.status;
  const stop = raidClosed({ ...raid, status }, now, input.actor.role === 'officer' && input.officerOverride === true);
  if (stop) return stop;

  const before = place ? await ownRow(tx, raid.id, input.userId) : null;
  if (place && before?.response && input.goAhead && !input.goAhead.confirmed) {
    const refused = await needsGoAhead(tx, raid.id, before, before.response, { name: character.name, role: character.raidRole.toLowerCase() as Role });
    if (refused) return refused;
  }
  const where = { raidId: input.raidId, userId: input.userId };
  const reserves = await tx.reserve.findMany({ where, include: { item: { select: { name: true } } }, orderBy: { kind: 'asc' } });
  const hasTable = lootEnabled() && raid.templateId && reserves.length > 0
    && await tx.lootTableEntry.count({ where: { boss: { templateId: raid.templateId } } }) > 0;
  if (hasTable && raid.templateId) {
    const [blocked, limits, awards] = await Promise.all([
      blockedItemIds(raid.templateId, tx), winLimits(raid.templateId, tx), hrAwardsFor([character.id], tx),
    ]);
    for (const reserve of reserves) {
      const reason = hrBlocked(character.id, reserve.itemId, awards, [], winLimitOf(reserve.itemId, limits))
        ? REASONS.hrReceived : blocked.has(reserve.itemId) ? REASONS.itemBlocked : null;
      if (reason) removed.push({ kind: reserve.kind, itemId: reserve.itemId, itemName: reserve.item.name, reason });
    }
  }
  if (removed.length) await tx.reserve.deleteMany({ where: { ...where, itemId: { in: removed.map((r) => r.itemId) } } });
  await tx.reserve.updateMany({ where, data: { characterId: character.id } });
  await tx.signup.update({ where: { id: signup.id }, data: { characterId: character.id } });
  if (!place || !before) return { ok: true as const, character, removed, place: null, placement: null };
  const placed = await placeSignup(tx, raid.id, input.userId, before);
  const bars = (standing: Standing, role: string | null) => countsForBars([{ standing, response: before.response, role }]);
  const barsBefore = bars(before.standing, before.role), barsAfter = bars(placed.standing, character.raidRole.toLowerCase());
  if (raid.discordThreadId && (placed.changed || COMPOSITION_ROLES.some((role) => barsBefore[role] !== barsAfter[role]))) {
    await enqueue('raid.update', { raidId: raid.id }, tx);
  }
  return { ok: true as const, character, removed, place: placed.place, placement: placed.placement };
}

type Answered = Extract<Outcome, { ok: true }>;
type AnswerFields = { response: 'ACCEPT' | 'TENTATIVE' | 'ABSENT'; source: 'WEB' | 'DISCORD'; reason: string | null; setByUserId: string | null };
type AnswerInput = {
  raid: { id: string; templateId: string | null; discordThreadId: string | null };
  userId: string;
  /** The surface's sign-up rules, run under the member's lock. Where the row goes is placeSignup's. */
  decide: () => Outcome;
  fields: (outcome: Answered) => AnswerFields;
  /** A character the answer chooses; must be the member's. Null brings the default rule. */
  characterId: string | null;
  /** Also make `characterId` the member's default. Only the member themself sets it. */
  makeDefault?: boolean;
  /** Undo: change the answer only; the row's character stays and the default is not brought. */
  keepCharacter?: boolean;
  /** Said when `characterId` isn't the member's. */
  notOwned: string;
  actor: Actor;
  officerOverride?: boolean;
  /** The member's own change passes it; see GoAhead. */
  goAhead?: GoAhead;
};
export type AnswerResult =
  | { ok: true; outcome: Answered; characterId: string | null; removed: RemovedReserve[]; place: Place | null; placement: string | null }
  | { ok: false; status: number; reason: string; needsConfirm?: true };

class AnswerRefusal extends Error {
  constructor(readonly refusal: { ok: false; status: number; reason: string }) { super('Sign-up answer refused'); }
}

/** One answer per member and raid at a time, so the web and Discord can't interleave (#560). */
export async function lockSignup(tx: Tx, raidId: string, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('signup-answer'), hashtext(${`${raidId}:${userId}`}))`;
}

/**
 * Writes an Accept / Tentative / Absent from the web or Discord, then brings the chosen
 * character, or the default on a first Accept/Tentative (lib/signup-rules.ts), through
 * the switch above, and saves a new default, all in one transaction. The row then takes a
 * slot or waits on stand-by, and a slot it gave up fills (SYNC-SPEC §7). A refusal anywhere
 * rolls the answer back. Lock order: this sign-up's lock, the reserve tier, the raid's slots, the rows.
 */
export async function answerSignup(input: AnswerInput): Promise<AnswerResult> {
  const { raid, userId } = input;
  try {
    return await db.$transaction(async (tx) => {
      await lockSignup(tx, raid.id, userId);
      const outcome = input.decide();
      if (!outcome.ok) return outcome;
      const where = { raidId_userId: { raidId: raid.id, userId } };
      const row = await tx.signup.findUnique({ where, select: { response: true } });
      if (input.characterId && !await tx.character.findFirst({ where: { id: input.characterId, userId }, select: { id: true } })) {
        return { ok: false as const, status: 400, reason: input.notOwned };
      }
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { defaultCharacter: { select: { id: true, userId: true } }, characters: MAIN_CHARACTER } });
      const defaultId = user.defaultCharacter?.userId === userId ? user.defaultCharacter.id : null;
      const target = characterToBring(row ? signupAnswer(row.response).response : null, outcome.response, input.characterId, input.keepCharacter ? null : defaultId);
      if (target && raid.templateId) await lockReserveTier(tx, raid.templateId);
      await lockRaidSlots(tx, raid.id);
      const before = await ownRow(tx, raid.id, userId);
      if (input.goAhead && !input.goAhead.confirmed && before) {
        const brought = target ? await tx.character.findFirst({ where: { id: target, userId }, select: { name: true, raidRole: true } }) : null;
        const character = brought ? { name: brought.name, role: brought.raidRole.toLowerCase() as Role } : { name: before.characterName ?? '', role: before.role };
        const refused = await needsGoAhead(tx, raid.id, before, outcome.response, character);
        if (refused) return refused;
      }
      const fields = input.fields(outcome);
      const saved = await tx.signup.upsert({
        where, create: { raidId: raid.id, userId, characterId: user.characters[0]?.id ?? null, ...fields }, update: fields,
        include: { character: { select: MAIN_CHARACTER.select }, user: { select: { characters: MAIN_CHARACTER } } },
      });
      let characterId = characterBrought(saved)?.id ?? null;
      let removed: RemovedReserve[] = [];
      if (target && target !== characterId) {
        const switched = await bringCharacter(tx, { raidId: raid.id, userId, characterId: target, actor: input.actor, officerOverride: input.officerOverride }, false);
        if (!switched.ok) throw new AnswerRefusal(switched);
        characterId = switched.character.id;
        removed = switched.removed;
      }
      const placed = await placeSignup(tx, raid.id, userId, before);
      if (input.makeDefault && input.characterId) await tx.user.update({ where: { id: userId }, data: { defaultCharacterId: input.characterId } });
      if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id }, tx);
      return { ok: true as const, outcome, characterId, removed, place: placed.place, placement: placed.placement };
    }, { isolationLevel: 'ReadCommitted' });
  } catch (error) {
    if (error instanceof AnswerRefusal) return error.refusal;
    throw error;
  }
}
