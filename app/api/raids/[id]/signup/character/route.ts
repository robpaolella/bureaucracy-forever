import { NextResponse } from 'next/server';
import { switchCharacter } from '@/lib/character-switch';
import { COMPOSITION_ROLES, type CompositionRole } from '@/lib/design/class-colors';
import { db } from '@/lib/db';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { getSession } from '@/lib/session';
import { webReason } from '@/lib/signup-web-reason';
import { jsonBody, NO_STORE } from '../../../../_officer';

/**
 * PUT { characterId, role?, forUserId?, confirm? }; only officers may choose for another member. The
 * member's own switch that gives up their slot needs `confirm: true` (SYNC-SPEC §7, Go-ahead), else
 * 409 `{ error: <warning>, needsConfirm: true }`. `role` is `tank`, `healer`, `dps` or null, as on the
 * bot's route (SYNC-SPEC §4, Chosen role); a role the class can't play is 400. The reply adds `place`
 * and `placement` (SYNC-SPEC §8), and `role` and `roleChosen`.
 */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (session.role === 'social') return NextResponse.json({ error: 'Social members do not sign up for raids.' }, { status: 403, headers: NO_STORE });
  const body = ((await jsonBody(request)) ?? {}) as Record<string, unknown>;
  if (body.confirm !== undefined && typeof body.confirm !== 'boolean') return NextResponse.json({ error: 'confirm must be true or false.' }, { status: 400, headers: NO_STORE });
  if (typeof body.characterId !== 'string' || !body.characterId.trim()) return NextResponse.json({ error: 'Pick a character.' }, { status: 400, headers: NO_STORE });
  if (body.role !== undefined && body.role !== null && !COMPOSITION_ROLES.includes(body.role as CompositionRole)) return NextResponse.json({ error: 'Pick Tank, Healer or DPS.' }, { status: 400, headers: NO_STORE });
  if (body.forUserId !== undefined && (typeof body.forUserId !== 'string' || !body.forUserId.trim())) return NextResponse.json({ error: 'Pick a member.' }, { status: 400, headers: NO_STORE });
  const forUserId = typeof body.forUserId === 'string' ? body.forUserId : null;
  const manager = session.role === 'officer' || (!!forUserId && (await canAccessOfficerArea(session)));
  if (forUserId && !manager) return NextResponse.json({ error: 'Officers and Raid Leads only.' }, { status: 403, headers: NO_STORE });
  const target = await db.user.findUnique({ where: forUserId ? { id: forUserId } : { discordId: session.discordId }, select: { id: true, discordId: true } });
  if (!target) return NextResponse.json({ error: forUserId ? 'No such member.' : 'Sign up as Accept or Tentative to reserve.' }, { status: forUserId ? 404 : 409, headers: NO_STORE });
  const { id: raidId } = await params;
  const own = target.discordId === session.discordId;
  const result = await switchCharacter({ raidId, userId: target.id, characterId: body.characterId, role: body.role as CompositionRole | null | undefined, actor: { role: manager && (session.role === 'officer' || !own) ? 'officer' : session.role }, officerOverride: manager && !own,
    goAhead: own ? { confirmed: body.confirm === true } : undefined });
  if (!result.ok) return NextResponse.json({ error: webReason(result.reason), ...('needsConfirm' in result && { needsConfirm: true }) }, { status: result.status, headers: NO_STORE });
  return NextResponse.json({ character: result.character, removed: result.removed, role: result.role, roleChosen: result.roleChosen, place: result.place, placement: result.placement }, { headers: NO_STORE });
}
