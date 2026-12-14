import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { editCharacter, removeCharacter } from '@/lib/characters';
import { setRankFromWeb } from '@/lib/roles-sync';
import { OFFICER_RANK_ERROR, RAID_LEAD_RANK_ERROR } from '@/content/roster-editor';
import { raidLeadConfigured } from '@/lib/rank-rules';
import { parseCharacterInput, rankChangeAllowed, type CharacterInput } from '@/lib/roster-edit';
import { requireOfficerOrRaidLead } from '../../_officer';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

type Params = { params: Promise<{ characterId: string }> };

/** PATCH /api/roster/[characterId] — edit a character; only mains can change rank (officers). */
export async function PATCH(request: Request, { params }: Params) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { characterId } = await params;
  const existing = await db.character.findUnique({ where: { id: characterId }, select: { userId: true, isMain: true, user: { select: { rank: true } } } });
  if (!existing) return NextResponse.json({ error: 'No such character.' }, { status: 404, headers: NO_STORE });
  const body: unknown = await request.json().catch(() => null);
  let rank: 'RAID_LEAD' | 'RAIDER' | 'TRIAL' | 'SOCIAL' | 'OFFICER' | undefined;
  if (existing.isMain) {
    const parsed = parseCharacterInput(body);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
    if (!rankChangeAllowed(auth.session.role === 'officer' ? 'officer' : 'raid_lead', existing.user.rank.toLowerCase() as CharacterInput['rank'], parsed.value.rank)) {
      return NextResponse.json({ error: 'Raid Leads may only promote a Trial to Raider.' }, { status: 403, headers: NO_STORE });
    }
    // Check before editing: the form can neither grant nor remove Discord's officer rank.
    if ((parsed.value.rank === 'officer') !== (existing.user.rank === 'OFFICER')) {
      return NextResponse.json({ error: OFFICER_RANK_ERROR }, { status: 400, headers: NO_STORE });
    }
    if (parsed.value.rank === 'raid_lead' && existing.user.rank !== 'RAID_LEAD' && !raidLeadConfigured()) {
      return NextResponse.json({ error: RAID_LEAD_RANK_ERROR }, { status: 400, headers: NO_STORE });
    }
    rank = parsed.value.rank.toUpperCase() as Uppercase<typeof parsed.value.rank>;
  }
  const result = await editCharacter(existing.userId, characterId, body);
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status, headers: NO_STORE });
  if (rank && rank !== 'OFFICER' && (auth.session.role === 'officer' || rank !== existing.user.rank)) {
    const wrote = auth.session.role === 'officer'
      ? await setRankFromWeb(existing.userId, rank)
      : await setRankFromWeb(existing.userId, rank, existing.user.rank);
    if (wrote === 'stale') return NextResponse.json({ error: "That member's rank changed. Reload the roster." }, { status: 409, headers: NO_STORE });
  }
  return NextResponse.json({ id: result.character.id, name: result.character.name }, { headers: NO_STORE });
}

/** DELETE /api/roster/[characterId] — take a character off the roster (officers). The member and their rank stay. */
export async function DELETE(_request: Request, { params }: Params) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { characterId } = await params;
  const existing = await db.character.findUnique({ where: { id: characterId }, select: { userId: true } });
  if (!existing) return NextResponse.json({ error: 'No such character.' }, { status: 404, headers: NO_STORE });
  const result = await removeCharacter(existing.userId, characterId);
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status, headers: NO_STORE });
  return NextResponse.json({ id: result.character.id, name: result.character.name }, { headers: NO_STORE });
}
