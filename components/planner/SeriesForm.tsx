'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, Field, Input, Select, Textarea } from '@/components/ui';
import { GUILD_TIMEZONE } from '@/lib/config';
import { CorePicker } from '@/components/raid/CorePicker';
import type { CoreOption, CoreOptions } from '@/lib/core-options';
import { ReserveCountField } from '@/components/loot/ReserveCountField';
import { RESERVE_COUNT } from '@/content/schedule';
import { DEFAULT_RESERVE_COUNT } from '@/lib/loot-rules';
import { DEFAULT_LOCK_IN_HOURS, durationLabel, lockInError, locksAtFor, MAX_LOCK_IN_HOURS, type Composition } from '@/lib/raids';
import { parseSeriesInput, WEEKDAY_LABELS, type SeriesInput } from '@/lib/raid-series-rules';
import { parseTitleAddition, raidNameError, TITLE_ADDITION_MAX, titleBase } from '@/lib/series';
import { formatClock, nextOccurrence, WEEKDAY_NAMES, zonedParts, type Weekday } from '@/lib/time';
import { SERIES } from '@/content/planner';

type TemplateOption = { id: string; name: string; durationMin: number; requirements: Composition };
type Props = { /** The saved series being edited, so its own core characters load even when they can no longer sign up. */ seriesId?: string; templates: TemplateOption[]; initial: SeriesInput; submitLabel: string; hint?: string; onSubmit: (input: SeriesInput) => Promise<string | null>; onCancel?: () => void };

const LENGTHS = [60, 90, 120, 150, 180, 210, 240, 270, 300];

