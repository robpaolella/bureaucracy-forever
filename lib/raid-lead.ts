import 'server-only';

import { db } from '@/lib/db';
import type { Session } from '@/lib/session';

/**
 * Who may schedule a raid: officers, and a Guild Member whose stored roster rank is Raid Lead
 * (#802). Read from the database each time, since the session's `rank` only mirrors the access
 * role. Scheduling is all a Raid Lead gets; editing and cancelling stay with officers.
 */
export async function canScheduleRaids(session: Pick<Session, 'role' | 'discordId'>): Promise<boolean> {
  if (session.role === 'officer') return true;
  if (session.role !== 'member') return false;
  const user = await db.user.findUnique({ where: { discordId: session.discordId }, select: { rank: true, inGuild: true } });
  return user?.rank === 'RAID_LEAD' && user.inGuild;
}
