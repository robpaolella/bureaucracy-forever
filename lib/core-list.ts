import 'server-only';

/**
 * Setting a raid's core list (SYNC-SPEC §7, Core characters; decision 12, critique findings 5 and
 * 9): the checks on the characters, the warnings the reply carries, and what adding or removing
 * a character does to its member's sign-up. The rules are pure and unit-tested; `editCoreList`
 * applies them in the edit's transaction, so every "You're in" commits with the change.
 */
import { fillSlots, lockRaidSlots, slotRaid, slotRows, type SlotRow } from '@/lib/character-switch';
import type { EndedHold, GivenSlot } from '@/lib/officer-thread';
import { endHold, holdState, type CoreHold, type CoreRelease, type HoldSignup } from '@/lib/core-hold';
import { GUILD_TIMEZONE } from '@/lib/config';
import { compositionRole, type CompositionRole, type Role } from '@/lib/design/class-colors';
import type { Prisma } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';
import type { Composition } from '@/lib/raids';
import type { Standing } from '@/lib/signup-rules';
import { characterSlotRole } from '@/lib/signup-slots';
import { formatClock, formatShortDate } from '@/lib/time';

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, 'character' | 'raidCore'>;

/** A character picked for a core list, with its owner. Only a member who can answer can be core. */
export type CoreCandidate = { id: string; name: string; userId: string; ownerName: string; role: Role; canSignUp: boolean };

/** A warning in the reply: the save went through, and the form shows it (#621). */
export type CoreWarning =
  | { kind: 'overlap'; characterId: string; raidId: string; message: string }
  | { kind: 'over'; role: CompositionRole; message: string }
  | { kind: 'other_character' | 'declined' | 'after_lock_in' | 'tentative_removed'; characterId: string; message: string };

const ROLES: Record<CompositionRole, string> = { tank: 'Tanks', healer: 'Healers', dps: 'DPS' };

export const CORE_REASONS = {
  missing: "One of those characters isn't on the roster any more. Pick the core members again.",
  cantSignUp: (c: CoreCandidate) => `${c.name} can't be core: ${c.ownerName} can't sign up for raids.`,
  twoPerMember: (a: CoreCandidate, b: CoreCandidate) => `${a.name} and ${b.name} are both ${a.ownerName}'s characters. Pick one character per member.`,
};

/** The refusal for a core list, or null: every character exists, its owner can answer, and one per member. */
export function coreListError(ids: string[], found: CoreCandidate[]): string | null {
  const byId = new Map(found.map((c) => [c.id, c]));
  const owners = new Map<string, CoreCandidate>();
  for (const id of ids) {
    const c = byId.get(id);
    if (!c) return CORE_REASONS.missing;
    if (!c.canSignUp) return CORE_REASONS.cantSignUp(c);
    const other = owners.get(c.userId);
    if (other) return CORE_REASONS.twoPerMember(other, c);
    owners.set(c.userId, c);
  }
  return null;
}

/** The characters a core list names, with whether their owners can answer (a member or officer in the guild). */
export async function coreCandidates(client: Reader, ids: string[]): Promise<CoreCandidate[]> {
  if (ids.length === 0) return [];
  const found = await client.character.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, userId: true, raidRole: true, user: { select: { discordName: true, role: true, inGuild: true } } } });
  return found.map((c) => ({ id: c.id, name: c.name, userId: c.userId, ownerName: c.user.discordName, role: c.raidRole.toLowerCase() as Role, canSignUp: c.user.role !== 'SOCIAL' && c.user.inGuild }));
}

/** "13 core Healers for 12 slots…" for each role whose core characters outnumber its slots. */
export function overWarnings(requirements: Composition, list: CoreCandidate[]): CoreWarning[] {
  const counts: Composition = { tank: 0, healer: 0, dps: 0 };
  for (const c of list) counts[compositionRole(c.role)] += 1;
  return (Object.keys(counts) as CompositionRole[]).filter((role) => counts[role] > requirements[role]).map((role) => ({
    kind: 'over',
    role,
    message: `${counts[role]} core ${ROLES[role]} for ${requirements[role]} ${requirements[role] === 1 ? 'slot' : 'slots'}. Core members always get in, so ${ROLES[role]} will be over by ${counts[role] - requirements[role]}.`,
  }));
}

/** The longest a raid runs, so the overlap search only reads raids that could overlap. */
const LONGEST_MS = 8 * 3600_000;

/**
 * A member core in another raid at an overlapping time (a hold not ended, a raid not cancelled).
 * `raid.id` is left out for a new raid.
 */
