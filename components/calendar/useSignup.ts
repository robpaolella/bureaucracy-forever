'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { compositionRole, type CompositionRole, type Role } from '@/lib/design/class-colors';
import type { RemovedReserve } from '@/lib/character-switch';
import type { Character } from '@/lib/generated/prisma/client';
import { SAVE_FAILED } from '@/content/calendar';
import { isFirstAnswer } from '@/lib/signup-rules';
import { applyResponse, mergeLocal, raidWeekday, signupRoleFor, type CountRole, type LocalAnswer, type RaidCard, type RaidResponse, type RoleCounts } from '@/lib/raids';
import { instanceTitle } from '@/lib/series';
import type { Place } from '@/lib/signup-placement';

type Result = { raidId: string; userId: string; response: RaidResponse | null; characterId?: string | null; role?: Role | null; counts: RoleCounts };
export type BothNightResult = {
  raidId: string; name: string; startsAt: string;
  outcome: 'saved' | 'unchanged' | 'skipped'; reason: 'closed' | 'refused' | null; message: string | null;
  place: Place | null; placement: string | null;
  response: RaidResponse | null; previousResponse: RaidResponse | null; characterId: string | null; role: Role | CompositionRole | null;
};
type BothResultCallback = (ok: boolean, raid: RaidCard, results: BothNightResult[], undo: () => void, error?: string, undone?: boolean) => void;
type PartnerAnswer = { response: RaidResponse | null; serverResponse: RaidResponse | null };
type PartnerAnswersAction = { type: 'set'; id: string; answer: PartnerAnswer } | { type: 'refresh'; cards: RaidCard[] };

function serverPartnerAnswer(cards: RaidCard[], id: string): RaidResponse | null | undefined {
  const partner = cards.find((raid) => raid.id === id);
  if (partner) return partner.mine;
  return cards.find((raid) => raid.linked?.id === id)?.linked?.mine;
}

function partnerAnswersReducer(answers: Map<string, PartnerAnswer>, action: PartnerAnswersAction): Map<string, PartnerAnswer> {
  if (action.type === 'set') return new Map(answers).set(action.id, action.answer);
  let next: Map<string, PartnerAnswer> | null = null;
  for (const [id, answer] of answers) {
    const server = serverPartnerAnswer(action.cards, id);
    if (server !== undefined && (server === answer.response || server !== answer.serverResponse)) {
      if (!next) next = new Map(answers);
      next.delete(id);
    }
  }
  return next ?? answers;
}

/** Copy shared by the calendar and detail, including the single aggregated Undo result. */
export function bothNightToast(raid: RaidCard, results: BothNightResult[], undone = false) {
  const included = results.filter((result) => result.outcome !== 'skipped');
  const days = included.map((result) => raidWeekday(result.startsAt)).join(' and ');
  const title = included.length
    ? `${undone ? (included.length === 2 ? 'Answers put back for' : 'Answer put back for') : "You're in for"} ${days} — ${instanceTitle(raid.name)}`
    : undone ? "Your answers couldn't be put back" : "Your answers weren't changed";
  const detail = undone && results.length === 2 && results.every((r) => r.outcome !== 'skipped' && r.response === null)
    ? 'Neither night has an answer now.'
    : results.map((result) => {
      const day = raidWeekday(result.startsAt);
      if (result.outcome === 'skipped') return `${day} ${undone ? "couldn't be put back" : "wasn't changed"}: ${result.message ?? SAVE_FAILED}`;
      if (undone) return `${day}: ${result.response === null ? 'no answer now' : result.response === 'absent' ? 'Absent' : result.response === 'tentative' ? 'Tentative' : 'Accept'}.`;
      if (result.place === 'roster') return `${day}: on the roster.`;
      if (result.place === 'standby') return `${day}: on stand-by for ${result.role === 'tank' ? 'Tanks' : result.role === 'healer' ? 'Healers' : 'DPS'}.`;
      return `${day}: accepted.`;
    }).join(' ');
  return { title, detail, tone: included.length && (!undone || !results.some((r) => r.outcome === 'skipped')) ? 'ok' as const : 'stop' as const };
}
/** The viewer's characters and default, so a first answer with no choice counts under the default's role (or the held core character's), as the server will sign it up. */
export type DefaultCharacters = { characters: readonly { id: string; role: Role }[]; defaultId: string | null };
/** The character the member picked in the question: sent with a first Accept or Tentative; `role` feeds the optimistic counts only. */
export type CharacterChoice = { characterId: string; role: Role; makeDefault: boolean };
type SwitchCharacter = Pick<Character, 'id' | 'name' | 'class' | 'spec' | 'raidRole'>;
export type CharacterSwitchResult =
  | { ok: true; character: SwitchCharacter; removed: RemovedReserve[]; /** The slot role the server counts the sign-up in. */ role: CompositionRole }
  | { ok: false; status: number | null; error: string; /** The server wants the member's go-ahead first (`error` is the warning). */ needsConfirm?: true };

