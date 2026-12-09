'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { Button, ChoiceGroup, FIELD_LABEL, Modal, SegmentedControl, useToast } from '@/components/ui';
import { CORE_PICKER, SAVE_FAILED } from '@/content/calendar';
import { CHANGE } from '@/content/raid';
import { RESERVES } from '@/content/reserves';
import { CLASS_COLORS, COMPOSITION_LABELS, type CompositionRole } from '@/lib/design/class-colors';
import type { DetailRow, RowCharacter } from '@/lib/raid-detail';
import type { Composition } from '@/lib/raids';
import { isUnderRaidLevel, levelText } from '@/lib/roster-level';
import { GiveUpSlotModal, type GiveUp } from './GiveUpSlotModal';

type Props = {
  raidId: string;
  row: DetailRow;
  /** Roster rows: the slots each role has and how many it holds, for the "over by" note. Absent on stand-by. */
  load?: { taken: Composition; slots: Composition };
  /** The officer's own row: member rules (a go-ahead before giving up a slot, no Discord message). */
  mine?: boolean;
};

type Reply = { character?: { name: string }; role?: CompositionRole; removed?: { kind: 'HR' | 'SR'; itemName: string; reason: string }[]; error?: string; needsConfirm?: boolean };

/** The character the row brings now and the role it counts in: what the window opens on. */
function startingPick(row: DetailRow): { character: RowCharacter; role: CompositionRole } {
  const characters = row.characters!;
  const character = characters.find((c) => c.id === row.characterId) ?? characters[0];
  return { character, role: row.role && character.roles.includes(row.role) ? row.role : character.ownRole };
}

/**
 * "Change" on a roster or stand-by row (design 714, officer-choosing): a window with one line per
 * character and the picked character's roles. Picking a character selects its own role. Cancel and
 * Escape write nothing; Save sends the change for them through the web character route, and an
 * officer's own row asks the member's "Give up your slot?" first.
 */
export function ChangeBringing({ raidId, row, load, mine = false }: Props) {
  const router = useRouter();
  const toast = useToast();
  const group = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const start = startingPick(row);
  const [characterId, setCharacterId] = useState(start.character.id);
  const [role, setRole] = useState(start.role);
  const [warning, setWarning] = useState<GiveUp | null>(null);
  const picked = useRef<HTMLInputElement>(null);

  const characters = row.characters!;
  const character = characters.find((c) => c.id === characterId) ?? start.character;
  const changed = character.id !== start.character.id || role !== start.role;
  const under = changed && character.id !== start.character.id && isUnderRaidLevel(character.level) ? character.level : null;

  function show() {
    setCharacterId(start.character.id);
    setRole(start.role);
    setOpen(true);
  }

  // The selected character may be far down a long list: bring it into view when the window opens.
  useEffect(() => {
    if (open) picked.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);

  function pick(next: RowCharacter) {
    setCharacterId(next.id);
    setRole(next.ownRole);
  }

  // What the save does to the lines, in a sentence beside the buttons so it stays in view.
  let note: string | null = null;
  if (under !== null) note = CHANGE.under(character.name, under);
  else if (role !== start.role) {
    if (row.standing === 'BENCH') note = CHANGE.standby(row.name, COMPOSITION_LABELS[role]);
    // On their own row the officer follows the member rules: no slot is kept, so the "keeps a slot" promise is left out and the warning on Save says what is given up.
    else if (!mine && load && load.taken[role] >= load.slots[role]) note = CHANGE.over(CORE_PICKER.roles[role].plural, row.name, load.taken[role] + 1 - load.slots[role]);
  }

  async function save(confirmed = false) {
    if (busy) return;
    if (!changed && !confirmed) {
      setOpen(false);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/raids/${raidId}/signup/character`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ characterId: character.id, role, forUserId: row.userId, ...(confirmed && { confirm: true }) }),
        credentials: 'same-origin',
      });
      const body = (await res.json().catch(() => null)) as Reply | null;
      if (!res.ok) {
        if (res.status === 409 && body?.needsConfirm === true && body.error) {
          setOpen(false);
          setWarning({ text: body.error });
          return;
        }
        toast({ tone: 'stop', title: body?.error ?? SAVE_FAILED });
        setOpen(false);
        return;
      }
      const removed = (body?.removed ?? []).map((reserve) => RESERVES.removed(reserve.kind, reserve.itemName, reserve.reason));
      const detail = [...(mine ? [] : [CHANGE.toastDetail]), ...removed].join(' ');
      toast({ tone: 'ok', title: CHANGE.toast(row.name, body?.character?.name ?? character.name, COMPOSITION_LABELS[body?.role ?? role]), ...(detail && { detail }) });
      setOpen(false);
      router.refresh();
    } catch {
      toast({ tone: 'stop', title: SAVE_FAILED });
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="secondary" size="sm" className="w-[92px] shrink-0" aria-label={CHANGE.buttonLabel(row.name)} onClick={show}>
        {CHANGE.button}
      </Button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        title={CHANGE.title(row.name)}
        actions={
          <div className="flex w-full flex-wrap items-center justify-end gap-2.5">
            {note ? <p role="status" className={under !== null ? 'w-full text-sm leading-relaxed text-warn' : 'w-full text-sm leading-relaxed text-fg-3'}>{note}</p> : <p role="status" className="sr-only" />}
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>{CHANGE.cancel}</Button>
            <Button variant="primary" loading={busy} onClick={() => save()}>{under !== null ? CHANGE.bring(character.name) : CHANGE.save}</Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          {characters.length > 1 && (
            <ChoiceGroup legend={CHANGE.character}>
              {characters.map((c) => (
                <label key={c.id} className="flex min-h-11 items-center gap-3 rounded-control border border-line-strong bg-ink-700 px-3.5 py-2 has-[:checked]:border-teal-dim has-[:checked]:bg-teal-wash">
                  <input ref={c.id === characterId ? picked : undefined} type="radio" name={group} value={c.id} checked={c.id === characterId} onChange={() => pick(c)} className="h-4 w-4 shrink-0 accent-teal" />
                  <span className="min-w-0 flex-1 text-[15px] font-semibold [overflow-wrap:anywhere]" style={{ color: CLASS_COLORS[c.wowClass].onInk }}>{c.name}</span>
                  <span className="shrink-0 text-[13px] text-fg-3">{CLASS_COLORS[c.wowClass].label}{isUnderRaidLevel(c.level) && ` · ${levelText(c.level)}`}</span>
                </label>
              ))}
            </ChoiceGroup>
          )}
          {character.roles.length > 1 ? (
            <div className="flex flex-col gap-2">
              <span className={FIELD_LABEL} aria-hidden="true">{CHANGE.role}</span>
              <SegmentedControl label={CHANGE.role} value={role} onChange={setRole} options={character.roles.map((r) => ({ value: r, label: COMPOSITION_LABELS[r] }))} fill />
            </div>
          ) : (
            <p className="text-fg-3">{CHANGE.plays(character.name, COMPOSITION_LABELS[character.roles[0]])}</p>
          )}
          {!mine && <p className="text-fg-3">{CHANGE.dm(row.name)}</p>}
        </div>
      </Modal>
      <GiveUpSlotModal warning={warning} onKeep={() => setWarning(null)} onConfirm={() => { setWarning(null); void save(true); }} />
    </>
  );
}
