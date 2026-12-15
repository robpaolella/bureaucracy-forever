import 'server-only';

import { db } from '@/lib/db';
import { raidLeadConfigured } from '@/lib/rank-rules';
import type { Session } from '@/lib/session';

type RosterRank = { rank: string; inGuild: boolean };
const isRaidLead = (user: RosterRank | null): boolean => raidLeadConfigured() && user?.rank === 'RAID_LEAD' && user.inGuild;

/** Session roles mirror Discord; a Raid Lead's authority comes from the current roster. */
export async function canAccessOfficerArea(session: Pick<Session, 'role' | 'discordId'> | null): Promise<boolean> {
  if (!session) return false;
  if (session.role === 'officer') return true;
  if (session.role !== 'member' || !raidLeadConfigured()) return false;
  const user = await db.user.findUnique({ where: { discordId: session.discordId }, select: { rank: true, inGuild: true } });
  return isRaidLead(user);
}

/** Apply stored authority to a freshly selected row, including one read within a transaction. */
export function storedUserHasOfficerAccess(user: (RosterRank & { role: string }) | null): boolean {
  if (user?.role === 'OFFICER') return true;
  return user?.role === 'MEMBER' && isRaidLead(user);
}

/** For helper keys and bot callers: reread role and rank rather than trusting an earlier row. */
export async function canStoredUserAccessOfficerArea(discordId: string): Promise<boolean> {
  const user = await db.user.findUnique({ where: { discordId }, select: { role: true, rank: true, inGuild: true } });
  return storedUserHasOfficerAccess(user);
}

export const canScheduleRaids = canAccessOfficerArea;