/** A change waiting on the member's go-ahead: the server's warning, and the same change sent again with it. */
export type GiveUpWarning = { raidId: string; text: string; /** The warning is about an overlapping raid, not a slot given up. */ overlap?: true; bothNights?: true; again: () => void };

/** A refusal from the route; `reason` is its message when it sent one. */
class Refused extends Error {
  constructor(readonly reason?: string, readonly needsConfirm = false, readonly overlap = false) { super(reason ?? 'refused'); }
}

/** Stand-by answers never fill a slot until a slot opens for them. */
function withRole(raid: RaidCard, role: CountRole | null, mainRole: Role | null): LocalAnswer {
  const counts = raid.onRoster === false ? raid.counts
    : applyResponse(applyResponse(raid.counts, signupRoleFor(raid, mainRole), raid.mine, null), role, null, raid.mine);
  return { mine: raid.mine, counts, signupRole: role };
}

/**
 * Optimistic raid sign-ups (docs/04 § Sign-up confirmation). Answering updates the row at
 * once and writes in the background; the server's counts replace the guess when they
 * land, and a failed write reverts the row. `undo(id)` restores the answer before the
 * last change; a change that gives up a slot is refused until the member agrees, so it comes back
 * as `warning` (the server's text) with `confirmWarning` to send it again and `dismissWarning` to write nothing; `onResult` hears whether an answer was that undo. One request per raid at a time: a newer answer supersedes an in-flight one
 * by ignoring its reply.
 */
