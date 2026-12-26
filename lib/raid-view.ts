import 'server-only';

import { db } from '@/lib/db';
import { heldSlots, holdState } from '@/lib/core-hold';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { characterRoles } from '@/lib/class-roles';
import { COMPOSITION_ROLES, type CompositionRole, type Role } from '@/lib/design/class-colors';
import { lootEnabled } from '@/lib/flags';
import { loadPair } from '@/lib/reserve-pair';
import { DEFAULT_RESERVE_COUNT } from '@/lib/loot-rules';
import { toComposition, viewerReserves, type Composition, type RaidResponse } from '@/lib/raids';
import { countsForBars } from '@/lib/signup-rules';
import { placement, type Place } from '@/lib/signup-placement';
import { freeSlots, signupRole } from '@/lib/signup-slots';
import { SITE_URL } from '@/lib/config';
import { lockInAt } from '@/lib/tick-rules';
import { levelForBot } from '@/lib/character-level';
import { linkedNight } from '@/lib/raid-link';
import { bothNightsOpen } from '@/lib/signup-both-nights';

type ViewerCharacter = { id: string; name: string; wowClass: string; spec: string; raidRole: string };
const viewerCharacter = (c: { id: string; name: string; class: string; spec: string; raidRole: string }): ViewerCharacter => ({
  id: c.id, name: c.name, wowClass: c.class.toLowerCase(), spec: c.spec, raidRole: c.raidRole.toLowerCase(),
});
/** The brought character also carries its level (SYNC-SPEC §4); stale levels read as unknown. */
type BroughtCharacter = ViewerCharacter & ReturnType<typeof levelForBot>;
const BROUGHT = { select: { ...MAIN_CHARACTER.select, level: true, levelCheckedAt: true } } as const;

export type RaidView = {
  id: string;
  name: string;
  status: 'SCHEDULED' | 'LOCKED' | 'DONE' | 'CANCELLED';
  startsAt: string;
  endsAt: string;
  locksAt: string;
  durationMin: number;
  notes: string | null;
  /** Set when status is CANCELLED and the officer gave one. */
  cancelledReason: string | null;
  late: boolean;
  template: { name: string; short: string; size: number } | null;
  requirements: Composition;
  /** Roster acceptances per role, for the composition bars. */
  bars: Composition;
  /** `standby` is the stand-by count; `bench` stays as a copy of it for older bots (SYNC-SPEC §3). */
  counts: { accepted: number; tentative: number; declined: number; unanswered: number; standby: number; bench: number; roster: number; attended: number };
  /** At least one role has a free slot for a member who isn't core. */
  slotsLeft: boolean;
  /** False when the raid is core list only: the post shows no stand-by invite (SYNC-SPEC §7, Stand-by off). */
  standbyAllowed: boolean;
  discord: { threadId: string | null; messageId: string | null };
  /** The officers' raid thread in #officer-chat, null until its first post's ack (SYNC-SPEC §8). */
  officerThreadId: string | null;
  /** `startsAt − lockInHours` (ISO), and when lock-in ran (ISO), null until it has (SYNC-SPEC §4). */
  lockInAt: string;
  lockedInAt: string | null;
  url: string;
  /** The other linked night and whether the member can still answer both (SYNC-SPEC §4). */
  linked: { id: string; name: string; startsAt: string; night: 'first' | 'follow_up'; bothOpen: boolean; /** The two nights share one set of loot reserves (a pair scheduled after shared reserves shipped). */ sharedReserves: boolean } | null;
  /** Null when the viewer has no sign-up, which also means they cannot reserve. */
  /** `core`: the viewer's character on this raid's core list, `held` while the hold is active (SYNC-SPEC §4). */
  viewer: ({ standing: 'ROSTER' | 'BENCH'; response: RaidResponse | null; place: Place | null; placement: string | null; core: { characterId: string; characterName: string; held: boolean } | null; character: BroughtCharacter | null; role: CompositionRole | null; roleChosen: boolean; characters?: (BroughtCharacter & { isMain: boolean; roles: CompositionRole[] })[] } & ReturnType<typeof viewerReserves>) | null;
};

