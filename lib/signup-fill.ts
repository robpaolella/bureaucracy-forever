import 'server-only';

import { coreHolds, endedHold, endOwnHold, fillSlots, lockRaidSlots, slotRaid, slotRows, type Held, type SlotRow } from '@/lib/character-switch';
import { COMPOSITION_ROLES, type CompositionRole } from '@/lib/design/class-colors';
import type { Prisma } from '@/lib/generated/prisma/client';
import { heldSlots } from '@/lib/core-hold';
import { enqueue } from '@/lib/outbox';
import type { EndedHold } from '@/lib/officer-thread';
import { characterSlotRole, settleRow } from '@/lib/signup-slots';

type Tx = Prisma.TransactionClient;

/**
 * Changes to members outside the raid page that move or free slots (SYNC-SPEC §7, When a slot
 * opens): a character's role changing, a character deleted or added as the main, a member
 * leaving the guild or changing rank. Locks the slots of every raid not yet started where
 * `userIds` have a sign-up or an active core hold (by raid id, so two of these can't deadlock),
 * runs `change` in `tx`, then places their rows by settleRow, ends the holds of members no longer
 * in the guild (`LEFT_GUILD`; a deleted character's hold went with it), and fills the roles
 * their rows and holds left and joined, with a `core_slot` post for each occupying hold that ended. Every
 * "You're in" commits with the change, and a posted raid that changed is refreshed unless the
 * caller queues that itself (`refreshed`: those raids, or all of the members' posted raids). A no-op `change` sweeps leavers still holding slots.
 */
export async function settleSignups<T>(tx: Tx, userIds: string[], change: () => Promise<T>, options: { now?: Date; refreshed?: string[] | 'all' } = {}): Promise<T> {
  const now = options.now ?? new Date();
  const members = new Set(userIds);
  const raids = await lockMembersRaids(tx, userIds, now);
  const before = new Map<string, SlotRow[]>();
  const heldBefore = new Map<string, Held[]>();
  for (const { id } of raids) {
    before.set(id, (await slotRows(tx, id)).filter((r) => members.has(r.userId)));
    heldBefore.set(id, (await coreHolds(tx, id)).filter((h) => members.has(h.userId) && !h.releasedAt));
  }
  const result = await change();
  const left = new Set(raids.length === 0 ? [] : (await tx.user.findMany({ where: { id: { in: userIds }, inGuild: false }, select: { id: true } })).map((u) => u.id));
  for (const { id } of raids) {
    const raid = await slotRaid(tx, id);
    const rows = await slotRows(tx, id);
    const roles: (CompositionRole | null)[] = [];
    let changed = false;
    const ended: (EndedHold | null)[] = [];
    // A hold follows its character's role, ends when its member leaves, and goes with a deleted character.
    const holds = await coreHolds(tx, id);
    // A role change to an occupying hold moves a slot between roles, though no sign-up changed.
    const mine = (hs: Held[]) => hs.filter((h) => members.has(h.userId) && !h.releasedAt);
    const heldThen = heldSlots(heldBefore.get(id) ?? [], before.get(id) ?? []);
    const heldNow = heldSlots(mine(holds), rows.filter((r) => members.has(r.userId)));
    if (COMPOSITION_ROLES.some((role) => heldThen[role] !== heldNow[role])) changed = true;
    for (const was of heldBefore.get(id) ?? []) {
      roles.push(characterSlotRole(was.role));
      const signup = (before.get(id) ?? []).find((r) => r.userId === was.userId) ?? null;
      const hold = holds.find((h) => h.userId === was.userId && h.characterId === was.characterId);
      if (!hold) { changed = true; ended.push(endedHold(was, signup, 'deleted')); continue; }
      roles.push(characterSlotRole(hold.role));
      if (!left.has(hold.userId)) continue;
      const end = await endOwnHold(tx, hold, signup, 'left_guild', raid.lockedInAt !== null, now);
      if (end.freed) changed = true;
      ended.push(end.ended);
    }
    for (const was of before.get(id) ?? []) {
      roles.push(was.role);
      const row = rows.find((r) => r.id === was.id);
      if (!row) continue;
      roles.push(row.role);
      const settled = settleRow(was, row, now);
      if (settled && (settled.standing !== row.standing || settled.queuedAt?.getTime() !== row.queuedAt?.getTime())) {
        await tx.signup.update({ where: { id: row.id }, data: settled });
        Object.assign(row, settled);
        changed = true;
      }
    }
    const filled = await fillSlots(tx, raid, rows, roles, now, { ended });
    if ((changed || filled > 0) && raid.discordThreadId && options.refreshed !== 'all' && !options.refreshed?.includes(id)) await enqueue('raid.update', { raidId: id }, tx);
  }
  return result;
}

/**
 * Takes the slot locks settleSignups takes, by ascending raid id: every raid not yet started where
 * `userIds` have a sign-up or an active core hold. A caller locking their sign-up rows before
 * settleSignups takes these first, with the same `now`, to keep the lock order (lockRaidSlots).
 */
export async function lockMembersRaids(tx: Tx, userIds: string[], now: Date): Promise<{ id: string }[]> {
  const raids = userIds.length === 0 ? [] : await tx.raid.findMany({
    where: {
      startsAt: { gt: now }, cancelledAt: null, status: { in: ['SCHEDULED', 'LOCKED'] },
      OR: [{ signups: { some: { userId: { in: userIds } } } }, { core: { some: { userId: { in: userIds }, releasedAt: null } } }],
    },
    select: { id: true }, orderBy: { id: 'asc' },
  });
  for (const { id } of raids) await lockRaidSlots(tx, id);
  return raids;
}
