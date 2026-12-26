import 'server-only';

import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import { COMPOSITION_ROLES, type CompositionRole, type Role, type WowClass } from '@/lib/design/class-colors';
import { lootEnabled } from '@/lib/flags';
import { blockedItemIds, lockReserveTier, winLimits } from '@/lib/loot-blocks';
import { hrAwardsFor, signupAnswer } from '@/lib/loot-data';
import { loadPair, pairRaidIds, reserveHomeId } from '@/lib/reserve-pair';
import { hrBlocked, REASONS, winLimitOf, type Refusal, type ReserveKind } from '@/lib/loot-rules';
import { enqueue } from '@/lib/outbox';
import { cantPlay } from '@/lib/class-roles';
import { answerEvent, coreCharacterToBring, coreGoAhead, endHold, heldSlots, holdState, placeCoreAnswer, roleChangeEvent, type CoreHold, type HoldEvent, type HoldSignup } from '@/lib/core-hold';
import { coreSlotOutcomes, coreSlotPost, coreSlotReason, queueOfficerPost, slotFreePost, slotFreeRoles, slotState, type EndedHold, type GivenSlot, type SlotState } from '@/lib/officer-thread';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { coreRoleWarning, coreWarning, goAheadWarning, LONGEST_RAID_MS, overlapWarning, placement, type CorePlace, type Place } from '@/lib/signup-placement';
import { characterToBring, countsForBars, raidClosed, REASONS as SIGNUP_REASONS, standbyOffRefusal, type Actor, type Outcome, type Standing } from '@/lib/signup-rules';
import { characterSlotRole, freeSlots, holdsSlot, nextInLine, nextQueuedAt, placeAnswer, signupRole, standbyLine, type ChosenRole, type QueueRow } from '@/lib/signup-slots';
import { toComposition, type Composition, type RaidResponse } from '@/lib/raids';

/**
 * The member's go-ahead (SYNC-SPEC §7, Go-ahead). Omitted: no check (officers, `/bench`, the
 * reserves save). Given and not confirmed: a change that gives up the member's slot is refused.
 */
export type GoAhead = { confirmed: boolean };
/**
 * `role`: the role to bring (SYNC-SPEC §4 and §7, Chosen role). Null, or the character's own role,
 * is the default and stores no choice. Omitted: another character brings its own role (on a
 * member's own switch, the held role when the own role is full, heldRoleKept); the character
 * already brought keeps the role it has.
 */
type SwitchInput = { raidId: string; userId: string; characterId: string; actor: Actor; officerOverride?: boolean; goAhead?: GoAhead; role?: CompositionRole | null };
/** A change refused for want of the go-ahead; `reason` is the warning text (§8). */
export type NeedsConfirm = { ok: false; status: 409; reason: string; needsConfirm: true; /** The warning is about an overlapping raid, not a slot given up (SYNC-SPEC §4). */ overlap?: true };
export type RemovedReserve = { kind: ReserveKind; itemId: number; itemName: string; reason: string };
type Tx = Prisma.TransactionClient;

/** Each raid's slots as its transaction's first lock found them, after lock-in only: what fillSlots compares against for the officers' `slot_free` post. */
const slotsBefore = new WeakMap<Tx, Map<string, SlotState | null>>();

/**
 * Slot changes for one raid happen one at a time (SYNC-SPEC §7: two Accepts for the last slot
 * end with one slot and one stand-by). Lock order everywhere: the member's sign-up lock
 * (`lockSignup`), the reserve tier lock, this raid slot lock, then the Raid row (an update or
 * `lockOpenRaid`), then the sign-up rows. A change to several raids takes every slot lock, by
 * ascending raid id, before any Raid row, also by ascending id (#657: the reverse order
 * deadlocks against lock-in, edits and roster settlement). Every slot change takes it before
 * changing anything, so the first lock in a transaction also notes a locked-in raid's slots as
 * they were before the change.
 */
