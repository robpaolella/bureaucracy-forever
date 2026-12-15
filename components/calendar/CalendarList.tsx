'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { useReservePrompt } from '@/components/loot/ReserveWindow';
import { ScheduleRaidModal } from '@/components/raid/ScheduleRaidModal';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, EmptyState, SegmentedControl, Toast, type ToastData } from '@/components/ui';
import type { Role } from '@/lib/design/class-colors';
import { sortNeedsAnswerFirst } from '@/lib/calendar-grid';
import { isTonight, isUpcoming, raidWeekday, responseToast, type RaidCard, type RaidInput, type RaidResponse, type RaidTemplateOption } from '@/lib/raids';
import { instanceTitle } from '@/lib/series';
import { MonthGrid } from './MonthGrid';
import { AVAILABILITY_PROMPT, CALENDAR_EMPTY, CALENDAR_PAST_EMPTY, MONTH, SAVE_FAILED, SCHEDULE_RAID, scheduledToast } from '@/content/calendar';
import { useCharacterQuestion, type QuestionCharacter } from '@/components/raid/CharacterQuestion';
import { GiveUpSlotModal } from '@/components/raid/GiveUpSlotModal';
import { RaidCardContents, RaidCardRow } from './RaidCardRow';
import { bothNightToast, useSignup, type BothNightResult } from './useSignup';

type Scope = 'upcoming' | 'past';
type View = 'list' | 'month';

type Props = {
  raids: RaidCard[];
  viewer: { role: 'social' | 'member' | 'officer'; raidRole: Role | null; availabilitySubmitted: boolean };
  /** The viewer's characters (main first) and default, for the character question. */
  characters: QuestionCharacter[];
  defaultCharacterId: string | null;
  /** Officers only: the blank (or window-prefilled) form, and whether `?new=1` asked for it open. */
  schedule?: { initial: RaidInput; templates: RaidTemplateOption[]; lootOn: boolean; openUntilStart?: boolean; openOnLoad: boolean };
};

/**
 * docs/04 § Raid calendar: a list, not a month grid. Upcoming / Past control, one card per
 * raid with the viewer's response written optimistically, tonight pinned first, the toast
 * with Undo, and the one-line availability prompt for members who have not painted yet.
 */