export async function overlapWarnings(client: Reader, raid: { id?: string; startsAt: Date; durationMin: number }, list: CoreCandidate[]): Promise<CoreWarning[]> {
  if (list.length === 0) return [];
  const start = raid.startsAt.getTime();
  const end = start + raid.durationMin * 60_000;
  const elsewhere = await client.raidCore.findMany({
    where: {
      userId: { in: list.map((c) => c.userId) }, releasedAt: null,
      raid: { cancelledAt: null, startsAt: { gt: new Date(start - LONGEST_MS), lt: new Date(end) }, ...(raid.id ? { id: { not: raid.id } } : {}) },
    },
    select: { userId: true, raid: { select: { id: true, name: true, startsAt: true, durationMin: true } } },
    orderBy: { raid: { startsAt: 'asc' } },
  });
  const warnings: CoreWarning[] = [];
  for (const c of list) {
    for (const { raid: other } of elsewhere.filter((e) => e.userId === c.userId)) {
      if (other.startsAt.getTime() + other.durationMin * 60_000 <= start) continue;
      warnings.push({ kind: 'overlap', characterId: c.id, raidId: other.id, message: `Also core in ${withoutDate(other.name)}, ${formatShortDate(other.startsAt, GUILD_TIMEZONE)} · ${formatClock(other.startsAt, GUILD_TIMEZONE)}. The times overlap.` });
    }
  }
  return warnings;
}

/** A raid's name ends in its date ("Onyxia's Lair — Wed Nov 4", lib/series.ts); the note shows the date once, so it comes off. */
const withoutDate = (name: string) => name.replace(/ — (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) [A-Z][a-z]{2} \d{1,2}$/, '');

type Signed = HoldSignup & { standing: Standing };

/**
 * What taking a character off the list does to its member's sign-up (finding 5): an unanswered
 * hold frees its slot (`free`); an Accept with it stays as an ordinary Accept (`keep`); a
 * Tentative with it in a slot goes to stand-by (`standby`), the one time a core-list change moves
 * someone off. A pending or ended hold changes nothing (`none`).
 */
export function removalEffect(hold: CoreHold, signup: Signed | null): 'none' | 'free' | 'keep' | 'standby' {
  const state = holdState(hold, signup);
  if (state === 'unanswered') return 'free';
  if (state !== 'answered') return 'none';
  return signup?.response === 'tentative' && signup.standing === 'ROSTER' ? 'standby' : 'keep';
}

/**
 * What putting a character on the list does (finding 5): an Accept or Tentative with it goes on
 * the roster (`roster`); no answer holds a slot (`held`); signed up with another character or
 * declined, the hold is pending and nothing changes. After lock-in only `roster` keeps its hold;
 * every other hold ends at once, as lock-in would end it (`release`).
 */
export function additionEffect(character: { id: string; userId: string }, signup: Signed | null, lockedIn: boolean): { place: 'roster' | 'held' | 'other_character' | 'declined'; release: CoreRelease | null } {
  const hold: CoreHold = { userId: character.userId, characterId: character.id, role: null, releasedAt: null };
  const state = holdState(hold, signup);
  const end = lockedIn ? endHold(hold, signup, 'lock_in', true) : null;
  const release = end && 'release' in end ? end.release : null;
  const place = state === 'answered' ? 'roster' : state === 'unanswered' ? 'held' : signup?.response === 'absent' ? 'declined' : 'other_character';
  return { place, release };
}

/**
 * Changes a raid's core list to `next` (finding 5) inside the edit's transaction, under the raid
 * slot lock. Characters still listed are left as they are, an ended hold included: only taking a
 * character off and adding it again brings its hold back. Replacing one member's character is a
 * removal, then an addition. "You're in" for a member moved onto the roster is queued in `tx`
 * (finding 9), and the slots that freed fill. A posted raid whose list changed gets its
 * `raid.update` in `tx` too (#657). Returns the warnings for the reply.
 */
