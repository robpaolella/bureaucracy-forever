'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useState } from 'react';
import { bothNightToast, useSignup, type BothNightResult } from '@/components/calendar/useSignup';
import { useReservePrompt } from '@/components/loot/ReserveWindow';
import { useViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { Button, CONTROL, FIELD_LABEL, SegmentedControl, Toast, type ToastData } from '@/components/ui';
import { characterRoles } from '@/lib/class-roles';
import { CLASS_COLORS, COMPOSITION_LABELS, COMPOSITION_ROLES, compositionRole, type CompositionRole, type Role } from '@/lib/design/class-colors';
import { responseToast, type RaidCard, type RaidResponse } from '@/lib/raids';
import { signupsClosed, type ViewerPlace } from '@/lib/raid-detail';
import { SAVE_FAILED } from '@/content/calendar';
import { ANSWER_LABEL, RESPONSE_NOTES, UNDER_60 } from '@/content/raid';
import { isUnderRaidLevel, levelText } from '@/lib/roster-level';
import { RESERVES } from '@/content/reserves';
import { GiveUpSlotModal } from './GiveUpSlotModal';
import { PlacePill } from './PlacePill';
import { UnderLevelWindow, useCharacterQuestion, type QuestionCharacter } from './CharacterQuestion';

const RESPONSE_OPTIONS = [
  { value: 'accept', label: 'Accept', tone: 'ok' },
  { value: 'tentative', label: 'Tentative', tone: 'warn' },
  { value: 'absent', label: 'Absent', tone: 'stop' },
] as const;

type Props = {
  raid: RaidCard;
  viewer: { role: 'social' | 'member' | 'officer'; raidRole: Role | null };
  characters: QuestionCharacter[];
  /** The member's default character, or null for "ask me each time". */
  defaultCharacterId: string | null;
  /** The server's current character choice, or null without a sign-up. */
  broughtId: string | null;
  past: boolean;
  /** ISO instant the page rendered at, for the lock check. */
  now: string;
  /** Where the viewer stands, with the answer it was worked out for; null says nothing (declined, or a cancelled or finished raid). */
  place?: (ViewerPlace & { answer: RaidResponse | null }) | null;
};

/**
 * The viewer's own Accept / Tentative / Absent on the detail head (docs/04 § Raid detail):
 * the same control as the list row, written optimistically through `useSignup`, with the
 * toast and Undo. After the server confirms, the page refreshes so the summary card and
 * the sign-up sections pick the answer up. Locked, finished and cancelled raids show the
 * answer as text (SYNC-SPEC §7). Beneath it sits the viewer's place: a pill and the placement sentence (SYNC-SPEC §8).
 */
export function RaidResponseControl({ raid: initial, viewer, characters, defaultCharacterId, broughtId, past, now, place }: Props) {
  const router = useRouter();
  const zone = useViewerTimeZone();
  const [toast, setToast] = useState<ToastData | null>(null);
  const [selectedId, setSelectedId] = useState(broughtId ?? '');
  const [selectedBroughtId, setSelectedBroughtId] = useState(broughtId);
  const [lockedBySwitch, setLockedBySwitch] = useState(false);
  /** A switch the server wants a go-ahead for, with the warning it sent. */
  const [switchWarning, setSwitchWarning] = useState<{ text: string; character: QuestionCharacter; role?: CompositionRole } | null>(null);
  /** A switch to a character under level 60, waiting for the member's go-ahead. */
  const [bringAsk, setBringAsk] = useState<QuestionCharacter | null>(null);
  // A router refresh supplies the saved choice as a new prop. Reset during render so the
  // browser never paints a stale local choice, while a pending local switch remains intact.
  if (broughtId !== selectedBroughtId) {
    setSelectedBroughtId(broughtId);
    setSelectedId(broughtId ?? '');
  }

  const { afterAnswer, window: reserveWindow } = useReservePrompt(setToast);
  const onResult = useCallback(
    (ok: boolean, raid: RaidCard, response: RaidResponse | null, undo: () => void, undone: boolean, error?: string) => {
      if (!ok) {
        setToast({ tone: 'stop', title: error ?? SAVE_FAILED });
        return;
      }
      const copy = responseToast(raid, response, zone?.zone ?? null);
      const toast: ToastData = { tone: 'ok', title: copy.title, detail: copy.detail, action: { label: 'Undo', onClick: undo } };
      setToast(toast);
      // Accept or Tentative may then open the reserves window, which takes over the line and Undo.
      // An undo never prompts, and it stops a prompt still loading for the answer it reverted.
      void afterAnswer(raid, undone ? null : response, { text: copy.title, onUndo: undo }).then((opened) => { if (opened) setToast((shown) => (shown === toast ? null : shown)); });
      router.refresh();
    },
    [zone, router, afterAnswer],
  );
  const onBothResult = useCallback((ok: boolean, requested: RaidCard, results: BothNightResult[], undo: () => void, error?: string, undone = false) => {
    if (!ok) {
      setToast({ tone: 'stop', title: error ?? SAVE_FAILED });
      return;
    }
    setToast({ ...bothNightToast(requested, results, undone), ...(!undone && results.some((result) => result.outcome === 'saved') && { action: { label: 'Undo', onClick: undo } }) });
    router.refresh();
  }, [router]);
  const { raids, respond, respondBoth, switchCharacter, pending, madeDefault, warning, confirmWarning, dismissWarning } = useSignup([initial], viewer.raidRole, onResult, { characters, defaultId: defaultCharacterId }, onBothResult);
  const raid = raids[0];
  const { answer, question } = useCharacterQuestion(characters, madeDefault ?? defaultCharacterId, respond);

  if (viewer.role === 'social') return null;
  const closed = lockedBySwitch || signupsClosed(raid, past, new Date(now));
  // The place was worked out for the answer the page loaded with; a newer local answer hides it until the refresh brings the new one.
  const shownPlace = place && place.answer === raid.mine ? place : null;
  const brought = characters.find((character) => character.id === selectedId) ?? characters.find((character) => character.id === broughtId);
  const answered = raid.mine === 'accept' || raid.mine === 'tentative';
  const own = brought ? compositionRole(brought.role) : null;
  // characterRoles puts the character's own role first; the buttons keep Tank, Healer, DPS order.
  const playable = brought ? characterRoles({ class: brought.wowClass, raidRole: brought.role }) : [];
  const roles = COMPOSITION_ROLES.filter((role) => playable.includes(role));
  // The role the sign-up counts in now (the page's, then the server's reply); a character's own until one is chosen.
  const currentRole: CompositionRole | null = brought ? (raid.signupRole ? compositionRole(raid.signupRole as Role) : own) : null;
  const canChooseCharacter = characters.length > 1 && answered;
  const canChooseRole = roles.length > 1 && answered;

  function chooseCharacter(characterId: string) {
    if (!brought || characterId === brought.id) return;
    const character = characters.find((candidate) => candidate.id === characterId);
    if (!character) return;
    if (isUnderRaidLevel(character.level)) {
      setBringAsk(character);
      return;
    }
    void switchTo(character);
  }

  function chooseRole(role: CompositionRole) {
    if (!brought || role === currentRole) return;
    void switchTo(brought, role);
  }

  /** Brings `character`; with `role` the member picked it, without it the server starts the character on its own role. */
  async function switchTo(character: QuestionCharacter, role?: CompositionRole, confirmed = false) {
    const characterId = character.id;
    const previousId = selectedId;
    setSelectedId(characterId);
    const result = await switchCharacter(raid.id, character.id, role ?? character.role, confirmed, role);
    if (result.ok) {
      if (result.removed.length) {
        setToast({
          tone: 'ok',
          title: RESPONSE_NOTES.characterChanged,
          detail: result.removed.map((reserve) => RESERVES.removed(reserve.kind, reserve.itemName, reserve.reason)).join(' '),
        });
      }
      router.refresh();
      return;
    }
    setSelectedId(previousId);
    if (result.needsConfirm) {
      setSwitchWarning({ text: result.error, character, role });
      return;
    }
    if (result.status === 409 && /^Sign-ups are (closed|locked)\./.test(result.error)) setLockedBySwitch(true);
    setToast({ tone: 'stop', title: result.error });
  }

  return (
    <div className="flex flex-col gap-2 md:items-end">
      {closed ? (
        <div className="flex flex-col gap-1 text-sm text-fg-3 md:items-end">
          {raid.mine ? (
            <p>
              {RESPONSE_NOTES.youAnswered} <span className="font-semibold text-fg-2">{ANSWER_LABEL[raid.mine]}</span>
            </p>
          ) : (
            !past && !raid.cancelled && <p>{RESPONSE_NOTES.locked}</p>
          )}
          {(canChooseCharacter || canChooseRole) && brought && (
            <p>
              {RESPONSE_NOTES.bringing} <span className="font-semibold text-fg-2">{brought.name}</span>
              {currentRole !== own && currentRole && <>{' '}{RESPONSE_NOTES.bringingAs} <span className="font-semibold text-fg-2">{COMPOSITION_LABELS[currentRole]}</span></>}
            </p>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 md:justify-end">
            <SegmentedControl label={`Your response to ${raid.name}`} value={raid.mine} onChange={(r) => answer(raid, r)} options={RESPONSE_OPTIONS} fill className="md:w-auto md:[&>button]:flex-none" />
            {raid.linked?.bothOpen === true && !(raid.mine === 'accept' && raid.linked.mine === 'accept') && (
              <Button variant="secondary" size="sm" className="w-full md:w-auto" onClick={() => respondBoth(raid.id)} loading={pending.has(raid.id)}>Accept both nights</Button>
            )}
          </div>
          {(canChooseCharacter || canChooseRole) && brought && (
            <div className="flex w-full flex-col gap-3 md:w-[360px]">
              {canChooseCharacter && (
                <div className="flex flex-col gap-2">
                  <label htmlFor={`bringing-${raid.id}`} className={FIELD_LABEL}>{RESPONSE_NOTES.bringing}</label>
                  <select
                    id={`bringing-${raid.id}`}
                    className={`${CONTROL} h-[46px] px-3`}
                    value={selectedId}
                    disabled={pending.has(raid.id)}
                    onChange={(event) => chooseCharacter(event.target.value)}
                  >
                    {characters.map((character) => <option key={character.id} value={character.id}>{character.name} · {CLASS_COLORS[character.wowClass].label}{isUnderRaidLevel(character.level) && ` · ${levelText(character.level)}`}</option>)}
                  </select>
                </div>
              )}
              {canChooseRole && currentRole && (
                <div className="flex flex-col gap-2">
                  <span className={FIELD_LABEL} aria-hidden="true">{RESPONSE_NOTES.role}</span>
                  <SegmentedControl
                    label={RESPONSE_NOTES.role}
                    value={currentRole}
                    onChange={chooseRole}
                    options={roles.map((role) => ({ value: role, label: COMPOSITION_LABELS[role] }))}
                    fill
                    disabled={pending.has(raid.id)}
                  />
                </div>
              )}
            </div>
          )}
        </>
      )}
      {shownPlace && <PlacePill place={shownPlace} />}
      {question}
      <UnderLevelWindow
        ask={bringAsk && bringAsk.level !== null && brought
          ? { title: UNDER_60.bringTitle(bringAsk.name), body: UNDER_60.bringBody(bringAsk.name, bringAsk.level), cancel: UNDER_60.keep(brought.name), confirm: UNDER_60.bring(bringAsk.name) }
          : null}
        onCancel={() => setBringAsk(null)}
        onConfirm={() => {
          const character = bringAsk;
          setBringAsk(null);
          if (character) void switchTo(character);
        }}
      />
      <GiveUpSlotModal
        warning={switchWarning ?? warning}
        onKeep={() => (switchWarning ? setSwitchWarning(null) : dismissWarning())}
        onConfirm={() => {
          if (!switchWarning) return confirmWarning();
          const { character, role } = switchWarning;
          setSwitchWarning(null);
          void switchTo(character, role, true);
        }}
      />
      {reserveWindow}
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
