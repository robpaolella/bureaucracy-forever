/**
 * Where a raid's loot reserves live. A linked pair scheduled after shared reserves shipped
 * (`Raid.sharedReserves`) has one set of picks per member: rows are stored on the first night
 * and every read and write goes through this module, so a pick saved on either night's page is
 * the same pick. Older pairs and single raids keep their own rows. The count, the switch and the
 * lock are the pair's: the lock counts from the first night that isn't cancelled.
 */
import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import { reserveLockMinutes, reservesLockAt, reservesLocked } from '@/lib/loot-rules';
import { raidDate } from '@/lib/raids';

type Client = Pick<Prisma.TransactionClient, 'raid'>;

export type PairNight = { id: string; startsAt: Date; cancelledAt: Date | null };
export type ReservePair = {
  /** The raid whose page or request asked. */
  raidId: string;
  /** The raid that holds the picks: the first night of a shared pair, else the raid itself. */
  homeId: string;
  shared: boolean;
  /** First night first; one entry unless shared. */
  nights: PairNight[];
  /** The night the lock counts from: the first that isn't cancelled (the first when all are). */
  lockNight: PairNight;
  /** Every night is cancelled. */
  cancelled: boolean;
  reserveCount: number;
  reservesAllowed: boolean;
  templateId: string | null;
  /** A pair scheduled before shared reserves: it keeps one set of picks per night. */
  olderPair: boolean;
  /** The other night of a linked pair, shared or not. */
  other: PairNight | null;
};

const NIGHT = { id: true, startsAt: true, cancelledAt: true } as const;
const SELECT = {
  id: true, startsAt: true, cancelledAt: true, reserveCount: true, reservesAllowed: true, templateId: true, sharedReserves: true,
  firstNight: { select: { ...NIGHT, sharedReserves: true } },
  followUp: { select: { ...NIGHT, sharedReserves: true } },
} as const;

/** The raid's pair as reserves see it, or null when there is no such raid. */
export async function loadPair(raidId: string, client: Client = db): Promise<ReservePair | null> {
  const raid = await client.raid.findUnique({ where: { id: raidId }, select: SELECT });
  if (!raid) return null;
  const other = raid.firstNight ?? raid.followUp;
  const shared = !!other && raid.sharedReserves;
  const self: PairNight = { id: raid.id, startsAt: raid.startsAt, cancelledAt: raid.cancelledAt };
  const nights = shared && other ? (raid.firstNight ? [{ id: other.id, startsAt: other.startsAt, cancelledAt: other.cancelledAt }, self] : [self, { id: other.id, startsAt: other.startsAt, cancelledAt: other.cancelledAt }]) : [self];
  return {
    raidId: raid.id,
    homeId: nights[0].id,
    shared,
    nights,
    lockNight: nights.find((n) => n.cancelledAt === null) ?? nights[0],
    cancelled: nights.every((n) => n.cancelledAt !== null),
    reserveCount: raid.reserveCount,
    reservesAllowed: raid.reservesAllowed,
    templateId: raid.templateId,
    olderPair: !!other && !raid.sharedReserves,
    other: other ? { id: other.id, startsAt: other.startsAt, cancelledAt: other.cancelledAt } : null,
  };
}

export const pairLockAt = (pair: ReservePair): Date => reservesLockAt(pair.lockNight.startsAt);
export const pairLocked = (pair: ReservePair, now: Date): boolean => reservesLocked(pair.lockNight.startsAt, now);

/** Every night's raid id: where awards for this raid's reserves may be filed. */
export const pairRaidIds = (pair: ReservePair): string[] => pair.nights.map((n) => n.id);

/** The raid id that holds the picks for `raidId`. */
export async function reserveHomeId(raidId: string, client: Client = db): Promise<string> {
  return (await loadPair(raidId, client))?.homeId ?? raidId;
}

/** The other night of a shared pair, or null. */
export const otherNight = (pair: ReservePair): PairNight | null => pair.nights.find((n) => n.id !== pair.raidId) ?? null;