export function SeriesForm({ seriesId, templates, initial, submitLabel, hint, onSubmit, onCancel }: Props) {
  const [input, setInput] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const viewer = useViewerTimeZone();
  const [core, setCore] = useState<string[]>(initial.core ?? []);
  const [coreOptions, setCoreOptions] = useState<CoreOption[] | null>(null);
  const [coreFailed, setCoreFailed] = useState(false);
  const [lockIn, setLockIn] = useState(String(initial.lockInHours ?? DEFAULT_LOCK_IN_HOURS));
  const lockHours = lockIn.trim() === '' ? Number.NaN : Number(lockIn);

  // The characters to pick from; a series has no time, so the notes are the sign-up ones only.
  useEffect(() => {
    let stale = false;
    fetch(seriesId ? `/api/roster?seriesId=${encodeURIComponent(seriesId)}` : '/api/roster', { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as CoreOptions;
      })
      .then((data) => {
        if (!stale) setCoreOptions(data.characters);
      })
      .catch(() => {
        if (!stale) setCoreFailed(true);
      });
    return () => {
      stale = true;
    };
  }, [seriesId]);
  const set = <K extends keyof SeriesInput>(k: K, v: SeriesInput[K]) => {
    setInput((s) => ({ ...s, [k]: v }));
    setError(null);
  };
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (lockInIssue) return;
    const parsed = parseSeriesInput({ ...input, core, lockInHours: lockHours });
    if (!parsed.ok) return setError(parsed.error);
    // The whole title must fit Discord's thread name, as the route checks.
    const template = templates.find((t) => t.id === parsed.value.templateId);
    const tooLong = template ? raidNameError(template.name, parsed.value.titleAddition) : null;
    if (tooLong) return setError(tooLong);
    setSaving(true);
    const message = await onSubmit(parsed.value);
    setSaving(false);
    if (message) setError(message);
  }
  const additionCheck = parseTitleAddition(input.titleAddition);
  const addition = additionCheck.ok ? additionCheck.value : null;
  const template = templates.find((t) => t.id === input.templateId);
  const additionError = additionCheck.ok ? (template ? raidNameError(template.name, addition) : null) : additionCheck.error;
  const preview = /^\d{2}:\d{2}$/.test(input.startTime) ? nextOccurrence(input.weekday as Weekday, input.startTime, GUILD_TIMEZONE) : null;
  // Lock-in can't be later than "Sign-ups close"; parseSeriesInput checks it again on save.
  const lockInInRange = Number.isInteger(lockHours) && lockHours >= 0 && lockHours <= MAX_LOCK_IN_HOURS;
  const lockInIssue = !lockInInRange
    ? `Roster lock-in is a whole number of hours, up to ${MAX_LOCK_IN_HOURS}.`
    : Number.isInteger(input.lockMinutesBefore) && input.lockMinutesBefore >= 0 ? lockInError(new Date(0), locksAtFor(new Date(0), input.lockMinutesBefore), lockHours) : null;
  // Only an in-range value: a huge one makes an invalid date that formatting throws on.
  const lockAt = preview && lockInInRange ? new Date(preview.getTime() - lockHours * 3_600_000) : null;
  const lockInHint = lockAt
    ? SERIES.lockInHint(durationLabel(lockHours * 60), `${WEEKDAY_NAMES[zonedParts(lockAt, GUILD_TIMEZONE).weekday]} ${formatClock(lockAt, GUILD_TIMEZONE)} ${SERIES.guild}${viewer ? ` · ${formatClock(lockAt, viewer.zone)} ${SERIES.yours}` : ''}`)
    : SERIES.lockInHintBare;
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <Select label={SERIES.template} options={templates.map((t) => ({ value: t.id, label: t.name }))} value={input.templateId} onChange={(e) => { const t = templates.find((x) => x.id === e.target.value); set('templateId', e.target.value); if (t) set('durationMin', t.durationMin); }} />
      <Field label={SERIES.titleAddition} error={additionError} hint={template && addition ? SERIES.titleAdditionShown(titleBase(template.name, addition)) : SERIES.titleAdditionHint}>
        <Input maxLength={TITLE_ADDITION_MAX} value={input.titleAddition ?? ''} onChange={(e) => set('titleAddition', e.target.value)} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Select label={SERIES.weekday} options={WEEKDAY_LABELS.map((w, i) => ({ value: String(i), label: w }))} value={String(input.weekday)} onChange={(e) => set('weekday', Number(e.target.value))} />
        <Field label={SERIES.start} hint={preview && viewer ? `${formatClock(preview, GUILD_TIMEZONE)} ${SERIES.guild} · ${formatClock(preview, viewer.zone)} ${SERIES.yours}` : undefined}>
          <Input type="time" step={900} value={input.startTime} onChange={(e) => set('startTime', e.target.value)} />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Select label={SERIES.length} options={LENGTHS.map((m) => ({ value: String(m), label: SERIES.hours(m) }))} value={String(input.durationMin)} onChange={(e) => set('durationMin', Number(e.target.value))} />
        <Field label={SERIES.postAhead}>
          <Input type="number" inputMode="numeric" min={1} max={60} value={input.postAheadDays} onChange={(e) => set('postAheadDays', Number(e.target.value))} />
        </Field>
        <Field label={SERIES.lock}>
          <Input type="number" inputMode="numeric" min={0} max={1440} step={15} value={input.lockMinutesBefore} onChange={(e) => set('lockMinutesBefore', Number(e.target.value))} />
        </Field>
        <Field label={SERIES.lockIn} hint={lockInHint} error={lockInIssue}>
          <Input type="number" inputMode="numeric" min={0} max={MAX_LOCK_IN_HOURS} value={lockIn} onChange={(e) => { setLockIn(e.target.value); setError(null); }} className="tabular" />
        </Field>
        <Field label={SERIES.horizon}>
          <Input type="number" inputMode="numeric" min={1} max={12} value={input.horizonWeeks} onChange={(e) => set('horizonWeeks', Number(e.target.value))} />
        </Field>
      </div>
      <ReserveCountField value={input.reserveCount ?? DEFAULT_RESERVE_COUNT} onChange={(n) => set('reserveCount', n)} badge={RESERVE_COUNT.badgeSeries} help={RESERVE_COUNT.helpSeries} />
      <CorePicker options={coreOptions} failed={coreFailed} picked={core} onChange={(ids) => { setCore(ids); setError(null); }} requirements={template?.requirements ?? { tank: 0, healer: 0, dps: 0 }} />
      <Field label={SERIES.notes} hint={SERIES.notesHint}>
        <Textarea rows={2} maxLength={500} value={input.notes} onChange={(e) => set('notes', e.target.value)} />
      </Field>
      <p className="text-small text-fg-3">{SERIES.coreNote}</p>
      {hint && <p className="text-xs text-fg-3">{hint}</p>}
      {error && (
        <p role="alert" className="text-sm text-stop">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2.5 pt-1">
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            {SERIES.cancel}
          </Button>
        )}
        <Button type="submit" loading={saving}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
