import 'server-only';
import { db } from '@/lib/db';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';
import { bothNightsOpen } from '@/lib/signup-both-nights';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import type { Role } from '@/lib/design/class-colors';
import { heldSlots, holdState } from '@/lib/core-hold';
import { acceptedSlots, signupsClosed, viewerPlace } from '@/lib/raid-detail';
import { parseRequirements, type RaidCard, type RaidResponse, type RaidTemplateOption } from '@/lib/raids';
import { freeSlots, signupCountRole, signupRole } from '@/lib/signup-slots';

/**
 * Raids from `since` onward as calendar cards, with the Accepts per role (each in the role it
 * counts in; Tentatives and held core slots add nothing) and the viewer's own answer and place. Shared by the calendar page and GET /api/raids.
 */
export async function loadRaidCards(since: Date, viewerDiscordId: string | null): Promise<RaidCard[]> {
  const raids = await db.raid.findMany({
    where: { startsAt: { gte: since } },
    orderBy: { startsAt: 'asc' },
    select: {
      ...LINKED_NIGHTS,
      id: true,
      name: true,
      startsAt: true,
      durationMin: true,
      notes: true,
      cancelledAt: true,
      requirements: true,
      status: true,
      locksAt: true,
      standbyAllowed: true,
      template: { select: { short: true } },
      core: { select: { userId: true, characterId: true, releasedAt: true, character: { select: { name: true, raidRole: true } }, user: { select: { discordId: true } } } },
      signups: { select: { userId: true, response: true, standing: true, movedOffAt: true, chosenRole: true, character: { select: MAIN_CHARACTER.select }, user: { select: { discordId: true, rank: true, characters: MAIN_CHARACTER } } } },
    },
  });
  const now = new Date();
  // `LINKED_NIGHTS` deliberately keeps browser data small. Fetch the close state once for
  // every loaded night and its partner, rather than doing a query per calendar card.
  const partnerIds = raids.flatMap((raid) => [raid.firstNight?.id, raid.followUp?.id].filter((id): id is string => Boolean(id)));
  const linkedStates = partnerIds.length
    ? await db.raid.findMany({
      where: { id: { in: [...new Set([...raids.map((raid) => raid.id), ...partnerIds])] } },
      select: { id: true, status: true, locksAt: true, startsAt: true, durationMin: true, cancelledAt: true, signups: { where: { user: { discordId: viewerDiscordId ?? '' } }, select: { response: true } } },
    })
    : [];
  const stateById = new Map(linkedStates.map((raid) => [raid.id, raid]));
  return raids.map((r) => {
    const signups = r.signups.map((s) => {
      const brought = characterBrought(s);
      return {
        userId: s.userId,
        characterId: brought?.id ?? null,
        response: (s.response?.toLowerCase() as RaidResponse | undefined) ?? null,
        standing: s.standing,
        role: signupRole(s.chosenRole, brought),
        countRole: signupCountRole(s.chosenRole, brought),
        rank: s.user.rank,
        movedOffAt: s.movedOffAt,
        mine: viewerDiscordId !== null && s.user.discordId === viewerDiscordId,
      };
    });
    const requirements = parseRequirements(r.requirements);
    const holds = r.core.map((c) => ({ userId: c.userId, characterId: c.characterId, releasedAt: c.releasedAt, role: c.character.raidRole.toLowerCase() as Role }));
    const held = heldSlots(holds, signups);
    const accepted = acceptedSlots(signups);
    const me = signups.find((s) => s.mine);
    const myCore = viewerDiscordId !== null ? r.core.find((c) => c.user.discordId === viewerDiscordId) : undefined;
    const card = { startsAt: r.startsAt.toISOString(), cancelled: r.cancelledAt !== null, status: r.status, locksAt: r.locksAt.toISOString() };
    const open = !signupsClosed(card, r.startsAt.getTime() + r.durationMin * 60_000 < now.getTime(), now);
    const free = freeSlots(requirements, held, signups);
    const core = myCore ? { characterName: myCore.character.name, state: holdState({ userId: myCore.userId, characterId: myCore.characterId, releasedAt: myCore.releasedAt, role: null }, me ?? null) } : null;
    // Someone with no sign-up and no core slot is only told when there is nothing left to take, or the raid is core list only.
    const place = viewerDiscordId !== null ? viewerPlace(me ?? null, core, open, Object.values(free).some((n) => n > 0), r.standbyAllowed) : null;
    return {
      id: r.id,
      name: r.name,
      linked: (() => {
        const linked = linkedNight(r);
        const other = linked && stateById.get(linked.id);
        const current = stateById.get(r.id);
        return linked && current && other
          ? { ...linked, bothOpen: bothNightsOpen(current, other, now), mine: (other.signups[0]?.response?.toLowerCase() as RaidResponse | undefined) ?? null }
          : linked;
      })(),
      startsAt: card.startsAt,
      durationMin: r.durationMin,
      notes: r.notes,
      cancelled: card.cancelled,
      requirements,
      // DPS rides in `melee`: the cards show three roles and read the pair as one (lib/raids.ts toComposition).
      counts: { tank: accepted.tank, healer: accepted.healer, melee: accepted.dps, ranged: 0 },
      mine: me?.response ?? null,
      signupRole: me?.countRole,
      status: r.status,
      locksAt: card.locksAt,
      short: r.template?.short ?? null,
      onRoster: me?.standing === 'ROSTER',
      coreHold: myCore !== undefined && myCore.releasedAt === null,
      coreCharacterId: myCore !== undefined && myCore.releasedAt === null ? myCore.characterId : null,
      place: place && { ...place, answer: me?.response ?? null },
    };
  });
}

/** The active raid templates the schedule form offers, by name. */
export async function loadActiveTemplates(): Promise<RaidTemplateOption[]> {
  const rows = await db.raidTemplate.findMany({ where: { active: true }, select: { id: true, name: true, durationMin: true, requirements: true }, orderBy: { name: 'asc' } });
  return rows.map((t) => ({ id: t.id, name: t.name, durationMin: t.durationMin, requirements: parseRequirements(t.requirements) }));
}
