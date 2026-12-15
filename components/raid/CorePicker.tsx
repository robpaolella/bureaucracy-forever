'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button, ClassAvatar, CONTROL, DiscordName, FIELD_LABEL, StatusPill } from '@/components/ui';
import { CORE_PICKER } from '@/content/calendar';
import type { CoreNote, CoreOption } from '@/lib/core-options';
import { cn } from '@/lib/cn';
import { CLASS_COLORS, COMPOSITION_ROLES, compositionRole, type CompositionRole } from '@/lib/design/class-colors';
import type { Composition } from '@/lib/raids';

type Props = {
  /** Every character that can be picked; null while they load. */
  options: CoreOption[] | null;
  failed?: boolean;
  /** The picked character ids. */
  picked: string[];
  onChange: (ids: string[]) => void;
  /** The raid's slots per role, for "N of M picked" and the over warning. */
  requirements: Composition;
};

const NOTE_TONE: Record<CoreNote['tone'], string> = { warn: 'text-warn', stop: 'text-stop', muted: 'text-fg-3' };

function Notes({ notes }: { notes: CoreNote[] }) {
  return (
    <>
      {notes.map((n) => (
        <span key={n.text} className={cn('text-small', NOTE_TONE[n.tone])}>
          {n.text}
        </span>
      ))}
    </>
  );
}

function OverBox({ role, n, slots }: { role: CompositionRole; n: number; slots: number }) {
  if (n <= slots) return null;
  return <p className="rounded-control border border-warn-line bg-warn-wash px-3.5 py-2.5 text-sm text-fg">{CORE_PICKER.overBox(n, CORE_PICKER.roles[role].plural, slots)}</p>;
}

/**
 * The core members picker (design 613): a button per role with "N of M picked" and the picked
 * names under it; each opens that role's checklist window. Controlled by the form, so the
 * recurring-raid form (#636) can use it with its own list.
 */
export function CorePicker({ options, failed = false, picked, onChange, requirements }: Props) {
  const [openRole, setOpenRole] = useState<CompositionRole | null>(null);
  const buttons = useRef<Partial<Record<CompositionRole, HTMLButtonElement | null>>>({});
  const lastOpen = useRef<CompositionRole | null>(null);
  const hintId = useId();
  const byId = new Map((options ?? []).map((o) => [o.id, o]));
  const inRole = (role: CompositionRole) => picked.map((id) => byId.get(id)).filter((o): o is CoreOption => !!o && compositionRole(o.role) === role);

  // Done, Esc and the backdrop all land here: the focus goes back to the role button that opened the window.
  useEffect(() => {
    if (openRole === null && lastOpen.current) buttons.current[lastOpen.current]?.focus();
    lastOpen.current = openRole;
  }, [openRole]);

  return (
    <fieldset className="flex flex-col gap-3 border-t border-line-faint pt-4" aria-describedby={hintId}>
      <legend className="contents">
        <span className={cn('flex items-baseline gap-2', FIELD_LABEL)}>
          {CORE_PICKER.legend}
          <span className="tabular font-normal normal-case tracking-normal text-fg-3">{CORE_PICKER.picked(picked.length)}</span>
        </span>
      </legend>
      <span id={hintId} className="text-xs text-fg-3">
        {CORE_PICKER.hint}
      </span>
      {options === null || failed ? (
        <p className={cn('text-sm', failed ? 'text-stop' : 'text-fg-3')} role={failed ? 'alert' : 'status'}>
          {failed ? CORE_PICKER.loadFailed : CORE_PICKER.loading}
        </p>
      ) : (
        COMPOSITION_ROLES.map((role) => {
          const rows = inRole(role);
          const slots = requirements[role];
          const noted = rows.filter((o) => o.notes.length > 0);
          return (
            <div key={role} className="flex flex-col gap-2">
              <button
                type="button"
                ref={(el) => {
                  buttons.current[role] = el;
                }}
                aria-haspopup="dialog"
                onClick={() => setOpenRole(role)}
                className="flex min-h-11 w-full items-center gap-3 rounded-control border border-line-strong bg-ink-700 px-4 py-2.5 text-left transition-[filter] duration-[120ms] hover:brightness-110"
              >
                <span className="flex-1 text-[15px] font-semibold text-fg">{CORE_PICKER.roles[role].plural}</span>
                {rows.length > slots && <StatusPill tone="warn" className="shrink-0 whitespace-nowrap">{CORE_PICKER.over(rows.length - slots)}</StatusPill>}
                <span className="tabular whitespace-nowrap text-sm text-fg-2">{CORE_PICKER.rolePicked(rows.length, slots)}</span>
                <svg width="8" height="12" viewBox="0 0 8 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" className="shrink-0 text-fg-3" aria-hidden>
                  <path d="M2 2l4 4-4 4" />
                </svg>
              </button>
              <p className="px-1 text-small text-fg-3 [overflow-wrap:anywhere]">{rows.length ? rows.map((o) => o.name).join(', ') : CORE_PICKER.nonePicked}</p>
              {noted.length > 0 && (
                <ul className="flex flex-col gap-1 px-1">
                  {noted.map((o) => (
                    <li key={o.id} className="flex flex-col">
                      <span className="text-small font-semibold text-fg-2">{o.name}</span>
                      <Notes notes={o.notes} />
                    </li>
                  ))}
                </ul>
              )}
              <OverBox role={role} n={rows.length} slots={slots} />
            </div>
          );
        })
      )}
      {openRole && options && <RoleWindow role={openRole} options={options} picked={picked} onChange={onChange} slots={requirements[openRole]} onClose={() => setOpenRole(null)} />}
    </fieldset>
  );
}

type WindowProps = { role: CompositionRole; options: CoreOption[]; picked: string[]; onChange: (ids: string[]) => void; slots: number; onClose: () => void };

