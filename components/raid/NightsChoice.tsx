import { GUILD_TIMEZONE } from '@/lib/config';
import { COMPOSITION_LABELS, type CompositionRole } from '@/lib/design/class-colors';
import { useId } from 'react';
import type { LinkedNight } from '@/lib/raid-link';
import type { RaidResponse } from '@/lib/raids';

export type BothNightResult = {
  name: string;
  startsAt: string;
  outcome: 'saved' | 'unchanged' | 'skipped';
  message: string | null;
  place: 'roster' | 'standby' | null;
  role: string | null;
};

export type LinkedNights = { startsAt: string; linked: LinkedNight };

const date = (startsAt: string) => new Intl.DateTimeFormat('en-US', {
  weekday: 'long', month: 'short', day: 'numeric', timeZone: GUILD_TIMEZONE,
}).format(new Date(startsAt));

/** The shared both-nights choice used by the officer roster windows. */
export function NightsChoice({ nights, bothNights, onChange, label }: { nights: LinkedNights; bothNights: boolean; onChange: (both: boolean) => void; label: string }) {
  const radioName = useId();
  const dates = [nights.startsAt, nights.linked.startsAt].sort().map(date);
  return (
    <fieldset className="rounded-card border border-line bg-ink-950 p-3">
      <legend className="px-1 text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{label}</legend>
      <div className="flex flex-col gap-2">
        <label className={`flex cursor-pointer flex-col rounded-control border p-3 ${bothNights ? 'border-teal bg-teal-wash' : 'border-line-strong bg-ink-700'}`}>
          <span className="flex items-center gap-3 text-sm font-semibold text-fg"><input type="radio" name={radioName} checked={bothNights} onChange={() => onChange(true)} />Both nights</span>
          <span className="pl-7 text-small text-fg-3">{dates.join(' and ')}</span>
        </label>
        <label className={`flex cursor-pointer flex-col rounded-control border p-3 ${!bothNights ? 'border-teal bg-teal-wash' : 'border-line-strong bg-ink-700'}`}>
          <span className="flex items-center gap-3 text-sm font-semibold text-fg"><input type="radio" name={radioName} checked={!bothNights} onChange={() => onChange(false)} />This night only</span>
          <span className="pl-7 text-small text-fg-3">{date(nights.startsAt)}</span>
        </label>
      </div>
    </fieldset>
  );
}

function nightResult(result: BothNightResult) {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: GUILD_TIMEZONE }).format(new Date(result.startsAt));
  if (result.outcome === 'skipped') return `${day} wasn't changed: ${result.message ?? 'it could not be updated.'}`;
  if (result.outcome === 'unchanged') return `${day}: already marked.`;
  if (result.place === 'roster') return `${day}: on the roster.`;
  if (result.place === 'standby') {
    const role = result.role && COMPOSITION_LABELS[result.role.toLowerCase() as CompositionRole];
    return `${day}: on stand-by${role ? ` for ${role}` : ''}.`;
  }
  return `${day}: marked.`;
}

/** One concise result line per night, in the route's start order. */
export function bothNightsDetail(results: BothNightResult[]) {
  return results.map(nightResult).join(' ');
}

export function bothNightsToast(name: string, response: RaidResponse, results: BothNightResult[]) {
  const answer = response === 'accept' ? 'accepted' : response === 'tentative' ? 'tentative' : 'absent';
  const changed = results.filter((result) => result.outcome !== 'skipped');
  if (changed.length === 2) return `${name} marked ${answer} on both nights`;
  if (changed.length === 1) return `${name} marked ${answer} for ${date(changed[0].startsAt)}`;
  return `Couldn’t mark ${name} ${answer}`;
}

export function bothNightsTone(results: BothNightResult[]) {
  return results.some((result) => result.outcome !== 'skipped') ? 'ok' as const : 'stop' as const;
}
