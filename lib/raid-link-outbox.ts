import 'server-only';

import type { Prisma } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';

/** Read before deletion too: the FK clears the surviving night's link on delete. */
export async function queueLinkedPostUpdate(tx: Prisma.TransactionClient, raidId: string): Promise<void> {
  const raid = await tx.raid.findUnique({ where: { id: raidId }, select: {
    firstNight: { select: { id: true, discordThreadId: true } },
    followUp: { select: { id: true, discordThreadId: true } },
  } });
  const other = raid?.firstNight ?? raid?.followUp;
  if (other?.discordThreadId) await enqueue('raid.update', { raidId: other.id }, tx);
}