export async function editCoreList(tx: Tx, raidId: string, next: CoreCandidate[], now = new Date()): Promise<CoreWarning[]> {
  await lockRaidSlots(tx, raidId);
  const { lockedInAt, discordThreadId } = await tx.raid.findUniqueOrThrow({ where: { id: raidId }, select: { lockedInAt: true, discordThreadId: true } });
  const current = await tx.raidCore.findMany({
    where: { raidId },
    select: { id: true, userId: true, characterId: true, releasedAt: true, character: { select: { name: true, raidRole: true } }, user: { select: { discordName: true } } },
  });
  const rows = await slotRows(tx, raidId);
  const rowOf = (userId: string) => rows.find((r) => r.userId === userId) ?? null;
  const listed = new Set(next.map((c) => c.id));
  const had = new Set(current.map((c) => c.characterId));
  const warnings: CoreWarning[] = [];
  const freed: (CompositionRole | null)[] = [];
  const ended: EndedHold[] = [];
  const given: GivenSlot[] = [];

  for (const core of current.filter((c) => !listed.has(c.characterId))) {
    const row = rowOf(core.userId);
    const role = core.character.raidRole.toLowerCase() as Role;
    const effect = removalEffect({ userId: core.userId, characterId: core.characterId, role, releasedAt: core.releasedAt }, row);
    await tx.raidCore.delete({ where: { id: core.id } });
    // A hold that occupied a slot is called out in the officers' thread, whatever became of the slot: an answered one's slot is its sign-up's.
    if (effect !== 'none') ended.push({ userId: core.userId, characterName: core.character.name, role: effect !== 'free' && row ? row.role : characterSlotRole(role), reason: 'removed' });
    if (effect === 'free') freed.push(characterSlotRole(role));
    if (effect === 'standby' && row) {
      await tx.signup.update({ where: { id: row.id }, data: { standing: 'BENCH' } });
      row.standing = 'BENCH';
      freed.push(row.role);
      warnings.push({ kind: 'tentative_removed', characterId: core.characterId, message: `${core.user.discordName} is Tentative. Removing ${core.character.name} moved them to stand-by.` });
    }
  }

  for (const c of next.filter((n) => !had.has(n.id))) {
    const row = rowOf(c.userId);
    const { place, release } = additionEffect(c, row, lockedInAt !== null);
    await tx.raidCore.create({ data: { raidId, characterId: c.id, userId: c.userId, ...(release ? { releasedAt: now, releaseReason: release } : {}) } });
    if (place === 'roster' && row && row.standing === 'BENCH') given.push(await giveSlot(tx, raidId, row));
    else if (release) warnings.push({ kind: 'after_lock_in', characterId: c.id, message: `Lock-in has passed and ${c.ownerName} hasn't signed up with ${c.name}, so ${c.name} holds no core slot.` });
    else if (place === 'other_character') warnings.push({ kind: 'other_character', characterId: c.id, message: `Signed up with ${row?.characterName ?? 'another character'}. Holds no core slot unless they switch to ${c.name} before lock-in.` });
    else if (place === 'declined') warnings.push({ kind: 'declined', characterId: c.id, message: 'Declined this raid. Stays declined unless they accept.' });
  }

  if (freed.length > 0 || ended.length > 0) await fillSlots(tx, await slotRaid(tx, raidId), rows, freed, now, { ended, given });
  // A posted raid whose list changed shows new held slots or a new roster (#657).
  const changed = current.some((c) => !listed.has(c.characterId)) || next.some((n) => !had.has(n.id));
  if (changed && discordThreadId) await enqueue('raid.update', { raidId }, tx);
  return warnings;
}

/** An officer's addition puts a member waiting with the core character onto the roster, as an officer's move in does. */
async function giveSlot(tx: Tx, raidId: string, row: SlotRow): Promise<GivenSlot> {
  await tx.signup.update({ where: { id: row.id }, data: { standing: 'ROSTER', movedOffAt: null } });
  row.standing = 'ROSTER';
  row.movedOffAt = null;
  await enqueue('raid.slot.given', { raidId, discordId: row.discordId, characterName: row.characterName, role: row.role, byOfficer: true }, tx);
  return { row, role: row.role, byOfficer: true };
}

/** Whether two lists name the same characters, whatever the order. */
export function sameCoreList(a: string[], b: string[]): boolean {
  return a.length === b.length && new Set([...a, ...b]).size === a.length;
}

/** Replaces a series' own core list, which the raids it makes later copy (SYNC-SPEC §6 step 1). */
export async function setSeriesCore(tx: Tx, seriesId: string, next: CoreCandidate[]): Promise<void> {
  await tx.raidSeriesCore.deleteMany({ where: { seriesId } });
  if (next.length > 0) await tx.raidSeriesCore.createMany({ data: next.map((c) => ({ seriesId, characterId: c.id, userId: c.userId })) });
}

