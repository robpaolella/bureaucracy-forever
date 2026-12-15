'use client';

import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { Button, ClassAvatar, DiscordName, FIELD_LABEL, Modal, Tag, useToast } from '@/components/ui';
import { cn } from '@/lib/cn';
import { CLASS_COLORS, COMPOSITION_LABELS, type CompositionRole } from '@/lib/design/class-colors';
import type { DetailRow } from '@/lib/raid-detail';
import { CORE_PICKER, SAVE_FAILED } from '@/content/calendar';
import { ANSWER_LABEL, MOVE_OFF } from '@/content/raid';

type Props = {
  raidId: string;
  /** The slot holder: who moves, and the character whose role's slot frees. */
  row: DetailRow;
  role: CompositionRole;
  /** That role's stand-by in line order, and the next raider Accept for the queue tag. */
  choices: DetailRow[];
  next: string | null;
};

/**
 * "Move to stand-by" on a slot row (design 613, officer-move-*): the officer picks who gets the freed
 * slot from that role's stand-by, or leaves it open by default. With nobody waiting the slot just
 * opens. Cancel, Escape and the backdrop write nothing.
 */
export function MoveToStandbyButton({ raidId, row, role, choices, next }: Props) {
  const router = useRouter();
  const toast = useToast();
  // One radio group per window: every slot row mounts its own, and radios sharing a name share a selection.
  const group = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);

  function show() {
    setPicked(null);
    setOpen(true);
  }

  async function move() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/raids/${raidId}/signups/${row.userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ standing: 'BENCH', ...(picked ? { replacementUserId: picked } : {}) }),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        toast({ tone: 'stop', title: body?.error ?? SAVE_FAILED });
        setOpen(false);
        return;
      }
      // An unanswered core member stays unanswered and off stand-by, so the toast must not say otherwise.
      const taker = choices.find((c) => c.userId === picked)?.name ?? null;
      toast({ tone: 'ok', title: (row.held ? MOVE_OFF.coreEnded : MOVE_OFF.moved)(row.name, taker, COMPOSITION_LABELS[role]) });
      setOpen(false);
      router.refresh();
    } catch {
      toast({ tone: 'stop', title: SAVE_FAILED });
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  const label = COMPOSITION_LABELS[role];
  return (
    <>
      <Button variant="secondary" size="sm" className="shrink-0" onClick={show}>
        {MOVE_OFF.button}
      </Button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        title={MOVE_OFF.title(row.name)}
        actions={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>{MOVE_OFF.cancel}</Button>
            <Button variant="primary" loading={busy} onClick={move}>{MOVE_OFF.button}</Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {row.core && row.character && <p>{MOVE_OFF.coreEnds(row.name)}</p>}
          {choices.length === 0 ? (
            <p>{MOVE_OFF.nobody(CORE_PICKER.roles[role].plural, label)}</p>
          ) : (
            <fieldset className="flex flex-col gap-2.5">
              <legend className={cn(FIELD_LABEL, 'mb-2.5')}>{MOVE_OFF.who(label)}</legend>
              <label className="flex min-h-11 items-center gap-3 rounded-control border border-line-strong bg-ink-700 px-3.5 py-2.5 has-[:checked]:border-teal-dim has-[:checked]:bg-teal-wash">
                <input type="radio" name={group} value="" checked={picked === null} onChange={() => setPicked(null)} className="h-4 w-4 shrink-0 accent-teal" />
                <span className="text-[15px] font-semibold">{MOVE_OFF.open}</span>
              </label>
              {choices.map((c, i) => (
                <label key={c.userId} className="flex min-h-11 items-center gap-3 rounded-control border border-line-strong bg-ink-700 px-3.5 py-2.5 has-[:checked]:border-teal-dim has-[:checked]:bg-teal-wash">
                  <input type="radio" name={group} value={c.userId} checked={picked === c.userId} onChange={() => setPicked(c.userId)} className="h-4 w-4 shrink-0 accent-teal" />
                  <span className="tabular w-4 shrink-0 text-sm font-semibold text-fg-3">
                    <span className="sr-only">{MOVE_OFF.place(i + 1)}</span>
                    <span aria-hidden>{i + 1}</span>
                  </span>
                  <ClassAvatar name={c.name} wowClass={c.wowClass} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[15px] font-semibold [overflow-wrap:anywhere]" style={{ color: c.wowClass ? CLASS_COLORS[c.wowClass].onInk : undefined }}>{c.name}</span>
                    <span className="text-small text-fg-3 [overflow-wrap:anywhere]">
                      {c.character && <><DiscordName name={c.discordName} />{(c.response || c.rank === 'SOCIAL') && ' · '}</>}
                      {[c.response ? ANSWER_LABEL[c.response] : '', c.rank === 'SOCIAL' ? MOVE_OFF.social : ''].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  {c.userId === next && <Tag>{MOVE_OFF.next}</Tag>}
                </label>
              ))}
            </fieldset>
          )}
          <p className="text-fg-3">{row.held ? MOVE_OFF.afterUnanswered(row.name) : MOVE_OFF.after(row.name)}</p>
        </div>
      </Modal>
    </>
  );
}
