'use client';

import { useState, type FormEvent } from 'react';
import { Button, Field, Input, Select } from '@/components/ui';
import { CLASS_COLORS, CLASSES, ROLE_LABELS, type WowClass } from '@/lib/design/class-colors';
import { editableRanks, parseCharacterInput, RANK_LABEL, reconcileCharacter, rolesFor, specsFor, splitName, type CharacterInput, type RankEditor } from '@/lib/roster-edit';
import { EDITOR } from '@/content/roster-editor';

type Props = {
  initial: CharacterInput;
  submitLabel: string;
  /** Resolve with an error message to show, or null when saved. */
  onSubmit: (input: CharacterInput) => Promise<string | null>;
  onCancel: () => void;
  /** Alts take their member's rank, so their form does not show a rank picker. */
  showRank?: boolean;
  /** Whether Raid Lead may be picked (its Discord role is set up). */
  raidLead?: boolean;
  rankEditor?: RankEditor;
  /** Editing an existing character offers removal; adding one does not. */
  onRemove?: () => void;
  /** Editing an alt offers promotion to the member's main character. */
  onMakeMain?: () => void;
  /** A line under the Class field. */
  classHint?: string;
};

/**
 * A main character: first and second name (WoW Forever names are two parts), class, spec
 * (narrowed by class), raid role (narrowed by spec) and rank. Changing the class or spec keeps the other fields valid rather than letting
 * the form submit a combination the route would refuse.
 */
export function CharacterForm({ initial, submitLabel, onSubmit, onCancel, showRank = true, raidLead = false, rankEditor = 'officer', onRemove, onMakeMain, classHint }: Props) {
  const [input, setInput] = useState(initial);
  const [names, setNames] = useState(() => splitName(initial.name));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const update = (patch: Partial<CharacterInput>) => {
    setInput((v) => reconcileCharacter({ ...v, ...patch }));
    setError(null);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const parsed = parseCharacterInput({ ...input, firstName: names.first, secondName: names.second });
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    const message = await onSubmit(parsed.value);
    setSaving(false);
    if (message) setError(message);
  }

  const roles = rolesFor(input.wowClass, input.spec);
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <Field label={EDITOR.firstName} hint={EDITOR.nameHint}>
          <Input
            value={names.first}
            maxLength={12}
            placeholder={EDITOR.namePlaceholder}
            autoComplete="off"
            onChange={(e) => {
              setNames((n) => ({ ...n, first: e.target.value }));
              setError(null);
            }}
          />
        </Field>
        <Field label={EDITOR.secondName}>
          <Input
            value={names.second}
            maxLength={12}
            placeholder={EDITOR.secondNamePlaceholder}
            autoComplete="off"
            onChange={(e) => {
              setNames((n) => ({ ...n, second: e.target.value }));
              setError(null);
            }}
          />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Select label={EDITOR.wowClass} options={CLASSES.map((c) => ({ value: c, label: CLASS_COLORS[c].label }))} value={input.wowClass} hint={classHint} onChange={(e) => update({ wowClass: e.target.value as WowClass })} />
        <Select label={EDITOR.spec} options={specsFor(input.wowClass).map((s) => ({ value: s, label: s }))} value={input.spec} onChange={(e) => update({ spec: e.target.value })} />
        <Select label={EDITOR.role} options={roles.map((r) => ({ value: r, label: ROLE_LABELS[r] }))} value={input.role} disabled={roles.length < 2} onChange={(e) => update({ role: e.target.value as CharacterInput['role'] })} />
        {showRank &&
          (initial.rank === 'officer' ? (
            <Select label={EDITOR.rank} options={[{ value: 'officer', label: RANK_LABEL.officer }]} value="officer" disabled hint={EDITOR.officerRank} onChange={() => undefined} />
          ) : (
            <Select label={EDITOR.rank} hint={rankEditor === 'raid_lead' ? EDITOR.raidLeadRank : undefined} disabled={editableRanks(raidLead, initial.rank, rankEditor).length < 2} options={editableRanks(raidLead, initial.rank, rankEditor).map((r) => ({ value: r, label: RANK_LABEL[r] }))} value={input.rank} onChange={(e) => update({ rank: e.target.value as CharacterInput['rank'] })} />
          ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-stop">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
        {onRemove || onMakeMain ? (
          <div className="flex flex-wrap gap-2.5">
            {onMakeMain && (
              <Button variant="ghost" onClick={onMakeMain}>
                {EDITOR.makeMain}
              </Button>
            )}
            {onRemove && (
              <Button variant="ghost" className="text-stop" onClick={onRemove}>
                {EDITOR.remove}
              </Button>
            )}
          </div>
        ) : (
          <span />
        )}
        <div className="flex gap-2.5">
          <Button variant="ghost" onClick={onCancel}>
            {EDITOR.cancel}
          </Button>
          <Button type="submit" loading={saving}>
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  );
}