/**
 * Locks a raid's row and reads it again: the time it was checked at when it is still open to a
 * core-list change (not cancelled, done or started), else null. The clock is read after the
 * lock is won, because a wait on the row can run past the raid's start. Take the raid's slot
 * lock first (lockRaidSlots): `lockCoreRaids` does. NO KEY UPDATE, like an ordinary update, so
 * a sign-up or core row added under the slot lock never waits on it.
 */
async function lockOpenRaid(tx: Tx, raidId: string): Promise<Date | null> {
  const [open] = await tx.$queryRaw<{ startsAt: Date }[]>`SELECT "startsAt" FROM "Raid" WHERE id = ${raidId} AND "cancelledAt" IS NULL AND status IN ('SCHEDULED', 'LOCKED') FOR NO KEY UPDATE`;
  const checkedAt = new Date();
  return open && open.startsAt.getTime() > checkedAt.getTime() ? checkedAt : null;
}

/**
 * Locks the raids a core-list change reaches in the one lock order (lockRaidSlots): every slot
 * lock by ascending raid id, then every Raid row by ascending id. Returns each raid still open,
 * in the order given, with the time it was checked at.
 */
export async function lockCoreRaids(tx: Tx, raidIds: string[]): Promise<Map<string, Date>> {
  const sorted = [...new Set(raidIds)].sort();
  for (const id of sorted) await lockRaidSlots(tx, id);
  const checked = new Map<string, Date | null>();
  for (const id of sorted) checked.set(id, await lockOpenRaid(tx, id));
  const open = new Map<string, Date>();
  for (const id of raidIds) {
    const at = checked.get(id);
    if (at) open.set(id, at);
  }
  return open;
}

/**
 * The raids "This and future raids" reaches (decision 12): every raid of the series that starts
 * after `after` and hasn't started, been cancelled or finished (a detached one too), by start.
 */
export async function seriesRaidsAfter(client: Pick<Tx, 'raid'>, seriesId: string, after: Date, now = new Date()): Promise<string[]> {
  const later = await client.raid.findMany({
    where: { seriesId, cancelledAt: null, status: { in: ['SCHEDULED', 'LOCKED'] }, startsAt: { gt: new Date(Math.max(after.getTime(), now.getTime())) } },
    select: { id: true },
    orderBy: { startsAt: 'asc' },
  });
  return later.map((r) => r.id);
}

/**
 * "This and future raids" (decision 12): the series' list changes, and each raid of `raids`
 * (from lockCoreRaids, so locked and checked again) goes through `editCoreList` on its own, in
 * the caller's transaction, its post refreshed if it changed. A failure on any raid rolls the
 * whole edit back. Changing a core list never detaches a raid. Returns every raid's warnings.
 */
export async function applySeriesCore(tx: Tx, seriesId: string, raids: Map<string, Date>, next: CoreCandidate[]): Promise<CoreWarning[]> {
  await setSeriesCore(tx, seriesId, next);
  const warnings: CoreWarning[] = [];
  for (const [id, checkedAt] of raids) warnings.push(...(await editCoreList(tx, id, next, checkedAt)));
  return warnings;
}

/** applySeriesCore over every raid of the series after `after` that is still open, locked in the one order. */
export async function editSeriesCore(tx: Tx, seriesId: string, after: Date, next: CoreCandidate[], now = new Date()): Promise<CoreWarning[]> {
  return applySeriesCore(tx, seriesId, await lockCoreRaids(tx, await seriesRaidsAfter(tx, seriesId, after, now)), next);
}

/** A series' core list as the routes read it: the candidates, or the plain refusal (one per member, owners who can sign up). */
export async function checkedCoreList(client: Reader, ids: string[]): Promise<{ ok: true; list: CoreCandidate[] } | { ok: false; error: string }> {
  const list = await coreCandidates(client, ids);
  const error = coreListError(ids, list);
  return error ? { ok: false, error } : { ok: true, list };
}

/** Overlap warnings for the raids a series' list reaches: every raid of the series that hasn't started or been cancelled. */
export async function seriesOverlapWarnings(client: Reader & Pick<Tx, 'raid'>, seriesId: string, list: CoreCandidate[], now = new Date()): Promise<CoreWarning[]> {
  const raids = await client.raid.findMany({ where: { seriesId, cancelledAt: null, startsAt: { gt: now } }, select: { id: true, startsAt: true, durationMin: true }, orderBy: { startsAt: 'asc' } });
  const warnings: CoreWarning[] = [];
  for (const raid of raids) warnings.push(...(await overlapWarnings(client, raid, list)));
  return warnings;
}
