'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, Modal, useToast } from '@/components/ui';
import { cn } from '@/lib/cn';
import { COMPOSITION_LABELS } from '@/lib/design/class-colors';
import type { DetailRow } from '@/lib/raid-detail';
import { SAVE_FAILED } from '@/content/calendar';
import { REMOVE } from '@/content/raid';

/** What the page knows for "Remove": whether the raid has started (nobody on stand-by moves up any more, and members can't answer) and each member's reserve count. */
export type RemoveInfo = { started: boolean; reserves: Record<string, number> };

type Props = {
  raidId: string;
  row: DetailRow;
  info: RemoveInfo;
  className?: string;
};

/** The window's lines for this row: where they come off, what goes with them, and that nobody is told. */
export function removeLines(row: DetailRow, info: RemoveInfo): string[] {
  const role = row.role ? COMPOSITION_LABELS[row.role] : null;
  const slot = row.standing === 'ROSTER' && (row.held || row.response === 'accept' || row.response === 'tentative');
  const lines = [
    row.response === 'absent' ? REMOVE.fromAbsent(row.name)
      : row.standing === 'BENCH' ? REMOVE.fromStandby(row.name)
      : row.held ? REMOVE.fromHeld(row.name, role)
      : REMOVE.fromRoster(row.name, role),
  ];
  if (slot && role && !info.started) lines.push(REMOVE.movesUp(role));
  if (row.core && row.character) lines.push(REMOVE.core(row.character));
  const reserves = info.reserves[row.userId] ?? 0;
  if (reserves > 0) lines.push(REMOVE.reserves(reserves));
  lines.push(info.started ? REMOVE.quietStarted : REMOVE.quiet);
  return lines;
}

/**
 * "Remove" on a row (SYNC-SPEC §9.5), the pair of Add someone: a small × (muted until hovered or
 * focused, so a full roster isn't a column of red) that opens a window naming
 * the member and what goes with them. Remove sends `DELETE /api/raids/:id/signups/:userId`; a refusal
 * shows inside the window and the row stays. Keep them, Escape and the backdrop write nothing.
 */
export function RemoveSignup({ raidId, row, info, className }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (busy) return;
    setOpen(false);
    setError(null);
  };

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/raids/${raidId}/signups/${row.userId}`, { method: 'DELETE', credentials: 'same-origin' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? SAVE_FAILED);
        return;
      }
      toast({ tone: 'ok', title: REMOVE.removed(row.name) });
      setOpen(false);
      router.refresh();
    } catch {
      setError(SAVE_FAILED);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="ghost" iconOnly className={cn('shrink-0 text-fg-3 hover:text-stop focus-visible:text-stop', className)} aria-label={REMOVE.label(row.name)} title={REMOVE.label(row.name)} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
          <path d="M2 2l10 10M12 2L2 12" />
        </svg>
      </Button>
      <Modal
        open={open}
        onClose={close}
        title={REMOVE.title(row.name)}
        // A long display name wraps in the title rather than running off a phone's window.
        className="[&_h2]:[overflow-wrap:anywhere]"
        actions={
          <>
            <Button variant="ghost" onClick={close} disabled={busy}>{REMOVE.keep}</Button>
            <Button variant="danger" loading={busy} onClick={remove}>{REMOVE.confirm}</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {removeLines(row, info).map((line) => <p key={line}>{line}</p>)}
          {error && <p role="alert" className="text-sm text-stop">{error}</p>}
        </div>
      </Modal>
    </>
  );
}
