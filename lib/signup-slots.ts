/**
 * Slots and stand-by (SYNC-SPEC §3 and §7, from 609): who an answer puts in a slot, the place in
 * line, the stand-by order and who is next. Pure, so every rule is unit-tested; the routes call it.
 * A slot is a ROSTER row with Accept or Tentative; a BENCH row is on stand-by.
 */
import { compositionRole, COMPOSITION_ROLES, SPECS, type CompositionRole, type Role, type WowClass } from '@/lib/design/class-colors';
import type { Composition, RaidResponse } from '@/lib/raids';
import type { Standing } from '@/lib/signup-rules';

export type Rank = 'OFFICER' | 'RAIDER' | 'TRIAL' | 'SOCIAL';

/** Raider, Trial and Officer ranks are raiders; every other member who can answer is a social. */
export function isRaider(rank: Rank | null): boolean {
  return rank === 'RAIDER' || rank === 'TRIAL' || rank === 'OFFICER';
}

/**
 * A character's own role as the slot role it fills: melee and ranged both as DPS. Only for a
 * character itself (a core hold, the core list); a sign-up counts in `signupRole`.
 */
export function characterSlotRole(role: Role | null): CompositionRole | null {
  return role ? compositionRole(role) : null;
}

/** The slot roles a class can play (SYNC-SPEC §7, Chosen role): those of its specs. */
export function classCanPlay(wowClass: WowClass, role: CompositionRole): boolean {
  return SPECS[wowClass].some((spec) => spec.roles.some((r) => compositionRole(r) === role));
}

/** A sign-up's stored choice: the schema's `SlotRole`. */
export type ChosenRole = 'TANK' | 'HEALER' | 'DPS';

/**
 * The role a sign-up counts in (SYNC-SPEC §3), the one place a sign-up's role is worked out: the
 * chosen role, else the brought character's own role converted (melee and ranged as DPS); none
 * without a character. A choice the character's class can't play (left by older code) is
 * ignored, and the character's own role always counts.
 */
export function signupRole(chosen: ChosenRole | null, character: { class: string; raidRole: string } | null): CompositionRole | null {
  if (!character) return null;
  const own = compositionRole(character.raidRole.toLowerCase() as Role);
  const choice = chosen?.toLowerCase() as CompositionRole | undefined;
  if (!choice || choice === own) return own;
  return classCanPlay(character.class.toLowerCase() as WowClass, choice) ? choice : own;
}

/**
 * The same role for the web's four count buckets (lib/raids.ts RoleCounts, which carry DPS as melee
 * plus ranged): the character's own role while the sign-up counts in it, otherwise the chosen role.
 */
export function signupCountRole(chosen: ChosenRole | null, character: { class: string; raidRole: string } | null): Role | CompositionRole | null {
  const role = signupRole(chosen, character);
  const own = character?.raidRole.toLowerCase() as Role | undefined;
  return own && role === compositionRole(own) ? own : role;
}

export function holdsSlot(row: { standing: Standing; response: RaidResponse | null }): boolean {
  return row.standing === 'ROSTER' && (row.response === 'accept' || row.response === 'tentative');
}

/** A role's slots: its number less the slots held for core characters in it, never below 0. */
export function slotsFor(requirements: Composition, held: Composition): Composition {
  const out = { ...requirements };
  for (const role of COMPOSITION_ROLES) out[role] = Math.max(0, requirements[role] - held[role]);
  return out;
}

/** Free slots per role: slots less the slot rows in that role, never below 0. */
export function freeSlots(requirements: Composition, held: Composition, rows: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null }[]): Composition {
  const out = slotsFor(requirements, held);
  for (const row of rows) {
    if (row.role && holdsSlot(row)) out[row.role] = Math.max(0, out[row.role] - 1);
  }
  return out;
}

export type Answering = {
  response: RaidResponse;
  rank: Rank | null;
  /** The role the sign-up counts in after this answer (signupRole). */
  role: CompositionRole | null;
  /** The row before this answer; null when there is none. */
  current: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null; movedOffAt: Date | null } | null;
  /** Free slots in that role, not counting this member's own slot. */
  free: number;
};

/**
 * Where an answer puts the row. Decline holds nothing. A slot holder keeps the slot on the same
 * answer, or from Tentative to Accept, in its role or in a role with a free slot. Otherwise only
 * a raider's Accept takes a free slot, unless an officer moved them off; everything else waits on
 * stand-by. A core hold's placement is lib/core-hold.ts placeCoreAnswer's (#625).
 */
