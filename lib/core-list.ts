import 'server-only';

/**
 * Setting a raid's core list (SYNC-SPEC §7, Core characters; decision 12, critique findings 5 and
 * 9): the checks on the characters, the warnings the reply carries, and what adding or removing
 * a character does to its member's sign-up. The rules are pure and unit-tested; `editCoreList`
 * applies them in the edit's transaction, so every "You're in" commits with the change.
 */
import { fillSlots, lockRaidSlots, slotRaid, slotRows, type SlotRow } from '@/lib/character-switch';
import { endHold, holdState, type CoreHold, type CoreRelease, type HoldSignup } from '@/lib/core-hold';
import { GUILD_TIMEZONE } from '@/lib/config';
import { compositionRole, type CompositionRole, type Role } from '@/lib/design/class-colors';
import type { Prisma } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';
import type { Composition } from '@/lib/raids';
import type { Standing } from '@/lib/signup-rules';
import { slotRole } from '@/lib/signup-slots';
import { formatClock } from '@/lib/time';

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
      warnings.push({ kind: 'overlap', characterId: c.id, raidId: other.id, message: `Also core in ${other.name} at ${formatClock(other.startsAt, GUILD_TIMEZONE)} guild time. The times overlap.` });
    }
  }
  return warnings;
}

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
 * (finding 9), and the slots that freed fill. Returns the warnings for the reply.
 */
export async function editCoreList(tx: Tx, raidId: string, next: CoreCandidate[], now = new Date()): Promise<CoreWarning[]> {
  await lockRaidSlots(tx, raidId);
  const { lockedInAt } = await tx.raid.findUniqueOrThrow({ where: { id: raidId }, select: { lockedInAt: true } });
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

  for (const core of current.filter((c) => !listed.has(c.characterId))) {
    const row = rowOf(core.userId);
    const role = core.character.raidRole.toLowerCase() as Role;
    const effect = removalEffect({ userId: core.userId, characterId: core.characterId, role, releasedAt: core.releasedAt }, row);
    await tx.raidCore.delete({ where: { id: core.id } });
    if (effect === 'free') freed.push(slotRole(role));
    if (effect === 'standby' && row) {
      await tx.signup.update({ where: { id: row.id }, data: { standing: 'BENCH' } });
      row.standing = 'BENCH';
      freed.push(slotRole(row.role));
      warnings.push({ kind: 'tentative_removed', characterId: core.characterId, message: `${core.user.discordName} is Tentative. Removing ${core.character.name} moved them to stand-by.` });
    }
  }

  for (const c of next.filter((n) => !had.has(n.id))) {
    const row = rowOf(c.userId);
    const { place, release } = additionEffect(c, row, lockedInAt !== null);
    await tx.raidCore.create({ data: { raidId, characterId: c.id, userId: c.userId, ...(release ? { releasedAt: now, releaseReason: release } : {}) } });
    if (place === 'roster' && row && row.standing === 'BENCH') await giveSlot(tx, raidId, row);
    else if (release) warnings.push({ kind: 'after_lock_in', characterId: c.id, message: `Lock-in has passed and ${c.ownerName} hasn't signed up with ${c.name}, so ${c.name} holds no core slot.` });
    else if (place === 'other_character') warnings.push({ kind: 'other_character', characterId: c.id, message: `Signed up with ${row?.characterName ?? 'another character'}. Holds no core slot unless they switch to ${c.name} before lock-in.` });
    else if (place === 'declined') warnings.push({ kind: 'declined', characterId: c.id, message: 'Declined this raid. Stays declined unless they accept.' });
  }

  if (freed.length > 0) await fillSlots(tx, await slotRaid(tx, raidId), rows, freed, now);
  return warnings;
}

/** An officer's addition puts a member waiting with the core character onto the roster, as an officer's move in does. */
async function giveSlot(tx: Tx, raidId: string, row: SlotRow) {
  await tx.signup.update({ where: { id: row.id }, data: { standing: 'ROSTER', movedOffAt: null } });
  row.standing = 'ROSTER';
  row.movedOffAt = null;
  await enqueue('raid.slot.given', { raidId, discordId: row.discordId, characterName: row.characterName, role: slotRole(row.role), byOfficer: true }, tx);
}
