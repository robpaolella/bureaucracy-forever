'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LocalTime } from '@/components/time/LocalTime';
import { Button, Modal, type ToastData } from '@/components/ui';
import { CONTROL } from '@/components/ui/Field';
import { SAVE_FAILED } from '@/content/calendar';
import { RESERVES } from '@/content/reserves';
import { cn } from '@/lib/cn';
import { CLASS_COLORS } from '@/lib/design/class-colors';
import type { RemovedReserve } from '@/lib/character-switch';
import type { ReserveTargetRow, ReserveWindowData } from '@/lib/loot-data';
import { draftPickFor, reserveHolders } from '@/lib/loot-rules';
import { promptsReserves, raidDate, type RaidResponse } from '@/lib/raids';
import { GiveUpSlotModal } from '@/components/raid/GiveUpSlotModal';
import { ReservePicker } from './ReservePicker';

type WindowRaid = { id: string; name: string; startsAt: string };
/** The sign-up the window follows ("You're in for Wednesday — Onyxia's Lair") and its Undo. */
type Confirm = { text: string; onUndo: () => void };

type Props = {
  open: boolean;
  onClose: () => void;
  raid: WindowRaid;
  data: Pick<ReserveWindowData, 'table' | 'reserves' | 'targets' | 'lockAt' | 'pair'>;
  /** Whose reserves it opens on; the viewer's own by default. */
  targetId?: string;
  confirm?: Confirm;
  notify: (toast: ToastData) => void;
};

/** A character change the server won't make without the member's go-ahead: the warning, and what Keep and Confirm do. */
type GiveUpAsk = { text: string; onKeep: () => void; onConfirm: () => void };

type Draft = { userId: string; characterId: string; /** One entry per slot. */ picks: (number | null)[]; /** Slots the member emptied on purpose; a character preview never refills them. */ emptied: number[] };

function draftFor(targets: ReserveTargetRow[], count: number, userId?: string): Draft | null {
  const t = targets.find((x) => x.userId === userId) ?? targets.find((x) => x.self) ?? targets[0];
  if (!t) return null;
  const main = t.characters.find((c) => c.isMain) ?? t.characters[0];
  const characterId = t.current.characterId ?? main.id;
  // Saved picks stay in the draft whichever character is brought tonight; only an actual switch drops a blocked one (chooseCharacter).
  return { userId: t.userId, characterId, picks: Array.from({ length: count }, (_, i) => t.current.slots[i] ?? null), emptied: [] };
}

const LABEL = 'text-xs font-semibold uppercase tracking-[0.08em] text-fg-2';
const SELECT = cn(CONTROL, 'h-[46px] w-auto min-w-0 max-w-full px-3');

/**
 * "Pick your reserves": the picker in a window, opened after Accept or Tentative and from the
 * raid page's "Loot reserves" section. Each opening starts from the saved reserves; "Not now"
 * saves nothing, and a failed save keeps the picks with the error above the buttons. Focus
 * starts in the search field and returns to the opener (native dialog).
 */
