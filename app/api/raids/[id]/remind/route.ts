import { NextResponse } from 'next/server';
import { unansweredCore } from '@/lib/core-lockin';
import { db } from '@/lib/db';
import { enqueue } from '@/lib/outbox';
import { lockInAt } from '@/lib/tick-rules';
import { NO_STORE, requireOfficerOrRaidLead } from '../../../_officer';

/**
 * POST /api/raids/:id/remind — "Nudge in Discord" (SYNC-SPEC §9.5, §7 Reminders and Nudge): DM
 * the core members who haven't answered, naming their character. Refused on a raid with no core members.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { id } = await params;
  const raid = await db.raid.findUnique({ where: { id }, select: { id: true, status: true, discordThreadId: true, startsAt: true, lockInHours: true, _count: { select: { core: true } } } });
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  if (raid.status !== 'SCHEDULED') return NextResponse.json({ error: 'Only an open raid can be nudged.' }, { status: 409, headers: NO_STORE });
  if (!raid.discordThreadId) return NextResponse.json({ error: 'This raid has no Discord post yet.' }, { status: 409, headers: NO_STORE });
  if (raid._count.core === 0) return NextResponse.json({ error: 'This raid has no core members to nudge.' }, { status: 409, headers: NO_STORE });
  const members = await unansweredCore(db, id);
  if (members.length === 0) return NextResponse.json({ nudged: 0 }, { headers: NO_STORE });
  await enqueue('raid.core.remind', { raidId: id, members, hours: null, lockInAt: lockInAt(raid).toISOString() });
  return NextResponse.json({ nudged: members.length }, { headers: NO_STORE });
}
