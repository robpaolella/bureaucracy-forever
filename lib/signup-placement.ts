/**
 * Placement (SYNC-SPEC §8, from 609): where an answer put the member, as `place` and the sentence
 * the raid page and the bot show as sent. Pure, so each sentence is tested word for word, core
 * variants included. The stand-by order is never explained.
 */
import type { HoldState } from '@/lib/core-hold';
import { GUILD_TIMEZONE } from '@/lib/config';
import type { CompositionRole } from '@/lib/design/class-colors';
import type { RaidResponse } from '@/lib/raids';
import type { Standing } from '@/lib/signup-rules';
import { holdsSlot, isRaider, type Rank } from '@/lib/signup-slots';
import { formatClock, formatShortDate } from '@/lib/time';

export type Place = 'roster' | 'standby';
/** `role` is the role the sign-up counts in (lib/signup-slots.ts signupRole). */
export type Placed = { standing: Standing; response: RaidResponse | null; role: CompositionRole | null; rank: Rank | null; movedOffAt: Date | null; /** False on a raid with stand-by off, where nothing moves in by itself (SYNC-SPEC §7); missing means on. */ standbyAllowed?: boolean };
/** The member's core hold on the raid, if any: its character's name and lib/core-hold.ts holdState. */
export type CorePlace = { characterName: string; state: HoldState } | null;

const A_ROLE: Record<CompositionRole, string> = { tank: 'a Tank', healer: 'a Healer', dps: 'DPS' };
const ROLES: Record<CompositionRole, string> = { tank: 'Tanks', healer: 'Healers', dps: 'DPS' };
const SLOT: Record<CompositionRole, string> = { tank: 'Tank', healer: 'Healer', dps: 'DPS' };

/** Roster when the row holds a slot, stand-by when it waits, null when unanswered or declined. */
export function placeOf(row: { standing: Standing; response: RaidResponse | null }): Place | null {
  if (row.response !== 'accept' && row.response !== 'tentative') return null;
  return row.standing === 'ROSTER' ? 'roster' : 'standby';
}

/**
 * The placement sentence, or null when unanswered or declined, except a held core slot. A slot
 * with no character (one kept from before 609) names no role. On stand-by, the sentence says what
 * would move them in. A slot held for the core character has its own sentences.
 */
export function placementSentence(row: Placed, core: CorePlace = null): string | null {
  if (core?.state === 'unanswered') return `Your core slot with ${core.characterName} is held for you until roster lock-in. Accept to keep it.`;
  const place = placeOf(row);
  if (core?.state === 'answered' && place === 'roster') {
    return row.response === 'tentative'
      ? `You're Tentative and keep your core slot with ${core.characterName} until an officer decides.`
      : `You're on the roster in your core slot with ${core.characterName}.`;
  }
  const role = row.role;
  if (place === 'roster') return role ? `You're on the roster as ${A_ROLE[role]}.` : "You're on the roster.";
  if (place === null) return null;
  if (!isRaider(row.rank) || row.movedOffAt) return "You're on stand-by; we'll message you if an officer gives you a slot.";
  if (!role) return "You're on stand-by until you add a character on the site.";
  if (row.response === 'tentative') return "You're Tentative, so you're on stand-by. Switch to Accept when you can make the whole raid.";
  if (row.standbyAllowed === false) return "You're on stand-by; we'll message you if an officer gives you a slot.";
  return `${ROLES[role]} are full. You're on stand-by; we'll message you if a slot opens.`;
}

export function placement(row: Placed, core: CorePlace = null): { place: Place | null; placement: string | null } {
  return { place: placeOf(row), placement: placementSentence(row, core) };
}

export type Change = {
  /** The row before the change. */
  before: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null };
  /** The answer after it, and where placeAnswer puts it. */
  response: RaidResponse;
  standing: Standing;
  /**
   * The character the row brings after it, and the role the sign-up then counts in. `roleOnly`:
   * the same character in another role; `chosen`: another character in a role that isn't its own.
   */
  character: { name: string; role: CompositionRole | null; roleOnly?: boolean; chosen?: boolean };
};

/**
 * The go-ahead warning (SYNC-SPEC §7, Go-ahead; texts §8), or null when the change keeps the slot
 * or there is none to give up. A slot with no character gives up nothing countable. The text
 * follows the answer (#633): Decline, a change to Tentative (even with a switch into a full role),
 * otherwise the switch into a full role, including a Tentative holder's switch alone.
 */
export function goAheadWarning({ before, response, standing, character }: Change): string | null {
  const held = holdsSlot(before) ? before.role : null;
  if (!held) return null;
  if (response === 'absent') return `Declining gives up your ${SLOT[held]} slot. It may go to someone on stand-by.`;
  if (standing === 'ROSTER') return null;
  if (response === 'tentative' && before.response !== 'tentative') return `Switching to Tentative gives up your ${SLOT[held]} slot. It may go to someone on stand-by.`;
  const to = character.role;
  if (!to) return null;
  if (character.roleOnly) return `${ROLES[to]} are full. Switching to ${SLOT[to]} gives up your ${SLOT[held]} slot, and you'll go on stand-by for ${ROLES[to]}.`;
  const as = character.chosen ? ` as ${A_ROLE[to]}` : '';
  return `${ROLES[to]} are full. Bringing ${character.name}${as} gives up your ${SLOT[held]} slot, and you'll go on stand-by for ${ROLES[to]}.`;
}

/**
 * The go-ahead warning for giving up a core slot (SYNC-SPEC §8, Warning texts), by
 * lib/core-hold.ts coreGoAhead: declining, or bringing `broughtName` in place of the core character.
 */
export function coreWarning(kind: 'declined' | 'switched', coreName: string, broughtName: string): string {
  if (kind === 'declined') return `Declining gives up your core slot with ${coreName}. It may go to someone else, and it won't come back if you change your mind.`;
  return `Bringing ${broughtName} gives up your core slot with ${coreName}. ${broughtName} signs up like anyone else, and the core slot won't come back if you change your mind.`;
}

/** The go-ahead warning for choosing a full role for the core character (SYNC-SPEC §8, Warning texts, 713). */
export function coreRoleWarning(coreName: string, role: CompositionRole): string {
  return `Switching to ${SLOT[role]} gives up your core slot with ${coreName}. ${ROLES[role]} are full, so you'll go on stand-by for ${ROLES[role]}, and the core slot won't come back if you change your mind.`;
}

/** The longest a raid runs, so an overlap search only reads raids that could overlap. */
export const LONGEST_RAID_MS = 8 * 3600_000;

/** A raid's name ends in its date ("Onyxia's Lair — Wed Nov 4", lib/series.ts); a note shows the date once, so it comes off. */
export const withoutDate = (name: string) => name.replace(/ — (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) [A-Z][a-z]{2} \d{1,2}$/, '');

/** The go-ahead warning for answering a raid that overlaps one the member is core in (SYNC-SPEC §8, Warning texts). */
export function overlapWarning(others: { name: string; startsAt: Date }[]): string {
  const when = others.map((o) => `${withoutDate(o.name)}, ${formatShortDate(o.startsAt, GUILD_TIMEZONE)} · ${formatClock(o.startsAt, GUILD_TIMEZONE)} guild time`);
  if (when.length === 1) return `You're also core in ${when[0]}. It overlaps this raid, so you may not make both.`;
  return `You're also core in ${when.slice(0, -1).join(', ')}, and ${when[when.length - 1]}. They overlap this raid, so you may not make more than one.`;
}