/** What the reserves screens say about the raid's count and its other night. */
export type ReservePairInfo = {
  /** Reserves per member. */
  count: number;
  /** "Tuesday, Dec 15 and Thursday, Dec 17" for a shared pair; null otherwise. */
  nights: string | null;
  /** This is the follow-up night of a shared pair. */
  followUp: boolean;
  /** The first night's date on its follow-up night, whose picker says the reserves are the first night's; null elsewhere. */
  firstNight: string | null;
  /** The first night is cancelled: the lock moved to the follow-up and picks count for it alone. */
  firstCancelled: boolean;
  /** The night the lock counts from, once the first night is cancelled; null otherwise. */
  activeNight: string | null;
  /** Minutes before the first night that reserves lock: 0 while OPEN_UNTIL_START is on. */
  lockGap: number;
  /** A pair scheduled before shared reserves: the other night's date, whose reserves are separate. */
  older: string | null;
};

export function pairInfo(pair: ReservePair): ReservePairInfo {
  const [first, second] = pair.nights;
  return {
    count: pair.reserveCount,
    nights: pair.shared ? `${raidDate(first.startsAt.toISOString())} and ${raidDate(second.startsAt.toISOString())}` : null,
    followUp: pair.shared && pair.raidId !== first.id,
    firstNight: pair.shared && pair.raidId !== first.id ? raidDate(first.startsAt.toISOString()) : null,
    firstCancelled: pair.shared && first.cancelledAt !== null && second.cancelledAt === null,
    activeNight: pair.shared && first.cancelledAt !== null && second.cancelledAt === null ? raidDate(second.startsAt.toISOString()) : null,
    lockGap: reserveLockMinutes(),
    older: pair.olderPair && pair.other ? raidDate(pair.other.startsAt.toISOString()) : null,
  };
}

/** The lock, cancel and pair fields every reserves read carries (ReserveWindowData). */
export function pairWindow(pair: ReservePair, now: Date) {
  return { lockAt: pairLockAt(pair).toISOString(), locked: pairLocked(pair, now), cancelled: pair.cancelled, pair: pairInfo(pair) };
}

export type OverCount = { name: string; picks: number };

/** Members holding more picks than `count` on any of `homeIds` (where picks are stored), most first. */
export async function membersOverCount(client: Pick<Prisma.TransactionClient, 'reserve' | 'user'>, homeIds: readonly string[], count: number): Promise<OverCount[]> {
  const groups = await client.reserve.groupBy({ by: ['userId'], where: { raidId: { in: [...homeIds] } }, _count: { _all: true }, having: { userId: { _count: { gt: count } } } });
  if (groups.length === 0) return [];
  const users = await client.user.findMany({ where: { id: { in: groups.map((g) => g.userId) } }, select: { id: true, discordName: true } });
  const names = new Map(users.map((u) => [u.id, u.discordName]));
  return groups.map((g) => ({ name: names.get(g.userId) ?? 'A member', picks: g._count._all })).sort((a, b) => b.picks - a.picks || a.name.localeCompare(b.name));
}

/** The refusal for lowering the count under saved picks: up to four names, then how many more. */
export function overCountMessage(over: readonly OverCount[], count: number, night?: string): string {
  const shown = over.slice(0, 4).map((o) => o.name).join(', ');
  const more = over.length > 4 ? ` and ${over.length - 4} more` : '';
  // An older pair keeps one set per night, so another night's count is no advice for this one.
  if (night) return `Can’t lower to ${count} yet on ${night}. These members hold more than ${count} reserves that night: ${shown}${more}. Ask them to remove some first.`;
  const most = Math.max(...over.map((o) => o.picks));
  const holds = over.every((o) => o.picks === most) ? `hold ${most} reserves` : `hold more than ${count}`;
  return `Can’t lower to ${count} yet. These members ${holds}: ${shown}${more}. Ask them to remove ${most - count === 1 ? 'one' : 'some'}, or keep ${most}.`;
}
