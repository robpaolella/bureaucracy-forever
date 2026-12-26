'use client';

import { RESERVE_COUNT } from '@/content/schedule';
import { cn } from '@/lib/cn';
import { RESERVE_COUNT_MAX, RESERVE_COUNT_MIN } from '@/lib/loot-rules';

type Props = {
  value: number;
  onChange: (value: number) => void;
  help: string;
  badge?: string;
  /** What raising it from `was` says: members can add until the lock. */
  raisedFrom?: number;
};

/** "Reserves per member" (1 to 5), a stepper beside the reserves switch. */
export function ReserveCountField({ value, onChange, help, badge, raisedFrom }: Props) {
  const button = 'flex h-11 w-11 items-center justify-center rounded-control border border-line-strong bg-ink-900 text-lg font-semibold text-fg hover:bg-ink-800 disabled:cursor-not-allowed disabled:text-fg-muted disabled:hover:bg-ink-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-semibold text-fg">{RESERVE_COUNT.label}</span>
      <div className="flex flex-wrap items-center gap-3.5">
        <div role="group" aria-label={RESERVE_COUNT.label} className="flex items-center gap-2">
          <button type="button" className={button} aria-label={RESERVE_COUNT.less} disabled={value <= RESERVE_COUNT_MIN} onClick={() => onChange(value - 1)}>−</button>
          <output aria-live="polite" className="min-w-8 text-center text-base font-semibold tabular-nums">{value}</output>
          <button type="button" className={button} aria-label={RESERVE_COUNT.more} disabled={value >= RESERVE_COUNT_MAX} onClick={() => onChange(value + 1)}>+</button>
        </div>
        {badge && <span className="rounded-full border border-line-strong px-2.5 py-1 text-xs font-semibold text-fg-2">{badge}</span>}
      </div>
      <p className="max-w-[560px] text-small text-fg-3">{help}</p>
      {raisedFrom !== undefined && value > raisedFrom && <p role="status" className={cn('text-small text-ok')}>{RESERVE_COUNT.raised}</p>}
    </div>
  );
}
