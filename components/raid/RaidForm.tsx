'use client';

import { useEffect, useId, useState, type FormEvent } from 'react';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, CONTROL, Field, FIELD_LABEL, Input, Select, Textarea, TextLink, Toggle } from '@/components/ui';
import { cn } from '@/lib/cn';
import { GUILD_TIMEZONE } from '@/lib/config';
import { COMPOSITION_LABELS, COMPOSITION_ROLES } from '@/lib/design/class-colors';
import { DEFAULT_LOCK_IN_HOURS, durationLabel, durationOptions, lockInError, lockMinutesFor, MAX_LOCK_IN_HOURS, parseRaidInput, RAID_NOTES_MAX, type RaidInput, type RaidTemplateOption } from '@/lib/raids';
import { instanceName, parseTitleAddition, raidNameError, TITLE_ADDITION_MAX, titleBase } from '@/lib/series';
import { formatClock, formatRange, WEEKDAY_NAMES, zoneAbbreviation, zonedParts } from '@/lib/time';
import { SCHEDULE_FORM } from '@/content/calendar';
import type { CoreOption, CoreOptions } from '@/lib/core-options';
import { CorePicker } from './CorePicker';

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

type Props = {
  initial: RaidInput;
  /** The templates to pick from: the active ones, or just the raid's own when `templateLocked`. */
  templates: RaidTemplateOption[];
  /** The raid already has a template; it is shown but cannot change. */
  templateLocked?: boolean;
  /** Loot is on: the Reserves allowed switch shows and is sent. Off, it is neither. */
  lootOn?: boolean;
  /** The staging setting that keeps every sign-up open until the start is on, so the switch changes nothing. */
  openUntilStart?: boolean;
  /** How many minutes before the start this raid's sign-ups close now (0: at the start); left out for a new raid. */
  lockMinutes?: number;
  /** The raid being edited: its core list and lock-in load with the picker. Left out for a new raid. */
  raidId?: string;
  submitLabel: string;
  /** The raid is part of a weekly series, named like "Thursday Onyxia's Lair": changing its core list asks which raids it is for. */
  seriesName?: string;
  /** Resolve with an error message to show, or null when saved. `coreScope` is sent only when the choice was shown. */
  onSubmit: (input: RaidInput, coreScope?: 'this' | 'future') => Promise<string | null>;
  onCancel: () => void;
};

/**
 * Template, guild-time date and start, length, the Tank, Healer and DPS requirements and notes. The wall
 * clock is entered in guild time (docs/01 § Time: one configured zone) and previewed in
 * the officer's own zone beneath, so nothing is ever a bare time. Validation is the same
 * `parseRaidInput` the route runs, so the form never shows an error the server would not.
 */
