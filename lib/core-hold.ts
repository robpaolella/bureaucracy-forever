/**
 * Core holds (SYNC-SPEC §7, Core characters; decision 13, critique findings 1 and 3): the slot a
 * core character holds in its role, the hold's state, and the events that end it. Pure, so every
 * rule is unit-tested; the slot rules (lib/signup-slots.ts) take `heldSlots`, and the sign-up
 * flow, the core-list edits and lock-in apply `endHold` (#625, #627, #626).
 */
import type { CompositionRole, Role } from '@/lib/design/class-colors';
import type { Composition, RaidResponse } from '@/lib/raids';
import type { Standing } from '@/lib/signup-rules';
import { characterSlotRole } from '@/lib/signup-slots';

/** Why a hold ended; the `CoreRelease` enum in the schema. */
export type CoreRelease = 'DECLINED' | 'SWITCHED' | 'NO_ANSWER' | 'NOT_BROUGHT' | 'OFFICER' | 'LEFT_GUILD';

/** A raid's core row; `role` is the core character's role now. */
export type CoreHold = { userId: string; characterId: string; role: Role | null; releasedAt: Date | null };

/** The member's sign-up as a hold sees it: the answer and the character it brings. */
export type HoldSignup = { userId: string; response: RaidResponse | null; characterId: string | null };

/**
 * - `ended`: released; it never comes back by itself, whatever the member does next.
 * - `unanswered`: holds a slot in its role until lock-in; the roster shows it as not answered.
 * - `answered`: Accept or Tentative with the core character; the sign-up row is the slot.
 * - `pending`: occupies nothing while the member brings another character or has declined.
 */
export type HoldState = 'ended' | 'unanswered' | 'answered' | 'pending';

export function holdState(hold: CoreHold, signup: HoldSignup | null): HoldState {
  if (hold.releasedAt) return 'ended';
  if (!signup || signup.response === null) return 'unanswered';
  if (signup.response === 'absent' || signup.characterId !== hold.characterId) return 'pending';
  return 'answered';
}

/**
 * Slots held per role, for the slot rules: the unanswered holds, by the core character's role
 * (melee and ranged as DPS). An answered hold is already counted by its sign-up row. Leave out
 * `exceptUserId`'s hold when placing that member's own answer, as their own row is left out.
 */
export function heldSlots(holds: CoreHold[], signups: HoldSignup[], exceptUserId?: string): Composition {
  const out: Composition = { tank: 0, healer: 0, dps: 0 };
  const byUser = new Map(signups.map((s) => [s.userId, s]));
  for (const hold of holds) {
    const role = characterSlotRole(hold.role);
    if (role && hold.userId !== exceptUserId && holdState(hold, byUser.get(hold.userId) ?? null) === 'unanswered') out[role] += 1;
  }
  return out;
}

/**
 * Where an answer puts a member with a hold: an Accept or a Tentative bringing the core
 * character is on the roster, even past the role's number, and a Tentative keeps the slot after
 * lock-in too, until an officer decides. Null when the hold doesn't decide it (ended, a Decline,
 * or another character): the ordinary rules apply, so a later Accept after the hold ended is an
 * ordinary Accept.
 */
export function placeCoreAnswer(hold: CoreHold, answer: { response: RaidResponse; characterId: string | null }): Standing | null {
  if (hold.releasedAt || answer.response === 'absent' || answer.characterId !== hold.characterId) return null;
  return 'ROSTER';
}

/**
 * The character an answer brings because of the hold (decision 17), or null to leave it to the
 * ordinary rules: an Accept or a Tentative with no character chosen, while the hold is active,
 * brings the core character, ahead of the default character.
 */
export function coreCharacterToBring(hold: CoreHold | null, response: RaidResponse, chosenId: string | null): string | null {
  if (!hold || hold.releasedAt || response === 'absent' || chosenId) return null;
  return hold.characterId;
}

