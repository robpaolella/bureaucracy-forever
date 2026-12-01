import 'server-only';

import { fillRoles, lockRaidSlots } from '@/lib/character-switch';
import type { Prisma } from '@/lib/generated/prisma/client';
import { toComposition, type Composition } from '@/lib/raids';
import { raisedRoles } from '@/lib/signup-slots';

/**
 * A raid's role numbers change (SYNC-SPEC §7, When a slot opens): lowering moves nobody, and the
 * role shows "over by N" until officers sort it out; raising fills the new slots. `write` saves
 * the raid in `tx`. When a number goes up it runs under the raid slot lock and the fill follows
 * in the same transaction, so its "You're in" jobs commit with the change.
 */
export async function editRoleNumbers<T>(tx: Prisma.TransactionClient, raidId: string, before: Prisma.JsonValue, after: Composition, write: () => Promise<T>): Promise<T> {
  const raised = raisedRoles(toComposition(before), after);
  if (raised.length > 0) await lockRaidSlots(tx, raidId);
  const saved = await write();
  if (raised.length > 0) await fillRoles(tx, raidId, raised);
  return saved;
}