export async function lockRaidSlots(tx: Tx, raidId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('raid-slots'), hashtext(${raidId}))`;
  const seen = slotsBefore.get(tx) ?? new Map<string, SlotState | null>();
  slotsBefore.set(tx, seen);
  if (seen.has(raidId)) return;
  const raid = await slotRaid(tx, raidId);
  if (!raid.lockedInAt) return void seen.set(raidId, null);
  const rows = await slotRows(tx, raidId);
  seen.set(raidId, slotState(toComposition(raid.requirements), await heldFor(tx, raidId, rows), rows));
}

const SLOT_ROW = {
  id: true, userId: true, standing: true, response: true, queuedAt: true, movedOffAt: true, chosenRole: true,
  character: { select: { id: true, name: true, class: true, spec: true, raidRole: true } },
  user: { select: { discordId: true, discordName: true, rank: true, inGuild: true, characters: { where: { isMain: true }, take: 1, select: { id: true, name: true, class: true, spec: true, raidRole: true } } } },
} as const;
/** A sign-up as the slot rules see it; `characterId` is the brought character's (the main by fallback), `name` the member's server display name. */
export type SlotRow = QueueRow & { userId: string; discordId: string; name: string; characterId: string | null; characterName: string | null; /** The stored choice `role` came from (signupRole). */ chosenRole: ChosenRole | null; /** The brought character's class (lower case) and spec, for notes that name them. */ characterClass?: WowClass | null; characterSpec?: string | null };
export type SlotRaid = { id: string; requirements: Prisma.JsonValue; startsAt: Date; status: string; cancelledAt: Date | null; discordThreadId: string | null; lockedInAt: Date | null; /** False: nothing fills from stand-by (SYNC-SPEC §7, Stand-by off). */ standbyAllowed: boolean };

function slotRow(s: Prisma.SignupGetPayload<{ select: typeof SLOT_ROW }>): SlotRow {
  const c = characterBrought(s);
  return {
    id: s.id, userId: s.userId, standing: s.standing, response: signupAnswer(s.response).response, role: signupRole(s.chosenRole, c), chosenRole: s.chosenRole,
    rank: s.user.rank, queuedAt: s.queuedAt, movedOffAt: s.movedOffAt, inGuild: s.user.inGuild, discordId: s.user.discordId, name: s.user.discordName, characterId: c?.id ?? null, characterName: c?.name ?? null,
    characterClass: c?.class ? (c.class.toLowerCase() as WowClass) : null, characterSpec: c?.spec ?? null,
  };
}
const ownRow = async (tx: Tx, raidId: string, userId: string) => {
  const s = await tx.signup.findUnique({ where: { raidId_userId: { raidId, userId } }, select: SLOT_ROW });
  return s ? slotRow(s) : null;
};
// One query at a time: a transaction's client runs them in turn.
export const slotRows = async (tx: Tx, raidId: string) => (await tx.signup.findMany({ where: { raidId }, select: SLOT_ROW })).map(slotRow);
/** A core row as the hold rules see it, with its id and its character's name. */
export type Held = CoreHold & { id: string; characterName: string };
/** The raid's core rows, each with its character's role now (SYNC-SPEC §7, Core characters). */
export const coreHolds = async (tx: Tx, raidId: string): Promise<Held[]> =>
  (await tx.raidCore.findMany({ where: { raidId }, select: { id: true, userId: true, characterId: true, releasedAt: true, character: { select: { name: true, raidRole: true } } } }))
    .map((c) => ({ id: c.id, userId: c.userId, characterId: c.characterId, releasedAt: c.releasedAt, role: c.character.raidRole.toLowerCase() as Role, characterName: c.character.name }));
/** Slots held for core characters per role, leaving out `exceptUserId`'s own hold when placing their answer. */
const heldFor = async (tx: Tx, raidId: string, rows: SlotRow[], exceptUserId?: string): Promise<Composition> => heldSlots(await coreHolds(tx, raidId), rows, exceptUserId);
export const slotRaid = (tx: Tx, raidId: string): Promise<SlotRaid> =>
  tx.raid.findUniqueOrThrow({ where: { id: raidId }, select: { id: true, requirements: true, startsAt: true, status: true, cancelledAt: true, discordThreadId: true, lockedInAt: true, standbyAllowed: true } });

/** A member's core row on a raid; null when none of their characters is core there. */
type OwnHold = Held;
const ownHold = async (tx: Tx, raidId: string, userId: string): Promise<OwnHold | null> => {
  const c = await tx.raidCore.findUnique({ where: { raidId_userId: { raidId, userId } }, select: { id: true, characterId: true, releasedAt: true, character: { select: { name: true, raidRole: true } } } });
  return c && { id: c.id, userId, characterId: c.characterId, releasedAt: c.releasedAt, role: c.character.raidRole.toLowerCase() as Role, characterName: c.character.name };
};
const corePlace = (hold: OwnHold | null, row: HoldSignup | null): CorePlace => hold && { characterName: hold.characterName, state: holdState(hold, row) };

/**
 * Ends a member's hold as lib/core-hold.ts endHold says for `event`, given their sign-up before
 * the change. Returns the hold as it then stands and, when it ended, its role, which the caller
 * fills (an unanswered hold's slot opens), and `ended` when it occupied a slot, which the caller
 * passes to fillSlots for the officers' `core_slot` post. Call under the raid slot lock.
 */
export async function endOwnHold<H extends Held>(tx: Tx, hold: H | null, before: HoldBefore | null, event: HoldEvent | null, lockedIn: boolean, now: Date): Promise<{ hold: H | null; freed: CompositionRole | null; ended: EndedHold | null }> {
  const end = hold && event ? endHold(hold, before, event, lockedIn) : null;
  if (!hold || !event || !end) return { hold, freed: null, ended: null };
  const ended = endedHold(hold, before, event);
  if ('remove' in end) {
    await tx.raidCore.delete({ where: { id: hold.id } });
    return { hold: null, freed: characterSlotRole(hold.role), ended };
  }
  await tx.raidCore.update({ where: { id: hold.id }, data: { releasedAt: now, releaseReason: end.release } });
  return { hold: { ...hold, releasedAt: now }, freed: characterSlotRole(hold.role), ended };
}

/** The member's sign-up before a hold event, with the role it counts in when the caller has it. */
type HoldBefore = HoldSignup & { role?: CompositionRole | null };

/**
 * The `core_slot` post's subject when `event` ends a hold that occupied a slot; null for a pending or ended hold, or lock-in,
 * which reports in its summary. An answered hold's slot is its sign-up's, in the role that counts in; an unanswered one is in the core character's own.
 */
export function endedHold(hold: Held, before: HoldBefore | null, event: HoldEvent): EndedHold | null {
  const state = holdState(hold, before);
  const reason = coreSlotReason(event);
  const role = state === 'answered' && before?.role !== undefined ? before.role : characterSlotRole(hold.role);
  return reason && (state === 'unanswered' || state === 'answered') ? { userId: hold.userId, characterName: hold.characterName, role, reason } : null;
}

/**
 * What a change tells the officers along with its fill: the holds it ended and the slots an officer gave.
 * `quietUserId`: a member the fill may move in who gets no "You're in", because the change's own message says so.
 */
export type SlotReport = { ended?: (EndedHold | null)[]; given?: GivenSlot[]; quietUserId?: string; /** Keep the freed slot open while still reporting it to officers. */ fill?: boolean };

/**
 * A fill (SYNC-SPEC §7, When a slot opens): each free slot in `roles` goes to the next in line,
 * who moves to the roster with a "You're in" job. From the raid's creation until its start,
 * never for a cancelled or finished one, nor while the raid has stand-by off. Updates `rows` as it goes. Then the officers' thread
 * hears of the change in the same transaction (SYNC-SPEC §8): a `core_slot` post for each hold in
 * `report.ended`, and after lock-in a `slot_free` post for each role the change left with a free
 * slot only an officer can fill.
 */
export async function fillSlots(tx: Tx, raid: SlotRaid, rows: SlotRow[], roles: (CompositionRole | null)[], now: Date, report: SlotReport = {}): Promise<number> {
  const open = !(raid.cancelledAt || raid.status === 'CANCELLED' || raid.status === 'DONE' || now.getTime() >= raid.startsAt.getTime());
  const ended = (report.ended ?? []).filter((e): e is EndedHold => e !== null);
  const before = slotsBefore.get(tx)?.get(raid.id) ?? null;
  if (!open && ended.length === 0) return 0;
  const requirements = toComposition(raid.requirements);
  // Moving rows in from stand-by changes no answer, so the held slots stay as they are.
  const held = await heldFor(tx, raid.id, rows);
  const given: GivenSlot[] = [...(report.given ?? [])];
  for (const role of open && report.fill !== false && raid.standbyAllowed ? new Set(roles) : []) {
    if (!role) continue;
    for (let next = nextInLine(rows, role); next && freeSlots(requirements, held, rows)[role] > 0; next = nextInLine(rows, role)) {
      await tx.signup.update({ where: { id: next.id }, data: { standing: 'ROSTER' } });
      next.standing = 'ROSTER';
      if (next.userId !== report.quietUserId) await enqueue('raid.slot.given', { raidId: raid.id, discordId: next.discordId, characterName: next.characterName, role, byOfficer: false }, tx);
      given.push({ row: next, role, byOfficer: false });
    }
  }
  const free = freeSlots(requirements, held, rows);
  for (const { hold, outcome, filledBy } of coreSlotOutcomes(ended, rows, given, free)) {
    await queueOfficerPost(tx, raid.id, coreSlotPost(hold, outcome, filledBy, raid.lockedInAt !== null));
  }
  if (open && before && raid.lockedInAt) {
    const after = slotState(requirements, held, rows);
    for (const role of slotFreeRoles(before, after)) await queueOfficerPost(tx, raid.id, slotFreePost(rows, role));
    // A second fill in this transaction compares with this one, so nothing posts twice.
    slotsBefore.get(tx)?.set(raid.id, after);
  }
  return given.length - (report.given?.length ?? 0);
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
 * `replacementUserId` (anyone on that role's stand-by, with "You're in") or, left out, stays
 * open. The officer explicitly decides when to fill it.
 * Moving someone already there changes nothing. Takes the raid slot lock.
 */
export async function moveSignup(tx: Tx, input: { raidId: string; userId: string; standing: Standing; replacementUserId: string | null }): Promise<MoveResult> {
  await lockRaidSlots(tx, input.raidId);
  const raid = await slotRaid(tx, input.raidId);
  if (raid.cancelledAt || raid.status === 'DONE' || raid.status === 'CANCELLED') return { ok: false, status: 409, reason: MOVE_REASONS.over };
  const rows = await slotRows(tx, input.raidId);
  const row = rows.find((r) => r.userId === input.userId);
  // An unanswered core holder holds a slot without answering, and may have no row at all.
  const hold = input.standing === 'BENCH' ? await ownHold(tx, raid.id, input.userId) : null;
  const unansweredHold = hold && (!row || !holdsSlot(row)) && holdState(hold, row ?? null) === 'unanswered' ? hold : null;
  if (!row && !unansweredHold) return { ok: false, status: 404, reason: MOVE_REASONS.noRow };
  const giveSlot = async (to: SlotRow): Promise<GivenSlot> => {
    await tx.signup.update({ where: { id: to.id }, data: { standing: 'ROSTER', movedOffAt: null } });
    to.standing = 'ROSTER';
    to.movedOffAt = null;
    await enqueue('raid.slot.given', { raidId: raid.id, discordId: to.discordId, characterName: to.characterName, role: to.role, byOfficer: true }, tx);
    return { row: to, role: to.role, byOfficer: true };
  };
  if (input.standing === 'ROSTER') {
    if (!row) return { ok: false, status: 404, reason: MOVE_REASONS.noRow };
    if (row.standing === 'ROSTER') return { ok: true, changed: false };
    await giveSlot(row);
    return { ok: true, changed: true };
  }
  if (unansweredHold) return moveUnansweredHold(tx, raid, rows, row, unansweredHold, input.replacementUserId, giveSlot);
  if (!row) return { ok: false, status: 404, reason: MOVE_REASONS.noRow };
  if (!holdsSlot(row)) {
    if (row.standing === 'BENCH') return { ok: true, changed: false };
    return { ok: false, status: 409, reason: MOVE_REASONS.notAnswered };
  }
  const role = row.role;
  const replacement = input.replacementUserId ? standbyLine(rows, role).find((r) => r.userId === input.replacementUserId) : null;
  if (input.replacementUserId && !replacement) return { ok: false, status: 409, reason: MOVE_REASONS.replacement };
  const now = new Date();
  await tx.signup.update({ where: { id: row.id }, data: { standing: 'BENCH', movedOffAt: now } });
  // Moving off a core member ends their hold (SYNC-SPEC §7).
  const { freed, ended } = await endOwnHold(tx, await ownHold(tx, raid.id, row.userId), row, 'officer', raid.lockedInAt !== null, now);
  row.standing = 'BENCH';
  row.movedOffAt = now;
  await enqueue('raid.standby.moved', { raidId: raid.id, discordId: row.discordId, characterName: row.characterName, role }, tx);
  const given = replacement ? [await giveSlot(replacement)] : [];
  await fillSlots(tx, raid, rows, replacement ? [freed] : [role, freed], now, { ended: [ended], given, fill: false });
  return { ok: true, changed: true };
}

/**
 * Moving an unanswered core holder to stand-by: their hold ends (`OFFICER`) and the slot goes to
 * the replacement or remains open. Their answer stays empty, so they get no "moved to stand-by" message
 * (they aren't on stand-by); the row, made if they had none, keeps `movedOffAt` so they are never
 * moved back automatically, as for a withdrawn answer. Call under the raid slot lock.
 */
async function moveUnansweredHold(tx: Tx, raid: SlotRaid, rows: SlotRow[], row: SlotRow | undefined, hold: Held, replacementUserId: string | null, giveSlot: (to: SlotRow) => Promise<GivenSlot>): Promise<MoveResult> {
  const role = characterSlotRole(hold.role);
  const replacement = replacementUserId ? standbyLine(rows, role).find((r) => r.userId === replacementUserId) : null;
  if (replacementUserId && !replacement) return { ok: false, status: 409, reason: MOVE_REASONS.replacement };
  const now = new Date();
  if (row) await tx.signup.update({ where: { id: row.id }, data: { movedOffAt: now } });
  else await tx.signup.create({ data: { raidId: raid.id, userId: hold.userId, standing: 'ROSTER', response: null, source: 'WEB', movedOffAt: now } });
  const { freed, ended } = await endOwnHold(tx, hold, row ?? null, 'officer', raid.lockedInAt !== null, now);
  if (row) row.movedOffAt = now;
  const given = replacement ? [await giveSlot(replacement)] : [];
  await fillSlots(tx, raid, rows, [freed], now, { ended: [ended], given, fill: false });
  return { ok: true, changed: true };
}

export type RemoveResult = { ok: true; removed: boolean } | { ok: false; status: 409; reason: string };

/**
 * An officer's removal (SYNC-SPEC §7, Officers), until the raid is marked done: the member's
 * sign-up, their reserves and their core entry on this raid go (the series' list and other raids
 * are untouched), quietly. A shared pair's reserves are the pair's: they go only when the member has no
 * sign-up left on the other night. A slot they held stays open, and an occupying core
 * hold gets the officers' `core_slot` post (`removed`). Nothing on the raid: `removed: false`.
 * Takes the member's sign-up lock, the reserve tier lock and the raid slot lock, in that order.
 */
export async function removeSignup(tx: Tx, input: { raidId: string; userId: string }): Promise<RemoveResult> {
  await lockSignup(tx, input.raidId, input.userId);
  const { templateId } = await tx.raid.findUniqueOrThrow({ where: { id: input.raidId }, select: { templateId: true } });
  if (templateId) await lockReserveTier(tx, templateId);
  await lockRaidSlots(tx, input.raidId);
  const raid = await slotRaid(tx, input.raidId);
  if (raid.cancelledAt || raid.status === 'DONE' || raid.status === 'CANCELLED') return { ok: false, status: 409, reason: MOVE_REASONS.over };
  const rows = await slotRows(tx, raid.id);
  const row = rows.find((r) => r.userId === input.userId) ?? null;
  const hold = await ownHold(tx, raid.id, input.userId);
  if (!row && !hold) return { ok: true, removed: false };
  const now = new Date();
  const { freed, ended } = await endOwnHold(tx, hold, row, 'removed', raid.lockedInAt !== null, now);
  if (row) await tx.signup.delete({ where: { id: row.id } });
  // A shared pair's picks are the pair's: they stay while the member is still signed up on the other night.
  const pair = await loadPair(raid.id, tx);
  const stillOn = pair?.shared ? await tx.signup.count({ where: { raidId: { in: pairRaidIds(pair).filter((id) => id !== raid.id) }, userId: input.userId } }) : 0;
  if (stillOn === 0) await tx.reserve.deleteMany({ where: { raidId: pair?.homeId ?? raid.id, userId: input.userId } });
  const left = rows.filter((r) => r !== row);
  await fillSlots(tx, raid, left, [row && holdsSlot(row) ? row.role : null, freed], now, { ended: [ended], fill: false });
  if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id }, tx);
  return { ok: true, removed: true };
}

/**
 * The overlap go-ahead (SYNC-SPEC §7, Go-ahead): the refusal when a first Accept or Tentative, or
 * one after Absent, lands on a raid that overlaps another the member holds an active core slot in
 * (not cancelled; touching ends don't overlap). Call under the raid slot lock before any write.
 */
async function needsOverlapGoAhead(tx: Tx, raid: { id: string; startsAt: Date; durationMin: number }, userId: string, before: SlotRow | null, hold: OwnHold | null, response: RaidResponse): Promise<NeedsConfirm | null> {
  if (response === 'absent' || before?.response === 'accept' || before?.response === 'tentative' || (hold && !hold.releasedAt)) return null;
  const start = raid.startsAt.getTime();
  const elsewhere = await tx.raidCore.findMany({
    where: { userId, releasedAt: null, raid: { id: { not: raid.id }, cancelledAt: null, startsAt: { gt: new Date(start - LONGEST_RAID_MS), lt: new Date(start + raid.durationMin * 60_000) } } },
    select: { raid: { select: { name: true, startsAt: true, durationMin: true } } },
    orderBy: { raid: { startsAt: 'asc' } },
  });
  const others = elsewhere.map((e) => e.raid).filter((o) => o.startsAt.getTime() + o.durationMin * 60_000 > start);
  return others.length ? { ok: false, status: 409, reason: overlapWarning(others), needsConfirm: true, overlap: true } : null;
}

/**
 * The go-ahead check: the refusal when this change, placed as placeSignup will place it, gives up
 * the core slot `hold` occupies or the slot `before` holds. Call under the raid slot lock with the
 * row and hold before the change, before any write, so a refusal changes nothing.
 */
async function needsGoAhead(tx: Tx, raidId: string, before: SlotRow | null, hold: OwnHold | null, response: RaidResponse, character: Brought): Promise<NeedsConfirm | null> {
  const core = hold && coreGoAhead(hold, before, { response, characterId: character.id });
  if (hold && core) return { ok: false, status: 409, reason: coreWarning(core, hold.characterName, character.name), needsConfirm: true };
  if (!before || !holdsSlot(before) || !before.role) return null;
  const free = await freeFor(tx, raidId, before.userId, character.role);
  if (hold && character.role && roleChangeEvent(hold, before, { characterId: character.id, role: character.role, free })) {
    return { ok: false, status: 409, reason: coreRoleWarning(hold.characterName, character.role), needsConfirm: true };
  }
  const standing = (hold && placeCoreAnswer(hold, { response, characterId: character.id })) ?? placeAnswer({ response, rank: before.rank, role: character.role, current: before, free });
  const reason = goAheadWarning({ before, response, standing, character });
  return reason ? { ok: false, status: 409, reason, needsConfirm: true } : null;
}

/**
 * A member's own switch to another character with no role asked for (SYNC-SPEC §4 and §7, Chosen
 * role): the role the sign-up counts in now, when the new character's own role is full so the
 * switch would give up the slot `before` holds, and the new character can play it. Otherwise null,
 * and the switch brings the character's own role. Call under the raid slot lock, before any write.
 */
async function heldRoleKept(tx: Tx, raidId: string, before: SlotRow | null, hold: OwnHold | null, character: { id: string; name: string; class: string; raidRole: string }): Promise<CompositionRole | null> {
  const held = before?.response && holdsSlot(before) ? before.role : null;
  const own = characterSlotRole(character.raidRole.toLowerCase() as Role);
  if (!before?.response || !held || held === own || cantPlay(character, held)) return null;
  const free = await freeFor(tx, raidId, before.userId, own);
  const standing = (hold && placeCoreAnswer(hold, { response: before.response, characterId: character.id }))
    ?? placeAnswer({ response: before.response, rank: before.rank, role: own, current: before, free });
  return standing === 'BENCH' ? held : null;
}

/** The character a change brings, as the go-ahead sees it: the role it counts in, and whether that is a role-only change or a chosen role (goAheadWarning). */
type Brought = { id: string | null; name: string; role: CompositionRole | null; roleOnly?: boolean; chosen?: boolean };

/** Free slots in `role`, not counting `userId`'s own row or hold. Call under the raid slot lock. */
async function freeFor(tx: Tx, raidId: string, userId: string, role: CompositionRole | null): Promise<number> {
  if (!role) return 0;
  const raid = await slotRaid(tx, raidId);
  const rows = await slotRows(tx, raidId);
  return freeSlots(toComposition(raid.requirements), await heldFor(tx, raidId, rows, userId), rows.filter((r) => r.userId !== userId))[role];
}

/**
 * Places a member's row after their own answer or switch (placeCoreAnswer for the core character
 * while the hold is active, otherwise placeAnswer; nextQueuedAt) and fills any slot it gave up,
 * `freed` included (a hold that ended). Call under the raid slot lock, with the row as it stood
 * before the change (null for a new one) and the hold after it. `movedOffAt` is left alone.
 * `byOfficer`: an officer's change to someone else's sign-up, which bumps nobody (SYNC-SPEC §7,
 * Chosen role): a slot holder keeps the slot, even past the role's number, and anyone else waits
 * for the fill, which tells them nothing (the officer's change sends its own message).
 */
async function placeSignup(tx: Tx, raidId: string, userId: string, before: SlotRow | null, hold: OwnHold | null, freed: CompositionRole | null, ended: EndedHold | null, byOfficer = false, fill = !byOfficer) {
  const now = new Date();
  const raid = await slotRaid(tx, raidId);
  const rows = await slotRows(tx, raidId);
  const own = rows.find((r) => r.userId === userId);
  if (!own?.response) throw new Error('placeSignup needs an answered row');
  const role = own.role;
  const free = role && !byOfficer ? freeSlots(toComposition(raid.requirements), await heldFor(tx, raidId, rows, userId), rows.filter((r) => r !== own))[role] : 0;
  const standing = (hold && placeCoreAnswer(hold, { response: own.response, characterId: own.characterId }))
    ?? (byOfficer ? (before && holdsSlot(before) ? 'ROSTER' : 'BENCH') : placeAnswer({ response: own.response, rank: own.rank, role: own.role, current: before, free }));
  const queuedAt = nextQueuedAt(before, { response: own.response, role: own.role }, now);
  if (standing !== own.standing || queuedAt?.getTime() !== own.queuedAt?.getTime()) {
    await tx.signup.update({ where: { id: own.id }, data: { standing, queuedAt } });
  }
  own.standing = standing;
  own.queuedAt = queuedAt;
  // A hold answered in another role leaves its core character's own role, held until now, to fill.
  const filled = await fillSlots(tx, raid, rows, [before?.role ?? null, role, freed, hold && characterSlotRole(hold.role)], now, { ended: [ended], fill, ...(byOfficer && { quietUserId: userId }) });
  return { standing, changed: standing !== before?.standing || filled > 0, ...placement({ ...own, standbyAllowed: raid.standbyAllowed }, corePlace(hold, own)) };
}

/**
 * Withdrawing an answer (SYNC-SPEC §7): a core member's row goes back to ROSTER with no answer;
 * anyone else's row goes, an officer's move-off included, so nobody who isn't core is left
 * unanswered (§14). A core hold stays, unanswered again, before lock-in and ends (`NO_ANSWER`) after it.
 * A slot it held fills.
 * Call under the member's sign-up lock.
 */
export async function withdrawSignup(tx: Tx, raidId: string, userId: string, setByUserId: string | null) {
  await lockRaidSlots(tx, raidId);
  const before = await ownRow(tx, raidId, userId);
  if (!before) return;
  const hold = await ownHold(tx, raidId, userId);
  if (hold) {
    await tx.signup.update({ where: { id: before.id }, data: { standing: 'ROSTER', response: null, reason: null, setByUserId, source: 'WEB' } });
  } else {
    await tx.signup.delete({ where: { id: before.id } });
  }
  const raid = await slotRaid(tx, raidId);
  const now = new Date();
  const { freed, ended } = await endOwnHold(tx, hold, before, 'withdrew', raid.lockedInAt !== null, now);
  // Called even when no slot opened: leaving stand-by can leave a role only an officer can fill.
  await fillSlots(tx, raid, await slotRows(tx, raidId), [holdsSlot(before) ? before.role : null, freed], now, { ended: [ended], ...(setByUserId && { fill: false }) });
}

/** Standalone entry point. Call the transaction form when composing with a reserve save. */
export async function switchCharacter(input: SwitchInput) {
  return db.$transaction((tx) => switchCharacterInTransaction(tx, input), { isolationLevel: 'ReadCommitted' });
}

/**
 * Caller authorizes the target user. Use READ COMMITTED; acquire the tier lock before
 * any reserve reads/writes, including in callers composing a save. Refusals write nothing.
 * The sign-up row lock also serializes switches on raids without a loot tier. The switch
 * places the row in the role it then counts in and fills a slot it gives up (SYNC-SPEC §7).
 * `officerOverride` is an officer changing someone else's sign-up (SYNC-SPEC §7, Chosen role):
 * until the start, after sign-ups close too, bumping nobody, keeping a core hold on a role-only
 * change, and queuing one `raid.signup.changed` for a real change.
 */
export async function switchCharacterInTransaction(tx: Tx, input: SwitchInput) {
  return bringCharacter(tx, input, true);
}

/** `place: false` leaves placing the row to the caller (answerSignup places it once, after the answer). */
async function bringCharacter(tx: Tx, input: SwitchInput, place: boolean) {
  const refuse = (status: Refusal['status'] | 400, reason: string) => ({ ok: false as const, status, reason });
  if (input.actor.role === 'social') return refuse(403, SIGNUP_REASONS.social);
  const raid = await tx.raid.findUnique({ where: { id: input.raidId } });
  if (!raid) return refuse(404, 'No such raid.');
  // A role the class can't play is refused before any state check (SYNC-SPEC §4, Chosen role).
  if (input.role) {
    const asked = await tx.character.findFirst({ where: { id: input.characterId, userId: input.userId }, select: MAIN_CHARACTER.select });
    const cant = asked && cantPlay(asked, input.role);
    if (cant) return refuse(400, cant);
  }
  if (raid.templateId) await lockReserveTier(tx, raid.templateId);
  await lockRaidSlots(tx, raid.id);
  await tx.$queryRaw`SELECT "id" FROM "Signup" WHERE "raidId" = ${input.raidId} AND "userId" = ${input.userId} FOR UPDATE`;
  const signup = await tx.signup.findUnique({
    where: { raidId_userId: { raidId: input.raidId, userId: input.userId } },
    include: { character: { select: MAIN_CHARACTER.select }, user: { select: { role: true, rank: true, discordId: true, characters: MAIN_CHARACTER } } },
  });
  if (!signup || !signupAnswer(signup.response).eligible) return refuse(409, REASONS.notEligible);
  if (signup.user.role === 'SOCIAL') return refuse(403, SIGNUP_REASONS.social);
  const character = await tx.character.findFirst({ where: { id: input.characterId, userId: input.userId }, select: MAIN_CHARACTER.select });
  if (!character) return refuse(403, REASONS.notYourCharacter);
  // Checked again on the character read under the lock a class edit also takes (#757).
  const cant = input.role ? cantPlay(character, input.role) : null;
  if (cant) return refuse(400, cant);
  const previous = characterBrought(signup);
  const removed: RemovedReserve[] = [];
  const hold = place ? await ownHold(tx, raid.id, input.userId) : null;
  const same = previous?.id === character.id;
  // The choice belongs to the brought character (SYNC-SPEC §7, Chosen role): another character
  // starts on its own role unless one is asked for, and the character's own role stores no choice.
  const own = characterSlotRole(character.raidRole.toLowerCase() as Role);
  let chosen: ChosenRole | null = input.role === undefined ? (same ? signup.chosenRole : null)
    : input.role === null || input.role === own ? null : (input.role.toUpperCase() as ChosenRole);
  let role = signupRole(chosen, character);
  let roleChosen = chosen !== null && cantPlay(character, chosen.toLowerCase() as CompositionRole) === null;
  // The same character in the role it counts in now changes nothing, even after the lock (a legacy
  // null already bringing the main included). Choosing the default entry clears a stored choice.
  if (same && role === signupRole(signup.chosenRole, previous)) {
    if (input.role !== undefined && chosen !== signup.chosenRole) await tx.signup.update({ where: { id: signup.id }, data: { chosenRole: chosen } });
    const response = signupAnswer(signup.response).response;
    return { ok: true as const, character, removed, role, roleChosen, ...placement({ ...signup, response, role, rank: signup.user.rank, standbyAllowed: raid.standbyAllowed }, corePlace(hold, { userId: input.userId, response, characterId: character.id })) };
  }
  const now = new Date();
  const status = raid.cancelledAt ? 'CANCELLED' : raid.startsAt.getTime() + raid.durationMin * 60_000 < now.getTime() ? 'DONE' : raid.status;
  const officer = input.actor.role === 'officer' && input.officerOverride === true;
  const stop = raidClosed({ ...raid, status }, now, officer);
  if (stop) return stop;
  // An officer's change to someone else's sign-up; an answer for them (place: false) places the row itself.
  const byOfficer = place && officer;
  if (byOfficer && now.getTime() >= raid.startsAt.getTime()) return refuse(409, SIGNUP_REASONS.started);

  const before = place ? await ownRow(tx, raid.id, input.userId) : null;
  // A member's own switch keeps the held role rather than give up the slot for the own role.
  const kept = !same && input.role === undefined && !byOfficer ? await heldRoleKept(tx, raid.id, before, hold, character) : null;
  if (kept) {
    chosen = kept.toUpperCase() as ChosenRole;
    role = kept;
    roleChosen = true;
  }
  if (place && before?.response && input.goAhead && !input.goAhead.confirmed) {
    const refused = await needsGoAhead(tx, raid.id, before, hold, before.response, { id: character.id, name: character.name, role, roleOnly: same, chosen: !same && roleChosen });
    if (refused) return refused;
  }
  // A role-only change never touches loot reserves (SYNC-SPEC §7, Chosen role).
  if (!same) await moveReserves(tx, raid, input.userId, character.id, removed);
  // Choosing a role on a sign-up with no saved character saves the main with it.
  await tx.signup.update({ where: { id: signup.id }, data: { characterId: character.id, chosenRole: chosen } });
  if (!place || !before) return { ok: true as const, character, removed, role, roleChosen, place: null, placement: null };
  // Switching away from the core character ends the hold (SWITCHED), as does a confirmed change of
  // its role into a full one, never an officer's; switching to it makes a pending hold occupy.
  const event = hold && before.response ? answerEvent(hold, { response: before.response, characterId: character.id })
    ?? (byOfficer ? null : roleChangeEvent(hold, before, { characterId: character.id, role, free: await freeFor(tx, raid.id, input.userId, role) })) : null;
  const ended = await endOwnHold(tx, hold, before, event, raid.lockedInAt !== null, now);
  const placed = await placeSignup(tx, raid.id, input.userId, before, ended.hold, ended.freed, ended.ended && event === 'role_changed' ? { ...ended.ended, toRole: role } : ended.ended, byOfficer);
  if (byOfficer) {
    await enqueue('raid.signup.changed', {
      raidId: raid.id, discordId: signup.user.discordId, characterId: character.id, characterName: character.name, role, place: placed.place,
      slotGiven: before.standing === 'BENCH' && placed.place === 'roster', removedReserves: removed.map(({ kind, itemName, reason }) => ({ kind, itemName, reason })),
    }, tx);
  }
  const bars = (standing: Standing, role: CompositionRole | null) => countsForBars([{ standing, response: before.response, role }]);
  const barsBefore = bars(before.standing, before.role), barsAfter = bars(placed.standing, role);
  if (raid.discordThreadId && (placed.changed || COMPOSITION_ROLES.some((r) => barsBefore[r] !== barsAfter[r]))) {
    await enqueue('raid.update', { raidId: raid.id }, tx);
  }
  return { ok: true as const, character, removed, role, roleChosen, place: placed.place, placement: placed.placement };
}

/**
 * Moves the member's reserves on this raid to `characterId` by the shared reserve rule, first
 * removing (and adding to `removed`) those it can't take. Call under the reserve tier lock.
 */
async function moveReserves(tx: Tx, raid: { id: string; templateId: string | null }, userId: string, characterId: string, removed: RemovedReserve[]) {
  const where = { raidId: await reserveHomeId(raid.id, tx), userId };
  const reserves = await tx.reserve.findMany({ where, include: { item: { select: { name: true } } }, orderBy: { kind: 'asc' } });
  const hasTable = lootEnabled() && raid.templateId && reserves.length > 0
    && await tx.lootTableEntry.count({ where: { boss: { templateId: raid.templateId } } }) > 0;
  if (hasTable && raid.templateId) {
    const [blocked, limits, awards] = await Promise.all([
      blockedItemIds(raid.templateId, tx), winLimits(raid.templateId, tx), hrAwardsFor([characterId], tx),
    ]);
    for (const reserve of reserves) {
      const reason = hrBlocked(characterId, reserve.itemId, awards, [], winLimitOf(reserve.itemId, limits))
        ? REASONS.hrReceived : blocked.has(reserve.itemId) ? REASONS.itemBlocked : null;
      if (reason) removed.push({ kind: reserve.kind, itemId: reserve.itemId, itemName: reserve.item.name, reason });
    }
  }
  if (removed.length) await tx.reserve.deleteMany({ where: { ...where, itemId: { in: removed.map((r) => r.itemId) } } });
  await tx.reserve.updateMany({ where, data: { characterId } });
}

type Answered = Extract<Outcome, { ok: true }>;
type AnswerFields = { response: 'ACCEPT' | 'TENTATIVE' | 'ABSENT'; source: 'WEB' | 'DISCORD'; reason: string | null; setByUserId: string | null };
export type AnswerInput = {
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
  | { ok: false; status: number; reason: string; needsConfirm?: true; overlap?: true };

class AnswerRefusal extends Error {
  constructor(readonly refusal: { ok: false; status: number; reason: string }) { super('Sign-up answer refused'); }
}
/** The member's core hold changed between choosing the character and taking the slot lock. */
export class HoldChanged extends Error {
  constructor() { super('Core hold changed during the answer'); }
}
export const HOLD_CHANGED = "The raid's core list changed while you answered. Try again.";

/** One answer per member and raid at a time, so the web and Discord can't interleave (#560). */
export async function lockSignup(tx: Tx, raidId: string, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('signup-answer'), hashtext(${`${raidId}:${userId}`}))`;
}

