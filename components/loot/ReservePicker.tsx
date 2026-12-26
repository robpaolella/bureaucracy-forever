'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Button, Sheet } from '@/components/ui';
import { Chevron } from '@/components/shell/NavGroup';
import { CONTROL } from '@/components/ui/Field';
import { RESERVES } from '@/content/reserves';
import { cn } from '@/lib/cn';
import { CLASS_COLORS } from '@/lib/design/class-colors';
import { itemQuality } from '@/lib/design/item-quality';
import { filterItems, itemSources, sourceDetails, sourceLabel } from '@/lib/item-search';
import type { LootTableView, ReserveView } from '@/lib/loot-data';
import { pickUnavailable, type PickUnavailable } from '@/lib/loot-rules';
import { ItemLabel, ItemName } from './ItemName';

type Holders = ReserveView[];
const NO_HOLDERS: Holders = [];

/** The member whose saved picks are marked: "yours", or "editing" when an officer picks for them. */
export type OwnMark = { userId: string; label: string };

/** Reason text colour: red for previously won, amber for the other slot, neutral for an officer's block. */
const REASON_TONE: Record<PickUnavailable, string> = { won: 'text-stop', otherSlot: 'text-warn', blocked: 'text-fg-2' };
type Unavailable = { kind: PickUnavailable; text: string };

type Props = {
  table: LootTableView;
  holders: Map<number, Holders>;
  mark: OwnMark;
  /** Items this character already won through HR or SR. */
  won: Set<number>;
  /** One entry per slot (the raid's count), in slot order. */
  picks: readonly (number | null)[];
  /** Null when choosing for yourself. */
  forName: string | null;
  onChange: (slot: number, id: number | null) => void;
};