/**
 * Whether the member's own change gives up a core slot, so it needs the go-ahead (SYNC-SPEC §7,
 * Go-ahead): a Decline, or bringing another character, while the hold occupies a slot (the
 * member hasn't answered, or answered with the core character). A pending or ended hold holds
 * no slot, so the ordinary rules decide. Null when the change keeps it.
 */
export function coreGoAhead(hold: CoreHold, before: HoldSignup | null, after: { response: RaidResponse; characterId: string | null }): 'declined' | 'switched' | null {
  const state = holdState(hold, before);
  return state === 'unanswered' || state === 'answered' ? answerEvent(hold, after) : null;
}

/** The event a member's answer or switch is for the hold (endHold): a Decline, another character, or none. */
export function answerEvent(hold: CoreHold, after: { response: RaidResponse; characterId: string | null }): 'declined' | 'switched' | null {
  if (after.response === 'absent') return 'declined';
  return after.characterId !== hold.characterId ? 'switched' : null;
}

/**
 * The event a change of the role the core character counts in is for the hold (SYNC-SPEC §7,
 * Chosen role): while the hold occupies a slot through the sign-up, a new role with no free slot
 * gives up the core slot (`role_changed`); with one, the hold keeps it and the slot moves. `free`
 * is the new role's free slots, not counting the member's own. Null when it changes nothing.
 */
export function roleChangeEvent(hold: CoreHold, before: HoldSignup & { role: CompositionRole | null }, after: { characterId: string | null; role: CompositionRole | null; free: number }): 'role_changed' | null {
  if (holdState(hold, before) !== 'answered' || after.characterId !== hold.characterId || after.role === before.role) return null;
  return after.free > 0 ? null : 'role_changed';
}

/**
 * The events that end a hold (critique finding 1):
 * - `declined`: the member declines.
 * - `switched`: the member answers or switches to another character.
 * - `role_changed`: the member chooses a full role for the core character (roleChangeEvent).
 * - `lock_in`: lock-in arrives (also a character added to the list after lock-in).
 * - `withdrew`: the member withdraws their answer; ends the hold only after lock-in.
 * - `officer`: an officer releases it, or moves the member to stand-by.
 * - `removed`: the character is taken off the core list.
 * - `deleted`: the character is deleted.
 * - `left_guild`: the member leaves the guild.
 */
export type HoldEvent = 'declined' | 'switched' | 'role_changed' | 'lock_in' | 'withdrew' | 'officer' | 'removed' | 'deleted' | 'left_guild';

/** `release`: set `releasedAt` and this reason. `remove`: the row goes. Null: the hold stays as it is. */
export type HoldEnd = { release: CoreRelease } | { remove: true } | null;

/**
 * What an event does to a hold, given the member's sign-up before it. Removal and deletion take
 * the row, released or not. An ended hold otherwise stays ended: nothing ends it twice or brings
 * it back. Lock-in ends an unanswered hold (`NO_ANSWER`) and a pending one (`DECLINED` when they
 * declined, otherwise `NOT_BROUGHT`); an answered hold, Tentative included, carries on.
 */
export function endHold(hold: CoreHold, signup: HoldSignup | null, event: HoldEvent, lockedIn: boolean): HoldEnd {
  if (event === 'removed' || event === 'deleted') return { remove: true };
  const state = holdState(hold, signup);
  if (state === 'ended') return null;
  switch (event) {
    case 'declined': return { release: 'DECLINED' };
    case 'switched': return state === 'pending' ? null : { release: 'SWITCHED' };
    case 'role_changed': return state === 'answered' ? { release: 'SWITCHED' } : null;
    case 'lock_in':
      if (state === 'unanswered') return { release: 'NO_ANSWER' };
      if (state === 'pending') return { release: signup?.response === 'absent' ? 'DECLINED' : 'NOT_BROUGHT' };
      return null;
    case 'withdrew': return lockedIn ? { release: 'NO_ANSWER' } : null;
    case 'officer': return { release: 'OFFICER' };
    case 'left_guild': return { release: 'LEFT_GUILD' };
  }
}
