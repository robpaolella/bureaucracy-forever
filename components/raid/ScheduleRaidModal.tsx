'use client';

import { Modal } from '@/components/ui';
import type { RaidInput, RaidTemplateOption } from '@/lib/raids';
import { SAVE_FAILED, SCHEDULE_FORM } from '@/content/calendar';
import { RaidForm } from './RaidForm';

type Created = { id: string; name: string; startsAt: string; followUp?: { id: string; name: string; startsAt: string } | null };

type Props = {
  open: boolean;
  initial: RaidInput;
  templates: RaidTemplateOption[];
  lootOn: boolean;
  openUntilStart?: boolean;
  onClose: () => void;
  onScheduled: (raid: Created) => void;
};

/** The schedule form in a modal, posting to /api/raids. Officers and Raid Leads reach it. */
export function ScheduleRaidModal({ open, initial, templates, lootOn, openUntilStart, onClose, onScheduled }: Props) {
  async function submit(input: RaidInput & { followUp?: { date: string; time: string } }): Promise<string | null> {
    try {
      const res = await fetch('/api/raids', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        credentials: 'same-origin',
      });
      if (res.status === 400) return ((await res.json()) as { error?: string }).error ?? SAVE_FAILED;
      if (!res.ok) return SAVE_FAILED;
      onScheduled((await res.json()) as Created);
      return null;
    } catch {
      return SAVE_FAILED;
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={SCHEDULE_FORM.title}>
      {open && <RaidForm key={initial.date + initial.time} initial={initial} templates={templates} lootOn={lootOn} openUntilStart={openUntilStart} submitLabel={SCHEDULE_FORM.submit} onSubmit={submit} onCancel={onClose} />}
    </Modal>
  );
}
