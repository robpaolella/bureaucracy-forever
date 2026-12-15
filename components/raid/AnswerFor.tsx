'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, CONTROL, Modal, useToast } from '@/components/ui';
import { cn } from '@/lib/cn';
import { RESPONSES, type RaidResponse } from '@/lib/raids';
import { SAVE_FAILED } from '@/content/calendar';
import { ANSWER_LABEL, onBehalfToast, ROSTER } from '@/content/raid';
import type { LinkedNight } from '@/lib/raid-link';
import { bothNightsDetail, bothNightsToast, bothNightsTone, NightsChoice, type BothNightResult } from './NightsChoice';

type Props = {
  raidId: string;
  userId: string;
  name: string;
  current: RaidResponse | null;
  /** Off for a caller that must not offer Absent. */
  allowAbsent?: boolean;
  /** Replaces the default 132px width, for a row where the select fills the space. */
  className?: string;
  linked?: LinkedNight | null;
  startsAt?: string;
};

/**
 * "Answer for them" on a roster or stand-by row (SYNC-SPEC §9.5): one compact select that
 * writes through the same route as the member's own answer, recorded as set by the
 * officer. Officers are the one writer the lock does not stop.
 */
export function AnswerFor({ raidId, userId, name, current, allowAbsent = true, className, linked = null, startsAt }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<RaidResponse | null>(null);
  const [bothNights, setBothNights] = useState(true);
  const nights = linked && startsAt ? { startsAt, linked } : null;

  async function change(value: string, useBothNights = false) {
    if (saving) return;
    const response = (value || null) as RaidResponse | null;
    if (response === current) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/raids/${raidId}/signup`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response, forUserId: userId, ...(useBothNights ? { bothNights: true } : {}) }),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        toast({ tone: 'stop', title: body?.error ?? SAVE_FAILED });
        return;
      }
      const body = (await res.json().catch(() => null)) as { results?: BothNightResult[] } | null;
      toast(useBothNights && response && body?.results
        ? { tone: bothNightsTone(body.results), title: bothNightsToast(name, response, body.results), detail: bothNightsDetail(body.results) }
        : { tone: 'ok', title: onBehalfToast(name, response ? ANSWER_LABEL[response].toLowerCase() : null) });
      setPending(null);
      setBothNights(true);
      router.refresh();
    } catch {
      toast({ tone: 'stop', title: SAVE_FAILED });
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
    <select
      aria-label={`${ROSTER.answerFor}: ${name}`}
      value={current ?? ''}
      disabled={saving}
      onChange={(e) => {
        const value = e.target.value;
        if (nights && value) setPending(value as RaidResponse);
        else void change(value);
      }}
      className={cn(CONTROL, 'h-11 px-2 text-sm', className ?? 'w-[132px]')}
    >
      <option value="">{ROSTER.noAnswer}</option>
      {RESPONSES.filter((r) => allowAbsent || r !== 'absent').map((r) => (
        <option key={r} value={r}>
          {ANSWER_LABEL[r]}
        </option>
      ))}
    </select>
    {pending && nights && (
      <Modal
        open
        onClose={() => { if (!saving) { setPending(null); setBothNights(true); } }}
        title={ROSTER.answerForTitle(name, ANSWER_LABEL[pending])}
        className="[&_h2]:[overflow-wrap:anywhere]"
        actions={<><Button variant="ghost" onClick={() => { setPending(null); setBothNights(true); }} disabled={saving}>{ROSTER.cancel}</Button><Button loading={saving} onClick={() => void change(pending, bothNights)}>{ROSTER.save}</Button></>}
      >
        <div className="flex flex-col gap-4">
          <NightsChoice nights={nights} bothNights={bothNights} onChange={setBothNights} label={ROSTER.setAnswerFor} />
          <p className="text-sm text-fg-2">{ROSTER.setByYou}</p>
        </div>
      </Modal>
    )}
    </>
  );
}