/** One role's checklist: full screen on a phone, a Modal-sized window on wider screens. */
function RoleWindow({ role, options, picked, onChange, slots, onClose }: WindowProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const filterId = useId();
  const [query, setQuery] = useState('');
  // The Tentative member whose removal is being confirmed in their row.
  const [confirming, setConfirming] = useState<string | null>(null);
  const names = CORE_PICKER.roles[role];

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const pickedSet = new Set(picked);
  const pickedByMember = new Map(options.filter((o) => pickedSet.has(o.id)).map((o) => [o.userId, o]));
  const q = query.trim().toLowerCase();
  const all = options.filter((o) => compositionRole(o.role) === role && (o.eligible || pickedSet.has(o.id)) && (o.rank !== 'social' || pickedSet.has(o.id))).sort((a, b) => a.name.localeCompare(b.name));
  const rows = all.filter((o) => !q || o.name.toLowerCase().includes(q) || o.member.toLowerCase().includes(q));
  const count = all.filter((o) => pickedSet.has(o.id)).length;

  const toggle = (o: CoreOption, on: boolean) => {
    if (on) {
      // Ticking a box whose removal is being confirmed is Keep: it is still picked.
      if (confirming === o.id) setConfirming(null);
      else onChange([...picked, o.id]);
    } else if (o.removalMovesToStandby) setConfirming(o.id);
    else onChange(picked.filter((id) => id !== o.id));
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        // Escape closes only this window, not the form behind it.
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="m-0 h-full max-h-none w-full max-w-none bg-transparent p-0 sm:m-auto sm:h-auto sm:w-[calc(100%-32px)] sm:max-w-[480px]"
    >
      <div className="flex h-full w-full flex-col overflow-hidden border-line-strong bg-ink-800 text-fg shadow-modal sm:h-auto sm:max-h-[calc(100dvh-32px)] sm:rounded-modal sm:border">
        <div className="flex shrink-0 flex-col gap-1 px-6 pb-3 pt-6">
          <h2 id={titleId} className="font-display text-[22px] font-medium">
            {CORE_PICKER.windowTitle(names.plural)}
          </h2>
          <p className="flex flex-wrap items-center gap-2 text-sm text-fg-2">
            <span className="tabular">{CORE_PICKER.rolePicked(count, slots)}</span>
            {count > slots && <StatusPill tone="warn" className="shrink-0 whitespace-nowrap">{CORE_PICKER.over(count - slots)}</StatusPill>}
          </p>
          <p className="text-small text-fg-3">{CORE_PICKER.windowHint}</p>
        </div>
        <div className="flex shrink-0 flex-col gap-3 px-6 pb-3">
          <label htmlFor={filterId} className="sr-only">
            {CORE_PICKER.filterLabel(names.plural)}
          </label>
          <input
            id={filterId}
            type="search"
            autoComplete="off"
            placeholder={CORE_PICKER.filterPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            // Enter would submit the form behind the window.
            onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
            className={cn(CONTROL, 'h-[46px] px-3.5')}
          />
          <OverBox role={role} n={count} slots={slots} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6">
          {rows.length > 0 ? (
            <ul aria-label={names.plural} className="divide-y divide-line-faint rounded-card border border-line bg-ink-900">
              {rows.map((o) => {
                const on = pickedSet.has(o.id);
                // Unticked while its removal is being confirmed; still picked until Remove.
                const checked = on && confirming !== o.id;
                const other = !on ? pickedByMember.get(o.userId) : undefined;
                return (
                  <li key={o.id} className="flex flex-col gap-2 px-3 py-1.5">
                    <label className={cn('flex min-h-11 items-center gap-3', other && 'opacity-60')}>
                      <input type="checkbox" checked={checked} disabled={!!other} onChange={(e) => toggle(o, e.target.checked)} className="h-4 w-4 shrink-0 accent-teal" />
                      <ClassAvatar name={o.name} wowClass={o.wowClass} />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="text-sm font-semibold [overflow-wrap:anywhere]" style={{ color: CLASS_COLORS[o.wowClass].onInk }}>
                          {o.name}
                        </span>
                        <span className="text-small text-fg-3 [overflow-wrap:anywhere]">
                          <DiscordName name={o.member} /> · {CLASS_COLORS[o.wowClass].label} {o.spec}
                          {o.rank !== 'raider' && ` · ${CORE_PICKER.ranks[o.rank]}`}
                          {other && ` · ${CORE_PICKER.otherPicked(other.name, CORE_PICKER.roles[compositionRole(other.role)].singular)}`}
                        </span>
                        {on && <Notes notes={o.notes} />}
                      </span>
                    </label>
                    {confirming === o.id && (
                      <div role="group" aria-label={`Remove ${o.name}?`} className="flex flex-col gap-2 rounded-control border border-warn-line bg-warn-wash p-3">
                        <p className="text-sm text-fg">{CORE_PICKER.removeAsk(o.member, o.name)}</p>
                        <div className="flex flex-wrap justify-end gap-2">
                          <Button variant="ghost" onClick={() => setConfirming(null)}>
                            {CORE_PICKER.keep}
                          </Button>
                          <Button
                            variant="danger"
                            onClick={() => {
                              onChange(picked.filter((id) => id !== o.id));
                              setConfirming(null);
                            }}
                          >
                            {CORE_PICKER.remove}
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="rounded-card border border-line bg-ink-900 px-4 py-3 text-sm text-fg-3">{CORE_PICKER.noMatch(names.singular, query)}</p>
          )}
        </div>
        <div className="flex shrink-0 justify-end gap-2.5 px-6 pb-6 pt-4">
          <Button onClick={onClose}>{CORE_PICKER.done}</Button>
        </div>
      </div>
    </dialog>
  );
}
