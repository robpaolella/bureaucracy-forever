import type { Prisma } from '@/lib/generated/prisma/client';
import { GUILD_TIMEZONE } from '@/lib/config';
import { formatClock, zonedParts, zonedTimeToUtc } from '@/lib/time';

/** Exclusive end of the raid week containing this instant: Tuesday 7 AM on the guild clock. */
export function raidWeekReset(startsAt: Date): Date {
  const p = zonedParts(startsAt, GUILD_TIMEZONE);
  let days = (2 - p.weekday + 7) % 7;
  if (days === 0 && p.hour >= 7) days = 7;
  // Calendar arithmetic, not 168 elapsed hours: DST weeks can be shorter or longer.
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return zonedTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 7, 0, GUILD_TIMEZONE);
}

/** Shared by scheduling and date/length edits. Order always wins over the week error. */
export function raidLinkError(first: { startsAt: Date; durationMin: number }, followUp: { startsAt: Date }): string | null {
  const end = new Date(first.startsAt.getTime() + first.durationMin * 60_000);
  if (followUp.startsAt.getTime() <= end.getTime()) {
    return `The follow-up night has to start after the first night ends (${formatClock(end, GUILD_TIMEZONE)} guild time).`;
  }
  const reset = raidWeekReset(first.startsAt);
  if (followUp.startsAt.getTime() >= reset.getTime()) {
    const date = new Intl.DateTimeFormat('en-US', { timeZone: GUILD_TIMEZONE, weekday: 'long', month: 'short', day: 'numeric' }).format(reset);
    return `The follow-up night has to be in the same raid week. Raids reset ${date} at ${formatClock(reset, GUILD_TIMEZONE)} guild time.`;
  }
  return null;
}

/** Read before deletion too: the FK clears the surviving night's link on delete. */
export async function queueLinkedPostUpdate(tx: Prisma.TransactionClient, raidId: string): Promise<void> {
  const raid = await tx.raid.findUnique({ where: { id: raidId }, select: {
    firstNight: { select: { id: true, discordThreadId: true } },
    followUp: { select: { id: true, discordThreadId: true } },
  } });
  const other = raid?.firstNight ?? raid?.followUp;
  if (other?.discordThreadId) {
    const { enqueue } = await import('@/lib/outbox');
    await enqueue('raid.update', { raidId: other.id }, tx);
  }
}

const OTHER_NIGHT = { id: true, name: true, startsAt: true, durationMin: true, cancelledAt: true } as const;
/** Keep card and detail reads identical; fetching the relation also covers an off-calendar partner. */
export const LINKED_NIGHTS = { firstNight: { select: OTHER_NIGHT }, followUp: { select: OTHER_NIGHT } } as const;
type OtherNight = { id: string; name: string; startsAt: Date; durationMin: number; cancelledAt: Date | null };
export type LinkedNight = Omit<OtherNight, 'startsAt' | 'cancelledAt'> & { startsAt: string; cancelled: boolean; night: 'first' | 'follow_up' };
export function linkedNight(raid: { firstNight?: OtherNight | null; followUp?: OtherNight | null }): LinkedNight | null {
  const other = raid.firstNight ?? raid.followUp;
  if (!other) return null;
  return { id: other.id, name: other.name, startsAt: other.startsAt.toISOString(), durationMin: other.durationMin, cancelled: other.cancelledAt !== null, night: raid.firstNight ? 'follow_up' : 'first' };
}