export function placeAnswer({ response, rank, role, current, free }: Answering): Standing {
  if (response === 'absent') return 'ROSTER';
  if (current && holdsSlot(current) && (current.response === response || response === 'accept')
    && (current.role === role || (role && free > 0))) return 'ROSTER';
  if (response === 'accept' && isRaider(rank) && role && free > 0 && !current?.movedOffAt) return 'ROSTER';
  return 'BENCH';
}

/**
 * The place in line after an answer. Set to now when the answer changes to Accept or Tentative,
 * or the role the sign-up counts in changes; the same answer in the same role keeps it. An officer
 * answering for someone counts the same. Declines keep whatever was there.
 */
export function nextQueuedAt(
  before: { response: RaidResponse | null; role: CompositionRole | null; queuedAt: Date | null } | null,
  after: { response: RaidResponse; role: CompositionRole | null },
  now: Date,
): Date | null {
  if (after.response === 'absent') return before?.queuedAt ?? null;
  if (!before?.queuedAt || before.response !== after.response || before.role !== after.role) return now;
  return before.queuedAt;
}

export type QueueRow = {
  id: string;
  standing: Standing;
  response: RaidResponse | null;
  /** The role the sign-up counts in (signupRole). */
  role: CompositionRole | null;
  rank: Rank | null;
  queuedAt: Date | null;
  movedOffAt: Date | null;
  inGuild: boolean;
};

/** Raiders' Accepts, then raiders' Tentatives, then socials. */
const group = (row: QueueRow) => (!isRaider(row.rank) ? 2 : row.response === 'accept' ? 0 : 1);

export function compareStandby(a: QueueRow, b: QueueRow): number {
  const byGroup = group(a) - group(b);
  if (byGroup !== 0) return byGroup;
  const byPlace = (a.queuedAt?.getTime() ?? Infinity) - (b.queuedAt?.getTime() ?? Infinity);
  if (byPlace !== 0 && !Number.isNaN(byPlace)) return byPlace;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** One role's stand-by in order; `null` is the line of sign-ups with no character. Officers see this order; members never do. */
export function standbyLine<T extends QueueRow>(rows: T[], role: CompositionRole | null): T[] {
  return rows
    .filter((r) => r.standing === 'BENCH' && (r.response === 'accept' || r.response === 'tentative') && r.role === role)
    .sort(compareStandby);
}

/**
 * Who a free slot in `role` goes to: the first raider's Accept on its stand-by who is in the guild
 * and was not moved off by an officer, or nobody. Tentatives and socials are never picked.
 */
export function nextInLine<T extends QueueRow>(rows: T[], role: CompositionRole): T | null {
  return standbyLine(rows, role).find((r) => r.response === 'accept' && isRaider(r.rank) && r.inGuild && !r.movedOffAt) ?? null;
}

/**
 * "Over by N" per role (SYNC-SPEC §3): taken (slot rows plus held core slots) above the role's
 * number, never below 0. Officers sort it out; nobody is moved off.
 */
export function overBy(requirements: Composition, held: Composition, rows: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null }[]): Composition {
  const out: Composition = { ...held };
  for (const row of rows) {
    if (row.role && holdsSlot(row)) out[row.role] += 1;
  }
  for (const role of COMPOSITION_ROLES) out[role] = Math.max(0, out[role] - requirements[role]);
  return out;
}

/** The roles whose number a raid edit raises; each runs a fill (SYNC-SPEC §7). Lowering moves nobody. */
export function raisedRoles(before: Composition, after: Composition): CompositionRole[] {
  return COMPOSITION_ROLES.filter((role) => after[role] > before[role]);
}

/**
 * Where a sign-up stands after a change outside the raid page (SYNC-SPEC §7, When a slot opens):
 * a character's role changing, a character deleted, a member leaving the guild or changing rank.
 * A row now bringing another character (its own was deleted) loses its slot and goes on
 * stand-by with its place set now; a slot holder who left the guild goes on stand-by keeping
 * its place. A role change alone moves nobody: the slot follows the character. Answers are kept.
 * Null when the row stays as it is.
 */
export function settleRow(
  before: { characterId: string | null },
  after: { standing: Standing; response: RaidResponse | null; characterId: string | null; inGuild: boolean; queuedAt: Date | null },
  now: Date,
): { standing: Standing; queuedAt: Date | null } | null {
  if (after.response !== 'accept' && after.response !== 'tentative') return null;
  if (before.characterId !== after.characterId) return { standing: 'BENCH', queuedAt: now };
  if (!after.inGuild && holdsSlot(after)) return { standing: 'BENCH', queuedAt: after.queuedAt };
  return null;
}