export function RaidForm({ initial, templates, templateLocked = false, lootOn = false, openUntilStart = false, lockMinutes, raidId, seriesName, submitLabel, onSubmit, onCancel }: Props) {
  const [input, setInput] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const viewer = useViewerTimeZone();
  const reqId = useId();
  // The core list is empty for a new raid; an edit waits for the raid's own list, and sends none until it has it.
  const [core, setCore] = useState<string[] | null>(raidId ? null : []);
  const [coreOptions, setCoreOptions] = useState<CoreOption[] | null>(null);
  const [coreFailed, setCoreFailed] = useState(false);
  // The list the raid had when the form loaded it, to tell whether the officer changed it; and which raids a change is for.
  const [storedCore, setStoredCore] = useState<string[] | null>(null);
  const [scope, setScope] = useState<'this' | 'future'>('this');
  const scopeId = useId();
  // Null until the officer types; then the raid's own lock-in (once loaded), else the default.
  const [lockIn, setLockIn] = useState<string | null>(null);
  const [loadedLockIn, setLoadedLockIn] = useState<number | null>(null);
  const lockShown = lockIn ?? String(loadedLockIn ?? DEFAULT_LOCK_IN_HOURS);
  // An edit that never loaded the raid's lock-in leaves it alone rather than overwrite it with the default.
  const sendLockIn = !raidId || lockIn !== null || loadedLockIn !== null;
  const lockHours = lockShown.trim() === '' ? Number.NaN : Number(lockShown);

  const parsed = parseRaidInput({ ...input, ...(core ? { core } : {}), ...(sendLockIn ? { lockInHours: lockHours } : {}) });
  const template = templates.find((t) => t.id === input.templateId);
  // The preview only needs the date and time; a blank template or a bad title addition must not hide it.
  const previewParse = parsed.ok ? parsed : parseRaidInput({ ...input, templateId: input.templateId || 'preview', titleAddition: '' });
  const preview = previewParse.ok ? previewParse.startsAt : null;
  const previewKey = preview ? `${preview.toISOString()}|${input.durationMin}` : '';

  // The characters to pick from, with their notes for this raid's time; read again when the time changes.
  useEffect(() => {
    const query = new URLSearchParams();
    if (raidId) query.set('raidId', raidId);
    if (previewKey) {
      const [startsAt, durationMin] = previewKey.split('|');
      query.set('startsAt', startsAt);
      query.set('durationMin', durationMin);
    }
    let stale = false;
    fetch(`/api/roster?${query}`, { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as CoreOptions;
      })
      .then((data) => {
        if (stale) return;
        setCoreOptions(data.characters);
        setCoreFailed(false);
        setCore((now) => now ?? data.characters.filter((c) => c.core).map((c) => c.id));
        if (raidId) setStoredCore((now) => now ?? data.characters.filter((c) => c.core).map((c) => c.id));
        if (raidId && data.lockInHours !== null) setLoadedLockIn(data.lockInHours);
      })
      .catch(() => {
        if (!stale) setCoreFailed(true);
      });
    return () => {
      stale = true;
    };
  }, [raidId, previewKey]);
  const coreChanged = !!seriesName && !!core && !!storedCore && !sameList(core, storedCore);
  const noTemplates = templates.length === 0;
  const additionCheck = parseTitleAddition(input.titleAddition);
  const addition = additionCheck.ok ? additionCheck.value : null;
  // The whole title must fit Discord's thread name, as the route checks.
  const tooLong = template && preview ? raidNameError(template.name, addition, preview) : null;
  const additionError = additionCheck.ok ? tooLong : additionCheck.error;

  const closeOn = (input.closeBeforeStart ?? true) && !openUntilStart;
  const closeMinutes = lockMinutesFor(true, lockMinutes ?? null);
  const closeAt = preview ? new Date(preview.getTime() - closeMinutes * 60_000) : null;
  const closeHint = !closeOn
    ? SCHEDULE_FORM.closeSignupsOff
    : closeAt
      ? SCHEDULE_FORM.closeSignupsOn(formatClock(closeAt, GUILD_TIMEZONE), viewer && viewer.zone !== GUILD_TIMEZONE ? `${formatClock(closeAt, viewer.zone)} ${zoneAbbreviation(closeAt, viewer.zone)}` : null, durationLabel(closeMinutes))
      : null;

  // Lock-in can't be later than "Sign-ups close"; the route checks it too (`lockInError`).
  const lockInInRange = Number.isInteger(lockHours) && lockHours >= 0 && lockHours <= MAX_LOCK_IN_HOURS;
  const lockInIssue =
    !sendLockIn || !preview
      ? null
      : !lockInInRange
        ? `Roster lock-in is a whole number of hours, up to ${MAX_LOCK_IN_HOURS}.`
        : lockInError(preview, closeOn && closeAt ? closeAt : preview, lockHours);
  // Only an in-range value: a huge one makes an invalid date that formatting throws on.
  const lockAt = preview && lockInInRange ? new Date(preview.getTime() - lockHours * 3_600_000) : null;
  const lockInHint = lockAt
    ? SCHEDULE_FORM.lockInHint(
        `${formatClock(lockAt, GUILD_TIMEZONE)} guild time on ${new Intl.DateTimeFormat('en-US', { timeZone: GUILD_TIMEZONE, weekday: 'short', month: 'short', day: 'numeric' }).format(lockAt)}${viewer ? ` (${formatClock(lockAt, viewer.zone)} yours)` : ''}`,
        durationLabel(lockHours * 60),
      )
    : SCHEDULE_FORM.lockInHintBare;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || noTemplates) return;
    if (lockInIssue) return;
    if (!parsed.ok || tooLong) {
      setError(parsed.ok ? tooLong : parsed.error);
      return;
    }
    setSaving(true);
    setError(null);
    const { reservesAllowed, ...rest } = parsed.value;
    const sent = lootOn ? { ...rest, reservesAllowed: reservesAllowed ?? true } : rest;
    const message = await (coreChanged ? onSubmit(sent, scope) : onSubmit(sent));
    setSaving(false);
    if (message) setError(message);
  }

  const set = <K extends keyof RaidInput>(key: K, value: RaidInput[K]) => {
    setInput((v) => ({ ...v, [key]: value }));
    setError(null);
  };

  /** Picking a template fills Length and Needed from it, replacing whatever was there. */
  const pick = (id: string) => {
    const t = templates.find((x) => x.id === id);
    setInput((v) => ({ ...v, templateId: id, ...(t ? { durationMin: t.durationMin, requirements: t.requirements } : {}) }));
    setError(null);
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      {noTemplates ? (
        <p className="text-sm text-fg-2">
          {SCHEDULE_FORM.templateNeeded}{' '}
          <TextLink href="/officers/raids">{SCHEDULE_FORM.templateNeededLink}</TextLink>
        </p>
      ) : (
        <Select
          label={SCHEDULE_FORM.template}
          options={[...(templateLocked ? [] : [{ value: '', label: SCHEDULE_FORM.templatePlaceholder }]), ...templates.map((t) => ({ value: t.id, label: t.name }))]}
          value={input.templateId}
          disabled={templateLocked}
          hint={templateLocked ? SCHEDULE_FORM.templateLocked : undefined}
          onChange={(e) => pick(e.target.value)}
        />
      )}

      <Field label={SCHEDULE_FORM.titleAddition} error={additionError} hint={template && addition ? SCHEDULE_FORM.titleAdditionShown(titleBase(template.name, addition)) : SCHEDULE_FORM.titleAdditionHint}>
        <Input maxLength={TITLE_ADDITION_MAX} value={input.titleAddition ?? ''} onChange={(e) => set('titleAddition', e.target.value)} />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label={SCHEDULE_FORM.date}>
          <Input type="date" value={input.date} onChange={(e) => set('date', e.target.value)} />
        </Field>
        <Field label={SCHEDULE_FORM.time} hint={SCHEDULE_FORM.guildHint}>
          <Input type="time" step={1800} value={input.time} onChange={(e) => set('time', e.target.value)} />
        </Field>
      </div>

      <Select label={SCHEDULE_FORM.duration} options={durationOptions(input.durationMin).map((d) => ({ value: String(d), label: durationLabel(d) }))} value={String(input.durationMin)} onChange={(e) => set('durationMin', Number(e.target.value))} />

      <fieldset className="flex flex-col gap-2">
        <legend className={FIELD_LABEL}>{SCHEDULE_FORM.requirements}</legend>
        <div className="grid grid-cols-3 gap-2">
          {COMPOSITION_ROLES.map((r) => (
            <div key={r} className="flex flex-col gap-1">
              <label htmlFor={`${reqId}-${r}`} className="text-[11px] text-fg-3">
                {COMPOSITION_LABELS[r]}
              </label>
              <input
                id={`${reqId}-${r}`}
                type="number"
                inputMode="numeric"
                min={0}
                max={40}
                value={input.requirements[r]}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10);
                  set('requirements', { ...input.requirements, [r]: Number.isNaN(n) || n < 0 ? 0 : n });
                }}
                className={cn(CONTROL, 'tabular h-11 px-3')}
              />
            </div>
          ))}
        </div>
      </fieldset>

      <CorePicker options={coreOptions} failed={coreFailed} picked={core ?? []} onChange={(ids) => { setCore(ids); if (storedCore && sameList(ids, storedCore)) setScope('this'); setError(null); }} requirements={input.requirements} />

      {coreChanged && (
        <fieldset className="flex flex-col gap-2.5 rounded-card border border-line bg-ink-900 p-3.5">
          <legend className="sr-only">{SCHEDULE_FORM.scopeLegend}</legend>
          <p className="text-sm text-fg">{SCHEDULE_FORM.scopeIntro(seriesName)}</p>
          {([['this', SCHEDULE_FORM.scopeThis, ''], ['future', SCHEDULE_FORM.scopeFuture, SCHEDULE_FORM.scopeFutureHint]] as const).map(([value, label, hint]) => (
            <label key={value} className="flex min-h-11 items-start gap-3 rounded-control border border-line-strong bg-ink-700 px-3.5 py-2.5 has-[:checked]:border-teal-dim has-[:checked]:bg-teal-wash">
              <input type="radio" name={`${scopeId}-scope`} value={value} checked={scope === value} onChange={() => setScope(value)} className="mt-0.5 h-4 w-4 shrink-0 accent-teal" />
              <span className="flex flex-col">
                <span className="text-sm font-semibold text-fg">{label}</span>
                {hint && <span className="text-small text-fg-3">{hint}</span>}
              </span>
            </label>
          ))}
        </fieldset>
      )}

      <Field label={SCHEDULE_FORM.notes} hint={SCHEDULE_FORM.notesHint}>
        <Textarea rows={3} maxLength={RAID_NOTES_MAX} value={input.notes} onChange={(e) => set('notes', e.target.value)} />
      </Field>

      {lootOn && <Toggle label={SCHEDULE_FORM.reservesAllowed} checked={input.reservesAllowed ?? true} onChange={(on) => set('reservesAllowed', on)} />}

      <div className="flex flex-col">
        <Toggle label={SCHEDULE_FORM.closeSignups} checked={input.closeBeforeStart ?? true} onChange={(on) => set('closeBeforeStart', on)} />
        {closeHint && <span className="text-xs text-fg-3" aria-live="polite">{closeHint}</span>}
      </div>

      <Field label={SCHEDULE_FORM.lockIn} hint={lockInHint} error={lockInIssue}>
        <Input type="number" inputMode="numeric" min={0} max={MAX_LOCK_IN_HOURS} value={lockShown} onChange={(e) => { setLockIn(e.target.value); setError(null); }} className="tabular" />
      </Field>

      <p className="tabular text-sm text-fg-2" aria-live="polite">
        <span className="text-fg-3">{SCHEDULE_FORM.preview} </span>
        {preview ? (
          <>
            <span className="font-semibold text-fg">
              {template ? instanceName(template.name, preview, addition) : WEEKDAY_NAMES[zonedParts(preview, GUILD_TIMEZONE).weekday]} · {formatRange(preview, new Date(preview.getTime() + input.durationMin * 60_000), GUILD_TIMEZONE)}
            </span>{' '}
            <span className="text-fg-3">guild ({zoneAbbreviation(preview, GUILD_TIMEZONE)})</span>
            {viewer && viewer.zone !== GUILD_TIMEZONE && (
              <span className="text-teal-text"> · {formatRange(preview, new Date(preview.getTime() + input.durationMin * 60_000), viewer.zone)} yours</span>
            )}
          </>
        ) : (
          <span className="text-fg-3">—</span>
        )}
      </p>

      {error && (
        <p role="alert" className="text-sm text-stop">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2.5 pt-1">
        <Button variant="ghost" onClick={onCancel}>
          {SCHEDULE_FORM.cancel}
        </Button>
        <Button type="submit" loading={saving} disabled={noTemplates}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
