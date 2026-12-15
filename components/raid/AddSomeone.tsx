'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button, Modal, Select, useToast } from '@/components/ui';
import { RESPONSES, type RaidResponse } from '@/lib/raids';
import { SAVE_FAILED } from '@/content/calendar';
import { ADD_SOMEONE, ANSWER_LABEL, onBehalfToast } from '@/content/raid';
import type { LinkedNight } from '@/lib/raid-link';
import { bothNightsDetail, bothNightsToast, bothNightsTone, NightsChoice, type BothNightResult } from './NightsChoice';
import { ManageGate } from './ManageSignups';

/** `discordName` is set only when `name` is the main's, so the option can show both. */
export type Addable = { id: string; name: string; discordName?: string | null; rank: string };

type Props = {
  raidId: string;
  /** Raiders, Raid Leads, Trials and Officers with no answer on the raid, by name; shown once Manage sign-ups is on. */
  members: Addable[];
  /** The paired night, when this raid belongs to one. */
  linked?: LinkedNight | null;
  startsAt?: string;
};

/**
 * "Add someone" on the roster heading (SYNC-SPEC §9.5): an officer answers for a member who isn't on
 * the raid. It writes through the same route as "Answer for them", so the same rules apply (Socials
 * refused, the lock does not stop an officer). Nobody left to add: the window says so.
 */
export function AddSomeone({ raidId, members, linked = null, startsAt }: Props) {
  return <ManageGate managing={<Picker raidId={raidId} members={members} linked={linked} startsAt={startsAt} />} viewing={null} />;
}

function Picker({ raidId, members, linked, startsAt }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [userId, setUserId] = useState('');
  const [response, setResponse] = useState<RaidResponse>('accept');
  const [saving, setSaving] = useState(false);
  const [bothNights, setBothNights] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const nights = linked && startsAt ? { startsAt, linked } : null;

  const close = () => {
    if (saving) return;
    setOpen(false);
    setUserId('');
    setResponse('accept');
    setBothNights(true);
    setError(null);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    const member = members.find((m) => m.id === userId);
    if (!member || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/raids/${raidId}/signup`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ response, forUserId: member.id, ...(nights && bothNights ? { bothNights: true } : {}) }),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? SAVE_FAILED);
        return;
      }
      const body = (await res.json().catch(() => null)) as { results?: BothNightResult[] } | null;
      toast(nights && bothNights && body?.results
        ? { tone: bothNightsTone(body.results), title: bothNightsToast(member.name, response, body.results), detail: bothNightsDetail(body.results) }
        : { tone: 'ok', title: onBehalfToast(member.name, ANSWER_LABEL[response].toLowerCase()) });
      setSaving(false);
      setOpen(false);
      setUserId('');
      setResponse('accept');
      router.refresh();
    } catch {
      setError(SAVE_FAILED);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Button variant="secondary" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {ADD_SOMEONE.button}
      </Button>
      <Modal
        open={open}
        onClose={close}
        title={ADD_SOMEONE.title}
        actions={
          members.length === 0 ? (
            <Button variant="ghost" onClick={close}>{ADD_SOMEONE.close}</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={close}>{ADD_SOMEONE.cancel}</Button>
              <Button type="submit" form={`add-someone-${raidId}`} loading={saving} disabled={!userId}>{ADD_SOMEONE.add}</Button>
            </>
          )
        }
      >
        {members.length === 0 ? (
          <p className="text-fg-2">{ADD_SOMEONE.empty}</p>
        ) : (
          <form id={`add-someone-${raidId}`} onSubmit={submit} className="flex flex-col gap-4">
            <p className="text-fg-2">{ADD_SOMEONE.lede}</p>
            <Select
              label={ADD_SOMEONE.member}
              options={[{ value: '', label: ADD_SOMEONE.choose }, ...members.map((m) => ({ value: m.id, label: m.discordName ? `${m.name} (${m.discordName}) · ${m.rank}` : `${m.name} · ${m.rank}` }))]}
              value={userId}
              onChange={(e) => { setUserId(e.target.value); setError(null); }}
            />
            <Select
              label={ADD_SOMEONE.answer}
              options={RESPONSES.map((r) => ({ value: r, label: ANSWER_LABEL[r] }))}
              value={response}
              onChange={(e) => { setResponse(e.target.value as RaidResponse); setError(null); }}
            />
            {nights && <NightsChoice nights={nights} bothNights={bothNights} onChange={setBothNights} label={ADD_SOMEONE.nights} />}
            {error && <p role="alert" className="text-sm text-stop">{error}</p>}
          </form>
        )}
      </Modal>
    </>
  );
}
