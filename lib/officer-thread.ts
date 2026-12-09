/**
 * The officers' raid thread in #officer-chat (SYNC-SPEC §8, Officers' raid threads; decisions
 * 21–22, critique findings 9 and 13): what each `raid.officers.post` says and when it pings
 * @Officer. The rules are pure and unit-tested; the slot changes queue the posts in their own
 * transaction through `queueOfficerPost`.
 */
import type { HoldEvent } from '@/lib/core-hold';
import { COMPOSITION_ROLES, type CompositionRole } from '@/lib/design/class-colors';
import type { Prisma } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';
import type { Composition } from '@/lib/raids';
import { freeSlots, holdsSlot, isRaider, overBy, standbyLine, type QueueRow } from '@/lib/signup-slots';

type Tx = Prisma.TransactionClient;

/** A sign-up as the posts see it: the slot rules' row with its member and character names. */
export type ThreadRow = QueueRow & { userId: string; characterId: string | null; characterName: string | null; name: string };

export type CoreSlotReason = 'declined' | 'switched' | 'role_changed' | 'withdrew' | 'removed' | 'moved_off' | 'deleted' | 'left_guild';
export type CoreSlotOutcome = 'filled' | 'open' | 'kept' | 'over';

/** An occupying hold that a change ended: whose slot, in which role, and why; `toRole` is the role chosen instead, for `role_changed` only. */
export type EndedHold = { userId: string; characterName: string; role: CompositionRole | null; reason: CoreSlotReason; toRole?: CompositionRole | null };

/** A slot a change gave someone: by the fill, or by an officer's choice. */
export type GivenSlot = { row: ThreadRow; role: CompositionRole | null; byOfficer: boolean };

/** The post's reason for a hold event. Lock-in reports through its summary, so it has none. */
export function coreSlotReason(event: HoldEvent): CoreSlotReason | null {
  switch (event) {
    case 'lock_in': return null;
    case 'officer': return 'moved_off';
    default: return event;
  }
}

/**
 * What became of each ended hold's slot, after the change and its fill: the member still holds
 * a slot in that role (`kept`); someone was given one there (`filled`, each given slot told once);
 * the role has a free slot (`open`); otherwise the role was over its number (`over`).
 */
export function coreSlotOutcomes(ended: EndedHold[], rows: ThreadRow[], given: GivenSlot[], free: Composition): { hold: EndedHold; outcome: CoreSlotOutcome; filledBy: GivenSlot | null }[] {
  const left = [...given];
  return ended.map((hold) => {
    const own = rows.find((r) => r.userId === hold.userId);
    if (own && holdsSlot(own) && own.role === hold.role) return { hold, outcome: 'kept', filledBy: null };
    const at = left.findIndex((g) => g.role === hold.role && g.row.userId !== hold.userId);
    if (at >= 0) return { hold, outcome: 'filled', filledBy: left.splice(at, 1)[0] };
    return { hold, outcome: hold.role && free[hold.role] > 0 ? 'open' : 'over', filledBy: null };
  });
}

/** The `core_slot` payload; @Officer only when the slot is left open after lock-in. */
export function coreSlotPost(hold: EndedHold, outcome: CoreSlotOutcome, filledBy: GivenSlot | null, lockedIn: boolean) {
  return {
    kind: 'core_slot', mentionOfficers: outcome === 'open' && lockedIn,
    character: hold.characterName, role: hold.role, reason: hold.reason, ...(hold.reason === 'role_changed' && { toRole: hold.toRole ?? null }), outcome,
    filledBy: filledBy ? { character: filledBy.row.characterName, name: filledBy.row.name, byOfficer: filledBy.byOfficer } : null,
  };
}

/** A role's stand-by when everyone waiting is a Tentative or a social (at least one); otherwise null, as a fill could or nobody waits. */
export function waitingForOfficer<T extends ThreadRow>(rows: T[], role: CompositionRole): T[] | null {
  const line = standbyLine(rows, role);
  return line.length > 0 && line.every((r) => r.response === 'tentative' || !isRaider(r.rank)) ? line : null;
}

/** Per role: free slots, who waits on stand-by, and whether only an officer can fill a free slot. */
export type SlotState = Record<CompositionRole, { free: number; waiting: string[]; stuck: boolean }>;