export function CalendarList({ raids: initial, viewer, characters, defaultCharacterId, schedule }: Props) {
  const router = useRouter();
  const [scope, setScope] = useState<Scope>('upcoming');
  // List is the default everywhere and the only view on phones (SYNC-SPEC §9.4).
  const [view, setView] = useState<View>('list');
  const [toast, setToast] = useState<ToastData | null>(null);
  const [scheduling, setScheduling] = useState(Boolean(schedule?.openOnLoad));
  const zone = useViewerTimeZone();
  const now = useMemo(() => new Date(), []);

  const closeSchedule = useCallback(() => {
    setScheduling(false);
    if (schedule?.openOnLoad) router.replace('/members/calendar');
  }, [router, schedule?.openOnLoad]);
  const onScheduled = useCallback(
    (raid: { id: string; name: string; startsAt: string; followUp?: { id: string; name: string; startsAt: string } | null }) => {
      closeSchedule();
      setToast({
        tone: 'ok',
        title: scheduledToast(raid.followUp ? instanceTitle(raid.name) : raid.name, raidWeekday(raid.startsAt), raid.followUp ? raidWeekday(raid.followUp.startsAt) : undefined),
        detail: raid.followUp ? undefined : responseToast(raid, null, zone?.zone ?? null).detail,
      });
      router.refresh();
    },
    [closeSchedule, router, zone],
  );

  const { afterAnswer, window: reserveWindow } = useReservePrompt(setToast);
  const onResult = useCallback(
    (ok: boolean, raid: RaidCard, response: RaidResponse | null, undo: () => void, undone: boolean, error?: string) => {
      if (!ok) {
        setToast({ tone: 'stop', title: error ?? SAVE_FAILED });
        return;
      }
      const copy = responseToast(raid, response, zone?.zone ?? null);
      const toast: ToastData = { tone: 'ok', title: copy.title, detail: copy.detail, action: { label: 'Undo', onClick: undo } };
      setToast(toast);
      // Accept or Tentative may then open the reserves window, which takes over the line and Undo.
      // An undo never prompts, and it stops a prompt still loading for the answer it reverted.
      void afterAnswer(raid, undone ? null : response, { text: copy.title, onUndo: undo }).then((opened) => { if (opened) setToast((shown) => (shown === toast ? null : shown)); });
      // The slots and the viewer's place depend on everyone else's answers: take them from the server.
      router.refresh();
    },
    [zone, afterAnswer, router],
  );
  const onBothResult = useCallback((ok: boolean, raid: RaidCard, results: BothNightResult[], undo: () => void, error?: string, undone = false) => {
    if (!ok) {
      setToast({ tone: 'stop', title: error ?? SAVE_FAILED });
      return;
    }
    setToast({ ...bothNightToast(raid, results, undone), ...(!undone && results.some((result) => result.outcome === 'saved') && { action: { label: 'Undo', onClick: undo } }) });
    router.refresh();
  }, [router]);
  const { raids, respond, respondBoth, pending, madeDefault, warning, confirmWarning, dismissWarning } = useSignup(initial, viewer.raidRole, onResult, { characters, defaultId: defaultCharacterId }, onBothResult);
  const { answer, question } = useCharacterQuestion(characters, madeDefault ?? defaultCharacterId, respond);

  const warnedRaid = warning ? raids.find((r) => r.id === warning.raidId) : undefined;
  const canRespond = viewer.role !== 'social';
  // Sorted from the server's cards, then the optimistic answers laid on top: answering the
  // top "needs your answer" row must not move it under the pointer until the next load.
  const upcoming = useMemo(() => {
    const byId = new Map(raids.map((r) => [r.id, r]));
    return sortNeedsAnswerFirst(initial.filter((r) => isUpcoming(r, now))).map((r) => byId.get(r.id) ?? r);
  }, [initial, raids, now]);
  const past = useMemo(() => raids.filter((r) => !isUpcoming(r, now)).reverse(), [raids, now]);
  const shown = scope === 'upcoming' ? upcoming : past;
  const tonightId =
    zone && scope === 'upcoming' ? upcoming.find((r) => isTonight(r.startsAt, now, zone.zone))?.id : undefined;
  const tonightRaid = tonightId ? shown.find((r) => r.id === tonightId) : undefined;
  const ordered = useMemo(() => (tonightRaid ? [tonightRaid, ...shown.filter((r) => r.id !== tonightId)] : shown), [shown, tonightId, tonightRaid]);
  // A pair is one card only when both complete cards are in this tab. `linked` still reaches a
  // partner outside the loaded window, but it intentionally cannot make a half-card here.
  const grouped = useMemo(() => {
    const listed = new Map(ordered.map((raid) => [raid.id, raid]));
    const used = new Set<string>();
    const groups: RaidCard[][] = [];
    for (const raid of ordered) {
      if (used.has(raid.id)) continue;
      const partner = raid.linked ? listed.get(raid.linked.id) : undefined;
      const group = partner ? [raid, partner].sort((a, b) => a.startsAt.localeCompare(b.startsAt)) : [raid];
      group.forEach((night) => used.add(night.id));
      groups.push(group);
    }
    // `ordered` has already applied the tab's rules (including Past newest-first and
    // tonight-first). Grouping must keep the first night's established position.
    return groups;
  }, [ordered]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <SegmentedControl
          label="Show"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'upcoming', label: 'Upcoming' },
            { value: 'past', label: 'Past' },
          ]}
        />
        <div className="flex items-center gap-3">
          <SegmentedControl
            label={MONTH.view}
            size="sm"
            value={view}
            onChange={setView}
            options={[
              { value: 'list', label: MONTH.list },
              { value: 'month', label: MONTH.month },
            ]}
            className="hidden md:flex"
          />
          {schedule && <Button onClick={() => setScheduling(true)}>{SCHEDULE_RAID}</Button>}
        </div>
      </div>

      {view === 'month' && scope === 'upcoming' && (
        <div className="hidden md:block">
          <MonthGrid raids={raids} now={now} />
        </div>
      )}

      {canRespond && !viewer.availabilitySubmitted && (
        <p role="status" className="text-sm text-warn">
          {AVAILABILITY_PROMPT}{' '}
          <a href="/members/availability" className="font-semibold underline decoration-warn/40 underline-offset-2 hover:decoration-warn">
            Paint it now
          </a>
        </p>
      )}

      {ordered.length === 0 ? (
        scope === 'upcoming' ? (
          <EmptyState
            title={CALENDAR_EMPTY.title}
            className="min-h-[260px]"
            action={
              schedule && (
                <Button variant="secondary" onClick={() => setScheduling(true)}>
                  {SCHEDULE_RAID}
                </Button>
              )
            }
          >
            {CALENDAR_EMPTY.body}
          </EmptyState>
        ) : (
          <p className="rounded-card border border-dashed border-line-strong px-6 py-10 text-center text-sm text-fg-2">{CALENDAR_PAST_EMPTY}</p>
        )
      ) : (
        <ol className="flex flex-col gap-3">
          {grouped.map((nights) =>
            nights.length === 1 ? (
              <RaidCardRow key={nights[0].id} raid={nights[0]} tonight={nights[0].id === tonightId} canRespond={canRespond} past={scope === 'past'} now={now.toISOString()} onRespond={(response) => answer(nights[0], response)} />
            ) : (
              <li key={nights[0].id} className={"flex flex-col gap-4 rounded-card border bg-ink-850 p-5 " + (nights.some((raid) => raid.id === tonightId) ? 'border-sand-dim' : 'border-line')}>
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <h2 className="text-[17px] font-semibold">{instanceTitle(nights[0].name)} <span className="font-normal text-fg-3">· 2 nights</span></h2>
                  {canRespond && nights.every((raid) => raid.linked?.bothOpen === true) && !nights.every((raid) => raid.mine === 'accept') && (
                    <Button variant="secondary" size="sm" aria-label={`Accept both nights for ${instanceTitle(nights[0].name)}`} onClick={() => respondBoth(nights[0].id)} loading={nights.some((raid) => pending.has(raid.id))}>Accept both nights</Button>
                  )}
                </div>
                <ol className="flex flex-col divide-y divide-line">
                  {nights.map((raid) => (
                    <li key={raid.id} className="py-4 first:pt-0 last:pb-0">
                      <RaidCardContents raid={raid} tonight={raid.id === tonightId} canRespond={canRespond} past={scope === 'past'} now={now.toISOString()} onRespond={(response) => answer(raid, response)} showWeekdayTitle />
                    </li>
                  ))}
                </ol>
              </li>
            ),
          )}
        </ol>
      )}

      {schedule && <ScheduleRaidModal open={scheduling} initial={schedule.initial} templates={schedule.templates} lootOn={schedule.lootOn} openUntilStart={schedule.openUntilStart} onClose={closeSchedule} onScheduled={onScheduled} />}
      {question}
      <GiveUpSlotModal warning={warning && { text: warning.text, overlap: warning.overlap, bothNights: warning.bothNights, raid: warnedRaid }} onKeep={dismissWarning} onConfirm={confirmWarning} />
      {reserveWindow}
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