export function ReserveWindow({ open, onClose, raid, data, targetId, confirm, notify }: Props) {
  const router = useRouter();
  const { table, reserves, targets, lockAt, pair } = data;
  const count = pair.count;
  const holders = useMemo(() => reserveHolders(reserves), [reserves]);
  const [draft, setDraft] = useState(() => draftFor(targets, count, targetId));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lockedUser, setLockedUser] = useState<string | null>(null);
  const [giveUp, setGiveUp] = useState<GiveUpAsk | null>(null);
  const [openings, setOpenings] = useState(0);
  const [wasOpen, setWasOpen] = useState(false);
  const formId = useId();
  const body = useRef<HTMLFormElement>(null);

  // Every opening starts again from what is saved.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDraft(draftFor(targets, count, targetId));
      setError(null);
      setLockedUser(null);
      setGiveUp(null);
      setOpenings((n) => n + 1);
    }
  }

  useEffect(() => {
    // Modal (a child) has already called showModal, which focused the first control.
    if (open) body.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  }, [open, openings]);

  const target = draft && targets.find((t) => t.userId === draft.userId);

  /** `confirmed`: the member agreed to give up a slot. `picksSaved`: the picks are already cleared, so only the character switch is sent again. */
  async function save(e?: FormEvent, confirmed = false, picksSaved = false) {
    e?.preventDefault();
    if (busy || !draft || !target) return;
    const picks = draft.picks.filter((p): p is number => p !== null);
    const slots = draft.picks.flatMap((p, i) => (p === null ? [] : [i]));
    if (new Set(picks).size !== picks.length) {
      setError(RESERVES.sameItem);
      return;
    }
    setBusy(true);
    setError(null);
    const cleared = picks.length === 0;
    const originalCharacter = draftFor(targets, count, target.userId)!.characterId;
    const switchAfterClear = cleared && draft.characterId !== originalCharacter;
    // Saved picks that only the character preview hid (the member did not empty them) go with a committed switch and stay if it is refused or kept.
    // With nothing else removed, the switch answer is the whole save; with explicit removals only those picks are removed (the item at its shown number, matched against what is stored then), and the switch follows.
    const hidden = target.current.slots.flatMap((item, i) => (item !== null && !draft.emptied.includes(i) ? [{ item, slot: i }] : []));
    const removedByMember = draft.emptied.some((i) => target.current.slots[i] != null);
    const switchOnly = switchAfterClear && !picksSaved && hidden.length > 0 && !removedByMember;
    const keepHidden = switchAfterClear && hidden.length > 0 && removedByMember;
    let picksCleared = picksSaved;
    const fail = (reason: string, status?: number) => {
      if (status === 409 && /^(Sign-ups are (closed|locked)|Reserves are locked)\./.test(reason)) {
        setLockedUser(target.userId);
        if (!picksCleared) setDraft(draftFor(targets, count, target.userId));
      }
      if (picksCleared) {
        setDraft({ ...draft, characterId: originalCharacter });
        router.refresh();
      }
      setError(picksCleared ? (keepHidden ? RESERVES.removalSwitchFailed(reason) : RESERVES.switchFailed(reason)) : reason);
    };
    const done = (removed: RemovedReserve[]) => {
      notify({ tone: 'ok', title: cleared && !keepHidden ? RESERVES.cleared : target.self ? RESERVES.saved : RESERVES.savedFor(target.name),
        detail: removed.length ? removed.map((r) => RESERVES.removed(r.kind, r.itemName, r.reason)).join(' ') : undefined });
      onClose();
      router.refresh();
    };
    try {
      let removed: RemovedReserve[] = [];
      const requestSwitch = async () => {
        const res = await fetch(`/api/raids/${target.signupRaidId ?? raid.id}/signup/character`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ characterId: draft.characterId, forUserId: target.self ? undefined : target.userId, ...(confirmed && { confirm: true }) }),
        });
        return { res, answer: (await res.json().catch(() => null)) as { error?: string; needsConfirm?: boolean; removed?: RemovedReserve[] } | null };
      };
      if (switchOnly) {
        const { res, answer } = await requestSwitch();
        if (!res.ok) {
          // Nothing was changed: Keep leaves the window as it was, Confirm sends the same save again.
          if (res.status === 409 && answer?.needsConfirm === true && answer.error) {
            setGiveUp({ text: answer.error, onKeep: () => setGiveUp(null), onConfirm: () => { setGiveUp(null); void save(undefined, true); } });
            return;
          }
          fail(answer?.error ?? SAVE_FAILED, res.status);
          return;
        }
        done(answer?.removed ?? []);
        return;
      }
      if (!picksSaved) {
        const res = await fetch(`/api/raids/${raid.id}/reserves`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ ...(keepHidden ? { characterId: originalCharacter, remove: draft.emptied.filter((i) => target.current.slots[i] != null).map((i) => ({ slot: i, itemId: target.current.slots[i] as number })) } : { characterId: draft.characterId, picks, slots }), forUserId: target.self ? undefined : target.userId, ...(confirmed && { confirm: true }) }),
        });
        const result = (await res.json().catch(() => null)) as { error?: string; needsConfirm?: boolean; removed?: RemovedReserve[] } | null;
        if (!res.ok) {
          if (res.status === 409 && result?.needsConfirm === true && result.error) {
            // Nothing was saved: Keep leaves the window as it was, Confirm sends the same save again.
            setGiveUp({ text: result.error, onKeep: () => setGiveUp(null), onConfirm: () => { setGiveUp(null); void save(undefined, true); } });
            return;
          }
          fail(result?.error ?? SAVE_FAILED, res.status);
          return;
        }
        removed = result?.removed ?? [];
      }
      if (switchAfterClear && !switchOnly) {
        // Clearing never switches characters. Keep that successful save even if the switch fails.
        picksCleared = true;
        const { res: switched, answer } = await requestSwitch();
        if (!switched.ok) {
          if (switched.status === 409 && answer?.needsConfirm === true && answer.error) {
            // The cleared picks stay saved. Keep leaves the character as it was; Confirm sends only the switch again.
            const kept = removed;
            setGiveUp({
              text: answer.error,
              onKeep: () => { setGiveUp(null); setDraft({ ...draft, characterId: originalCharacter }); done(kept); },
              onConfirm: () => { setGiveUp(null); void save(undefined, true, true); },
            });
            return;
          }
          fail(answer?.error ?? SAVE_FAILED, switched.status);
          return;
        }
        removed = [...removed, ...(answer?.removed ?? [])];
      }
      done(removed);
    } catch {
      if (picksCleared) {
        router.refresh();
        setError(keepHidden ? RESERVES.removalSwitchUnconfirmed : RESERVES.switchUnconfirmed);
      } else setError(SAVE_FAILED);
    } finally {
      setBusy(false);
    }
  }

  function chooseCharacter(characterId: string) {
    if (!draft || !target) return;
    // Neither reserve may select an item this character already won through HR or SR. A blocked pick stays for the character
    // brought tonight only: previewing is not switching, but a real switch drops it, even to the character it was saved with.
    const brought = draftFor(targets, count, target.userId)!.characterId;
    const saved = { characterId: brought, picks: target.current.slots };
    const rules = { won: target.blockedHr[characterId] ?? [], blocked: table.blocked, saved };
    setDraft({ ...draft, characterId, picks: draft.picks.map((pick, slot) => (pick === null && draft.emptied.includes(slot) ? null : draftPickFor(slot, pick, characterId, rules))) });
  }

  return (
    <>
    <Modal
      open={open}
      onClose={() => { if (!busy) onClose(); }}
      wide
      title={target && !target.self ? RESERVES.titleFor(target.name) : RESERVES.title}
      eyebrow={confirm && (
        <div role="status" className="flex flex-wrap items-center gap-x-2.5 text-sm font-semibold text-fg">
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-ok" />
          {confirm.text}
          <button type="button" disabled={busy} onClick={() => { confirm.onUndo(); onClose(); }} className="flex min-h-11 items-center border-b border-teal-dim text-sm font-semibold text-teal transition-[filter] duration-[120ms] hover:brightness-110">
            {RESERVES.undo}
          </button>
        </div>
      )}
      intro={
        <div className="flex flex-col gap-1.5 text-[13px] leading-normal text-fg-2">
          <p>{raid.name} · {raidDate(raid.startsAt)}</p>
          <p>{RESERVES.windowLede(count, pair.firstCancelled ? null : pair.nights)} <LocalTime startsAt={lockAt} durationMin={0} className="whitespace-nowrap text-[13px]" />{RESERVES.ledeTail(pair.followUp && pair.nights !== null && !pair.firstCancelled, pair.lockGap)}</p>
          {pair.firstNight && !pair.firstCancelled && <p className="rounded-md border border-teal-dim bg-teal-wash px-3 py-2 text-fg-1">{RESERVES.followUpNote(pair.firstNight)}</p>}
        </div>
      }
      actions={<>
        {error && (
          <p role="alert" className="flex basis-full items-start gap-2.5 rounded-control border border-stop-line bg-stop-wash px-3 py-2.5 text-sm font-semibold text-stop">
            <span aria-hidden>!</span>{error}
          </p>
        )}
        <Button variant="ghost" disabled={busy} onClick={onClose}>{confirm ? RESERVES.notNow : RESERVES.cancel}</Button>
        <Button type="submit" form={formId} loading={busy}>{RESERVES.save}</Button>
      </>}
    >
      {/* Only while open: the closed window keeps no second copy of the item list in the page. */}
      {open && draft && target && (
        <form ref={body} id={formId} onSubmit={save}>
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3.5">
          <div className="flex flex-wrap gap-x-6 gap-y-3">
            {targets.length > 1 && (
              <Labelled label={RESERVES.forWhom}>
                <select className={SELECT} value={target.userId} onChange={(e) => { setDraft(draftFor(targets, count, e.target.value)); setError(null); }}>
                  {targets.map((t) => <option key={t.userId} value={t.userId}>{t.self ? RESERVES.you(t.name) : t.name}</option>)}
                </select>
              </Labelled>
            )}
            <Labelled label={target.characters.length > 1 ? RESERVES.character : RESERVES.singleCharacter}>
              <select className={SELECT} disabled={lockedUser === target.userId} value={draft.characterId} onChange={(e) => chooseCharacter(e.target.value)}>
                {target.characters.map((c) => <option key={c.id} value={c.id}>{c.name} · {CLASS_COLORS[c.wowClass].label}</option>)}
              </select>
            </Labelled>
          </div>
          <ReservePicker key={`${openings}-${target.userId}`} table={table} holders={holders}
            mark={{ userId: target.userId, label: target.self ? RESERVES.yours : RESERVES.editing }}
            won={new Set(target.blockedHr[draft.characterId] ?? [])} picks={draft.picks}
            forName={target.self ? null : target.name}
            onChange={(slot, itemId) => setDraft({ ...draft, picks: draft.picks.map((p, i) => (i === slot ? itemId : p)), emptied: itemId === null ? [...draft.emptied, slot] : draft.emptied.filter((n) => n !== slot) })} />
          </fieldset>
        </form>
      )}
    </Modal>
    {giveUp && <GiveUpSlotModal warning={giveUp} onKeep={giveUp.onKeep} onConfirm={giveUp.onConfirm} />}
    </>
  );
}

