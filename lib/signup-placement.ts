/**
 * Placement (SYNC-SPEC §8, from 609): where an answer put the member, as `place` and the sentence
 * the raid page and the bot show as sent. Pure, so each sentence is tested word for word. The
 * core variants come with core characters (#625). The stand-by order is never explained.
 */
import type { CompositionRole, Role } from '@/lib/design/class-colors';
import type { RaidResponse } from '@/lib/raids';
import type { Standing } from '@/lib/signup-rules';
import { isRaider, slotRole, type Rank } from '@/lib/signup-slots';

export type Place = 'roster' | 'standby';
export type Placed = { standing: Standing; response: RaidResponse | null; role: Role | null; rank: Rank | null; movedOffAt: Date | null };

const A_ROLE: Record<CompositionRole, string> = { tank: 'a Tank', healer: 'a Healer', dps: 'DPS' };
const ROLES: Record<CompositionRole, string> = { tank: 'Tanks', healer: 'Healers', dps: 'DPS' };

/** Roster when the row holds a slot, stand-by when it waits, null when unanswered or declined. */
export function placeOf(row: { standing: Standing; response: RaidResponse | null }): Place | null {
  if (row.response !== 'accept' && row.response !== 'tentative') return null;
  return row.standing === 'ROSTER' ? 'roster' : 'standby';
}

/**
 * The placement sentence, or null when unanswered or declined. A slot with no character (one
 * kept from before 609) names no role. On stand-by, the sentence says what would move them in.
 */
export function placementSentence(row: Placed): string | null {
  const place = placeOf(row);
  const role = slotRole(row.role);
  if (place === 'roster') return role ? `You're on the roster as ${A_ROLE[role]}.` : "You're on the roster.";
  if (place === null) return null;
  if (!isRaider(row.rank) || row.movedOffAt) return "You're on stand-by; we'll message you if an officer gives you a slot.";
  if (!role) return "You're on stand-by until you add a character on the site.";
  if (row.response === 'tentative') return "You're Tentative, so you're on stand-by. Switch to Accept when you can make the whole raid.";
  return `${ROLES[role]} are full. You're on stand-by; we'll message you if a slot opens.`;
}

export function placement(row: Placed): { place: Place | null; placement: string | null } {
  return { place: placeOf(row), placement: placementSentence(row) };
}
