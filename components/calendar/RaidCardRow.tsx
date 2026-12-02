'use client';

import Link from 'next/link';
import { LocalTime } from '@/components/time/LocalTime';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { PlacePill } from '@/components/raid/PlacePill';
import { SegmentedControl } from '@/components/ui';
import { cn } from '@/lib/cn';
import { GUILD_TIMEZONE } from '@/lib/config';
import { COMPOSITION_LABELS, COMPOSITION_ROLES, COMPOSITION_SHORT } from '@/lib/design/class-colors';
import { countTone, toComposition, type RaidCard, type RaidResponse } from '@/lib/raids';
import { signupsClosed } from '@/lib/raid-detail';
import { WEEKDAY_NAMES, zonedParts } from '@/lib/time';
import { RESPONSE_NOTES } from '@/content/raid';

type Props = {
  raid: RaidCard;
  tonight: boolean;
  /** Socials and the logged-out see the card without the response control. */
  canRespond: boolean;
  past: boolean;
  /** ISO instant the list rendered at, for the lock check. */
  now: string;
  onRespond: (response: RaidResponse) => void;
};

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const TONE_TEXT = { ok: 'text-fg', warn: 'text-warn', stop: 'text-stop' } as const;

const RESPONSE_OPTIONS = [
  { value: 'accept', label: 'Accept', tone: 'ok' },
  { value: 'tentative', label: 'Tentative', tone: 'warn' },
  { value: 'absent', label: 'Absent', tone: 'stop' },
] as const;

/**
 * One raid (docs/04 § Raid calendar § Rows): a 56px date block on the viewer's calendar (guild
 * time until their zone is known), so it agrees with the time beside it and the month grid; the
 * name and the viewer's time (guild time on hover); three role stacks (tank, healer, DPS) that turn warn below the
 * requirement and stop at zero; and the viewer's three-way response. Tonight's raid takes a sand-dim border and eyebrow.
 */
export function RaidCardRow({ raid, tonight, canRespond, past, now, onRespond }: Props) {
  const viewer = useViewerTimeZone();
  const p = zonedParts(new Date(raid.startsAt), viewer?.zone ?? GUILD_TIMEZONE);
  // SYNC-SPEC §7: no answers after the lock, and no Absent for a member off the roster.
  const closed = signupsClosed(raid, past, new Date(now));
  const counts = toComposition(raid.counts);
  const needs = toComposition(raid.requirements);
  // The pill was worked out for the answer the list loaded with; a newer local answer hides it until the refresh brings the new one.
  const place = canRespond && raid.place && raid.place.answer === raid.mine ? raid.place : null;
  return (
    <li className={cn('flex flex-col gap-4 rounded-card border bg-ink-850 p-5 md:flex-row md:items-center md:gap-6', tonight ? 'border-sand-dim' : 'border-line', raid.cancelled && 'opacity-60')}>
      <div className="flex items-center gap-4 md:flex-1">
        <div className="flex w-14 shrink-0 flex-col items-center rounded-control border border-line bg-ink-900 py-2">
          <span className="sr-only">
            {WEEKDAY_NAMES[p.weekday]}, {MONTH_SHORT[p.month - 1]} {p.day}
          </span>
          <span className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3" aria-hidden>
            {MONTH_SHORT[p.month - 1]}
          </span>
          <span className="tabular font-display text-[28px] font-medium leading-none" aria-hidden>
            {p.day}
          </span>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          {tonight && <span className="font-eyebrow text-[10px] font-semibold uppercase tracking-[0.28em] text-sand">Tonight</span>}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="text-[17px] font-semibold">
              <Link href={`/members/calendar/${raid.id}`} className="inline-flex min-h-11 items-center rounded-sm underline-offset-4 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal">
                {raid.name}
              </Link>
              {raid.cancelled && <span className="ml-2 text-sm font-normal text-stop">Cancelled</span>}
            </h2>
            {place && !raid.cancelled && <PlacePill place={place} sentence={false} />}
          </div>
          <LocalTime startsAt={raid.startsAt} durationMin={raid.durationMin} />
        </div>
      </div>

      <dl className="flex flex-wrap gap-x-4 gap-y-1 md:shrink-0" aria-label="Slots filled by role">
        {COMPOSITION_ROLES.map((r) => {
          const tone = countTone(counts[r], needs[r]);
          return (
            <div key={r} className="flex items-baseline gap-1.5 text-sm">
              <dt className="text-fg-3">
                <span aria-hidden>{COMPOSITION_SHORT[r]}</span>
                <span className="sr-only">{COMPOSITION_LABELS[r]}</span>
              </dt>
              <dd className={cn('tabular font-semibold transition-colors duration-[120ms]', TONE_TEXT[tone])}>
                {counts[r]}
                <span className="sr-only"> of {needs[r]} slots</span>
              </dd>
            </div>
          );
        })}
      </dl>

      {canRespond && !closed && (
        <SegmentedControl label={`Your response to ${raid.name}`} value={raid.mine} onChange={onRespond} options={RESPONSE_OPTIONS} fill className="md:w-auto md:shrink-0 md:[&>button]:flex-none" />
      )}
      {canRespond && closed && (raid.mine || (!past && !raid.cancelled)) && (
        <span className="text-sm text-fg-3 md:shrink-0">
          {raid.mine ? (
            <>
              {RESPONSE_NOTES.youAnswered} <span className="font-semibold text-fg-2">{RESPONSE_OPTIONS.find((o) => o.value === raid.mine)?.label}</span>
            </>
          ) : (
            RESPONSE_NOTES.locked
          )}
        </span>
      )}
    </li>
  );
}
