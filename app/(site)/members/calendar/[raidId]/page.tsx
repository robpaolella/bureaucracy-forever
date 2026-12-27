import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { LootLog } from '@/components/loot/LootLog';
import { RaidLoot } from '@/components/loot/RaidLoot';
import { RAID_LOOT } from '@/content/loot';
import { loadMemberRaidLoot } from '@/lib/member-loot';
import { Reserves } from '@/components/loot/Reserves';
import { ReserveLootButton, ReservesOpen } from '@/components/loot/ReservesOpen';
import { AttendanceForm } from '@/components/raid/AttendanceForm';
import { ManageSignupsProvider } from '@/components/raid/ManageSignups';
import { OfficerActions } from '@/components/raid/OfficerActions';
import { RaidResponseControl } from '@/components/raid/RaidResponse';
import { RaidSummary } from '@/components/raid/RaidSummary';
import type { Addable } from '@/components/raid/AddSomeone';
import type { RemoveInfo } from '@/components/raid/RemoveSignup';
import { RosterByRole } from '@/components/raid/RosterByRole';
import { StandbyCard } from '@/components/raid/StandbyCard';
import { LocalTime } from '@/components/time/LocalTime';
import { ToastHost } from '@/components/ui';
import { db } from '@/lib/db';
import { freshLevel } from '@/lib/character-level';
import { GUILD_TIMEZONE } from '@/lib/config';
import { buildRaidRows } from '@/lib/raid-rows';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import type { Role, WowClass } from '@/lib/design/class-colors';
import { isStagingDeployment } from '@/lib/deploy-env';
import { discordThreadUrl } from '@/lib/discord-links';
import { lootEnabled, openUntilStart } from '@/lib/flags';
import { loadActiveReserves, loadAwards, loadLootLogContext, loadLootTable, loadReserveTargets } from '@/lib/loot-data';
import { reservesLocked } from '@/lib/loot-rules';
import { loadPair, pairInfo, pairLockAt, pairLocked } from '@/lib/reserve-pair';
import { loadActiveTemplates } from '@/lib/raid-cards';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';
import { bothNightsOpen } from '@/lib/signup-both-nights';
import { heldSlots, holdState } from '@/lib/core-hold';
import { acceptedSlots, addableMembers, classCounts, overByRole, signupsClosed, splitStanding, tentativeSlots, viewerPlace } from '@/lib/raid-detail';
import { countAccepted, isUpcoming, linkOpensReserves, parseRequirements, RESERVES_PARAM, sourceSplit, type RaidCard, type RaidResponse } from '@/lib/raids';
import { freeSlots, signupCountRole, signupRole } from '@/lib/signup-slots';
import { lockInAt } from '@/lib/tick-rules';
import { ROSTER_RANKS } from '@/lib/series';
import { getSession } from '@/lib/session';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { BACK_TO_CALENDAR, RAID_EYEBROW, SUMMARY } from '@/content/raid';
import { RESERVES } from '@/content/reserves';

/** The brought character's fields, with the level fields `freshLevel` reads. */
const SIGNUP_CHARACTER = { ...MAIN_CHARACTER.select, level: true, levelCheckedAt: true } as const;

type Params = { params: Promise<{ raidId: string }> };
type Props = Params & { searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  // The raid's name is guild data too: no read for anyone the page itself refuses.
  const session = await getSession();
  if (!session || session.role === 'social') notFound();
  const { raidId } = await params;
  const raid = await db.raid.findUnique({ where: { id: raidId }, select: { name: true } });
  return { title: raid?.name ?? 'Raid', robots: { index: false, follow: false } };
}

/**
 * Raid detail (docs/04 § Raid detail, SYNC-SPEC §9.5): the viewer's own response in the
 * head, the roster grouped by role (signed-up members and core members who haven't answered) with Answer and Via columns, the
 * Absent list, the stand-by, and the composition card. Officers get the actions row, "Answer for them" on
 * every row, "Add someone", "Nudge core members" (on the roster heading), "Move to stand-by" and "Move to roster", "Over by N" and, after the night, attendance;
 * "Remove" on every row lasts until the raid is marked done.
 * Guild Members and officers only: a social gets the 404 before anything is read.
 */