/**
 * Writes an Accept / Tentative / Absent from the web or Discord, then brings the chosen
 * character, else the core character while the member's hold is active, else the default on a
 * first Accept/Tentative (lib/signup-rules.ts), through the switch above, and saves a new
 * default, all in one transaction. A Decline or another character ends the hold. The row then
 * takes a slot or waits on stand-by, and a slot it gave up fills (SYNC-SPEC §7). A refusal anywhere
 * rolls the answer back. Lock order: this sign-up's lock, the reserve tier, the raid's slots, the rows.
 */
export async function answerSignup(input: AnswerInput): Promise<AnswerResult> {
  // An officer's core-list edit landing between the character choice and the slot lock runs the answer again.
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const prepared = await prepareAnswerSignup(tx, input);
        return prepared.ok ? answerSignupInTransaction(tx, prepared) : prepared;
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      if (error instanceof HoldChanged && attempt < 3) continue;
      if (error instanceof HoldChanged) return { ok: false, status: 409, reason: HOLD_CHANGED };
      throw error;
    }
  }
}

const executeAnswer = Symbol('execute prepared sign-up answer');
/** Opaque, bound to the transaction that prepared it; execute before releasing its locks. */
export type PreparedAnswer = { ok: true; outcome: Answered; [executeAnswer]: (tx: Tx) => Promise<AnswerResult> };
export type AnswerPreparation = PreparedAnswer | Extract<AnswerResult, { ok: false }>;

