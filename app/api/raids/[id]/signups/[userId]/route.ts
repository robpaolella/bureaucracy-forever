import { NextResponse } from 'next/server';
import { moveSignup, removeSignup } from '@/lib/character-switch';
import { db } from '@/lib/db';
import { removeBothNights } from '@/lib/remove-both-nights';
import { enqueue } from '@/lib/outbox';
import { jsonBody, NO_STORE, requireOfficerOrRaidLead } from '../../../../_officer';

/**
 * PATCH /api/raids/:id/signups/:userId — `{ standing: ROSTER|BENCH, replacementUserId? }`:
 * officers move members onto the roster or to stand-by until the raid is over (SYNC-SPEC §7).
 * `replacementUserId` (BENCH only) is who gets the freed slot, someone on stand-by for that
 * role; left out, the officer leaves the freed slot open (lib/character-switch.ts).
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; userId: string }> }) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { id, userId } = await params;
  const body = (await jsonBody(request)) as Record<string, unknown> | null;
  const standing = body?.standing === 'BENCH' ? 'BENCH' : body?.standing === 'ROSTER' ? 'ROSTER' : null;
  if (!standing) return NextResponse.json({ error: 'standing must be ROSTER or BENCH.' }, { status: 400, headers: NO_STORE });
  const replacement = body?.replacementUserId;
  if (replacement != null && (typeof replacement !== 'string' || !replacement)) return NextResponse.json({ error: 'replacementUserId must be a member id.' }, { status: 400, headers: NO_STORE });
  if (replacement && standing !== 'BENCH') return NextResponse.json({ error: 'A replacement comes only with a move to stand-by.' }, { status: 400, headers: NO_STORE });
  const raid = await db.raid.findUnique({ where: { id }, select: { discordThreadId: true } });
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  const moved = await db.$transaction(async (tx) => {
    const result = await moveSignup(tx, { raidId: id, userId, standing, replacementUserId: replacement ?? null });
    if (result.ok && result.changed && raid.discordThreadId) await enqueue('raid.update', { raidId: id }, tx);
    return result;
  }, { isolationLevel: 'ReadCommitted' });
  if (!moved.ok) return NextResponse.json({ error: moved.reason }, { status: moved.status, headers: NO_STORE });
  return NextResponse.json({ raidId: id, userId, standing }, { headers: NO_STORE });
}

/**
 * DELETE /api/raids/:id/signups/:userId — officers take a member off the raid until it is marked
 * done (SYNC-SPEC §7): their sign-up and core entry on it go, and nobody is told. Their reserves go with it, except a shared pair's, which stay while the member is signed up on the other night.
 * Nothing to remove is `{ removed: false }`, so a stale page or a second click is no error.
 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; userId: string }> }) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { id, userId } = await params;
  const [raid, member] = await Promise.all([
    db.raid.findUnique({ where: { id }, select: { id: true } }),
    db.user.findUnique({ where: { id: userId }, select: { id: true } }),
  ]);
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  if (!member) return NextResponse.json({ error: 'No such member.' }, { status: 404, headers: NO_STORE });
  if (new URL(request.url).searchParams.get('bothNights') === 'true') {
    const result = await removeBothNights({ raidId: id, userId });
    if (result.kind === 'not_found') return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
    if (result.kind === 'not_linked') return NextResponse.json({ error: 'This raid is no longer linked. Remove them from this night only.' }, { status: 400, headers: NO_STORE });
    return NextResponse.json({ results: result.results }, { headers: NO_STORE });
  }
  const result = await db.$transaction((tx) => removeSignup(tx, { raidId: id, userId }), { isolationLevel: 'ReadCommitted' });
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: result.status, headers: NO_STORE });
  return NextResponse.json({ raidId: id, userId, removed: result.removed }, { headers: NO_STORE });
}
