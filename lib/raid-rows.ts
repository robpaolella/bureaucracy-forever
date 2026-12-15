/**
 * The raid page's sign-up rows (SYNC-SPEC §9.5), built here so the page and the add-on snapshot
 * (ADDON-SPEC 3.1) share one derivation: every sign-up as a row, then a held row for each core
 * member with no sign-up. Pure.
 */
import { freshLevel } from '@/lib/character-level';
import type { CompositionRole, Role, WowClass } from '@/lib/design/class-colors';
import { groupByRole, rowCharacters, splitStanding, standbyByRole, type DetailRow } from '@/lib/raid-detail';
import type { RaidResponse } from '@/lib/raids';
import { characterBrought } from '@/lib/signup-character';
import { characterSlotRole, signupRole, type ChosenRole } from '@/lib/signup-slots';

type RowCharacter = { id: string; name: string; class: string; spec: string; raidRole: string; level: number | null; levelCheckedAt: Date | null };

export type RowSignup = {
  id: string;
  userId: string;
  response: string | null;
  standing: 'ROSTER' | 'BENCH';
  attended: boolean | null;
  queuedAt: Date | null;
  movedOffAt: Date | null;
  chosenRole: ChosenRole | null;
  source: string;
  reason: string | null;
  updatedAt: Date;
  character: RowCharacter | null;
  user: { discordName: string; rank: DetailRow['rank']; characters: readonly RowCharacter[] };
  setBy: { discordName: string; characters?: readonly { name: string }[] } | null;
};

export type RowCore = { userId: string; characterId: string; releasedAt: Date | null; character: RowCharacter; user: { discordName: string } };

/**
 * The page's rows. `changeCharacters` is each row member's character list for officers' "Change"
 * (empty when it isn't offered); `now` stamps the rows of core members who haven't signed up.
 */
export function buildRaidRows(raid: { signups: readonly RowSignup[]; core: readonly RowCore[] }, changeOpen: boolean, changeCharacters: readonly (Omit<RowCharacter, 'spec'> & { userId: string })[], now: Date): DetailRow[] {
  const holdOf = new Map(raid.core.map((c) => [c.userId, c]));
  // A core member holds a slot in the core character's role until they answer, whether or not they have a sign-up row.
  const toRow = (s: RowSignup): DetailRow => {
    const hold = holdOf.get(s.userId);
    const held = !!hold && hold.releasedAt === null && s.response === null;
    const main = held ? hold.character : characterBrought(s);
    return {
      userId: s.userId,
      signupId: s.id,
      characterId: main?.id ?? null,
      characters: rowCharacters(changeOpen, changeCharacters.filter((c) => c.userId === s.userId)),
      name: main?.name ?? s.user.discordName,
      discordName: s.user.discordName,
      character: main?.name ?? null,
      wowClass: (main?.class.toLowerCase() as WowClass | undefined) ?? null,
      spec: main?.spec ?? null,
      // A held core slot counts in the core character's own role; a sign-up in the role it counts in.
      role: held ? characterSlotRole(hold.character.raidRole.toLowerCase() as Role) : signupRole(s.chosenRole, main),
      ownRole: held || !main ? null : characterSlotRole(main.raidRole.toLowerCase() as Role),
      level: main ? freshLevel(main) : null,
      standing: held ? 'ROSTER' : s.standing,
      response: (s.response?.toLowerCase() as RaidResponse | undefined) ?? null,
      attended: s.attended,
      source: s.source.toLowerCase() as 'web' | 'discord',
      reason: s.reason,
      setBy: s.setBy ? (s.setBy.characters?.[0]?.name ?? s.setBy.discordName) : null,
      updatedAt: s.updatedAt.toISOString(),
      rank: s.user.rank,
      queuedAt: s.queuedAt?.toISOString() ?? null,
      movedOff: s.movedOffAt !== null,
      core: !!hold && hold.releasedAt === null && (held || main?.id === hold.characterId),
      held,
    };
  };
  const rows: DetailRow[] = raid.signups.map(toRow);
  const signed = new Set(rows.map((r) => r.userId));
  for (const c of raid.core) {
    if (signed.has(c.userId) || c.releasedAt !== null) continue;
    const { character: ch } = c;
    rows.push({
      userId: c.userId, name: ch.name, discordName: c.user.discordName, character: ch.name, wowClass: ch.class.toLowerCase() as WowClass, spec: ch.spec, role: characterSlotRole(ch.raidRole.toLowerCase() as Role),
      level: freshLevel(ch), standing: 'ROSTER', response: null, attended: null, source: 'web', reason: null, setBy: null, updatedAt: now.toISOString(), rank: null, queuedAt: null, core: true, held: true,
    });
  }
  return rows;
}

/** `class` is the character's class, lower case (ADDON-SPEC 3.1); left out when the row has none. */
export type RosterEntry = { user: string; char: string; role: CompositionRole; class?: WowClass };

/**
 * The raid's roster and stand-by for the add-on snapshot (ADDON-SPEC 3.1): the page's Tank, Healer
 * and DPS groups, and stand-by as officers see it, each flattened in the page's order. A row with
 * no character or no role is left out, as are No response and Absent rows (the page's groups do).
 */
export function rosterLists(rows: DetailRow[]): { roster: RosterEntry[]; standby: RosterEntry[] } {
  const entries = (groups: { role: string; rows: DetailRow[] }[]): RosterEntry[] =>
    groups.flatMap((g) => g.rows.flatMap((r) => (g.role !== 'none' && r.character ? [{ user: r.userId, char: r.character, role: g.role as CompositionRole, ...(r.wowClass ? { class: r.wowClass } : {}) }] : [])));
  const { roster, standby } = splitStanding(rows);
  return { roster: entries(groupByRole(roster)), standby: entries(standbyByRole(standby, true)) };
}
