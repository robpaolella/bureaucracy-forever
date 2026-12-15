import 'server-only';

import { db } from '@/lib/db';
import { Prisma } from '@/lib/generated/prisma/client';
import { lockRaidSlots, lockSignup, removeSignup } from '@/lib/character-switch';
import { lockReserveTier } from '@/lib/loot-blocks';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';

const NIGHT = {
  id: true, name: true, startsAt: true, templateId: true, ...LINKED_NIGHTS,
} as const;

export type RemoveBothNightsNightResult = {
  raidId: string;
  name: string;
  startsAt: string;
  outcome: 'saved' | 'unchanged' | 'skipped';
  reason: null | 'closed' | 'refused';
  message: string | null;
};

export type RemoveBothNightsResult =
  | { kind: 'not_found' }
  | { kind: 'not_linked' }
  | { kind: 'results'; results: RemoveBothNightsNightResult[] };

/**
 * Remove a member from both nights of a linked raid. Every pair-wide operation takes all
 * sign-up locks, tier locks, slot locks, and Raid rows in the shared global order before
 * calling removeSignup. Its repeated locks are intentional: advisory locks stack, and that
 * keeps the ordinary single-night rules in one place without deadlocking an answer-both-nights.
 */
export async function removeBothNights(input: { raidId: string; userId: string }): Promise<RemoveBothNightsResult> {
  return db.$transaction(async (tx) => {
    const requested = await tx.raid.findUnique({ where: { id: input.raidId }, select: NIGHT });
    if (!requested) return { kind: 'not_found' };
    const partner = linkedNight(requested);
    if (!partner) return { kind: 'not_linked' };

    const ids = [requested.id, partner.id].sort();
    for (const id of ids) await lockSignup(tx, id, input.userId);
    const discovered = await tx.raid.findMany({ where: { id: { in: ids } }, select: NIGHT });
    for (const templateId of [...new Set(discovered.flatMap((raid) => raid.templateId ? [raid.templateId] : []))].sort()) {
      await lockReserveTier(tx, templateId);
    }
    try {
      for (const id of ids) await lockRaidSlots(tx, id);
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
      return (await tx.raid.count({ where: { id: input.raidId } })) ? { kind: 'not_linked' } : { kind: 'not_found' };
    }
    for (const id of ids) await tx.$queryRaw`SELECT "id" FROM "Raid" WHERE "id" = ${id} FOR UPDATE`;

    const nights = await tx.raid.findMany({
      where: { id: { in: ids } }, select: NIGHT, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    });
    const current = nights.find((night) => night.id === input.raidId);
    if (!current) return { kind: 'not_found' };
    if (nights.length !== 2 || linkedNight(current)?.id !== partner.id) return { kind: 'not_linked' };

    const results: RemoveBothNightsNightResult[] = [];
    for (const night of nights) {
      const result = await removeSignup(tx, { raidId: night.id, userId: input.userId });
      results.push({
        raidId: night.id,
        name: night.name,
        startsAt: night.startsAt.toISOString(),
        outcome: result.ok ? (result.removed ? 'saved' : 'unchanged') : 'skipped',
        reason: result.ok ? null : 'closed',
        message: result.ok ? null : result.reason,
      });
    }
    return { kind: 'results', results };
  }, { isolationLevel: 'ReadCommitted' });
}
