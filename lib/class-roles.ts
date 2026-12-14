/**
 * The slot roles each class can play (SYNC-SPEC §7, Chosen role; decision 2): the one table the
 * server checks every requested role against. Checked for WoW Forever against foreverchanges.pro
 * (its tier list and class pages); not checked against Wowhead's Forever pages or wago.tools.
 */
import { COMPOSITION_LABELS, COMPOSITION_ROLES, compositionRole, type CompositionRole, type Role, type WowClass } from '@/lib/design/class-colors';

export const CLASS_ROLES: Record<WowClass, readonly CompositionRole[]> = {
  warrior: ['tank', 'dps'],
  paladin: ['tank', 'healer', 'dps'],
  druid: ['tank', 'healer', 'dps'],
  priest: ['healer', 'dps'],
  shaman: ['healer', 'dps'],
  hunter: ['dps'],
  rogue: ['dps'],
  mage: ['dps'],
  warlock: ['dps'],
};

export function classCanPlay(wowClass: WowClass, role: CompositionRole): boolean {
  return CLASS_ROLES[wowClass]?.includes(role) ?? false;
}

/**
 * The roles a character can play: its own role (converted, the default) first, then the others
 * its class can play in the order Tank, Healer, DPS. Its own role is always there, even where the
 * table doesn't list it.
 */
export function characterRoles(character: { class: string; raidRole: string }): CompositionRole[] {
  const own = compositionRole(character.raidRole.toLowerCase() as Role);
  const wowClass = character.class.toLowerCase() as WowClass;
  return [own, ...COMPOSITION_ROLES.filter((role) => role !== own && classCanPlay(wowClass, role))];
}

/** Why a character can't be brought in `role` (SYNC-SPEC §4, Chosen role), or null when it can. */
export function cantPlay(character: { name: string; class: string; raidRole: string }, role: CompositionRole): string | null {
  if (characterRoles(character).includes(role)) return null;
  const label = character.class.charAt(0).toUpperCase() + character.class.slice(1).toLowerCase();
  return `${character.name} is a ${label} and can't play ${COMPOSITION_LABELS[role]}.`;
}
