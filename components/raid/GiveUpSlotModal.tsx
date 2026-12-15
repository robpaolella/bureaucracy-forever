'use client';

import { useState } from 'react';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, Modal } from '@/components/ui';
import { GIVE_UP } from '@/content/raid';
import type { RaidCard } from '@/lib/raids';
import { instanceTitle } from '@/lib/series';
import { raidWhen } from './CharacterQuestion';

/** A refused change and the warning the server sent for it. */
export type GiveUp = { text: string; /** An overlapping raid, not a slot given up: its own title and buttons. */ overlap?: true; bothNights?: true; raid?: Pick<RaidCard, 'name' | 'startsAt'> };

/**
 * "Give up your slot?" (approved design 613): the server's warning before an answer or character
 * change that gives up a slot. Keep my slot, Escape and the backdrop write nothing; Confirm sends
 * the same change again. With `overlap` it asks "Answer for an overlapping raid?" (Go back / Answer
 * anyway, same rules). From a list row `raid` adds the raid line.
 */
export function GiveUpSlotModal({ warning, onKeep, onConfirm }: { warning: GiveUp | null; onKeep: () => void; onConfirm: () => void }) {
  const viewer = useViewerTimeZone();
  // Keep the last text while the dialog closes so it does not vanish mid-fade.
  const [last, setLast] = useState(warning);
  if (warning && warning !== last) setLast(warning);
  const shown = warning ?? last;
  return (
    <Modal
      open={warning !== null}
      onClose={onKeep}
      title={shown?.overlap ? GIVE_UP.overlapTitle : shown ? GIVE_UP.titleFor(shown.text) : GIVE_UP.title}
      actions={
        <>
          <Button variant="ghost" onClick={onKeep}>{shown?.overlap ? GIVE_UP.overlapBack : GIVE_UP.keep}</Button>
          <Button variant="danger" onClick={onConfirm}>{shown?.overlap ? GIVE_UP.overlapConfirm : GIVE_UP.confirm}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {shown?.raid && <p className="text-fg-3">{shown.bothNights ? instanceTitle(shown.raid.name) : shown.raid.name} · {raidWhen(shown.raid.startsAt, viewer?.zone ?? null, viewer ? navigator.language : undefined)}</p>}
        <p className="whitespace-pre-line">{shown ? GIVE_UP.text(shown.text) : ''}</p>
        {shown?.bothNights && <p className="text-fg-3">Answer anyway accepts both nights. Go back changes nothing.</p>}
      </div>
    </Modal>
  );
}
