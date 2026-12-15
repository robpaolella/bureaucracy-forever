import { ClassAvatar, DiscordName, SourceBadge, StatusPill } from '@/components/ui';
import { cn } from '@/lib/cn';
import { CLASS_COLORS, COMPOSITION_LABELS, COMPOSITION_ROLES, type CompositionRole } from '@/lib/design/class-colors';
import { canChangeBringing, chosenRole, groupByRole, replacementChoices, splitStanding, type DetailRow } from '@/lib/raid-detail';
import type { Composition } from '@/lib/raids';
import type { LinkedNight } from '@/lib/raid-link';
import { relativeDate } from '@/lib/time';
import { ANSWER_LABEL, OVER, ROSTER, SET_BY, UNKNOWN_MAIN } from '@/content/raid';
import { CORE_PICKER } from '@/content/calendar';
import { AnswerFor } from './AnswerFor';
import { ChangeBringing } from './ChangeBringing';
import { ManageGate } from './ManageSignups';
import { MoveToStandbyButton } from './MoveToStandbyModal';
import { AddSomeone, type Addable } from './AddSomeone';
import { Nudge, RosterLists } from './RosterLists';
import { RemoveSignup, type RemoveInfo } from './RemoveSignup';
import { isUnderRaidLevel, levelText, raidRowMeta } from '@/lib/roster-level';

type Props = {
  raidId: string;
  rows: DetailRow[];
  /** ISO instant the page rendered at; relative timestamps are measured from it. */
  now: string;
  /** Officers can get "Answer for them" on every row while the raid is still ahead, once Manage sign-ups is on. */
  canAnswerFor: boolean;
  /** After the raid: show who was marked attended instead of the answer control. */
  showAttendance: boolean;
  /** Officers get "Nudge core members" on the heading while the raid is open and posted, before lock-in, with core members unanswered. */
  officer: boolean;
  posted: boolean;
  open: boolean;
  /** Each role's number of slots. */
  requirements: Composition;
  /** Core members with a held slot who haven't answered. */
  coreUnanswered: number;
  lockedIn: boolean;
  /** Raid not cancelled or finished: free slots are worth showing. */
  live: boolean;
  /** The viewer's own row is tinted and marked "(you)". */
  me?: string;
  /** Stand-by, for "Move to stand-by": who can take the slot it frees. */
  standby?: DetailRow[];
  /** Officers get "Move to stand-by" on answered slot rows while the raid is ahead, once Manage sign-ups is on. */
  canMove?: boolean;
  /** Officers get "Add someone" on the heading once Manage sign-ups is on, listing members with no answer on the raid. Null when the raid is past or cancelled. */
  addable?: Addable[] | null;
  /** Officers only: each role's "over by N" (null for members, who never see it). */
  over?: Composition | null;
  /** Officers get "Remove" on every row once Manage sign-ups is on, until the raid is marked done (also after it ends). Null otherwise. */
  remove?: RemoveInfo | null;
  linked?: LinkedNight | null;
  startsAt?: string;
};

/**
 * A row's second line: "Discord name · Class · Spec" (and the level under 60), the Discord name led by its mark.
 * A role the member chose for this raid takes the spec's place, and screen readers also hear what the
 * character usually plays. A row with no character is already named by its Discord name, so it says only that.
 */
export function RowMeta({ row }: { row: DetailRow }) {
  if (!row.wowClass || !row.character) return <>{UNKNOWN_MAIN}</>;
  const chosen = chosenRole(row);
  const discord = <DiscordName name={row.discordName} />;
  if (!chosen) return <>{discord} · {raidRowMeta([CLASS_COLORS[row.wowClass].label, row.spec], row.level)}</>;
  return (
    <>
      {discord} · {CLASS_COLORS[row.wowClass].label} · <span className="font-semibold text-fg-2">{COMPOSITION_LABELS[chosen]}</span>
      <span className="sr-only">{ROSTER.chosenFor(COMPOSITION_LABELS[row.ownRole!])}</span>
      {isUnderRaidLevel(row.level) && ` · ${levelText(row.level)}`}
    </>
  );
}

const ANSWER_TONE: Record<string, string> = { accept: 'text-ok', tentative: 'text-warn', absent: 'text-stop' };

/**
 * The roster (SYNC-SPEC §9.5, design 613): Tanks, Healers and DPS list the slots, each with how many are
 * filled and open: members who accepted or are tentative, grouped by the role of the character they bring,
 * and core characters holding a slot with no answer yet ("Not answered"). An answered member without a main
 * lands in "No main set". Members who declined are in the Absent list below.
 */