/** GET /api/bot/raids/:id (SYNC-SPEC §4): everything the embed needs, and the viewer's own standing and reserves when asked. */
export async function loadRaidView(id: string, viewerDiscordId: string | null): Promise<RaidView | null> {
  const pair = await loadPair(id);
  const r = await db.raid.findUnique({
    where: { id },
    select: {
      id: true, templateId: true, reservesAllowed: true, standbyAllowed: true, name: true, status: true, startsAt: true, locksAt: true, durationMin: true, cancelledAt: true, notes: true, cancelReason: true, requirements: true, postedAt: true, discordThreadId: true, discordMessageId: true, officerThreadId: true, lockInHours: true, lockedInAt: true,
      firstNight: { select: { id: true, name: true, startsAt: true, durationMin: true, cancelledAt: true } },
      followUp: { select: { id: true, name: true, startsAt: true, durationMin: true, cancelledAt: true } },
      template: { select: { name: true, short: true, size: true } },
      series: { select: { postAheadDays: true } },
      core: { select: { userId: true, characterId: true, releasedAt: true, character: { select: { name: true, raidRole: true } } } },
      signups: { select: { userId: true, standing: true, response: true, attended: true, movedOffAt: true, chosenRole: true, character: BROUGHT, user: { select: { discordId: true, rank: true, characters: { ...MAIN_CHARACTER, ...BROUGHT } } } } },
    },
  });
  if (!r) return null;
  // Only the viewer's own picks are reported (viewerReserves), so only theirs are counted.
  const held = new Map(viewerDiscordId ? (await db.reserve.groupBy({ by: ['userId'], where: { raidId: pair?.homeId ?? id, user: { discordId: viewerDiscordId } }, _count: { _all: true } })).map((g) => [g.userId, g._count._all] as const) : []);
  const otherNight = linkedNight(r);
  // LINKED_NIGHTS is deliberately narrow for calendar reads; this endpoint alone needs
  // both stored sign-up closes and states to calculate `bothOpen`.
  const linked = otherNight ? await db.raid.findMany({
    where: { id: { in: [r.id, otherNight.id] } },
    select: { id: true, status: true, locksAt: true, startsAt: true, durationMin: true, cancelledAt: true },
  }).then((nights) => {
    const requested = nights.find((night) => night.id === r.id);
    const other = nights.find((night) => night.id === otherNight.id);
    return requested && other
      ? { id: otherNight.id, name: otherNight.name, startsAt: otherNight.startsAt, night: otherNight.night, bothOpen: bothNightsOpen(requested, other), sharedReserves: pair?.shared ?? false }
      : null;
  }) : null;
  const rows = r.signups.map((s) => ({ userId: s.userId, characterId: characterBrought(s)?.id ?? null, standing: s.standing, response: (s.response?.toLowerCase() as RaidResponse | undefined) ?? null, role: signupRole(s.chosenRole, characterBrought(s)), chosenRole: s.chosenRole, attended: s.attended, character: characterBrought(s), discordId: s.user.discordId, rank: s.user.rank, movedOffAt: s.movedOffAt, trial: s.user.rank === 'TRIAL', held: held.get(s.userId) ?? 0 }));
  const roster = rows.filter((s) => s.standing === 'ROSTER');
  const mine = viewerDiscordId ? rows.find((s) => s.discordId === viewerDiscordId) : undefined;
  const characters = mine ? await db.character.findMany({ where: { user: { discordId: viewerDiscordId! } },
    orderBy: [{ isMain: 'desc' }, { name: 'asc' }], select: { ...BROUGHT.select, isMain: true } }) : [];
  // Each character with its level and the roles it can play, its own first; sent when there is more than one choice (SYNC-SPEC §4, Chosen role).
  const choices = characters.map((c) => ({ ...viewerCharacter(c), ...levelForBot(c), isMain: c.isMain, roles: characterRoles(c) }));
  // A table counts once it has an item, as for the reserve reminder. A trial can't reserve, so for them there is none,
  // and nor is there for anyone while the raid's reserves are off.
  const hasLootTable = !!mine && !mine.trial && r.reservesAllowed && lootEnabled() && r.templateId !== null && (await db.lootTableEntry.count({ where: { boss: { templateId: r.templateId } } })) > 0;
  const postAhead = (r.series?.postAheadDays ?? 14) * 24 * 3_600_000;
  // Stand-by (SYNC-SPEC §3): bench rows with Accept or Tentative.
  const standby = rows.filter((s) => s.standing === 'BENCH' && (s.response === 'accept' || s.response === 'tentative')).length;
  const holds = r.core.map((c) => ({ userId: c.userId, characterId: c.characterId, releasedAt: c.releasedAt, role: c.character.raidRole.toLowerCase() as Role }));
  const free = freeSlots(toComposition(r.requirements), heldSlots(holds, rows), rows);
  const myCore = mine ? r.core.find((c) => c.userId === mine.userId) : undefined;
  const core = myCore ? { characterId: myCore.characterId, characterName: myCore.character.name, held: myCore.releasedAt === null } : null;
  const corePlace = myCore && mine ? { characterName: myCore.character.name, state: holdState({ ...myCore, role: null }, mine) } : null;
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    startsAt: r.startsAt.toISOString(),
    endsAt: new Date(r.startsAt.getTime() + r.durationMin * 60_000).toISOString(),
    locksAt: r.locksAt.toISOString(),
    durationMin: r.durationMin,
    notes: r.notes,
    cancelledReason: r.status === 'CANCELLED' ? r.cancelReason : null,
    late: r.postedAt !== null && r.startsAt.getTime() - r.postedAt.getTime() < postAhead - 24 * 3_600_000,
    template: r.template,
    requirements: toComposition(r.requirements),
    bars: countsForBars(rows),
    counts: {
      accepted: roster.filter((s) => s.response === 'accept').length,
      tentative: rows.filter((s) => s.response === 'tentative').length,
      declined: rows.filter((s) => s.response === 'absent').length,
      unanswered: roster.filter((s) => s.response === null).length,
      standby,
      bench: standby,
      roster: roster.length,
      attended: rows.filter((s) => s.attended === true).length,
    },
    slotsLeft: COMPOSITION_ROLES.some((role) => free[role] > 0),
    standbyAllowed: r.standbyAllowed,
    discord: { threadId: r.discordThreadId, messageId: r.discordMessageId },
    officerThreadId: r.officerThreadId,
    lockInAt: lockInAt(r).toISOString(),
    lockedInAt: r.lockedInAt?.toISOString() ?? null,
    url: `${SITE_URL}/members/calendar/${r.id}`,
    linked,
    viewer: mine ? { standing: mine.standing, response: mine.response, ...placement({ ...mine, standbyAllowed: r.standbyAllowed }, corePlace), core, character: mine.character ? { ...viewerCharacter(mine.character), ...levelForBot(mine.character) } : null,
      // A stored choice the character can't play counts as the default (signupRole).
      role: mine.role, roleChosen: mine.role !== null && mine.chosenRole?.toLowerCase() === mine.role,
      ...(choices.reduce((n, c) => n + c.roles.length, 0) > 1 ? { characters: choices } : {}), ...viewerReserves({ id: r.id, lockStartsAt: pair?.lockNight.startsAt ?? r.startsAt, hasLootTable }, mine.held, pair?.reserveCount ?? DEFAULT_RESERVE_COUNT, new Date(), lootEnabled()) } : null,
  };
}
