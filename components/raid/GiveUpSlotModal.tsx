'use client';

import { useState } from 'react';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, Modal } from '@/components/ui';
import { GIVE_UP } from '@/content/raid';
import type { RaidCard } from '@/lib/raids';
import { raidWhen } from './CharacterQuestion';

/** A refused change and the warning the server sent for it. */
export type GiveUp = { text: string; raid?: Pick<RaidCard, 'name' | 'startsAt'> };

/**
 * "Give up your slot?" (approved design 613): the server's warning before an answer or character
 * change that gives up a slot. Keep my slot, Escape and the backdrop write nothing; Confirm sends
 * the same change again. From a list row `raid` adds the raid line.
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
      title={shown ? GIVE_UP.titleFor(shown.text) : GIVE_UP.title}
      actions={
        <>
          <Button variant="ghost" onClick={onKeep}>{GIVE_UP.keep}</Button>
          <Button variant="danger" onClick={onConfirm}>{GIVE_UP.confirm}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {shown?.raid && <p className="text-fg-3">{shown.raid.name} · {raidWhen(shown.raid.startsAt, viewer?.zone ?? null, viewer ? navigator.language : undefined)}</p>}
        <p>{shown ? GIVE_UP.text(shown.text) : ''}</p>
      </div>
    </Modal>
  );
}
