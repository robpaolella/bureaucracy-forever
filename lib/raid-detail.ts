/**
 * Raid detail (SYNC-SPEC §9.5): the roster grouped by role with Answer and Via columns,
 * stand-by, the Absent list, and who can be marked attended. Pure, so the grouping
 * and the attendance defaults are unit-tested instead of improvised in the page.
 */
import { characterRoles } from '@/lib/class-roles';
import { freshLevel } from '@/lib/character-level';
import { CLASSES, COMPOSITION_ROLES, compositionRole, type CompositionRole, type Role, type WowClass } from '@/lib/design/class-colors';
import type { Composition, RaidResponse, SignupSource } from '@/lib/raids';
import { NO_SLOTS_LINE, PLACE_PILL } from '@/content/raid';
import { REASONS } from '@/lib/signup-rules';
import type { HoldState } from '@/lib/core-hold';
import { placementSentence, type Placed } from '@/lib/signup-placement';
import { compareStandby, holdsSlot, isRaider, overBy, type Rank } from '@/lib/signup-slots';

export type Standing = 'ROSTER' | 'BENCH';

/** A character an officer can pick for a row: its fresh level, and the slot roles it can play in Tank, Healer, DPS order. Officers' pages only. */
export type RowCharacter = { id: string; name: string; wowClass: WowClass; level: number | null; /** The role the character plays by default. */ ownRole: CompositionRole; roles: CompositionRole[] };

/**
 * The row member's characters for "Change", main first. Members never get them (their page loads
 * only each row's main), so this is empty for anyone but an officer.
 */
export function rowCharacters(officer: boolean, characters: readonly { id: string; name: string; class: string; raidRole: string; level: number | null; levelCheckedAt: Date | null }[]): RowCharacter[] | undefined {
  if (!officer) return undefined;
  return characters.map((c) => {
    const playable = characterRoles(c);
    return {
      id: c.id,
      name: c.name,
      wowClass: c.class.toLowerCase() as WowClass,
      level: freshLevel(c),
      ownRole: compositionRole(c.raidRole.toLowerCase() as Role),
      roles: COMPOSITION_ROLES.filter((role) => playable.includes(role)),
    };
  });
}

/** What an officer's Change can set: "Change" shows only on an Accept or Tentative row with more than one character-and-role choice. */
export function canChangeBringing(row: Pick<DetailRow, 'response' | 'characters'>): boolean {
  return (row.response === 'accept' || row.response === 'tentative') && (row.characters ?? []).reduce((n, c) => n + c.roles.length, 0) > 1;
}

/** One Signup row as the detail page shows it. Roster members who have not answered have `response: null`. */
export type DetailRow = {
  userId: string;
  /** What the row is called: the character they bring to this raid (a main when nothing is picked), else their Discord name. */
  name: string;
  /** The member's Discord name; the small line under `name` shows it when `character` is set. */
  discordName: string;
  /** The brought character's name: the signup's, a core slot's, or the main. Null until officers add a main. */
  character: string | null;
  wowClass: WowClass | null;
  spec: string | null;
  /** The role the row counts in (lib/signup-slots.ts signupRole); a held core slot's is the core character's own. */
  role: CompositionRole | null;
  /** The brought character's own role as a slot role; a held core row has none. `role` differing from it means the member chose the role (`chosenRole`). */
  ownRole?: CompositionRole | null;
  /** The brought character's fresh level; null is unknown. Raid page rows show it only under 60. */
  level: number | null;
  standing: Standing;
  response: RaidResponse | null;
  attended: boolean | null;
  source: SignupSource;
  reason: string | null;
  /** The officer who answered on the member's behalf, if any. */
  setBy: string | null;
  updatedAt: string;
  /** The brought character's id; null for a held core slot or a member with no main. */
  characterId?: string | null;
  /** Officers only: every character the member has, for "Change". Never sent to members. */
  characters?: RowCharacter[];
  /** The member's rank; stand-by shows "Social" for socials and orders raiders ahead of them. */
  rank?: Rank | null;
  /** The sign-up row's id, which breaks a tie in stand-by's order exactly as the server does (lib/signup-slots.ts compareStandby). */
  signupId?: string;
  /** When the row joined stand-by's line (SYNC-SPEC §7); the line's order is its own, never shown to members. */
  queuedAt?: string | null;
  /** An officer moved the row to stand-by: it is never picked as next in line (lib/signup-slots.ts nextInLine). */
  movedOff?: boolean;
  /** The brought character is on the raid's core list and its hold is active: shows the Core tag. */
  core?: boolean;
  /** An active core hold with no answer: the row holds a slot in its role and reads "Not answered". */
  held?: boolean;
};

