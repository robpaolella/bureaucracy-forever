import { NextResponse } from 'next/server';
import { moveSignup } from '@/lib/character-switch';
import { db } from '@/lib/db';
import { enqueue } from '@/lib/outbox';
import { jsonBody, NO_STORE, requireOfficer } from '../../../../_officer';

/**
 * PATCH /api/raids/:id/signups/:userId — `{ standing: ROSTER|BENCH, replacementUserId? }`:
 * officers move members onto the roster or to stand-by until the raid is over (SYNC-SPEC §7).
 * `replacementUserId` (BENCH only) is who gets the freed slot, someone on stand-by for that
 * role; left out, the next in line gets it while the role has a free slot (lib/character-switch.ts).
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string; userId: string }> }) {
  const auth = await requireOfficer();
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
