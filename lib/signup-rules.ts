/**
 * Sign-up rules (SYNC-SPEC §7). The site enforces them for both surfaces; the bot only
 * shows the `reason` it is given. Pure, so every branch is unit-tested.
 */
import type { CompositionRole } from '@/lib/design/class-colors';
import type { Composition, RaidResponse } from '@/lib/raids';

export type Standing = 'ROSTER' | 'BENCH';
export type RaidState = { status: 'SCHEDULED' | 'LOCKED' | 'DONE' | 'CANCELLED'; locksAt: Date };
export type Actor = { role: 'social' | 'member' | 'officer' };
export type Refusal = { ok: false; status: 403 | 409; reason: string };
/** Whether the answer goes through; where it puts the row is lib/signup-slots.ts's. */
export type Outcome = { ok: true; response: RaidResponse } | Refusal;

export const REASONS = {
  social: 'The calendar is view-only for social members.',
  cancelled: 'This raid was cancelled.',
  done: 'This raid has already happened.',
  /** An officer's change to someone else's sign-up, from the start on (SYNC-SPEC §7, Chosen role). */
  started: 'This raid has already started.',
  locked: 'Sign-ups are locked. Officers can still change answers on the web.',
  /** A new Accept or Tentative on a raid with stand-by off, from someone with no core entry or answer there (SYNC-SPEC §7, Stand-by off). */
  coreOnly: "This raid is core list only. Ask an officer if you'd like to join.",
};

/** Why a raid takes no answer right now, or null when it does. Withdrawals go through this too. */
export function raidClosed(raid: RaidState, now: Date, officerOverride: boolean): Refusal | null {
  if (raid.status === 'CANCELLED') return { ok: false, status: 409, reason: REASONS.cancelled };
  if (raid.status === 'DONE') return { ok: false, status: 409, reason: REASONS.done };
  if ((raid.status === 'LOCKED' || now.getTime() >= raid.locksAt.getTime()) && !officerOverride) return { ok: false, status: 409, reason: REASONS.locked };
  return null;
}

/**
 * Accept / Tentative / Absent. Anyone who can answer may, whatever their row (a Decline with
 * none stores an Absent row); the slot rules then place it. `officerOverride` is an officer
 * answering for someone on the web, which the lock does not stop.
 */
export function decideRespond(actor: Actor, raid: RaidState, response: RaidResponse, now: Date, officerOverride = false): Outcome {
  if (actor.role === 'social') return { ok: false, status: 403, reason: REASONS.social };
  const stop = raidClosed(raid, now, officerOverride);
  if (stop) return stop;
  return { ok: true, response };
}

/**
 * With stand-by off (SYNC-SPEC §7, Stand-by off), the refusal for a member's own new Accept or
 * Tentative: only someone with a core entry on the raid (even an ended one) or an Accept or
 * Tentative already there may answer them. A Decline, and an officer answering for someone, always go through.
 */
export function standbyOffRefusal(standbyAllowed: boolean, response: RaidResponse, ctx: { coreEntry: boolean; previous: RaidResponse | null; officerOverride: boolean }): Refusal | null {
  if (standbyAllowed || response === 'absent' || ctx.officerOverride || ctx.coreEntry) return null;
  if (ctx.previous === 'accept' || ctx.previous === 'tentative') return null;
  return { ok: false, status: 409, reason: REASONS.coreOnly };
}

/**
 * A first Accept or Tentative: the row had no answer (none yet, withdrawn, or no row) or
 * Absent. Only this answer brings the member's default character (#560).
 */
export function isFirstAnswer(previous: RaidResponse | null, next: RaidResponse): boolean {
  return (previous === null || previous === 'absent') && next !== 'absent';
}

/**
 * The character an answer switches the sign-up to, or null to keep the row's character
 * (a new row brings the main). A chosen character always wins; otherwise a first
 * Accept/Tentative brings the default when one is set.
 */
export function characterToBring(previous: RaidResponse | null, next: RaidResponse, chosenId: string | null, defaultId: string | null): string | null {
  if (chosenId) return chosenId;
  return isFirstAnswer(previous, next) ? defaultId : null;
}

/** Composition bars count roster acceptances only (§7), each in the role its sign-up counts in (lib/signup-slots.ts signupRole). */
export function countsForBars(rows: { standing: Standing; response: RaidResponse | null; role: CompositionRole | null }[]): Composition {
  const out: Composition = { tank: 0, healer: 0, dps: 0 };
  for (const r of rows) {
    if (r.standing === 'ROSTER' && r.response === 'accept' && r.role) out[r.role] += 1;
  }
  return out;
}
