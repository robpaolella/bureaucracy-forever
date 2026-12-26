'use client';

import { useRouter } from 'next/navigation';
import { useId, useMemo, useState } from 'react';
import { LocalTime } from '@/components/time/LocalTime';
import { SAVE_FAILED } from '@/content/calendar';
import { Button, Field, useToast } from '@/components/ui';
import { CONTROL } from '@/components/ui/Field';
import { RESERVES } from '@/content/reserves';
import { cn } from '@/lib/cn';
import { CLASS_COLORS } from '@/lib/design/class-colors';
import { itemSources, sourceLabel } from '@/lib/item-search';
import type { LootTableView, ReserveTargetRow, ReserveView } from '@/lib/loot-data';
import { reserveHolders, RESERVE_KINDS } from '@/lib/loot-rules';
import { ItemName } from './ItemName';
import { useOptionalReservesOpen } from './ReservesOpen';
import { ReserverCount, type OwnMark } from './ReservePicker';
import { ReserveWindow } from './ReserveWindow';
import type { ReservePairInfo } from '@/lib/reserve-pair';

/** A member whose reserves the viewer may set: themselves, or anyone eligible for an officer. */
export type ReserveTarget = ReserveTargetRow;

type Props = {
  raid: { id: string; name: string; startsAt: string };
  pair: ReservePairInfo;
  table: LootTableView;
  reserves: ReserveView[];
  lockAt: string;
  locked: boolean;
  cancelled: boolean;
  officer: boolean;
  /** Empty when the viewer has nothing to set (not eligible, or no characters). */
  targets: ReserveTarget[];
  /** Why the viewer cannot reserve, when `targets` is empty. */
  reason: string | null;
  /** A trial who still holds reserves: the character they were saved with, so they can remove them. */
  trialClear?: { characterId: string } | null;
};

/**
 * Raid detail § Loot reserves: the saved picks with "Pick reserves" or "Change reserves", which
 * open the reserves window until the lock (officers after it too, for anyone eligible), and
 * everyone's reserves, visible to all members.
 */