export function useSignup(initial: RaidCard[], viewerRole: Role | null, onResult: (ok: boolean, raid: RaidCard, response: RaidResponse | null, undo: () => void, undone: boolean, error?: string) => void, defaults?: DefaultCharacters, onBothResult?: BothResultCallback) {
  // The server's cards stay the base and only the viewer's answers ride on top, so a
  // refreshed page (a raid scheduled, another member's answer) shows up without losing
  // the optimistic state.
  const [local, setLocal] = useState(new Map<string, LocalAnswer>());
  const [partnerAnswers, dispatchPartnerAnswers] = useReducer(partnerAnswersReducer, new Map<string, PartnerAnswer>());
  // Apply refreshed server answers before paint. A pre-write refresh leaves its local
  // answer alone; an acknowledgement or any changed server answer removes the overlay.
  useLayoutEffect(() => { dispatchPartnerAnswers({ type: 'refresh', cards: initial }); }, [initial]);
  const raids = useMemo(() => {
    const merged = mergeLocal(initial, local);
    return merged.map((raid) => {
      if (!raid.linked) return raid;
      const other = merged.find((night) => night.id === raid.linked!.id);
      if (other) return { ...raid, linked: { ...raid.linked, mine: other.mine } };

      const answer = partnerAnswers.get(raid.linked.id);
      const server = serverPartnerAnswer(initial, raid.linked.id);
      // Keep the pair answer only while an early refresh has exactly the server value
      // it had before the write. An acknowledgement or any other change is fresh.
      const mine = answer && server === answer.serverResponse && server !== answer.response
        ? answer.response
        : server;
      return mine === undefined ? raid : { ...raid, linked: { ...raid.linked, mine } };
    });
  }, [initial, local, partnerAnswers]);
  const setRaid = useCallback((id: string, value: LocalAnswer) => setLocal((m) => new Map(m).set(id, value)), []);
  // A character write is exclusive with answer writes on the same raid. Callers can
  // disable controls with pending; refs also guard clicks before React renders again.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const busy = useRef(new Set<string>());
  const switching = useRef(new Set<string>());
  const paired = useRef(new Set<string>());
  const markPending = useCallback((id: string, value: boolean) => {
    if (value) busy.current.add(id); else busy.current.delete(id);
    setPending(new Set(busy.current));
  }, []);
  // A default the member set in the question: later answers in this visit must not ask again.
  const [madeDefault, setMadeDefault] = useState<string | null>(null);
  const previous = useRef(new Map<string, RaidResponse | null>());
  const inflight = useRef(new Map<string, number>());
  /** What the server last confirmed per raid while writes are in flight: a refused write puts the row back here, not on a queued answer's guess. */
  const settled = useRef(new Map<string, LocalAnswer>());
  /** Per-raid promise chain so writes reach the server in click order. */
  const queue = useRef(new Map<string, Promise<void>>());
  // undo() runs from a toast created by respond(), and respond() hands undo to the toast:
  // the ref breaks that cycle without either closing over a stale version of the other.
  const respondRef = useRef<(id: string, response: RaidResponse | null, remember?: boolean, choice?: CharacterChoice, confirmed?: boolean) => void>(() => {});
  const respondBothRef = useRef<(id: string, confirmed?: boolean) => void>(() => {});
  const [warning, setWarning] = useState<GiveUpWarning | null>(null);

  const undo = useCallback((id: string) => {
    if (!previous.current.has(id) || switching.current.has(id)) return;
    const back = previous.current.get(id) ?? null;
    previous.current.delete(id);
    respondRef.current(id, back, false);
  }, []);

  const respond = useCallback(
    (id: string, response: RaidResponse | null, remember = true, choice?: CharacterChoice, confirmed = false) => {
      const before = raids.find((r) => r.id === id);
      if (!before || before.mine === response || switching.current.has(id) || paired.current.has(id)) return;
      const hadPrevious = previous.current.has(id);
      const earlier = previous.current.get(id);
      if (remember) previous.current.set(id, before.mine);
      // Undo never asks: it puts back an answer the member already made.
      const confirm = confirmed || !remember;

      // A first Accept or Tentative with no choice brings the default character (Undo keeps the brought one).
      const defaultId = madeDefault ?? defaults?.defaultId ?? null;
      // An active core hold brings the held core character, not the default (it must be in the viewer's list).
      const coreRole = before.coreHold && before.coreCharacterId ? defaults?.characters.find((c) => c.id === before.coreCharacterId)?.role : undefined;
      const defaultRole = !choice && remember && response && isFirstAnswer(before.mine, response) && before.onRoster !== false
        ? coreRole ?? (defaultId ? defaults?.characters.find((c) => c.id === defaultId)?.role : undefined) : undefined;
      const brought = choice ? choice.role : defaultRole;
      const signupRole = brought ?? before.signupRole;
      setRaid(id, { mine: response, signupRole, counts: applyResponse(before.counts, brought && before.onRoster !== false ? brought : signupRoleFor(before, viewerRole), before.mine, response) });
      if (!busy.current.has(id)) settled.current.set(id, { mine: before.mine, signupRole: before.signupRole, counts: before.counts });
      markPending(id, true);

      const seq = (inflight.current.get(id) ?? 0) + 1;
      inflight.current.set(id, seq);
      // Two quick answers on one raid must not race on the server: the second PUT waits
      // for the first to settle, so the stored row always matches the last click.
      const run = (queue.current.get(id) ?? Promise.resolve())
        .then(() =>
          fetch(`/api/raids/${id}/signup`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(choice ? { response, characterId: choice.characterId, ...(choice.makeDefault && { makeDefault: true }), ...(confirm && { confirm: true }) } : { response, ...(!remember && response !== null && { keepCharacter: true }), ...(confirm && { confirm: true }) }),
            credentials: 'same-origin',
          }),
        )
        .then(async (res) => {
          if (res.ok) return res.json() as Promise<Result>;
          // The route's own message (a lock, a deleted character) reaches the caller's toast.
          const body = await res.json().catch(() => null) as { error?: unknown } | null;
          throw new Refused(typeof body?.error === 'string' ? body.error : undefined, res.status === 409 && (body as { needsConfirm?: unknown } | null)?.needsConfirm === true, (body as { overlap?: unknown } | null)?.overlap === true);
        })
        .then((result) => {
          settled.current.set(id, { mine: result.response, signupRole: result.role === undefined ? signupRole : result.role, counts: result.counts });
          // The default is saved whatever happens to the answer, even one a newer answer superseded.
          if (choice?.makeDefault) setMadeDefault(choice.characterId);
          if (inflight.current.get(id) !== seq) return;
          // The server's reply names the character actually signed up; later answers move that role's count.
          setRaid(id, { mine: result.response, signupRole: result.role === undefined ? signupRole : result.role, counts: result.counts });
          onResult(true, before, response, () => undo(id), !remember);
        })
        .catch((error: unknown) => {
          if (inflight.current.get(id) !== seq) return;
          setRaid(id, settled.current.get(id) ?? { mine: before.mine, signupRole: before.signupRole, counts: before.counts });
          if (error instanceof Refused && error.needsConfirm && error.reason) {
            // Nothing changed: the next Undo is the one before this answer, and the window decides what happens next.
            if (hadPrevious) previous.current.set(id, earlier ?? null); else previous.current.delete(id);
            setWarning({ raidId: id, text: error.reason, ...(error.overlap && { overlap: true as const }), again: () => respondRef.current(id, response, remember, choice, true) });
            return;
          }
          onResult(false, before, response, () => undo(id), !remember, error instanceof Refused ? error.reason : undefined);
        })
        .finally(() => { if (inflight.current.get(id) === seq) markPending(id, false); });
      queue.current.set(id, run);
    },
    [raids, viewerRole, onResult, undo, setRaid, markPending, madeDefault, defaults],
  );

  useEffect(() => {
    respondRef.current = respond;
  }, [respond]);

  /** No guessed counts: apply confirmed answers immediately, then refresh the page's counts. */
  const applyPairAnswer = useCallback((result: BothNightResult, single?: Result) => {
    const serverResponse = serverPartnerAnswer(initial, result.raidId);
    dispatchPartnerAnswers({ type: 'set', id: result.raidId, answer: {
      response: result.response,
      // A missing partner is not displayed from this map, so no snapshot is needed.
      serverResponse: serverResponse === undefined ? result.response : serverResponse,
    }});
    const current = raids.find((raid) => raid.id === result.raidId);
    if (current) {
      const answer = { mine: result.response, signupRole: result.role ?? current.signupRole, counts: single?.counts ?? current.counts };
      settled.current.set(result.raidId, answer);
      setRaid(result.raidId, answer);
    }
  }, [raids, setRaid, initial]);

  const respondBoth = useCallback((id: string, confirmed = false) => {
    const before = raids.find((raid) => raid.id === id);
    if (!before?.linked) return;
    const ids = [id, before.linked.id];
    if (ids.some((night) => busy.current.has(night))) return;
    const lock = (value: boolean) => ids.forEach((night) => {
      if (value) paired.current.add(night); else paired.current.delete(night);
      markPending(night, value);
    });
    lock(true);
    fetch(`/api/raids/${id}/signup`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ response: 'accept', bothNights: true, ...(confirmed && { confirm: true }) }),
    })
      .then(async (res) => {
        const body = await res.json().catch(() => null) as { results?: BothNightResult[]; error?: unknown; needsConfirm?: unknown; overlap?: unknown } | null;
        if (!res.ok) throw new Refused(typeof body?.error === 'string' ? body.error : undefined, res.status === 409 && body?.needsConfirm === true, body?.overlap === true);
        if (!body?.results || !Array.isArray(body.results) || body.results.length !== 2) throw new Error('Missing both-night result');
        return body.results;
      })
      .then((results) => {
        for (const result of results) if (result.outcome !== 'skipped') applyPairAnswer(result);
        let used = false;
        const undoPair = async () => {
          if (used || ids.some((night) => busy.current.has(night))) return;
          used = true;
          lock(true);
          const restored: BothNightResult[] = [];
          // Use the ordinary single-night Undo protocol even when the partner is not on this page.
          for (const result of results) {
            if (result.outcome !== 'saved') continue;
            try {
              const res = await fetch(`/api/raids/${result.raidId}/signup`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
                body: JSON.stringify({ response: result.previousResponse, keepCharacter: true, confirm: true }),
              });
              const body = await res.json().catch(() => null);
              if (!res.ok || !body) throw new Refused(typeof body?.error === 'string' ? body.error : undefined);
              const back = { ...result, response: body.response as RaidResponse | null };
              applyPairAnswer(back, body as Result);
              restored.push(back);
            } catch (error) {
              restored.push({ ...result, outcome: 'skipped', message: error instanceof Refused ? error.reason ?? SAVE_FAILED : SAVE_FAILED });
            }
          }
          lock(false);
          onBothResult?.(true, before, restored, () => {}, undefined, true);
        };
        onBothResult?.(true, before, results, () => { void undoPair(); });
      })
      .catch((error: unknown) => {
        if (error instanceof Refused && error.needsConfirm && error.reason) {
          setWarning({ raidId: id, text: error.reason, bothNights: true, ...(error.overlap && { overlap: true as const }), again: () => respondBothRef.current(id, true) });
          return;
        }
        onBothResult?.(false, before, [], () => {}, error instanceof Refused ? error.reason : undefined);
      })
      .finally(() => lock(false));
  }, [raids, markPending, onBothResult, applyPairAnswer]);

  useEffect(() => { respondBothRef.current = respondBoth; }, [respondBoth]);

  /** The caller supplies the role the sign-up will most likely count in, for the optimistic counts; the reply's `role` replaces it.
   * `chosenRole` is sent with the character (a role pick); without it the server picks the role (SYNC-SPEC §7, Switching character).
   * Refusals retain the HTTP status and server copy for the caller's lock/error UI.
   * While any write is pending on this raid, a switch is refused locally, not queued.
   */
  const switchCharacter = useCallback(async (id: string, characterId: string, role: CountRole, confirmed = false, chosenRole?: CompositionRole): Promise<CharacterSwitchResult> => {
    const before = raids.find((r) => r.id === id);
    if (!before || busy.current.has(id)) return { ok: false, status: null, error: SAVE_FAILED };
    switching.current.add(id);
    markPending(id, true);
    const rollback: LocalAnswer = { mine: before.mine, counts: before.counts, signupRole: before.signupRole };
    setRaid(id, withRole(before, role, viewerRole));
    try {
      const res = await fetch(`/api/raids/${id}/signup/character`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ characterId, ...(chosenRole && { role: chosenRole }), ...(confirmed && { confirm: true }) }), credentials: 'same-origin',
      });
      const result = await res.json().catch(() => null) as { character: SwitchCharacter; removed: RemovedReserve[]; role?: CompositionRole; error?: string; needsConfirm?: boolean } | null;
      if (!res.ok) {
        setRaid(id, rollback);
        return { ok: false, status: res.status, error: result?.error ?? SAVE_FAILED, ...(res.status === 409 && result?.needsConfirm === true && result.error && { needsConfirm: true as const }) };
      }
      if (!result) throw new Error('Missing character switch result');
      const counted = result.role ?? result.character.raidRole.toLowerCase() as Role;
      setRaid(id, withRole(before, counted, viewerRole));
      return { ok: true, character: result.character, removed: result.removed, role: result.role ?? compositionRole(counted as Role) };
    } catch {
      setRaid(id, rollback);
      return { ok: false, status: null, error: SAVE_FAILED };
    } finally {
      switching.current.delete(id);
      markPending(id, false);
    }
  }, [raids, viewerRole, setRaid, markPending]);

  const confirmWarning = useCallback(() => { warning?.again(); setWarning(null); }, [warning]);
  const dismissWarning = useCallback(() => setWarning(null), []);

  return { raids, respond, respondBoth, undo, switchCharacter, pending, madeDefault, warning, confirmWarning, dismissWarning };
}