/** The role a member chose for this raid when it isn't their character's own, else null. */
export function chosenRole(row: Pick<DetailRow, 'role' | 'ownRole' | 'held'>): CompositionRole | null {
  return !row.held && row.role && row.ownRole && row.role !== row.ownRole ? row.role : null;
}

export type RoleGroupKey = CompositionRole | 'none';
export type RoleGroup = { role: RoleGroupKey; rows: DetailRow[] };

/** Accepted first, then tentative, unanswered, absent; alphabetical inside each. */
const ANSWER_ORDER: Record<string, number> = { accept: 0, tentative: 1, null: 2, absent: 3 };

export function compareRows(a: DetailRow, b: DetailRow): number {
  const byAnswer = ANSWER_ORDER[String(a.response)] - ANSWER_ORDER[String(b.response)];
  return byAnswer !== 0 ? byAnswer : a.name.localeCompare(b.name);
}

/** Accepts, then Tentatives, then held core slots that have not answered; core first, then by name, inside each. */
function compareSlotRows(a: DetailRow, b: DetailRow): number {
  const byAnswer = ANSWER_ORDER[String(a.response)] - ANSWER_ORDER[String(b.response)];
  if (byAnswer !== 0) return byAnswer;
  return Number(!!b.core) - Number(!!a.core) || a.name.localeCompare(b.name);
}

/**
 * Slot holders (roster rows with Accept or Tentative, and held core slots) by the role each counts in, in raid order. Tank, Healer and DPS always appear, even empty, so the page
 * can say nobody has signed up; answered members without a character land last under `none`, which
 * appears only when someone is in it.
 */
export function groupByRole(rows: DetailRow[]): RoleGroup[] {
  const groups: RoleGroup[] = [...COMPOSITION_ROLES, 'none' as const].map((role) => ({ role, rows: [] }));
  for (const row of rows) {
    if (row.standing !== 'ROSTER' || (!row.held && row.response !== 'accept' && row.response !== 'tentative')) continue;
    groups.find((g) => g.role === (row.role ?? 'none'))!.rows.push(row);
  }
  for (const g of groups) g.rows.sort(compareSlotRows);
  return groups.filter((g) => g.role !== 'none' || g.rows.length > 0);
}

export type Split = { roster: DetailRow[]; standby: DetailRow[]; absent: DetailRow[] };

const byName = (a: DetailRow, b: DetailRow) => a.name.localeCompare(b.name);

/** On stand-by (SYNC-SPEC §3): a BENCH row with Accept or Tentative. */
const onStandby = (r: DetailRow) => r.standing === 'BENCH' && (r.response === 'accept' || r.response === 'tentative');

/**
 * The roster (slot holders plus the Absent list under the role groups) and stand-by. A BENCH row
 * with a Decline is not stand-by, so it lands in the Absent list: nobody who answered is dropped.
 * Members who haven't answered are listed only when core, as held slots (SYNC-SPEC §14).
 */
export function splitStanding(rows: DetailRow[]): Split {
  const roster = rows.filter((r) => !onStandby(r));
  return {
    roster,
    standby: rows.filter(onStandby).sort(compareRows),
    absent: roster.filter((r) => r.response === 'absent').sort(byName),
  };
}

const RANK_LABEL: Record<string, string> = { RAID_LEAD: 'Raid Lead', RAIDER: 'Raider', TRIAL: 'Trial', OFFICER: 'Officer' };