export function Reserves({ raid, pair, table, reserves, lockAt, locked, cancelled, officer, targets, reason, trialClear = null }: Props) {
  const toast = useToast();
  const router = useRouter();
  const [clearing, setClearing] = useState(false);
  const [targetId, setTargetId] = useState(targets.find((t) => t.self)?.userId ?? targets[0]?.userId);
  const sharedOpen = useOptionalReservesOpen();
  // Keep the standalone section usable in tests and isolated renders; the page supplies shared state for its header trigger.
  const [isolatedOpen, setIsolatedOpen] = useState(false);
  const open = sharedOpen?.open ?? isolatedOpen;
  const setOpen = sharedOpen?.setOpen ?? setIsolatedOpen;
  const target = targets.find((t) => t.userId === targetId) ?? targets[0];
  const canChange = !cancelled && target && (!locked || officer);
  const chooser = officer && targets.length > 1;
  const holders = useMemo(() => reserveHolders(reserves), [reserves]);
  const sources = useMemo(() => itemSources(table.bosses), [table.bosses]);
  const mark = target && { userId: target.userId, label: target.self ? RESERVES.yours : RESERVES.editing };
  const picks = target && Array.from({ length: pair.count }, (_, i) => target.current.picks[i] ?? null);
  const character = target?.characters.find((c) => c.id === target.current.characterId);
  const button = (label: string, primary: boolean) => canChange && (
    <Button variant={primary ? 'primary' : 'secondary'} size={primary ? 'md' : 'sm'} onClick={() => setOpen(true)}>{label}</Button>
  );
  async function clearMine() {
    if (!trialClear || clearing) return;
    setClearing(true);
    try {
      const res = await fetch(`/api/raids/${raid.id}/reserves`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ characterId: trialClear.characterId, picks: [] }),
      });
      const result = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) toast({ tone: 'stop', title: result?.error ?? SAVE_FAILED });
      else {
        toast({ tone: 'ok', title: RESERVES.cleared });
        router.refresh();
      }
    } catch {
      toast({ tone: 'stop', title: SAVE_FAILED });
    } finally {
      setClearing(false);
    }
  }
  return (
    <section id="loot-reserves" className="flex scroll-mt-24 flex-col gap-5 rounded-card border border-line bg-ink-850 p-4 md:p-5" aria-labelledby="reserves-heading">
      <h2 id="reserves-heading" className="font-display text-2xl font-medium">
        {RESERVES.heading}
      </h2>
      {pair.firstCancelled && !cancelled && (
        <p className="max-w-[720px] rounded-control border border-warn/40 bg-ink-900 px-3 py-2 text-sm text-warn">
          <b>{RESERVES.firstCancelledTitle}</b> {RESERVES.firstCancelled} <LocalTime startsAt={lockAt} durationMin={0} className="whitespace-nowrap" />{RESERVES.ledeTail(true)}
        </p>
      )}
      {pair.older && (
        <p className="max-w-[720px] rounded-control border border-warn/40 bg-ink-900 px-3 py-2 text-sm text-warn">{RESERVES.olderPair(pair.older)}</p>
      )}
      <p className="max-w-[720px] text-sm text-fg-2">
        {RESERVES.lede(pair.count, pair.firstCancelled ? null : pair.nights, pair.older !== null)} <LocalTime startsAt={lockAt} durationMin={0} className="whitespace-nowrap" />{RESERVES.ledeTail(pair.followUp && pair.nights !== null && !pair.firstCancelled)}
      </p>
      {cancelled ? (
        <p className="text-sm text-stop">{RESERVES.cancelled}</p>
      ) : locked ? (
        <p className="text-sm text-warn">{officer ? RESERVES.lockedOfficer : pair.nights && !pair.firstCancelled ? (target && target.current.picks.length === 0 ? RESERVES.lockedLate : RESERVES.lockedPair) : RESERVES.locked}</p>
      ) : null}
      {cancelled ? null : !target || !picks ? (
        reason && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-fg-3">{reason}</p>
            {trialClear && !locked && <Button variant="secondary" size="sm" loading={clearing} onClick={clearMine}>{RESERVES.removeMine}</Button>}
          </div>
        )
      ) : (
        <div className="flex flex-col gap-3 rounded-card border border-line-faint bg-ink-900 p-4">
          {chooser ? (
            <div className="flex flex-wrap items-end gap-4">
              <Field label={RESERVES.forWhom}>
                <select className={cn(CONTROL, 'h-[46px] w-auto min-w-[150px] px-3')} value={target.userId} onChange={(e) => setTargetId(e.target.value)}>
                  {targets.map((t) => (
                    <option key={t.userId} value={t.userId}>
                      {t.self ? RESERVES.you(t.name) : t.name}
                    </option>
                  ))}
                </select>
              </Field>
              {button(RESERVES.change, false)}
            </div>
          ) : picks.some((p) => p !== null) ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">
                {[RESERVES.yourReserves, character?.name, character && CLASS_COLORS[character.wowClass].label].filter(Boolean).join(' · ')}
              </span>
              {button(RESERVES.change, false)}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-fg">{RESERVES.none}</p>
              {button(RESERVES.pick, true)}
            </div>
          )}
          {(chooser || picks.some((p) => p !== null)) && (
            <div className="flex flex-col gap-1.5">
              <p className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">
                {RESERVES.pickedOf(picks.filter((p) => p !== null).length, pair.count)}{pair.nights && !pair.firstCancelled ? ` · ${RESERVES.sharedBadge}` : ''}
              </p>
              {picks.map((itemId, i) => <PickRow key={i} slot={i} item={itemId === null ? undefined : table.items[itemId]} from={itemId === null ? [] : sources.get(itemId) ?? []} />)}
            </div>
          )}
        </div>
      )}
      <ReserveList table={table} holders={holders} mark={mark} officer={officer} count={pair.count} />
      {canChange && <ReserveWindow open={open} onClose={() => setOpen(false)} raid={raid} data={{ table, reserves, targets, lockAt, pair }} targetId={target.userId} notify={toast} />}
    </section>
  );
}

type Holders = ReturnType<typeof reserveHolders<ReserveView>>;

/** One saved pick in the section: kind, the item with its tooltip, and where it drops. */
function PickRow({ slot, item, from }: { slot: number; item?: LootTableView['items'][number]; from: string[] }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-2.5 gap-y-1 text-sm">
      <span className="shrink-0 font-semibold text-teal">{RESERVES.slot(slot)}</span>
      {item ? (
        <>
          <ItemName item={item} className="text-sm" />
          <span className="text-[13px] text-fg-2">{sourceLabel(from)}</span>
        </>
      ) : (
        <span className="text-fg-3">{RESERVES.noPick}</span>
      )}
    </div>
  );
}

