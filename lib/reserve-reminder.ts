import { isEligible, reservesLockAt } from '@/lib/loot-rules';
import type { RaidResponse } from '@/lib/raids';

export type ReminderRaid = {
  status: string;
  startsAt: Date;
  postedAt: Date | null;
  remindReservesAt: Date | null;
};

/** The two hours before the reserve lock, independent of the sign-up lock. */
export function reserveReminderDue(raid: ReminderRaid, now: Date, enabled: boolean, hasLootTable: boolean): boolean {
  const lock = reservesLockAt(raid.startsAt).getTime();
  return enabled && hasLootTable && (raid.status === 'SCHEDULED' || raid.status === 'LOCKED')
    && raid.postedAt !== null && raid.remindReservesAt === null
    && now.getTime() >= lock - 120 * 60_000 && now.getTime() < lock;
}

export type ReminderSignup = {
  userId: string;
  response: 'ACCEPT' | 'TENTATIVE' | 'ABSENT' | null;
  standing: 'ROSTER' | 'BENCH';
  user: { discordId: string; rank?: string; characters: readonly { id: string }[] };
};

/**
 * Reserves belong to their holder, regardless of who entered them. Only the roster is reminded
 * (SYNC-SPEC §6 step 6, decision 23): stand-by can still pick reserves but gets no reminder.
 * Trials can't reserve, so they aren't reminded. A member is owed a reminder when they hold fewer
 * picks than `count`. `signups` may span both nights of a shared pair: one reminder per member.
 */
export function reserveReminderRecipients(signups: readonly ReminderSignup[], reserves: readonly { userId: string }[], count: number): string[] {
  const held = new Map<string, number>();
  for (const reserve of reserves) held.set(reserve.userId, (held.get(reserve.userId) ?? 0) + 1);
  const out = new Set<string>();
  for (const s of signups) {
    if (s.standing === 'ROSTER' && isEligible(s.response?.toLowerCase() as RaidResponse | undefined) && s.user.rank !== 'TRIAL' && s.user.characters.length > 0 && (held.get(s.userId) ?? 0) < count) out.add(s.user.discordId);
  }
  return [...out];
}
