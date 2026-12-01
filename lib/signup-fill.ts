import 'server-only';

import { fillSlots, lockRaidSlots, slotRaid, slotRows, type SlotRow } from '@/lib/character-switch';
import type { CompositionRole } from '@/lib/design/class-colors';
import type { Prisma } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';
import { settleRow, slotRole } from '@/lib/signup-slots';

type Tx = Prisma.TransactionClient;

/**
 * Changes to members outside the raid page that move or free slots (SYNC-SPEC §7, When a slot
 * opens): a character's role changing, a character deleted or added as the main, a member
 * leaving the guild or changing rank. Locks the slots of every raid not yet started where
 * `userIds` have a sign-up (by raid id, so two of these can't deadlock), runs `change` in `tx`,
 * then places their rows by settleRow and fills the roles they left and joined. Every
 * "You're in" commits with the change, and a posted raid that changed is refreshed unless the
 * caller queues that itself (`refreshed`: those raids, or all of the members' posted raids). A no-op `change` sweeps leavers still holding slots.
 */
export async function settleSignups<T>(tx: Tx, userIds: string[], change: () => Promise<T>, options: { now?: Date; refreshed?: string[] | 'all' } = {}): Promise<T> {
  const now = options.now ?? new Date();
  const members = new Set(userIds);
  const raids = members.size === 0 ? [] : await tx.raid.findMany({
    where: { startsAt: { gt: now }, cancelledAt: null, status: { in: ['SCHEDULED', 'LOCKED'] }, signups: { some: { userId: { in: userIds } } } },
    select: { id: true }, orderBy: { id: 'asc' },
  });
  const before = new Map<string, SlotRow[]>();
  for (const { id } of raids) {
    await lockRaidSlots(tx, id);
    before.set(id, (await slotRows(tx, id)).filter((r) => members.has(r.userId)));
  }
  const result = await change();
  for (const { id } of raids) {
    const raid = await slotRaid(tx, id);
    const rows = await slotRows(tx, id);
    const roles: (CompositionRole | null)[] = [];
    let changed = false;
    for (const was of before.get(id) ?? []) {
      roles.push(slotRole(was.role));
      const row = rows.find((r) => r.id === was.id);
      if (!row) continue;
      roles.push(slotRole(row.role));
      const settled = settleRow(was, row, now);
      if (settled && (settled.standing !== row.standing || settled.queuedAt?.getTime() !== row.queuedAt?.getTime())) {
        await tx.signup.update({ where: { id: row.id }, data: settled });
        Object.assign(row, settled);
        changed = true;
      }
    }
    const filled = await fillSlots(tx, raid, rows, roles, now);
    if ((changed || filled > 0) && raid.discordThreadId && options.refreshed !== 'all' && !options.refreshed?.includes(id)) await enqueue('raid.update', { raidId: id }, tx);
  }
  return result;
}