export default async function RaidDetailPage({ params, searchParams }: Props) {
  const session = await getSession();
  if (!session || session.role === 'social') notFound();
  const [{ raidId }, query] = await Promise.all([params, searchParams]);
  const plannerAccess = await canAccessOfficerArea(session);

  const [raid, me, members, templates] = await Promise.all([
    db.raid.findUnique({
      where: { id: raidId },
      select: {
        ...LINKED_NIGHTS,
        id: true,
        name: true,
        startsAt: true,
        durationMin: true,
        notes: true,
        cancelledAt: true,
        cancelReason: true,
        requirements: true,
        status: true,
        locksAt: true,
        discordThreadId: true,
        seriesId: true,
        templateId: true,
        reservesAllowed: true,
        reserveCount: true,
        sharedReserves: true,
        standbyAllowed: true,
        titleAddition: true,
        lockInHours: true,
        lockedInAt: true,
        core: { select: { userId: true, characterId: true, releasedAt: true, character: { select: SIGNUP_CHARACTER }, user: { select: { discordId: true, discordName: true } } } },
        template: { select: { id: true, short: true, name: true } },
        signups: {
          select: {
            id: true,
            userId: true,
            response: true,
            standing: true,
            attended: true,
            queuedAt: true,
            movedOffAt: true,
            chosenRole: true,
            source: true,
            reason: true,
            updatedAt: true,
            character: { select: SIGNUP_CHARACTER },
            user: { select: { discordId: true, discordName: true, rank: true, characters: { ...MAIN_CHARACTER, select: SIGNUP_CHARACTER } } },
            setBy: { select: { discordName: true, characters: MAIN_CHARACTER } },
          },
        },
      },
    }),
    db.user.findUnique({
      where: { discordId: session.discordId },
      select: { defaultCharacterId: true, characters: { select: { id: true, name: true, class: true, spec: true, raidRole: true, isMain: true, level: true, levelCheckedAt: true }, orderBy: [{ isMain: 'desc' }, { name: 'asc' }] } },
    }),
    plannerAccess
      ? db.user.findMany({ where: { inGuild: true, role: { in: ['MEMBER', 'OFFICER'] }, rank: { in: [...ROSTER_RANKS] } }, select: { id: true, discordName: true, rank: true, characters: MAIN_CHARACTER }, orderBy: { discordName: 'asc' } })
      : Promise.resolve([]),
    plannerAccess ? loadActiveTemplates() : Promise.resolve([]),
  ]);
  if (!raid) notFound();

  const now = new Date();
  const linked = linkedNight(raid);
  // The client receives only this derived flag, never the server-only bothNightsOpen rule.
  const linkedState = linked
    ? await db.raid.findUnique({
      where: { id: linked.id },
      select: {
        id: true, status: true, locksAt: true, startsAt: true, durationMin: true, cancelledAt: true,
        signups: { where: plannerAccess ? undefined : { user: { discordId: session.discordId } }, select: { response: true, userId: true, user: { select: { discordId: true } } } },
        core: { where: { releasedAt: null }, select: { userId: true } },
      },
    })
    : null;
  // Officers' "Change" needs each row member's characters; a member's page never loads them. It closes at the start time
  // (the server refuses a change then, SYNC-SPEC §7) and on a raid marked done, so neither is loaded after that.
  const changeOpen = plannerAccess && raid.status !== 'DONE' && now.getTime() < raid.startsAt.getTime();
  const rowCharacterList = changeOpen
    ? await db.character.findMany({
        where: { userId: { in: raid.signups.map((s) => s.userId) } },
        select: { userId: true, id: true, name: true, class: true, raidRole: true, level: true, levelCheckedAt: true },
        orderBy: [{ isMain: 'desc' }, { name: 'asc' }],
      })
    : [];

  const rows = buildRaidRows(raid, changeOpen, rowCharacterList, now);
  const { roster, standby } = splitStanding(rows);
  const mine = raid.signups.find((s) => s.user.discordId === session.discordId);
  const requirements = parseRequirements(raid.requirements);
  const holdSignups = raid.signups.map((s) => ({ userId: s.userId, response: (s.response?.toLowerCase() as RaidResponse | undefined) ?? null, characterId: characterBrought(s)?.id ?? null }));
  const holds = raid.core.map((c) => ({ userId: c.userId, characterId: c.characterId, releasedAt: c.releasedAt, role: c.character.raidRole.toLowerCase() as Role }));
  const held = heldSlots(holds, holdSignups);
  const accepted = acceptedSlots(rows);
  const tentative = tentativeSlots(rows);
  const classes = classCounts(rows);
  // "Over by N" is for officers only (SYNC-SPEC §9.5).
  const over = plannerAccess ? overByRole(requirements, held, rows) : null;
  const coreUnanswered = rows.filter((r) => r.held).length;
  const activeHold = raid.core.find((c) => c.user.discordId === session.discordId && c.releasedAt === null);
  const card: RaidCard = {
    linked: linked && linkedState
      ? {
        ...linked,
        bothOpen: bothNightsOpen(raid, linkedState, now),
        mine: (linkedState.signups.find((signup) => signup.user.discordId === session.discordId)?.response?.toLowerCase() as RaidResponse | undefined) ?? null,
      }
      : linked,
    id: raid.id,
    name: raid.name,
    startsAt: raid.startsAt.toISOString(),
    durationMin: raid.durationMin,
    notes: raid.notes,
    cancelled: raid.cancelledAt !== null,
    requirements,
    // Composition counts roster acceptances only (SYNC-SPEC §7).
    counts: countAccepted(roster),
    mine: (mine?.response?.toLowerCase() as RaidResponse | undefined) ?? null,
    signupRole: mine ? signupCountRole(mine.chosenRole, characterBrought(mine)) : undefined,
    status: raid.status,
    locksAt: raid.locksAt.toISOString(),
    short: raid.template?.short ?? null,
    onRoster: mine?.standing === 'ROSTER',
    reservesAllowed: raid.reservesAllowed,
    reserveCount: raid.reserveCount,
    sharedReserves: raid.sharedReserves,
    standbyAllowed: raid.standbyAllowed,
    coreHold: activeHold !== undefined,
    coreCharacterId: activeHold?.characterId ?? null,
    titleAddition: raid.titleAddition,
  };
  const past = !isUpcoming(card, now);
  // Taking answers now: not past, cancelled, locked or beyond the sign-ups close, even before the tick flips the status.
  const open = !signupsClosed(card, past, now);
  // Roster lock-in has run or is due: the tick may not have processed it yet.
  const lockedIn = raid.lockedInAt !== null || now.getTime() >= lockInAt(raid).getTime();
  const myHold = raid.core.find((c) => c.user.discordId === session.discordId);
  const myPlace = past || card.cancelled
    ? null
    : viewerPlace(
        mine ? { standing: mine.standing, response: card.mine, role: signupRole(mine.chosenRole, characterBrought(mine)), rank: mine.user.rank, movedOffAt: mine.movedOffAt } : null,
        myHold ? { characterName: myHold.character.name, state: holdState({ userId: myHold.userId, characterId: myHold.characterId, releasedAt: myHold.releasedAt, role: null }, holdSignups.find((s) => s.userId === myHold.userId) ?? null) } : null,
        open,
        Object.values(freeSlots(requirements, held, rows)).some((n) => n > 0),
        raid.standbyAllowed,
      );
  const addable: Addable[] | null = plannerAccess && !past && !card.cancelled ? addableMembers(members, rows) : null;
  // The Remove window only offers both nights when this member has a sign-up or live core entry on the partner.
  // This page supplies that fact so opening the window never triggers another browser request.
  const otherNightMembers = plannerAccess ? linkedState : null;
  // "Remove" lasts until the raid is marked done, past its end (SYNC-SPEC §9.5); its window names each member's reserves.
  // The pair is read once for everything below that needs it.
  const pairLoaded = await loadPair(raid.id);
  const remove: RemoveInfo | null = plannerAccess && !card.cancelled && raid.status !== 'DONE'
    ? {
        started: now.getTime() >= raid.startsAt.getTime(),
        reserves: Object.fromEntries((await db.reserve.groupBy({ by: ['userId'], where: { raidId: pairLoaded?.homeId ?? raid.id }, _count: { _all: true } })).map((g) => [g.userId, g._count._all])),
        sharedReserves: pairLoaded?.shared ?? false,
        otherNightSignups: Object.fromEntries((linkedState?.signups ?? []).map(({ userId }) => [userId, true] as const)),
        otherNightMembers: Object.fromEntries([...(otherNightMembers?.signups ?? []), ...(otherNightMembers?.core ?? [])].map(({ userId }) => [userId, true] as const)),
      }
    : null;
  const answered = rows.filter((r) => r.response !== null);

  // Loot reserves: behind LOOT_ENABLED, on raids whose tier has a table.
  const showLoot = lootEnabled() && raid.templateId !== null;
  const [loadedTable, reserves, reserveTargets, awards, logContext, nightReserves] = showLoot
    ? await Promise.all([
        // Officers get the empty view too, so the loot log can add a tier's first item.
        loadLootTable(raid.templateId!, { allowEmpty: plannerAccess }),
        // Officers see every member holding picks on the pair, not only those signed up for this night.
        loadActiveReserves(raid.id, { pair: pairLoaded, stored: plannerAccess }),
        loadReserveTargets(raid.id, session.discordId, plannerAccess, pairLoaded),
        plannerAccess ? loadAwards(raid.id) : Promise.resolve([]),
        plannerAccess ? loadLootLogContext(raid.id, pairLoaded) : Promise.resolve(null),
        // The loot log resolves winners from this night's Accept and Tentative holders only; the full list above is for display.
        plannerAccess ? loadActiveReserves(raid.id, { pair: pairLoaded }) : Promise.resolve([]),
      ])
    : [null, [], null, [], null, []];
  // The reserves window and the member loot list keep their rule: a table with items.
  const table = loadedTable && Object.keys(loadedTable.items).length > 0 ? loadedTable : null;
  const memberLoot = table && reserveTargets && !plannerAccess && session.role === 'member' ? await loadMemberRaidLoot(raid.id) : null;
  const reservePair = showLoot ? pairLoaded : null;
  const locked = reservePair ? pairLocked(reservePair, now) : reservesLocked(raid.startsAt, now);
  // The bot's reserves link (SYNC-SPEC §4) opens the viewer's own window, when they could open it themselves.
  const reserveWindow = table && reserveTargets && raid.reservesAllowed
    ? { locked, cancelled: reservePair?.cancelled ?? card.cancelled, targets: reserveTargets.targets }
    : null;
  // The header button follows the bot link's own-target eligibility rule, without needing its query.
  const canOpenReserves = linkOpensReserves('1', reserveWindow);
  const openReserves = linkOpensReserves(query[RESERVES_PARAM], reserveWindow);

  return (
    <ToastHost>
      <ReservesOpen openOnLoad={openReserves}>
      <div className="flex flex-col gap-8 px-4 pb-12 pt-8 md:px-12 md:pt-11">
        <section className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div className="flex flex-col gap-3">
            <Link href="/members/calendar" className="inline-flex min-h-11 items-center self-start text-small text-fg-3 underline-offset-4 hover:underline">
              ← {BACK_TO_CALENDAR}
            </Link>
            {card.linked && (
              <nav aria-label="Raid nights" className="flex flex-wrap gap-2">
                {[{ id: card.id, startsAt: card.startsAt, durationMin: card.durationMin, cancelled: card.cancelled, current: true }, { ...card.linked, current: false }]
                  .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
                  .map((night) => {
                    const finished = !night.cancelled && new Date(night.startsAt).getTime() + night.durationMin * 60_000 < now.getTime();
                    const label = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: GUILD_TIMEZONE }).format(new Date(night.startsAt));
                    return (
                      <Link key={night.id} href={`/members/calendar/${night.id}`} aria-current={night.current ? 'page' : undefined} className={night.current ? 'inline-flex min-h-11 items-center rounded-control border border-teal bg-teal-wash px-3 text-sm font-semibold text-fg' : 'inline-flex min-h-11 items-center rounded-control border border-line-strong px-3 text-sm text-fg-2 hover:border-teal'}>
                        {label}{!night.current && (night.cancelled ? ' · Cancelled' : finished ? ' · Finished' : '')}
                      </Link>
                    );
                  })}
              </nav>
            )}
            <span className="font-eyebrow text-label font-semibold uppercase tracking-[0.28em] text-sand">{RAID_EYEBROW}</span>
            <h1 className="font-display text-[34px] font-medium leading-[1.05] tracking-[-0.02em] md:text-[44px]">
              {raid.name}
              {card.cancelled && <span className="ml-3 align-middle text-base font-normal text-stop">Cancelled</span>}
            </h1>
            <LocalTime startsAt={card.startsAt} durationMin={card.durationMin} />
            {table && reserveTargets && (
              <div className="flex flex-wrap gap-x-5">
                <a href="#loot-reserves" className="inline-flex min-h-11 items-center self-start text-small text-teal underline underline-offset-4">
                  {RESERVES.heading}
                </a>
                {memberLoot && <a href="#raid-loot" className="inline-flex min-h-11 items-center self-start text-small text-teal underline underline-offset-4">{RAID_LOOT.heading}</a>}
              </div>
            )}
            {card.cancelled && raid.cancelReason && (
              <p className="text-sm text-fg-2">
                <span className="text-fg-3">{SUMMARY.cancelReason}</span> {raid.cancelReason}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-3 md:flex-row md:items-start">
            {canOpenReserves && <ReserveLootButton />}
            <RaidResponseControl
              raid={card}
              viewer={{ role: session.role, raidRole: (characterBrought({ user: me ?? { characters: [] } })?.raidRole.toLowerCase() as Role | undefined) ?? null }}
              characters={(me?.characters ?? []).map((character) => ({
                id: character.id,
                name: character.name,
                wowClass: character.class.toLowerCase() as WowClass,
                spec: character.spec,
                role: character.raidRole.toLowerCase() as Role,
                isMain: character.isMain,
                level: freshLevel(character),
              }))}
              defaultCharacterId={me?.defaultCharacterId ?? null}
              broughtId={mine ? characterBrought(mine)?.id ?? null : null}
              past={past}
              now={now.toISOString()}
              place={myPlace && { ...myPlace, answer: card.mine }}
            />
          </div>
        </section>

        <ManageSignupsProvider>
        <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_380px] md:items-start">
          <div className="order-2 flex flex-col gap-6 md:order-1">
            {plannerAccess && <OfficerActions raid={card} past={past} manageable={remove !== null} reserveHolds={remove ? Object.values(remove.reserves) : undefined} threadUrl={discordThreadUrl(raid.discordThreadId)} fromSeries={raid.seriesId !== null} template={raid.template ? { id: raid.template.id, name: raid.template.name } : null} templates={templates} lootOn={lootEnabled()} openUntilStart={openUntilStart()} />}
            {plannerAccess && past && !card.cancelled && <AttendanceForm raidId={raid.id} rows={rows} />}
            <RosterByRole raidId={raid.id} rows={roster} now={now.toISOString()} canAnswerFor={plannerAccess && !past && !card.cancelled} showAttendance={past} officer={plannerAccess} posted={raid.discordThreadId !== null} open={open} requirements={requirements} coreUnanswered={coreUnanswered} lockedIn={lockedIn} live={!past && !card.cancelled} me={mine?.userId ?? myHold?.userId} standby={standby} canMove={plannerAccess && !past && !card.cancelled} addable={addable} over={over} remove={remove} linked={card.linked} startsAt={card.startsAt} />
          </div>
          <div className="order-1 flex flex-col gap-6 md:order-2">
            <RaidSummary accepted={accepted} tentative={tentative} coreUnanswered={lockedIn ? 0 : coreUnanswered} classes={classes} requirements={requirements} standby={standby.length} split={sourceSplit(answered)} notes={raid.notes} cancelled={card.cancelled} status={raid.status} locksAt={raid.locksAt.toISOString()} core={raid.core.length > 0} lockedIn={raid.lockedInAt !== null} lockInAt={lockInAt(raid).toISOString()} over={over} />
            <StandbyCard raidId={raid.id} rows={standby} showOrder={plannerAccess} officer={plannerAccess && !past && !card.cancelled} me={mine?.userId} remove={remove} linked={card.linked} startsAt={card.startsAt} standbyAllowed={raid.standbyAllowed} />
          </div>
        </div>
        </ManageSignupsProvider>

        {table && reserveTargets && !raid.reservesAllowed && (
          <section id="loot-reserves" className="flex scroll-mt-24 flex-col gap-3 rounded-card border border-line bg-ink-850 p-4 md:p-5" aria-labelledby="reserves-heading">
            <h2 id="reserves-heading" className="font-display text-2xl font-medium">{RESERVES.heading}</h2>
            <p className="text-sm text-fg-2">{RESERVES.off}</p>
          </section>
        )}
        {table && reserveTargets && raid.reservesAllowed && (
          <Reserves
            raid={{ id: raid.id, name: raid.name, startsAt: card.startsAt }}
            table={table}
            reserves={reserves}
            pair={pairInfo(reservePair!)}
            lockAt={pairLockAt(reservePair!).toISOString()}
            locked={locked}
            cancelled={reservePair?.cancelled ?? card.cancelled}
            officer={plannerAccess}
            targets={reserveTargets.targets}
            reason={reserveTargets.reason ? RESERVES[reserveTargets.reason] : null}
            trialClear={reserveTargets.trialClear}
          />
        )}
        {memberLoot && <RaidLoot key={raid.id} raidId={raid.id} initial={memberLoot} />}
        {loadedTable && logContext && !card.cancelled && raid.templateId && (
          <LootLog raidId={raid.id} templateId={raid.templateId} templateName={raid.template?.name ?? ''} table={loadedTable} reserves={nightReserves} candidates={logContext.candidates} raidAwards={logContext.raidAwards} hrAwards={logContext.hrAwards} awards={awards} staging={isStagingDeployment()} />
        )}
      </div>
      </ReservesOpen>
    </ToastHost>
  );
}
