/**
 * Who a raid's first Discord post pings (SYNC-SPEC §6 step 2, §8; #808). Tick decides once, in
 * the transaction that queues `raid.post`, and records it on the raid; the bot reads it from
 * `GET /api/bot/raids/:id` with the core members to mention as they are when it asks.
 */
import type { PostPing, Prisma } from '@/lib/generated/prisma/client';
import { parseRequirements } from '@/lib/raids';

type Reader = Pick<Prisma.TransactionClient, 'raid' | 'raidCore'>;

/** The raid's slots: its Tanks, Healers and DPS numbers added up. */
export function totalSlots(requirements: unknown): number {
  const { tank, healer, dps } = parseRequirements(requirements);
  return tank + healer + dps;
}

/**
 * CORE when the raid's active core entries (not released) number at least its slots, whatever
 * their roles (Q5); otherwise RAIDER, as before. An empty core list is always RAIDER, and so is
 * a raid with no slots (malformed numbers), keeping today's ping when in doubt.
 */
export function decidePostPing(requirements: unknown, activeCore: number): Extract<PostPing, 'RAIDER' | 'CORE'> {
  const slots = totalSlots(requirements);
  return slots > 0 && activeCore > 0 && activeCore >= slots ? 'CORE' : 'RAIDER';
}

/** The decision for one raid from its stored numbers and core list, read in the caller's transaction. */
export async function postPingFor(tx: Reader, raidId: string, requirements: unknown): Promise<Extract<PostPing, 'RAIDER' | 'CORE'>> {
  return decidePostPing(requirements, await tx.raidCore.count({ where: { raidId, releasedAt: null } }));
}

export type PostPingView = {
  /** Null until tick queues the first post, and for a raid queued before #808 (the bot reads it as `raider`). */
  postPing: 'raider' | 'core' | 'none' | null;
  /** For `core`: this night's active members, plus its uncancelled partner unless decided alone; unique, oldest first. */
  postPingDiscordIds: string[];
  /** True only when this CORE post currently supplies both linked nights' members. */
  postPingPair: boolean;
};

/** The recorded decision and, for CORE, who to mention, for the bot's raid read. Null for an unknown raid. */
export async function loadPostPing(client: Reader, raidId: string): Promise<PostPingView | null> {
  const raid = await client.raid.findUnique({ where: { id: raidId }, select: { postPing: true, postPingAlone: true, firstNight: { select: { id: true, cancelledAt: true } }, followUp: { select: { id: true, cancelledAt: true } } } });
  if (!raid) return null;
  const other = raid.firstNight ?? raid.followUp;
  const postPingPair = raid.postPing === 'CORE' && !!other && !other.cancelledAt && !raid.postPingAlone;
  const raidIds = postPingPair && other ? [raidId, other.id] : [raidId];
  const core = raid.postPing === 'CORE'
    ? await client.raidCore.findMany({ where: { raidId: raidIds.length === 1 ? raidId : { in: raidIds }, releasedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { user: { select: { discordId: true } } } })
    : [];
  return {
    postPing: raid.postPing ? (raid.postPing.toLowerCase() as PostPingView['postPing']) : null,
    postPingDiscordIds: [...new Set(core.map((c) => c.user.discordId))],
    postPingPair,
  };
}