/** Selection previews an item; only Choose/Remove changes a draft reserve. */
export function ReservePicker({ table, holders, mark, won, picks, forName, onChange }: Props) {
  const [slot, setSlot] = useState(() => Math.max(0, picks.indexOf(null)));
  const [query, setQuery] = useState('');
  const items = useMemo(() => filterItems(Object.values(table.items), ''), [table.items]);
  const sources = useMemo(() => itemSources(table.bosses), [table.bosses]);
  const filtered = useMemo(() => filterItems(items, query), [items, query]);
  const [previewId, setPreviewId] = useState<number | null>(items[0]?.id ?? null);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [sheet, setSheet] = useState(false);
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const slotButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const preview = filtered.find((item) => item.id === previewId);
  const picked = (itemId: number) => { const at = picks.indexOf(itemId); return at < 0 ? null : at; };
  const blocked = useMemo(() => new Set(table.blocked), [table.blocked]);
  const reason = (itemId: number): Unavailable | null => {
    const kind = pickUnavailable(itemId, { won, otherSlotPicks: new Set(picks.filter((p, i): p is number => p !== null && i !== slot)), blocked });
    if (!kind) return null;
    return { kind, text: kind === 'won' ? RESERVES.blocked : kind === 'otherSlot' ? RESERVES.otherSlot(forName) : RESERVES.notOpen };
  };

  useEffect(() => {
    const media = window.matchMedia('(min-width: 900px)');
    const resize = () => { if (media.matches) setSheet(false); };
    media.addEventListener('change', resize);
    return () => media.removeEventListener('change', resize);
  }, []);

  function select(itemId: number) {
    setPreviewId(itemId);
    setActiveId(itemId);
    if (!window.matchMedia('(min-width: 900px)').matches) setSheet(true);
  }

  function navigate(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      // Never let Enter in the combobox submit the surrounding reserve form.
      e.preventDefault();
      if (activeId !== null) select(activeId);
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key) || !filtered.length) return;
    e.preventDefault();
    const index = filtered.findIndex((item) => item.id === activeId);
    const nextIndex = index < 0 ? (e.key === 'ArrowDown' ? 0 : filtered.length - 1)
      : Math.max(0, Math.min(filtered.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)));
    const next = filtered[nextIndex];
    setActiveId(next.id);
    list.current?.querySelector(`[data-item-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  // Design 891: adding only ever fills an empty number; changing a pick is Remove, then add.
  const target = picks[slot] === null ? slot : picks.indexOf(null);
  const full = target < 0;
  function choose(itemId: number | null) {
    if (itemId === null) onChange(slot, null);
    else {
      if (reason(itemId) || full) return;
      onChange(target, itemId);
      const next = picks.findIndex((p, i) => p === null && i !== target);
      if (next >= 0) setSlot(next);
    }
    setSheet(false);
    // Keep the next keyboard action predictable even when Choose becomes Remove.
    search.current?.focus({ preventScroll: true });
  }

  const details = preview ? (
    <ItemDetails key={`${preview.id}-${slot}`} item={preview} sources={sources.get(preview.id) ?? []}
      slot={slot} addSlot={target} full={full} count={picks.length} picked={picked(preview.id) === slot} reason={reason(preview.id)} forName={forName}
      holders={holders.get(preview.id) ?? NO_HOLDERS} mark={mark}
      onChoose={() => choose(preview.id)} onRemove={() => choose(null)} />
  ) : <p className="text-sm text-fg-2">{RESERVES.detailsEmpty}</p>;

  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      <p role="status" aria-live="polite" className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{RESERVES.pickedOf(picks.filter((p) => p !== null).length, picks.length)}</p>
      <div role="radiogroup" aria-label={RESERVES.choosingSlot} className="flex flex-col gap-2">
        {picks.map((itemId, index) => {
          const item = itemId === null ? null : table.items[itemId];
          return (
            <div key={index} className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-stretch sm:gap-2">
            <button type="button" role="radio" aria-checked={slot === index} tabIndex={slot === index ? 0 : -1}
              ref={(button) => { slotButtons.current[index] = button; }}
              onClick={() => setSlot(index)}
              onKeyDown={(e) => {
                if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
                e.preventDefault();
                const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
                const next = (index + step + picks.length) % picks.length;
                setSlot(next);
                slotButtons.current[next]?.focus();
              }}
              className={cn('flex min-h-11 w-full min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 rounded-control border px-3 py-2 text-left',
                slot === index ? 'border-teal bg-teal-wash' : 'border-line-strong bg-ink-900 hover:bg-ink-800')}
            >
              <span className="w-24 shrink-0 text-xs font-semibold uppercase tracking-[0.08em] text-fg-2">{RESERVES.slot(index)}</span>
              {item ? <ItemLabel item={item} size="medium" className="min-w-0 flex-1 text-[13px] sm:text-sm [&>img]:h-7 [&>img]:w-7 [&>span]:whitespace-normal [&>span]:[overflow-wrap:anywhere]" />
                : <span className="flex min-h-7 flex-1 items-center text-sm text-fg-muted">{RESERVES.notPicked}</span>}
              {slot === index && <span className="text-label font-semibold uppercase tracking-[0.12em] text-teal">{RESERVES.choosing}</span>}
            </button>
            {item && <Button variant="ghost" className="shrink-0 self-end sm:self-auto" aria-label={`${RESERVES.remove} ${RESERVES.slot(index)}`} onClick={() => { onChange(index, null); setSlot(index); slotButtons.current[index]?.focus(); }}>{RESERVES.remove}</Button>}
            </div>
          );
        })}
      </div>
      <div className="relative">
        <svg className="pointer-events-none absolute left-3.5 top-[15px] text-fg-3" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <circle cx="7" cy="7" r="5" /><path d="m11 11 3.5 3.5" />
        </svg>
        <input ref={search} type="search" role="combobox" aria-label={RESERVES.search} placeholder={RESERVES.search}
          aria-autocomplete="list" aria-expanded="true" aria-controls={`${id}-list`} aria-activedescendant={activeId === null ? undefined : `${id}-item-${activeId}`}
          autoComplete="off" value={query} onKeyDown={navigate}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveId(null);
            setPreviewId(filterItems(items, e.target.value)[0]?.id ?? null);
          }} className={cn(CONTROL, 'h-[46px] w-full pl-10 pr-3 text-sm')} />
      </div>
      <div className="grid min-w-0 gap-4 min-[900px]:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 self-start rounded-control border border-line-strong bg-ink-900">
          <div ref={list} id={`${id}-list`} role="listbox" aria-label={RESERVES.items} className="max-h-[430px] overflow-y-auto">
            {filtered.map((item) => {
              const from = sources.get(item.id) ?? [];
              const count = (holders.get(item.id) ?? NO_HOLDERS).length;
              const own = picked(item.id);
              const unavailable = reason(item.id);
              const label = [item.name, itemQuality(item.quality).label, from.join(', '), RESERVES.count(count), own !== null && RESERVES.picked(own), unavailable?.text].filter(Boolean).join(' — ');
              return (
                <button key={item.id} id={`${id}-item-${item.id}`} data-item-id={item.id} type="button" role="option"
                  aria-label={label} aria-selected={preview?.id === item.id} tabIndex={-1} onClick={() => select(item.id)}
                  className={cn('flex min-h-14 w-full items-center justify-between gap-2 border-b border-line-faint px-2.5 py-1.5 text-left text-sm hover:bg-ink-800',
                    (activeId ?? preview?.id) === item.id && 'bg-ink-700 ring-1 ring-inset ring-teal')}
                >
                  <ItemName item={item} size="medium" followPointer previewOnly description={
                    <span className="mt-1 flex flex-wrap gap-x-2 text-xs font-normal text-fg-2">
                      <span>{sourceLabel(from)}</span>
                      {own !== null && <span className="text-teal">{RESERVES.picked(own)}</span>}
                      {unavailable && <span className={REASON_TONE[unavailable.kind]}>{unavailable.text}</span>}
                    </span>
                  } />
                  <span aria-hidden="true" className="flex shrink-0 flex-col text-right text-xs tabular-nums">
                    <span className={count ? 'text-fg' : 'text-fg-muted'}>{RESERVES.count(count)}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {!filtered.length && <p className="p-3 text-sm text-fg-2">{RESERVES.noMatches}</p>}
          <p role="status" className="border-t border-line-strong px-3 py-2 text-xs text-fg-2">{RESERVES.itemCount(filtered.length, items.length)}</p>
        </div>
        <aside aria-label={RESERVES.details} className="hidden min-w-0 self-start rounded-card border border-line bg-ink-850 p-3.5 min-[900px]:block">{!sheet && details}</aside>
      </div>
      <Sheet open={sheet} onClose={() => setSheet(false)} title={RESERVES.details}>{sheet && details}</Sheet>
    </div>
  );
}

function ItemDetails({ item, sources, slot, addSlot, full, count, picked, reason, forName, holders, mark, onChoose, onRemove }: {
  item: LootTableView['items'][number]; sources: string[]; /** The selected number: names and removes an existing pick. */ slot: number; /** The empty number Add fills; below zero when none is. */ addSlot: number; full: boolean; count: number; picked: boolean; reason: Unavailable | null;
  forName: string | null; holders: Holders; mark: OwnMark; onChoose: () => void; onRemove: () => void;
}) {
  const id = useId();
  return <div className="flex min-w-0 flex-col gap-3.5">
    <div className="flex min-w-0 flex-col gap-1">
      <ItemName item={item} size="medium" followPointer className="text-sm" />
      <p className="pl-11 text-[13px] text-fg-2">{sourceDetails(sources)}</p>
    </div>
    <div className="flex flex-wrap items-center gap-3">
      {picked ? <>
        <p className="text-sm text-teal">{RESERVES.pickedDetails(slot, forName)}</p>
        <Button variant="ghost" onClick={onRemove}>{RESERVES.remove}</Button>
        {reason?.kind === 'blocked' && <p className="basis-full text-sm text-fg-2">{RESERVES.keptBlocked}</p>}
      </> : reason ? <>
        <span className="group relative">
          <Button aria-disabled="true" aria-describedby={id} className="cursor-not-allowed bg-ink-700 text-fg-3 hover:brightness-100" onClick={() => {}}>{RESERVES.choose(full ? slot : addSlot)}</Button>
          <span role="tooltip" className="pointer-events-none absolute bottom-full left-0 z-10 mb-2 hidden w-64 max-w-[calc(100vw-72px)] rounded-control border border-line-strong bg-ink-800 p-3 text-sm text-fg shadow-pop group-hover:block group-focus-within:block">{RESERVES.ineligible} {reason.text}.</span>
        </span>
        <p id={id} className={cn('text-sm', REASON_TONE[reason.kind])}><span className="sr-only">{RESERVES.ineligible} </span>{reason.text}</p>
      </> : full ? <>
        {/* Design 891: a fourth add is refused; the member removes a reserve first. */}
        <Button aria-disabled="true" aria-describedby={id} className="cursor-not-allowed bg-ink-700 text-fg-3 hover:brightness-100" onClick={() => {}}>{RESERVES.add}</Button>
        <p id={id} className="basis-full text-sm text-warn">{RESERVES.atLimit(count)}</p>
      </> : <>
        <Button onClick={onChoose}>{RESERVES.choose(addSlot)}</Button>
      </>}
    </div>
    <p className="text-sm"><b className="tabular">{holders.length}</b> <span className="text-fg-3">{RESERVES.reservedForRaid}</span></p>
    {holders.length ? <div className="flex flex-col gap-2">
      <span className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{RESERVES.reservedBy}</span>
      <ReserverCount item={item.name} list={holders} mark={mark} wide />
    </div> : <p className="text-sm text-fg-2">{RESERVES.noOne}</p>}
  </div>;
}

/** Closes whichever names pop-up is open, so two never stack. */
let closeOpenNames: (() => void) | null = null;

/**
 * A count pill opens the names on mouse hover, click, tap or Enter.
 * The pop-up sits in the top layer, above a scrolling list or the phone's Sheet, and follows
 * the pill when either scrolls. Escape, an outside tap and tabbing away close it.
 */
export function ReserverCount({ item, list, mark, wide = false }: {
  item: string; list: ReserveView[]; mark?: OwnMark; wide?: boolean;
}) {
  const [open, setOpen] = useState<'hover' | 'pinned' | null>(null);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    const panel = pop.current;
    const anchor = button.current;
    if (!panel || !anchor) return;
    const shown = panel.matches(':popover-open');
    if (!open) { if (shown) panel.hidePopover(); return; }
    const close = () => setOpen(null);
    closeOpenNames?.();
    closeOpenNames = close;
    // Hover then click re-runs this with the pop-up already showing.
    if (!shown) panel.showPopover();
    const place = () => {
      const at = anchor.getBoundingClientRect();
      const box = panel.getBoundingClientRect();
      // Near the right edge, end under this pill rather than drifting under its neighbour.
      const left = at.left + box.width > window.innerWidth - 8 ? at.right - box.width : at.left;
      panel.style.left = `${Math.max(8, left)}px`;
      panel.style.top = `${at.bottom + 6 + box.height > window.innerHeight - 8 ? Math.max(8, at.top - box.height - 6) : at.bottom + 6}px`;
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      if (closeOpenNames === close) closeOpenNames = null;
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Consume Escape before it reaches the Sheet's native cancel handler.
      e.preventDefault();
      e.stopPropagation();
      setOpen(null);
    };
    const dismiss = (e: Event) => { if (!root.current?.contains(e.target as Node)) setOpen(null); };
    document.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);

  const tone = 'text-teal';
  return (
    <span ref={root} className={cn('inline-flex', wide && 'w-full')}
      onPointerEnter={(e) => { if (e.pointerType === 'mouse' && !open) setOpen('hover'); }}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse' && open === 'hover') setOpen(null); }}
    >
      <button ref={button} type="button" aria-expanded={open !== null} aria-controls={id}
        onClick={() => setOpen(open === 'pinned' ? null : 'pinned')}
        className={cn('inline-flex min-h-11 min-w-16 items-center justify-center gap-1.5 rounded-full border px-2.5 text-[13px] tabular-nums hover:bg-ink-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal',
          open ? 'border-teal bg-teal-wash' : 'border-line-strong bg-ink-800', wide && 'w-full')}
      >
        <span className={cn('font-semibold', tone)}>{RESERVES.count(list.length)}</span>
        <span className="sr-only">{RESERVES.showNames(item)}</span>
        {wide && <Chevron className="text-fg-3" />}
      </button>
      {/* After the pill in the DOM, so a screen reader reaches the names next. Nothing in it
          is clickable, so a tap on it closes it rather than blocking what it covers. */}
      <div ref={pop} id={id} popover="manual" onClick={() => setOpen(null)}
        className="fixed inset-auto m-0 max-h-[calc(100dvh-16px)] w-[260px] max-w-[calc(100vw-16px)] overflow-y-auto rounded-card border border-line-strong bg-ink-800 px-3 py-2.5 text-sm text-fg shadow-pop"
      >
        <p className="text-label font-semibold uppercase tracking-[0.12em] text-fg-2">
          <span className={tone}>{RESERVES.count(list.length)}</span> · {item}
        </p>
        <ul className="mt-1.5 flex flex-col gap-0.5">
          {list.map((r) => <li key={r.userId}>
            {r.name}{' '}
            <span className="text-fg-3">(<span style={{ color: CLASS_COLORS[r.wowClass].onInk }}>{r.characterName}</span>)</span>
            {/* The same mark as the "Who reserved what" lines, not a second set of brackets. */}
            {r.userId === mark?.userId && <span className={cn('ml-1.5 text-xs font-semibold', tone)}>{mark.label}</span>}
          </li>)}
        </ul>
      </div>
    </span>
  );
}
