import { LocalTime } from '@/components/time/LocalTime';
import { ProgressTrack, StatusPill } from '@/components/ui';
import { cn } from '@/lib/cn';
import { CLASS_COLORS, CLASSES, COMPOSITION_LABELS, COMPOSITION_ROLES, type WowClass } from '@/lib/design/class-colors';
import { countTone, totalCounts, type Composition } from '@/lib/raids';
import { OVER, SUMMARY } from '@/content/raid';

type Props = {
  /** Roster Accepts per role: Tentatives and held core slots are not counted (lib/raid-detail.ts acceptedSlots). */
  accepted: Composition;
  /** Roster Tentatives holding a slot, said under the number. */
  tentative: number;
  /** Core members with a held slot who haven't answered; the page passes 0 from lock-in on. */
  coreUnanswered: number;
  /** Roster Accepts per class, the same people `accepted` counts. */
  classes: Record<WowClass, number>;
  requirements: Composition;
  /** How many are on stand-by. */
  standby: number;
  split: { web: number; discord: number };
  notes: string | null;
  cancelled: boolean;
  status: 'SCHEDULED' | 'LOCKED' | 'DONE' | 'CANCELLED';
  /** ISO instant sign-ups close (SYNC-SPEC §7). */
  locksAt: string;
  /** The raid has core members: the Roster lock-in block shows, to everyone, and only then. */
  core: boolean;
  lockedIn: boolean;
  /** ISO instant roster lock-in runs. */
  lockInAt: string;
  /** Officers only: each role's "over by N"; members never get it. */
  over?: Composition | null;
};

const TONE_TEXT = { ok: 'text-ok', warn: 'text-warn', stop: 'text-stop' } as const;

/**
 * The summary card (docs/04 § Raid detail, design 613): Accepts against the requirement as a
 * large tabular figure, with the Tentatives and unanswered core members under it, a 6px track per role, the stand-by count and the web / Discord split so
 * officers see which surface answers came from, the roster lock-in (raids with core members), when
 * sign-ups close, then the officer's notes as prose.
 */
export function RaidSummary({ accepted: counts, tentative, coreUnanswered, classes, requirements, standby, split, notes, cancelled, status, locksAt, core, lockedIn, lockInAt, over = null }: Props) {
  // The warning colour is for Accepts alone past the slots; the pill says "over by N" when held slots or Tentatives take it over.
  const acceptsOver = (r: (typeof COMPOSITION_ROLES)[number]) => !!over && over[r] > 0 && counts[r] > requirements[r];
  const total = totalCounts(counts);
  const required = totalCounts(requirements);
  const unsettled = [tentative > 0 && SUMMARY.tentative(tentative), coreUnanswered > 0 && SUMMARY.coreNotAnswered(coreUnanswered)].filter(Boolean);
  return (
    <aside className="flex flex-col gap-5 rounded-card border border-line bg-ink-850 p-5" aria-labelledby="raid-summary">
      <div className="flex flex-col gap-1">
        <h2 id="raid-summary" className="font-eyebrow text-label font-semibold uppercase tracking-[0.24em] text-sand">
          {SUMMARY.heading}
        </h2>
        <p className="flex items-baseline gap-2">
          <span className={cn('tabular font-display text-[40px] font-medium leading-none', TONE_TEXT[countTone(total, required)])}>{total}</span>
          <span className="text-sm text-fg-3">
            {SUMMARY.of} <span className="tabular font-semibold text-fg-2">{required}</span> {SUMMARY.accepted}
          </span>
        </p>
        {unsettled.length > 0 && <p className="tabular text-small text-fg-3">{unsettled.join(' · ')}</p>}
        {cancelled && <p className="text-sm text-stop">{SUMMARY.cancelled}</p>}
        {!cancelled && status === 'LOCKED' && <p className="text-sm text-warn">{SUMMARY.locked}</p>}
        {!cancelled && status === 'DONE' && <p className="text-sm text-fg-3">{SUMMARY.done}</p>}
      </div>

      <ul className="flex flex-col gap-3">
        {COMPOSITION_ROLES.map((r) => (
          <li key={r} className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-fg-2">{COMPOSITION_LABELS[r]}</span>
              <span className="tabular">
                {over && over[r] > 0 && <StatusPill tone="warn" className="mr-2">{OVER.pill(over[r])}</StatusPill>}
                <span className={cn('font-semibold', acceptsOver(r) ? 'text-warn' : TONE_TEXT[countTone(counts[r], requirements[r])])}>{counts[r]}</span>
                <span className="text-fg-3"> / {requirements[r]}</span>
              </span>
            </div>
            <ProgressTrack value={counts[r]} max={requirements[r]} label={COMPOSITION_LABELS[r]} tone={acceptsOver(r) ? 'warn' : undefined} />
          </li>
        ))}
      </ul>

      <div className="flex flex-col gap-2 border-t border-line-faint pt-4">
        <h3 id="raid-classes" className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{SUMMARY.classes}</h3>
        <ul aria-labelledby="raid-classes" className="grid grid-cols-3 gap-x-6 gap-y-1.5">
          {CLASSES.map((c) => (
            <li key={c} className="flex items-baseline justify-between gap-2 text-sm">
              <span style={{ color: classes[c] === 0 ? `color-mix(in srgb, ${CLASS_COLORS[c].onInk} 85%, var(--ink-850))` : CLASS_COLORS[c].onInk }}>{CLASS_COLORS[c].label}</span>
              <span className={cn('tabular', classes[c] === 0 ? 'text-fg-muted' : 'font-semibold text-fg')}>{classes[c]}</span>
            </li>
          ))}
        </ul>
      </div>

      <p className="tabular text-small text-fg-3">
        {SUMMARY.onStandby(standby)} · {split.web} via web · {split.discord} via Discord
      </p>

      {core && (
        <div className="flex flex-col gap-1 border-t border-line-faint pt-4">
          <h3 className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{SUMMARY.lockIn}</h3>
          <LocalTime startsAt={lockInAt} durationMin={0} date="short" />
          <p className="text-small text-fg-3">{lockedIn ? SUMMARY.lockedIn : SUMMARY.lockInPending}</p>
        </div>
      )}

      {status === 'SCHEDULED' && !cancelled && (
        <div className="flex flex-col gap-1 border-t border-line-faint pt-4">
          <h3 className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{SUMMARY.locksAt}</h3>
          <LocalTime startsAt={locksAt} durationMin={0} />
        </div>
      )}

      <div className="flex flex-col gap-1.5 border-t border-line-faint pt-4">
        <h3 className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{SUMMARY.notes}</h3>
        {notes ? <p className="whitespace-pre-line text-[15px] leading-[1.65] text-fg-2">{notes}</p> : <p className="text-sm text-fg-3">{SUMMARY.noNotes}</p>}
      </div>
    </aside>
  );
}
