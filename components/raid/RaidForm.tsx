'use client';

import { useEffect, useId, useState, type FormEvent } from 'react';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, CONTROL, Field, FIELD_LABEL, Input, Select, Textarea, TextLink, Toggle } from '@/components/ui';
import { cn } from '@/lib/cn';
import { GUILD_TIMEZONE } from '@/lib/config';
import { COMPOSITION_LABELS, COMPOSITION_ROLES } from '@/lib/design/class-colors';
import { DEFAULT_LOCK_IN_HOURS, durationLabel, durationOptions, lockInError, lockMinutesFor, MAX_LOCK_IN_HOURS, parseRaidInput, RAID_NOTES_MAX, type RaidInput, type RaidTemplateOption } from '@/lib/raids';
import { instanceName, parseTitleAddition, raidNameError, TITLE_ADDITION_MAX, titleBase } from '@/lib/series';
import { raidLinkError, raidWeekReset } from '@/lib/raid-link';
import { formatClock, formatRange, WEEKDAY_NAMES, zoneAbbreviation, zonedParts } from '@/lib/time';
import { SCHEDULE_FORM } from '@/content/calendar';
import type { CoreOption, CoreOptions } from '@/lib/core-options';
import type { LinkedNight } from '@/lib/raid-link';
import { EDIT_LINKED_NIGHTS } from '@/content/raid';
import { CorePicker } from './CorePicker';
import { ReserveCountField } from '@/components/loot/ReserveCountField';
import { RESERVE_COUNT } from '@/content/schedule';
import { DEFAULT_RESERVE_COUNT } from '@/lib/loot-rules';

const linkedDate = (startsAt: string) => new Intl.DateTimeFormat('en-US', {
  weekday: 'long', month: 'short', day: 'numeric', timeZone: GUILD_TIMEZONE,
}).format(new Date(startsAt));

const linkedEditError = (message: string) => message.startsWith('This night has to end before')
  || message.startsWith('The follow-up night has to start after')
  || message.startsWith('Both nights have to be in the same raid week.');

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
  /** The paired night, when this edit can apply to both. */
  linked?: LinkedNight | null;
  /** A linked pair's reserves: one set for both nights, or one per night (a pair scheduled before they were shared). */
  reservesPair?: 'shared' | 'older' | null;
  /** How many reserves each member who has picked holds on this raid (its home night), so the count field can say who is affected. */
  reserveHolds?: readonly number[];
  /** Resolve with an error message to show, or null when saved. `coreScope` is sent only when the choice was shown. */
  onSubmit: (input: RaidInput & { followUp?: { date: string; time: string } }, coreScope?: 'this' | 'future', linkedScope?: 'both' | 'this') => Promise<string | null>;
  onCancel: () => void;
};

/**
 * Template, guild-time date and start, length, the Tank, Healer and DPS requirements and notes. The wall
 * clock is entered in guild time (docs/01 § Time: one configured zone) and previewed in
 * the officer's own zone beneath, so nothing is ever a bare time. Validation is the same
 * `parseRaidInput` the route runs, so the form never shows an error the server would not.
 */