/**
 * Read and check an answer without writing. Takes the same locks as answerSignup, in the
 * same order. Multi-raid callers must acquire ALL signup locks, reserve-tier locks, then
 * slot locks in sorted order before preparing either answer. Prepare and execute use the
 * same transaction; do not change the prepared member/raid between them. A core edit racing
 * the initial choice throws HoldChanged, so an outer caller must retry the whole transaction.
 */
export async function prepareAnswerSignup(tx: Tx, input: AnswerInput): Promise<AnswerPreparation> {
  const { raid, userId } = input;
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
  // An active core hold brings the core character, ahead of the default (SYNC-SPEC §7, Core characters).
  const coreId = input.keepCharacter ? null : coreCharacterToBring(await ownHold(tx, raid.id, userId), outcome.response, input.characterId);
  const target = coreId ?? characterToBring(row ? signupAnswer(row.response).response : null, outcome.response, input.characterId, input.keepCharacter ? null : defaultId);
  if (target && raid.templateId) await lockReserveTier(tx, raid.templateId);
  await lockRaidSlots(tx, raid.id);
  // Read again under the slot lock, which core-list edits take too: the choice above stands only if it still holds.
  const hold = await ownHold(tx, raid.id, userId);
  if ((input.keepCharacter ? null : coreCharacterToBring(hold, outcome.response, input.characterId)) !== coreId) throw new HoldChanged();
  const before = await ownRow(tx, raid.id, userId);
  // Read under the slot lock, which an edit of the setting takes too.
  const { standbyAllowed } = await tx.raid.findUniqueOrThrow({ where: { id: raid.id }, select: { standbyAllowed: true } });
  const coreOnly = standbyOffRefusal(standbyAllowed, outcome.response, { coreEntry: hold !== null, previous: before?.response ?? null, officerOverride: input.officerOverride === true });
  if (coreOnly) return coreOnly;
  if (input.goAhead && !input.goAhead.confirmed && (before || hold)) {
    const broughtId = target ?? before?.characterId ?? user.characters[0]?.id ?? null;
    const brought = broughtId ? await tx.character.findFirst({ where: { id: broughtId, userId }, select: { id: true, name: true, class: true, raidRole: true } }) : null;
    // Another character than the one brought starts on its own role (the switch clears the choice).
    const character = brought ? { id: brought.id, name: brought.name, role: signupRole(brought.id === before?.characterId ? before.chosenRole : null, brought) } : { id: null, name: '', role: null };
    const refused = await needsGoAhead(tx, raid.id, before, hold, outcome.response, character);
    if (refused) return refused;
  }
  if (input.goAhead && !input.goAhead.confirmed) {
    const refused = await needsOverlapGoAhead(tx, await tx.raid.findUniqueOrThrow({ where: { id: raid.id }, select: { id: true, startsAt: true, durationMin: true } }), userId, before, hold, outcome.response);
    if (refused) return refused;
  }
  let executed = false;
  return { ok: true, outcome, [executeAnswer]: async (executionTx) => {
    if (executionTx !== tx) throw new Error('Execute the answer in the transaction that prepared it.');
    if (executed) throw new Error('A prepared answer can only be executed once.');
    executed = true;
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
    // A Decline or another character ends the hold (DECLINED, SWITCHED); its slot fills.
    const ended = await endOwnHold(tx, hold, before, hold && answerEvent(hold, { response: outcome.response, characterId }), false, new Date());
    const placed = await placeSignup(tx, raid.id, userId, before, ended.hold, ended.freed, ended.ended, false, !input.officerOverride);
    if (input.makeDefault && input.characterId) await tx.user.update({ where: { id: userId }, data: { defaultCharacterId: input.characterId } });
    if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id }, tx);
    return { ok: true as const, outcome, characterId, removed, place: placed.place, placement: placed.placement };
  } };
}