export function slotState(requirements: Composition, held: Composition, rows: ThreadRow[]): SlotState {
  const free = freeSlots(requirements, held, rows);
  const out = {} as SlotState;
  for (const role of COMPOSITION_ROLES) {
    out[role] = { free: free[role], waiting: standbyLine(rows, role).map((r) => r.userId), stuck: free[role] > 0 && waitingForOfficer(rows, role) !== null };
  }
  return out;
}

/**
 * The roles a change leaves with a free slot that only an officer can fill (SYNC-SPEC §6,
 * Free-slot officer post), when the change made that so: the role wasn't like that before, or
 * it gained a free slot or someone waiting. The same state again (a repeat, a later tick) posts nothing.
 */
export function slotFreeRoles(before: SlotState, after: SlotState): CompositionRole[] {
  return COMPOSITION_ROLES.filter((role) => after[role].stuck
    && (!before[role].stuck || after[role].free > before[role].free || after[role].waiting.some((id) => !before[role].waiting.includes(id))));
}

const waitingEntry = (r: ThreadRow) => ({ character: r.characterName, tentative: r.response === 'tentative', social: !isRaider(r.rank) });

/** The `slot_free` payload; it always pings @Officer. */
export function slotFreePost(rows: ThreadRow[], role: CompositionRole) {
  return { kind: 'slot_free', mentionOfficers: true, role, waiting: (waitingForOfficer(rows, role) ?? []).map(waitingEntry) };
}

/** A core character as the summary lists it. */
export type CoreEntry = { characterId: string; userId: string; characterName: string; role: CompositionRole | null };

/**
 * The lock-in summary (`lockin`): each role's count against its number, the core slots
 * released for no answer, core members still Tentative, and who waits in a role with a free
 * slot. @Officer when it lists something only an officer can settle: a free slot with only
 * Tentatives or socials waiting, a core member still Tentative, or a role over its number.
 */
export function lockInPost(requirements: Composition, held: Composition, rows: ThreadRow[], active: CoreEntry[], released: CoreEntry[]) {
  const over = overBy(requirements, held, rows);
  const free = freeSlots(requirements, held, rows);
  const roles = COMPOSITION_ROLES.map((role) => ({ role, taken: held[role] + rows.filter((r) => holdsSlot(r) && r.role === role).length, needed: requirements[role] }));
  const coreTentative = active.filter((c) => rows.some((r) => r.userId === c.userId && r.characterId === c.characterId && holdsSlot(r) && r.response === 'tentative'))
    .map((c) => ({ character: c.characterName, role: c.role }));
  const waiting = COMPOSITION_ROLES.filter((role) => free[role] > 0)
    .flatMap((role) => standbyLine(rows, role).map((r) => ({ ...waitingEntry(r), role })));
  const stuck = COMPOSITION_ROLES.some((role) => free[role] > 0 && waitingForOfficer(rows, role) !== null);
  return {
    kind: 'lockin', mentionOfficers: stuck || coreTentative.length > 0 || COMPOSITION_ROLES.some((role) => over[role] > 0),
    roles, released: released.map((c) => ({ character: c.characterName, role: c.role })), coreTentative, waiting,
  };
}

/** Queues a post in the raid's officers' thread, in the transaction of the change it reports. */
export async function queueOfficerPost(tx: Tx, raidId: string, post: Record<string, unknown>) {
  await enqueue('raid.officers.post', { raidId, ...post }, tx);
}

/**
 * The closing line when a raid is cancelled or finishes, only for a raid with a thread: one the
 * bot reported, or one an earlier post will open (its ack may not be in yet).
 */
export async function queueClosingPost(tx: Tx, raid: { id: string; officerThreadId: string | null }, outcome: 'cancelled' | 'finished'): Promise<boolean> {
  const hasThread = raid.officerThreadId !== null
    || (await tx.outboxJob.count({ where: { type: 'raid.officers.post', payload: { path: ['raidId'], equals: raid.id } } })) > 0;
  if (hasThread) await queueOfficerPost(tx, raid.id, { kind: 'closed', mentionOfficers: false, outcome });
  return hasThread;
}