/**
 * Who "Add someone" offers (SYNC-SPEC §9.5): in-guild Raiders, Raid Leads, Trials and Officers who are on none
 * of the raid's lists, meaning no answer and no core slot (a stale unanswered row counts as none),
 * by name: the main's, else the Discord name, which `discordName` carries when the main is shown.
 * `members` is already limited to the guild's roster ranks and Guild Members.
 */
export function addableMembers(members: readonly { id: string; discordName: string; rank: string; characters?: readonly { name: string }[] }[], rows: readonly Pick<DetailRow, 'userId' | 'response' | 'held'>[]): { id: string; name: string; discordName: string | null; rank: string }[] {
  const listed = new Set(rows.filter((r) => r.response !== null || r.held).map((r) => r.userId));
  return members
    .filter((m) => !listed.has(m.id))
    .map((m) => {
      const main = m.characters?.[0]?.name ?? null;
      return { id: m.id, name: main ?? m.discordName, discordName: main ? m.discordName : null, rank: RANK_LABEL[m.rank] ?? m.rank };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type StandbyGroup = { role: RoleGroupKey; rows: DetailRow[] };

/**
 * Stand-by grouped by the role each counts in, in raid order (SYNC-SPEC §7): officers get each
 * role's line in order, members the same names alphabetically so the order is never shown. Roles nobody
 * waits in are left out.
 */
export function standbyByRole(standby: DetailRow[], officer: boolean): StandbyGroup[] {
  const queue = (r: DetailRow) => ({ id: r.signupId ?? r.userId, standing: r.standing, response: r.response, role: r.role, rank: r.rank ?? null, queuedAt: r.queuedAt ? new Date(r.queuedAt) : null, movedOffAt: null, inGuild: true });
  const groups: StandbyGroup[] = [...COMPOSITION_ROLES, 'none' as const].map((role) => ({
    role,
    rows: standby.filter((r) => (r.role ?? 'none') === role),
  }));
  for (const g of groups) g.rows.sort(officer ? (a, b) => compareStandby(queue(a), queue(b)) : byName);
  return groups.filter((g) => g.rows.length > 0);
}

/**
 * Who can take a slot an officer frees in `role` (SYNC-SPEC §7): that role's stand-by in line order, and
 * `next`, the member tagged Next in line (the first raider Accept not moved off by an
 * officer; null when only Tentatives or socials wait). No choice leaves the slot open.
 */
export function replacementChoices(standby: DetailRow[], role: CompositionRole): { rows: DetailRow[]; next: string | null } {
  const rows = standbyByRole(standby, true).find((g) => g.role === role)?.rows ?? [];
  const next = rows.find((r) => r.response === 'accept' && isRaider(r.rank ?? null) && !r.movedOff);
  return { rows, next: next?.userId ?? null };
}

/**
 * Slots taken per role (SYNC-SPEC §3): the slot rows (Accept or Tentative on the roster) plus the slots held
 * for core characters who haven't answered (`held`, lib/core-hold.ts heldSlots). A row with no character takes none.
 */
export function takenSlots(held: Composition, rows: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null }[]): Composition {
  const out: Composition = { ...held };
  for (const row of rows) {
    if (row.role && holdsSlot(row)) out[row.role] += 1;
  }
  return out;
}

/** Slots taken by Accepts only, per role: the roster Accepts, with no held core slot and no Tentative. The count the page and the calendar show; `takenSlots` still decides who can take a slot. */
export function acceptedSlots(rows: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null }[]): Composition {
  const out: Composition = { tank: 0, healer: 0, dps: 0 };
  for (const row of rows) {
    if (row.role && row.standing === 'ROSTER' && row.response === 'accept') out[row.role] += 1;
  }
  return out;
}

/** Tentatives holding a roster slot: a Tentative on stand-by is in the stand-by line, and one with no character holds none. */
export function tentativeSlots(rows: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null }[]): number {
  return rows.filter((row) => row.role && row.standing === 'ROSTER' && row.response === 'tentative').length;
}

