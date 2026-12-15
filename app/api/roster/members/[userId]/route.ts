import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import type { Rank } from '@/lib/generated/prisma/enums';
import { RAID_LEAD_RANK_ERROR } from '@/content/roster-editor';
import { raidLeadConfigured } from '@/lib/rank-rules';
import { RANKS, rankChangeAllowed, type CharacterInput } from '@/lib/roster-edit';
import { setRankFromWeb } from '@/lib/roles-sync';
import { jsonBody, NO_STORE, requireOfficerOrRaidLead } from '../../../_officer';

/**
 * PATCH /api/roster/members/[userId] — `{ rank }` for a member with or without a main
 * (officers). The Discord Raider / Raid Lead / Trial / Social roles follow (SYNC-SPEC §3). Officer
 * rank comes from the Discord Officer role and cannot be set here; Raid Lead needs its role set up.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ userId: string }> }) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { userId } = await params;
  const body = (await jsonBody(request)) as Record<string, unknown> | null;
  const rank = body?.rank;
  if (typeof rank !== 'string' || !(RANKS as readonly string[]).includes(rank)) {
    return NextResponse.json({ error: 'Rank must be raid_lead, raider, trial or social.' }, { status: 400, headers: NO_STORE });
  }
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, rank: true, discordName: true } });
  if (!user) return NextResponse.json({ error: 'No such member.' }, { status: 404, headers: NO_STORE });
  if (!rankChangeAllowed(auth.session.role === 'officer' ? 'officer' : 'raid_lead', user.rank.toLowerCase() as CharacterInput['rank'], rank as CharacterInput['rank'])) {
    return NextResponse.json({ error: 'Raid Leads may only promote a Trial to Raider.' }, { status: 403, headers: NO_STORE });
  }
  if (auth.session.role !== 'officer' && rank.toUpperCase() === user.rank) return NextResponse.json({ userId: user.id, rank }, { headers: NO_STORE });
  if (rank === 'officer') return NextResponse.json({ error: 'Rank must be raid_lead, raider, trial or social.' }, { status: 400, headers: NO_STORE });
  if (user.rank === 'OFFICER') return NextResponse.json({ error: 'Officers are set by the Discord Officer role.' }, { status: 409, headers: NO_STORE });
  if (rank === 'raid_lead' && user.rank !== 'RAID_LEAD' && !raidLeadConfigured()) return NextResponse.json({ error: RAID_LEAD_RANK_ERROR }, { status: 400, headers: NO_STORE });
  const wrote = auth.session.role === 'officer'
    ? await setRankFromWeb(user.id, rank.toUpperCase() as Rank)
    : await setRankFromWeb(user.id, rank.toUpperCase() as Rank, user.rank);
  if (wrote === 'stale') return NextResponse.json({ error: "That member's rank changed. Reload the roster." }, { status: 409, headers: NO_STORE });
  return NextResponse.json({ userId: user.id, rank }, { headers: NO_STORE });
}