/**
 * Execute one prepared answer, rolling back only its writes on a rule refusal. Sequential
 * calls in one outer transaction are supported; unexpected errors still throw so the caller
 * can roll the whole transaction back. No HTTP mapping or nested transaction is involved.
 */
export async function answerSignupInTransaction(tx: Tx, prepared: PreparedAnswer): Promise<AnswerResult> {
  const snapshot = slotsBefore.get(tx);
  const before = snapshot && new Map(snapshot);
  await tx.$executeRaw`SAVEPOINT signup_answer`;
  try {
    const result = await prepared[executeAnswer](tx);
    await tx.$executeRaw`RELEASE SAVEPOINT signup_answer`;
    return result;
  } catch (error) {
    try {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT signup_answer`;
      await tx.$executeRaw`RELEASE SAVEPOINT signup_answer`;
    } catch (cleanupError) {
      // Preserve unexpected errors (e.g. a timeout closing the transaction). A rule refusal
      // cannot be returned as success when cleanup failed: the outer transaction must abort.
      throw error instanceof AnswerRefusal ? cleanupError : error;
    } finally {
      if (before) slotsBefore.set(tx, before);
      else slotsBefore.delete(tx);
    }
    if (error instanceof AnswerRefusal) return error.refusal;
    throw error;
  }
}