/** Roster Accepts per class, the same people `acceptedSlots` counts. Every class is present; a row with no class is skipped. */
export function classCounts(rows: { standing: Standing; response: RaidResponse | null; wowClass: WowClass | null }[]): Record<WowClass, number> {
  const out = Object.fromEntries(CLASSES.map((c) => [c, 0])) as Record<WowClass, number>;
  for (const row of rows) {
    if (row.wowClass && row.standing === 'ROSTER' && row.response === 'accept') out[row.wowClass] += 1;
  }
  return out;
}

/** The member's place as the pill and sentence show it (design 613, "Your place"). */
export type ViewerPlace = { tone: 'ok' | 'warn' | 'closed'; pill: string; text: string };

/**
 * Where the viewer stands, or null when there is nothing to say (declined, or unanswered with slots left).
 * `core` is the viewer's own hold; the sentence is lib/signup-placement.ts's, and an unanswered member
 * with no slot left and the raid open is invited to stand-by. With stand-by off, someone with no core
 * entry and no Accept or Tentative is told the raid is core list only instead (SYNC-SPEC §7, Stand-by off).
 */
export function viewerPlace(row: Placed | null, core: { characterName: string; state: HoldState } | null, open: boolean, slotsLeft: boolean, standbyAllowed = true): ViewerPlace | null {
  const answered = row?.response === 'accept' || row?.response === 'tentative';
  if (!standbyAllowed && !core && !answered) return open ? { tone: 'closed', pill: PLACE_PILL.coreOnly, text: REASONS.coreOnly } : null;
  const text = row ? placementSentence({ ...row, standbyAllowed }, core) : core ? placementSentence({ standing: 'ROSTER', response: null, role: null, rank: null, movedOffAt: null }, core) : null;
  if (text) {
    if (core?.state === 'unanswered') return { tone: 'warn', pill: PLACE_PILL.coreHeld, text };
    const place = row && holdsSlot(row) ? 'roster' : 'standby';
    if (core?.state === 'answered' && place === 'roster') return row?.response === 'tentative' ? { tone: 'warn', pill: PLACE_PILL.coreTentative, text } : { tone: 'ok', pill: PLACE_PILL.core, text };
    return place === 'roster' ? { tone: 'ok', pill: PLACE_PILL.roster, text } : { tone: 'closed', pill: PLACE_PILL.standby, text };
  }
  if ((row?.response ?? null) === null && open && !slotsLeft) return { tone: 'closed', pill: PLACE_PILL.noSlots, text: NO_SLOTS_LINE };
  return null;
}

/**
 * "Over by N" per role for the role groups (SYNC-SPEC §7): nobody is moved off; officers sort it
 * out. `held` is the raid's held core slots (lib/core-hold.ts heldSlots).
 */
export function overByRole(requirements: Composition, held: Composition, rows: DetailRow[]): Composition {
  return overBy(requirements, held, rows);
}

/**
 * Who the attendance form lists: everyone who accepted or was tentative, roster or stand-by.
 * Ticked by default when they accepted, unless an officer already recorded otherwise.
 */
export function attendanceCandidates(rows: DetailRow[]): { row: DetailRow; checked: boolean }[] {
  return rows
    .filter((r) => r.response === 'accept' || r.response === 'tentative')
    .sort(compareRows)
    .map((row) => ({ row, checked: row.attended ?? row.response === 'accept' }));
}

/** The raid takes no new answers from members: locked, finished or cancelled. */
export function signupsClosed(raid: { status?: 'SCHEDULED' | 'LOCKED' | 'DONE' | 'CANCELLED'; locksAt?: string; cancelled: boolean }, past: boolean, now: Date): boolean {
  if (past || raid.cancelled || raid.status === 'DONE' || raid.status === 'CANCELLED' || raid.status === 'LOCKED') return true;
  return raid.locksAt !== undefined && Date.parse(raid.locksAt) <= now.getTime();
}