export function RosterByRole({ raidId, rows, now, canAnswerFor, showAttendance, officer, posted, open, requirements, coreUnanswered, lockedIn, live, me, standby = [], canMove = false, addable = null, over = null, remove = null, linked = null, startsAt }: Props) {
  const at = new Date(now);
  const groups = groupByRole(rows);
  const { absent } = splitStanding(rows);
  const slotRows = groups.filter((g) => g.role !== 'none').flatMap((g) => g.rows);
  const accepted = slotRows.filter((r) => r.response === 'accept').length;
  const tentative = slotRows.filter((r) => r.response === 'tentative').length;
  const total = requirements.tank + requirements.healer + requirements.dps;
  const pending = coreUnanswered > 0 && !lockedIn;
  // How full each role is, for the "over by" note in an officer's Change window.
  const load = { taken: Object.fromEntries(COMPOSITION_ROLES.map((role) => [role, groups.find((g) => g.role === role)?.rows.length ?? 0])) as Composition, slots: requirements };
  return (
    <section className="flex flex-col gap-4" aria-labelledby="roster-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="roster-heading" className="flex items-baseline gap-2 text-label font-semibold uppercase tracking-[0.12em] text-fg-3">
          {ROSTER.heading}
          <span className="tabular text-fg-2 normal-case tracking-normal">
            {ROSTER.accepted(accepted, total)}
            {tentative > 0 && ` · ${ROSTER.tentative(tentative)}`}
            {pending && ` · ${ROSTER.coreNotAnswered(coreUnanswered)}`}
          </span>
        </h2>
        <div className="flex flex-wrap items-center gap-2 empty:hidden">
          {officer && open && pending && <Nudge raidId={raidId} count={coreUnanswered} posted={posted} />}
          {officer && addable && <AddSomeone raidId={raidId} members={addable} linked={linked} startsAt={startsAt} />}
        </div>
      </div>
      {rows.length === 0 ? (
        <p className="px-1 text-sm text-fg-3">{ROSTER.empty}</p>
      ) : (
        <>
          {groups.map((group) => {
            const slots = group.role === 'none' ? 0 : requirements[group.role];
            const overBy = group.role === 'none' || !over ? 0 : over[group.role];
            const label = group.role === 'none' ? '' : COMPOSITION_LABELS[group.role];
            const plural = group.role === 'none' ? '' : CORE_PICKER.roles[group.role].plural;
            return (
              <div key={group.role} className="flex flex-col gap-2">
                <h3 className="flex flex-wrap items-baseline gap-x-2 px-1 text-small font-semibold text-fg-2">
                  {group.role === 'none' ? ROSTER.noRole : COMPOSITION_LABELS[group.role]}
                  {group.role === 'none' ? (
                    <span className="tabular text-fg-3">{group.rows.length}</span>
                  ) : (
                    <>
                      <span className="tabular font-normal text-fg-3">
                        <span className="font-semibold text-fg-2">{group.rows.length}</span>{` of ${slots} ${slots === 1 ? 'slot' : 'slots'}`}
                      </span>
                      {live && slots > group.rows.length && <span className="tabular font-normal text-fg-3">{ROSTER.open(slots - group.rows.length)}</span>}
                      {overBy > 0 && <StatusPill tone="warn" className="self-center">{OVER.pill(overBy)}</StatusPill>}
                    </>
                  )}
                </h3>
                {overBy > 0 && live && <p className="rounded-card border border-warn-line bg-warn-wash px-4 py-3 text-sm text-fg">{OVER.note(group.rows.length, slots, label, plural, overBy)}</p>}
                {group.rows.length === 0 ? (
                  <p className="rounded-card border border-line bg-ink-850 px-4 py-3 text-sm text-fg-3">{ROSTER.emptyRole[group.role as 'tank' | 'healer' | 'dps']}</p>
                ) : (
                  <ul className="divide-y divide-line-faint rounded-card border border-line bg-ink-850">
                    <li className="hidden items-center gap-x-3 px-4 py-1.5 text-label font-semibold uppercase tracking-[0.08em] text-fg-3 md:flex" aria-hidden>
                      <span className="w-6" />
                      <span className="flex-1">{ROSTER.member}</span>
                      <span className="w-[132px]">{ROSTER.answer}</span>
                      <span className="w-28">{ROSTER.via}</span>
                      <span className="w-20 text-right">{ROSTER.updated}</span>
                      {canMove && <ManageGate managing={<span className="w-[248px]" />} viewing={null} />}
                      {remove && <ManageGate managing={<span className="w-11" />} viewing={null} />}
                    </li>
                    {group.rows.map((row) => (
                      <Row key={row.userId} raidId={raidId} row={row} at={at} canAnswerFor={canAnswerFor} showAttendance={showAttendance} mine={row.userId === me} canMove={canMove} remove={remove} linked={linked} startsAt={startsAt} load={load} move={canMove && group.role !== 'none' && (row.response === 'accept' || row.response === 'tentative' || row.held) ? { role: group.role, ...replacementChoices(standby, group.role) } : null} />
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
          <RosterLists raidId={raidId} absent={absent} canAnswerFor={canAnswerFor} remove={remove} linked={linked} startsAt={startsAt} />
        </>
      )}
    </section>
  );
}

function Row({ raidId, row, at, canAnswerFor, showAttendance, mine, canMove, remove, linked, startsAt, load, move }: { raidId: string; row: DetailRow; at: Date; canAnswerFor: boolean; showAttendance: boolean; mine: boolean; canMove: boolean; remove: RemoveInfo | null; linked: LinkedNight | null; startsAt?: string; load: { taken: Composition; slots: Composition }; move: { role: CompositionRole; rows: DetailRow[]; next: string | null } | null }) {
  const color = row.wowClass ? CLASS_COLORS[row.wowClass].onInk : undefined;
  const answer = <span className={cn('text-sm font-semibold', row.response ? ANSWER_TONE[row.response] : 'text-fg-3')}>{row.response ? ANSWER_LABEL[row.response] : row.held ? ROSTER.notAnswered : ROSTER.noAnswer}</span>;
  return (
    <li className={cn('flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2', row.response === 'absent' && 'opacity-60', mine && 'bg-teal-wash')}>
      <ClassAvatar name={row.name} wowClass={row.wowClass} />
      <div className={cn('flex min-w-0 flex-col md:flex-1 md:basis-0', remove ? 'flex-1 basis-0' : 'basis-[calc(100%-36px)]')}>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-[15px] font-semibold [overflow-wrap:anywhere]" style={{ color }}>
            {row.name}
          </span>
          {row.core && <span className="inline-flex items-center rounded-tag border border-teal-dim px-2 py-[3px] text-label font-semibold uppercase tracking-[0.06em] text-teal">{ROSTER.core}</span>}
          {mine && <span className="text-small text-fg-3">{ROSTER.you}</span>}
        </span>
        <span className="text-small text-fg-3 [overflow-wrap:anywhere]"><RowMeta row={row} /></span>
        {row.response === 'absent' && row.reason && (
          <span className="text-small italic text-fg-2 [overflow-wrap:anywhere]">
            {ROSTER.reasonPrefix} “{row.reason}”
          </span>
        )}
      </div>
      {/* Remove ends the name line on phones, where the actions line is full, and the row on desktop. */}
      {remove && <ManageGate managing={<RemoveSignup raidId={raidId} row={row} info={remove} linked={linked} startsAt={startsAt} className="md:order-last" />} viewing={null} />}
      {/* Phones: the answer details wrap under the name, indented past the avatar. */}
      <div className="ml-9 flex w-[calc(100%-36px)] flex-wrap items-center gap-x-3 gap-y-1 md:ml-0 md:w-auto md:flex-nowrap">
        <div className="md:w-[132px]">
          {canAnswerFor ? <ManageGate managing={<AnswerFor raidId={raidId} userId={row.userId} name={row.name} current={row.response} linked={linked} startsAt={startsAt} />} viewing={answer} /> : answer}
          {showAttendance && row.attended !== null && <span className={cn('block text-small', row.attended ? 'text-ok' : 'text-fg-3')}>{row.attended ? ROSTER.attended : ROSTER.missed}</span>}
        </div>
        <div className="empty:hidden md:w-28 md:empty:block">
          {row.response === null ? null : row.setBy ? (
            <span className="text-small text-fg-3">
              {SET_BY} <span className="font-semibold text-fg-2">{row.setBy}</span>
            </span>
          ) : (
            <SourceBadge source={row.source} />
          )}
        </div>
        <time dateTime={row.updatedAt} className="text-small text-fg-3 empty:hidden md:w-20 md:text-right md:empty:block">
          {row.response === null ? '' : relativeDate(new Date(row.updatedAt), at)}
        </time>
        {canMove && (
          <ManageGate
            managing={
              // Rows with no answer keep the column's space, and rows without Change keep its place, so every row's buttons line up under the heading.
              <div className="flex basis-full items-center gap-2 empty:hidden md:w-[248px] md:basis-auto md:empty:flex">
                {canChangeBringing(row) ? <ChangeBringing raidId={raidId} row={row} load={load} mine={mine} /> : move && <span aria-hidden className="hidden w-[92px] shrink-0 md:block" />}
                {move && <div className="md:w-[148px]"><MoveToStandbyButton raidId={raidId} row={row} role={move.role} choices={move.rows} next={move.next} /></div>}
              </div>
            }
            viewing={null}
          />
        )}
      </div>
    </li>
  );
}