export function RaidForm({ initial, templates, templateLocked = false, lootOn = false, openUntilStart = false, lockMinutes, raidId, seriesName, linked = null, reservesPair = null, reserveHolds, submitLabel, onSubmit, onCancel }: Props) {
  const [input, setInput] = useState(initial);
  const [followUp, setFollowUp] = useState<{ date: string; time: string } | null>(null);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const refuseFollowUp = (message: string) => {
    setFollowUpError(message);
    // Schedule is below the long form; bring a refused follow-up back into view.
    requestAnimationFrame(() => {
      const date = document.getElementById(`${reqId}-follow-date`);
      date?.focus();
      date?.scrollIntoView?.({ block: 'nearest' });
    });
  };
  const [error, setError] = useState<string | null>(null);
  const [linkedError, setLinkedError] = useState<string | null>(null);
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
  const [linkedScope, setLinkedScope] = useState<'both' | 'this'>('both');
  const linkedScopeId = useId();
  // Freeze the comparison when the form opens so a choice does not vanish mid-edit.
  const [openedAt] = useState(() => Date.now());
  const otherNightEnded = !!linked && !linked.cancelled && new Date(linked.startsAt).getTime() + linked.durationMin * 60_000 < openedAt;
  const activeLinkedScope = linked ? (otherNightEnded ? 'this' : linkedScope) : undefined;
  const original = parseRaidInput({ ...initial, templateId: initial.templateId || 'preview', titleAddition: '' });
  const linkedDates = linked && original.ok
    ? [original.startsAt.toISOString(), linked.startsAt].sort().map(linkedDate)
    : null;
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
  const followUpParsed = followUp ? parseRaidInput({ ...(parsed.ok ? parsed.value : input), ...followUp }) : null;
  // The preview remains useful before a template has been picked, as the first-night preview does.
  const followUpPreview = followUp ? parseRaidInput({ ...(previewParse.ok ? previewParse.value : input), ...followUp }) : null;
  const followUpLinkError = parsed.ok && followUpParsed?.ok ? raidLinkError({ startsAt: parsed.startsAt, durationMin: parsed.value.durationMin }, { startsAt: followUpParsed.startsAt }) : null;

  const addFollowUp = () => {
    // Adding a second date does not depend on a template being selected yet. Walk the typed
    // guild-calendar date rather than 48 elapsed hours, so the default stays two dates later at DST.
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.date);
    if (!match) {
      setError('Pick a date and a start time.');
      return;
    }
    const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 2));
    setFollowUp({ date: `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, '0')}-${String(day.getUTCDate()).padStart(2, '0')}`, time: input.time });
    setFollowUpError(null);
  };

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
    if (followUp) {
      const followUpIssue = !followUpParsed?.ok ? followUpParsed?.error : followUpLinkError;
      if (followUpIssue) {
        refuseFollowUp(followUpIssue);
        return;
      }
    }
    setSaving(true);
    setError(null);
    setLinkedError(null);
    setFollowUpError(null);
    const { reservesAllowed, reserveCount, ...rest } = parsed.value;
    const sent = lootOn ? { ...rest, reservesAllowed: reservesAllowed ?? true, ...(reserveCount === undefined ? {} : { reserveCount }) } : rest;
    const payload = followUp ? { ...sent, followUp } : sent;
    const message = await (coreChanged
      ? activeLinkedScope ? onSubmit(payload, scope, activeLinkedScope) : onSubmit(payload, scope)
      : activeLinkedScope ? onSubmit(payload, undefined, activeLinkedScope) : onSubmit(payload));
    setSaving(false);
    if (message?.startsWith('The follow-up night') && !linked) refuseFollowUp(message);
    else if (message && linkedEditError(message)) {
      setLinkedError(message);
      requestAnimationFrame(() => {
        const date = document.getElementById(`${reqId}-date`);
        date?.focus();
        date?.scrollIntoView?.({ block: 'center' });
      });
    }
    else if (message) setError(message);
  }

  // The route supplies the refusal; add the officer's own clock beside its guild time.
  const linkedErrorInstant = linkedError && linked && preview
    ? linkedError.startsWith('Both nights')
      ? raidWeekReset(linked.night === 'follow_up' ? new Date(linked.startsAt) : preview)
      : linkedError.startsWith('This night has to end before')
        ? new Date(linked.startsAt)
        : new Date(new Date(linked.startsAt).getTime() + (activeLinkedScope === 'both' && input.durationMin !== initial.durationMin ? input.durationMin : linked.durationMin) * 60_000)
    : null;
  const localLinkedErrorTime = linkedErrorInstant && viewer && viewer.zone !== GUILD_TIMEZONE
    ? ` · ${new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: viewer.zone }).format(linkedErrorInstant)}, ${formatClock(linkedErrorInstant, viewer.zone)} yours`
    : null;

  const set = <K extends keyof RaidInput>(key: K, value: RaidInput[K]) => {
    setInput((v) => ({ ...v, [key]: value }));
    setError(null);
    setLinkedError(null);
  };

  /** Picking a template fills Length and Needed from it, replacing whatever was there. */
  const pick = (id: string) => {
    const t = templates.find((x) => x.id === id);
    setInput((v) => ({ ...v, templateId: id, ...(t ? { durationMin: t.durationMin, requirements: t.requirements } : {}) }));
    setError(null);
    setLinkedError(null);
  };

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      {linked && (otherNightEnded ? (
        <p className="rounded-card border border-line bg-ink-900 p-3.5 text-sm text-fg">
          {EDIT_LINKED_NIGHTS.otherEnded(linkedDate(linked.startsAt))}
        </p>
      ) : (
        <fieldset className="flex flex-col gap-2.5 rounded-card border border-line bg-ink-900 p-3.5">
          <legend className="sr-only">{EDIT_LINKED_NIGHTS.legend}</legend>
          <p className="text-sm font-semibold text-fg">{EDIT_LINKED_NIGHTS.legend}</p>
          {linkedDates && <p className="text-sm text-fg-2">{EDIT_LINKED_NIGHTS.intro(linkedDates[0], linkedDates[1])}</p>}
          {([['both', EDIT_LINKED_NIGHTS.both, EDIT_LINKED_NIGHTS.bothHint], ['this', EDIT_LINKED_NIGHTS.thisNight, EDIT_LINKED_NIGHTS.thisNightHint(linkedDate(linked.startsAt))]] as const).map(([value, label, hint]) => (
            <label key={value} className="flex min-h-11 items-start gap-3 rounded-control border border-line-strong bg-ink-700 px-3.5 py-2.5 has-[:checked]:border-teal-dim has-[:checked]:bg-teal-wash">
              <input type="radio" name={`${linkedScopeId}-linked-scope`} value={value} checked={linkedScope === value} onChange={() => { setLinkedScope(value); setLinkedError(null); }} className="mt-0.5 h-4 w-4 shrink-0 accent-teal" />
              <span className="flex flex-col"><span className="text-sm font-semibold text-fg">{label}</span><span className="text-small text-fg-2">{hint}</span></span>
            </label>
          ))}
          {lootOn && reservesPair === 'shared' && <p className="text-small text-fg-3">{RESERVE_COUNT.sharedScope}</p>}
        </fieldset>
      ))}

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
        <div className="flex flex-col gap-2">
          <label htmlFor={`${reqId}-date`} className={FIELD_LABEL}>{SCHEDULE_FORM.date}</label>
          <Input id={`${reqId}-date`} type="date" value={input.date} aria-invalid={!!linkedError} aria-describedby={linkedError ? `${reqId}-linked-error` : undefined} onChange={(e) => set('date', e.target.value)} />
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor={`${reqId}-time`} className={FIELD_LABEL}>{SCHEDULE_FORM.time}</label>
          <Input id={`${reqId}-time`} type="time" step={1800} value={input.time} aria-invalid={!!linkedError} aria-describedby={linkedError ? `${reqId}-linked-error` : undefined} onChange={(e) => set('time', e.target.value)} />
          <span className="text-xs text-fg-3">{SCHEDULE_FORM.guildHint}</span>
        </div>
      </div>
      {linkedError && <p id={`${reqId}-linked-error`} role="alert" className="text-sm text-stop">{linkedError}{localLinkedErrorTime && <span className="text-teal-text">{localLinkedErrorTime}</span>}</p>}

      {!raidId && !followUp && (
        <div className="flex flex-col items-start gap-1">
          <Button type="button" variant="secondary" onClick={addFollowUp}>{SCHEDULE_FORM.addFollowUp}</Button>
          <span className="text-xs text-fg-3">{SCHEDULE_FORM.followUpHint}</span>
        </div>
      )}

      {!raidId && followUp && (
        <fieldset aria-labelledby={`${reqId}-follow-up`} className="flex flex-col gap-3 rounded-card border border-line bg-ink-900 p-3.5">
          <div className="flex items-center justify-between gap-3">
            <span id={`${reqId}-follow-up`} className={FIELD_LABEL}>{SCHEDULE_FORM.followUpTitle}</span>
            <Button type="button" variant="ghost" size="sm" className="-my-1 -mr-2" aria-label="Remove the follow-up night" onClick={() => { setFollowUp(null); setFollowUpError(null); }}>{SCHEDULE_FORM.removeFollowUp}</Button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <label htmlFor={`${reqId}-follow-date`} className={FIELD_LABEL}>{SCHEDULE_FORM.date}</label>
              <Input id={`${reqId}-follow-date`} type="date" value={followUp.date} aria-invalid={!!followUpError} aria-describedby={`${reqId}-follow-note`} onChange={(e) => { setFollowUp((v) => v && { ...v, date: e.target.value }); setFollowUpError(null); }} />
            </div>
            <div className="flex flex-col gap-2">
              <label htmlFor={`${reqId}-follow-time`} className={FIELD_LABEL}>{SCHEDULE_FORM.time}</label>
              <Input id={`${reqId}-follow-time`} type="time" step={1800} value={followUp.time} aria-invalid={!!followUpError} aria-describedby={`${reqId}-follow-note`} onChange={(e) => { setFollowUp((v) => v && { ...v, time: e.target.value }); setFollowUpError(null); }} />
            </div>
          </div>
          <p id={`${reqId}-follow-note`} className={cn('text-xs', followUpError ? 'text-stop' : 'text-fg-3')} aria-live="polite">
            {followUpError ?? SCHEDULE_FORM.followUpNote}
          </p>
          {viewer && viewer.zone !== GUILD_TIMEZONE && followUpPreview?.ok && (
            <p className="tabular text-xs text-fg-3">
              {formatRange(followUpPreview.startsAt, new Date(followUpPreview.startsAt.getTime() + input.durationMin * 60_000), GUILD_TIMEZONE)} guild ({zoneAbbreviation(followUpPreview.startsAt, GUILD_TIMEZONE)})
              <span className="text-teal-text"> · {formatRange(followUpPreview.startsAt, new Date(followUpPreview.startsAt.getTime() + input.durationMin * 60_000), viewer.zone)} yours</span>
            </p>
          )}
        </fieldset>
      )}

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
      {lootOn && (input.reservesAllowed ?? true) && (
        <ReserveCountField value={input.reserveCount ?? DEFAULT_RESERVE_COUNT} onChange={(n) => set('reserveCount', n)} raisedFrom={raidId ? initial.reserveCount : undefined}
          badge={reservesPair === 'shared' ? RESERVE_COUNT.badgeShared : reservesPair === 'older' ? RESERVE_COUNT.badgeOlder : undefined}
          help={[reservesPair === 'shared' ? RESERVE_COUNT.helpShared : reservesPair === 'older' ? RESERVE_COUNT.helpOlder : followUp ? RESERVE_COUNT.helpFollowUp : RESERVE_COUNT.help,
            raidId && reservesPair !== 'older' && reserveHolds && reserveHolds.length > 0 && initial.reserveCount !== undefined ? RESERVE_COUNT.holds(reserveHolds.length, reserveHolds.filter((n) => n >= initial.reserveCount!).length, initial.reserveCount) : null].filter(Boolean).join(' ')} />
      )}
      {lootOn && reservesPair === 'older' && <p className="text-small text-warn">{RESERVE_COUNT.olderNotice}</p>}

      <div className="flex flex-col">
        <Toggle label={SCHEDULE_FORM.standbyAllowed} checked={input.standbyAllowed ?? true} onChange={(on) => set('standbyAllowed', on)} />
        {input.standbyAllowed === false && <span className="text-xs text-fg-3" aria-live="polite">{SCHEDULE_FORM.standbyOff}</span>}
      </div>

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
            {followUpPreview?.ok && (
              <>
                <br />
                <span className="font-semibold text-fg">
                  {template ? instanceName(template.name, followUpPreview.startsAt, addition) : WEEKDAY_NAMES[zonedParts(followUpPreview.startsAt, GUILD_TIMEZONE).weekday]} · {formatRange(followUpPreview.startsAt, new Date(followUpPreview.startsAt.getTime() + input.durationMin * 60_000), GUILD_TIMEZONE)}
                </span>{' '}
                <span className="text-fg-3">guild ({zoneAbbreviation(followUpPreview.startsAt, GUILD_TIMEZONE)})</span>
                {viewer && viewer.zone !== GUILD_TIMEZONE && <span className="text-teal-text"> · {formatRange(followUpPreview.startsAt, new Date(followUpPreview.startsAt.getTime() + input.durationMin * 60_000), viewer.zone)} yours</span>}
              </>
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