/** Everyone's reserves by item, sorted by the combined count. */
export function ReserveList({ table, holders, mark, officer = false, count = 2 }: { table: LootTableView; holders: Holders; mark?: OwnMark; officer?: boolean; count?: number }) {
  const rows = [...holders.entries()]
    .filter(([id]) => table.items[id])
    .sort(([a, ha], [b, hb]) => hb.length - ha.length || table.items[a].name.localeCompare(table.items[b].name));
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'member' | 'item'>('member');
  const id = useId();
  const byMember = officer && tab === 'member';
  return (
    <div className="flex flex-col gap-2">
      {officer && rows.length > 0 && <MemberItemTabs tab={tab} onChange={setTab} />}
      {rows.length === 0 ? (
        <>
          <h3 className="text-label font-semibold uppercase tracking-[0.12em] text-fg-3">{RESERVES.listHeading}</h3>
          <p className="text-sm text-fg-3">{RESERVES.listEmpty}</p>
        </>
      ) : byMember ? (
        <MemberTable table={table} holders={holders} count={count} />
      ) : (
        <>
          <h3 className="m-0">
            <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
              className="inline-flex min-h-11 items-center text-left text-small font-semibold text-teal hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal"
            >
              {open ? RESERVES.hideList : RESERVES.showList(rows.length)}
            </button>
          </h3>
          <ul id={id} hidden={!open} className="divide-y divide-line-faint rounded-card border border-line-faint">
            {rows.map(([itemId, list]) => {
              const item = table.items[itemId];
              const own = mark && list.some((r) => r.userId === mark.userId);
              return (
                <li key={itemId} className="flex items-center gap-2 px-3 py-1">
                  <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                    <ItemName item={item} className="text-sm" />
                    {own && <span className="text-xs font-semibold text-teal">{mark.label}</span>}
                  </span>
                  <ReserverCount item={item.name} list={list} mark={mark} />
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function MemberItemTabs({ tab, onChange }: { tab: 'member' | 'item'; onChange: (tab: 'member' | 'item') => void }) {
  return (
    <div role="group" aria-label={RESERVES.groupList} className="flex gap-2">
      {([['member', RESERVES.byMember], ['item', RESERVES.byItem]] as const).map(([value, label]) => (
        <button key={value} type="button" aria-pressed={tab === value} onClick={() => onChange(value)}
          className={cn('inline-flex min-h-11 items-center rounded-control border px-3 text-sm', tab === value ? 'border-teal bg-teal-wash font-semibold text-fg' : 'border-line-strong text-fg-2 hover:border-teal')}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** Officers' view: one row per member, one column per reserve slot, in the order each member's picks are stored. */
function MemberTable({ table, holders, count }: { table: LootTableView; holders: Holders; count: number }) {
  const members = new Map<string, { name: string; character: string; picks: { itemId: number; slot: number }[] }>();
  for (const [itemId, list] of holders) {
    for (const r of list) {
      const row = members.get(r.userId) ?? { name: r.name, character: r.characterName, picks: [] };
      row.picks.push({ itemId, slot: RESERVE_KINDS.indexOf(r.kind) });
      members.set(r.userId, row);
    }
  }
  for (const m of members.values()) m.picks.sort((a, b) => a.slot - b.slot);
  const rows = [...members.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="overflow-x-auto rounded-card border border-line-faint">
      <table className="w-full min-w-[480px] text-left text-sm">
        <thead>
          <tr className="border-b border-line-faint text-label uppercase tracking-[0.12em] text-fg-3">
            <th scope="col" className="px-3 py-2 font-semibold">{RESERVES.member}</th>
            {Array.from({ length: count }, (_, i) => <th key={i} scope="col" className="px-3 py-2 font-semibold">{RESERVES.slot(i)}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={m.name} className="border-b border-line-faint last:border-0">
              <th scope="row" className="px-3 py-2 font-semibold">{m.name}<span className="block text-xs font-normal text-fg-3">{m.character}</span></th>
              {Array.from({ length: count }, (_, i) => {
                const item = m.picks[i] === undefined ? null : table.items[m.picks[i].itemId];
                return <td key={i} className="px-3 py-2">{item ? <ItemName item={item} className="text-sm" /> : <span className="text-fg-3">{RESERVES.notPicked}</span>}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
