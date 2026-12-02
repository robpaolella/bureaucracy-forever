import 'server-only';

import { fillRoles, lockRaidSlots } from '@/lib/character-switch';
import type { Prisma } from '@/lib/generated/prisma/client';
import { toComposition, type Composition } from '@/lib/raids';
import { raisedRoles } from '@/lib/signup-slots';

/**
 * A raid's role numbers change (SYNC-SPEC §7, When a slot opens): lowering moves nobody, and the
 * role shows "over by N" until officers sort it out; raising fills the new slots. `write` saves
 * the raid in `tx` under the raid slot lock, compared with the numbers stored once the lock is
 * held, so two edits in turn can't miss a raise; the fill follows in the same transaction and
 * its "You're in" jobs commit with the change.
 */
export async function editRoleNumbers<T>(tx: Prisma.TransactionClient, raidId: string, after: Composition, write: () => Promise<T>): Promise<T> {
  await lockRaidSlots(tx, raidId);
  const stored = await tx.raid.findUnique({ where: { id: raidId }, select: { requirements: true } });
  const saved = await write();
  const raised = stored ? raisedRoles(toComposition(stored.requirements), after) : [];
  if (raised.length > 0) await fillRoles(tx, raidId, raised);
  return saved;
}
