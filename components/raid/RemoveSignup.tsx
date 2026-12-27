'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, Modal, useToast } from '@/components/ui';
import { cn } from '@/lib/cn';
import { GUILD_TIMEZONE } from '@/lib/config';
import { COMPOSITION_LABELS } from '@/lib/design/class-colors';
import type { DetailRow } from '@/lib/raid-detail';
import { SAVE_FAILED } from '@/content/calendar';
import { REMOVE } from '@/content/raid';
import type { LinkedNight } from '@/lib/raid-link';
import { bothNightsTone, NightsChoice, type BothNightResult } from './NightsChoice';

/** What the page knows for "Remove": whether the raid has started (nobody on stand-by moves up any more, and members can't answer) and each member's reserve count. */
export type RemoveInfo = {
  started: boolean;
  reserves: Record<string, number>;
  /** Members with a sign-up or active core entry on the paired night. */
  otherNightMembers?: Record<string, true>;
  /** The two nights share one set of reserves, kept at the first night. */
  sharedReserves?: boolean;
  /** Members with a sign-up (any answer) on the other night: removing one night then leaves their shared reserves. */
  otherNightSignups?: Record<string, true>;
};

type Props = {
  raidId: string;
  row: DetailRow;
  info: RemoveInfo;
  linked?: LinkedNight | null;
  startsAt?: string;
  className?: string;
};

/** The window's lines for this row: where they come off, what goes with them, and that nobody is told. */
function weekday(startsAt: string) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: GUILD_TIMEZONE }).format(new Date(startsAt));
}

/** The route returns both nights in start order; unchanged is successful, skipped is not. */
export function removeBothNightsToast(name: string, results: BothNightResult[]) {
  const saved = results.filter((result) => result.outcome === 'saved');
  const unchanged = results.filter((result) => result.outcome === 'unchanged');
  const detail = results
    .filter((result) => result.outcome === 'skipped' || (result.outcome === 'unchanged' && (saved.length > 0 || unchanged.length === 2)))
    .map((result) => result.outcome === 'unchanged'
      ? `${weekday(result.startsAt)}: already off the list.`
      : `${weekday(result.startsAt)} wasn't changed: ${result.message ?? 'it could not be updated.'}`)
    .join(' ');
  const title = saved.length === 2 ? REMOVE.removedBoth(name)
    : saved.length === 1 ? REMOVE.removedFrom(name, weekday(saved[0].startsAt))
      : unchanged.length === 2 ? REMOVE.alreadyRemoved(name)
        : unchanged.length === 1 ? REMOVE.alreadyRemovedFrom(name, weekday(unchanged[0].startsAt))
          : REMOVE.couldNotRemove(name);
  return { tone: bothNightsTone(results), title, ...(detail ? { detail } : {}) };
}

export function removeLines(row: DetailRow, info: RemoveInfo, bothNights = false): string[] {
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
  if (reserves > 0) {
    // A shared set stays while the member is still signed up on the other night, and goes with the last night they come off.
    lines.push(!info.sharedReserves ? REMOVE.reserves(reserves) : info.otherNightSignups?.[row.userId] && !bothNights ? REMOVE.reservesStay(reserves) : REMOVE.reservesShared(reserves));
  }
  lines.push(info.started ? REMOVE.quietStarted : REMOVE.quiet);
  return lines;
}

/**
 * "Remove" on a row (SYNC-SPEC §9.5), the pair of Add someone: a small × (muted until hovered or
 * focused, so a full roster isn't a column of red) that opens a window naming
 * the member and what goes with them. Remove sends `DELETE /api/raids/:id/signups/:userId`; a refusal
 * shows inside the window and the row stays. Keep them, Escape and the backdrop write nothing.
 */
export function RemoveSignup({ raidId, row, info, linked = null, startsAt, className }: Props) {
  const router = useRouter();
  const nights = linked && startsAt && info.otherNightMembers?.[row.userId] ? { startsAt, linked } : null;
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bothNights, setBothNights] = useState(true);

  const close = () => {
    if (busy) return;
    setOpen(false);
    setBothNights(true);
    setError(null);
  };

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/raids/${raidId}/signups/${row.userId}${nights && bothNights ? '?bothNights=true' : ''}`, { method: 'DELETE', credentials: 'same-origin' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? SAVE_FAILED);
        return;
      }
      const body = (await res.json().catch(() => null)) as { results?: BothNightResult[] } | null;
      toast(nights && bothNights && body?.results
        ? removeBothNightsToast(row.name, body.results)
        : { tone: 'ok', title: REMOVE.removed(row.name) });
      setOpen(false);
      setBothNights(true);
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
        className="[&_h2]:[overflow-wrap:anywhere] [&_fieldset_.text-fg-3]:text-fg-2"
        actions={
          <>
            <Button variant="ghost" onClick={close} disabled={busy}>{REMOVE.keep}</Button>
            <Button variant="danger" loading={busy} onClick={remove}>{REMOVE.confirm}</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {nights ? (
            <NightsChoice nights={nights} bothNights={bothNights} onChange={setBothNights} label={REMOVE.nights} />
          ) : linked && startsAt ? <p>{REMOVE.oneNightOnly(linked.startsAt)}</p> : null}
          {removeLines(row, info, !!nights && bothNights).map((line) => <p key={line}>{line}</p>)}
          {error && <p role="alert" className="text-sm text-stop">{error}</p>}
        </div>
      </Modal>
    </>
  );
}