function Labelled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
      <span className={LABEL}>{label}</span>
      {children}
    </label>
  );
}

/**
 * After a web sign-up, opens the window when `promptsReserves` says so, loading the raid's table
 * and the viewer's reserves first (the calendar has neither). The caller shows its toast at once;
 * `afterAnswer` resolves true when the window opened and took over that line. A newer call,
 * including one with a null answer for an undo, supersedes one still loading.
 */
export function useReservePrompt(notify: (toast: ToastData) => void) {
  const [prompt, setPrompt] = useState<{ raid: WindowRaid; data: ReserveWindowData; confirm: Confirm } | null>(null);
  const [open, setOpen] = useState(false);
  const latest = useRef(0);

  const afterAnswer = useCallback(async (raid: WindowRaid, response: RaidResponse | null, confirm: Confirm) => {
    const call = ++latest.current;
    if (response !== 'accept' && response !== 'tentative') return false;
    const data = await fetch(`/api/raids/${raid.id}/reserves`, { credentials: 'same-origin' })
      .then((res) => (res.ok ? (res.json() as Promise<ReserveWindowData>) : null))
      .catch(() => null);
    // A newer answer while this loaded wins.
    if (call !== latest.current || !promptsReserves(response, data)) return false;
    setPrompt({ raid, data: data!, confirm });
    setOpen(true);
    return true;
  }, []);

  const window = prompt && <ReserveWindow open={open} onClose={() => setOpen(false)} raid={prompt.raid} data={prompt.data} confirm={prompt.confirm} notify={notify} />;
  return { afterAnswer, window };
}
