import 'server-only';

/**
 * Roster lock-in and the core reminders (SYNC-SPEC §6 steps 3a and 3b, §7 Roster lock-in;
 * decisions 15 and 18–20, critique findings 6 and 9). The rules are pure and unit-tested;
 * `lockInRaid` applies them in one transaction with the messages they send.
 */
import { coreHolds, fillSlots, type Held, lockRaidSlots, slotRaid, slotRows, type SlotRow } from '@/lib/character-switch';
import { endHold, heldSlots, holdState, type CoreHold, type CoreRelease } from '@/lib/core-hold';
import type { CompositionRole } from '@/lib/design/class-colors';
import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';
import { lockInPost, queueOfficerPost, type CoreEntry } from '@/lib/officer-thread';
import { toComposition } from '@/lib/raids';
import { characterSlotRole } from '@/lib/signup-slots';

type Tx = Prisma.TransactionClient;

/** A member a core reminder or Nudge reaches, with the character their slot is held for. */
export type CoreRemindee = { discordId: string; characterName: string };

/**
 * What lock-in does to each hold: an unanswered one is released (`NO_ANSWER`) with "core slot
 * released" and frees its slot; a pending one ends quietly. Answered holds, Tentative included,
 * and ended ones are left out.
 */
export function lockInEnds<H extends CoreHold>(holds: H[], rows: Pick<SlotRow, 'userId' | 'response' | 'characterId'>[]): { hold: H; release: CoreRelease; notify: boolean }[] {
  const byUser = new Map(rows.map((r) => [r.userId, r]));
  return holds.flatMap((hold) => {
    const row = byUser.get(hold.userId) ?? null;
    const end = endHold(hold, row, 'lock_in', true);
    if (!end || !('release' in end)) return [];
    return [{ hold, release: end.release, notify: holdState(hold, row) === 'unanswered' }];
  });
}

/** The members with an active hold who haven't answered, each with their core character (SYNC-SPEC §7, Reminders and Nudge). */
export async function unansweredCore(client: Pick<Tx, 'raidCore'>, raidId: string): Promise<CoreRemindee[]> {
  const holds = await client.raidCore.findMany({
    where: { raidId, releasedAt: null },
    orderBy: { character: { name: 'asc' } },
    select: { character: { select: { name: true } }, user: { select: { discordId: true, signups: { where: { raidId }, select: { response: true } } } } },
  });
  return holds.filter((h) => (h.user.signups[0]?.response ?? null) === null).map((h) => ({ discordId: h.user.discordId, characterName: h.character.name }));
}

/** The lock-in step for one raid as read, so a raid edited since then (moved, cancelled, locked in) is left alone. */
export type LockInRaid = { id: string; startsAt: Date; lockInHours: number; discordThreadId: string | null };

/**
 * Locks a raid in (§6 step 3b) once: guarded on `lockedInAt` still null and the raid as read,
 * under the raid slot lock. Releases the unanswered holds with "core slot released", ends the
 * pending ones quietly, fills the freed slots, refreshes the raid post and queues the officers'
 * lock-in summary, all in the same transaction. Returns whether this call locked it in.
 */
export async function lockInRaid(raid: LockInRaid, now: Date): Promise<boolean> {
  return db.$transaction(async (tx) => {
    await lockRaidSlots(tx, raid.id);
    const { count } = await tx.raid.updateMany({
      where: { id: raid.id, lockedInAt: null, cancelledAt: null, status: { in: ['SCHEDULED', 'LOCKED'] }, startsAt: raid.startsAt, lockInHours: raid.lockInHours },
      data: { lockedInAt: now },
    });
    if (count === 0) return false;
    const rows = await slotRows(tx, raid.id);
    const ends = lockInEnds(await coreHolds(tx, raid.id), rows);
    if (ends.length > 0) {
      const discordIds = new Map((await tx.user.findMany({ where: { id: { in: ends.map((e) => e.hold.userId) } }, select: { id: true, discordId: true } })).map((u) => [u.id, u.discordId]));
      const freed: (CompositionRole | null)[] = [];
      for (const { hold, release, notify } of ends) {
        await tx.raidCore.updateMany({ where: { raidId: raid.id, characterId: hold.characterId, releasedAt: null }, data: { releasedAt: now, releaseReason: release } });
        if (!notify) continue;
        const role = characterSlotRole(hold.role);
        freed.push(role);
        await enqueue('raid.core.released', { raidId: raid.id, discordId: discordIds.get(hold.userId), characterName: hold.characterName, role }, tx);
      }
      if (freed.length > 0) await fillSlots(tx, await slotRaid(tx, raid.id), rows, freed, now);
      if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id }, tx);
    }
    // The released slots are listed here, not in a core_slot post each.
    const holds = await coreHolds(tx, raid.id);
    // An answered hold's slot counts in its sign-up's role; an unanswered one in the core character's own.
    const entry = (h: Held): CoreEntry => {
      const row = rows.find((r) => r.userId === h.userId) ?? null;
      return { userId: h.userId, characterId: h.characterId, characterName: h.characterName, role: holdState(h, row) === 'answered' && row ? row.role : characterSlotRole(h.role) };
    };
    const { requirements } = await slotRaid(tx, raid.id);
    await queueOfficerPost(tx, raid.id, lockInPost(toComposition(requirements), heldSlots(holds, rows), rows,
      holds.filter((h) => !h.releasedAt).map(entry), ends.filter((e) => e.notify).map((e) => entry(e.hold))));
    return true;
  });
}
