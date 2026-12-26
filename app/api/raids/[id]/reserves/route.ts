import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { switchCharacterInTransaction, type RemovedReserve } from '@/lib/character-switch';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { lootEnabled } from '@/lib/flags';
import { hrAwardsFor, loadActiveReserves, loadLootTable, loadReserveTargets, signupAnswer, tableItemIds, type ReserveWindowData } from '@/lib/loot-data';
import { decideReserve, REASONS, reservesLockAt, reservesLocked } from '@/lib/loot-rules';
import { blockedItemIds, lockReserveTier, winLimits } from '@/lib/loot-blocks';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { getSession } from '@/lib/session';
import { ensureUser } from '@/lib/users';
import { isUniqueViolation } from '../../../_loot';
import { jsonBody, NO_STORE } from '../../../_officer';

class ReserveRefusal extends Error {
  constructor(readonly status: number, reason: string, readonly needsConfirm = false) { super(reason); }
}

const GUILD_MEMBERS_ONLY = 'Loot reserves are for guild members.';

const itemOrNull = (v: unknown): number | null | undefined => (v === null || v === '' || v === undefined ? null : typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);

/**
 * GET /api/raids/[id]/reserves — what the reserves window needs when it opens away from the raid
 * page (the calendar list): the loot table, everyone's reserves, whose reserves the viewer may set
 * and the lock. A 403 for socials, who get no Members pages. A 404 when loot is off or when the raid
 * has no table, as the raid page shows no reserves then either. With the raid's reserves switched
 * off, `reservesAllowed` is false and there are no reserves or current picks (lib/loot-data.ts).
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (session.role === 'social') return NextResponse.json({ error: GUILD_MEMBERS_ONLY }, { status: 403, headers: NO_STORE });
  const { id: raidId } = await params;
  const raid = lootEnabled() ? await db.raid.findUnique({ where: { id: raidId }, select: { startsAt: true, cancelledAt: true, templateId: true, reservesAllowed: true } }) : null;
  const table = raid?.templateId ? await loadLootTable(raid.templateId) : null;
  if (!raid || !table) return NextResponse.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  const [reserves, { targets }] = await Promise.all([loadActiveReserves(raidId), loadReserveTargets(raidId, session.discordId, await canAccessOfficerArea(session))]);
  const now = new Date();
  return NextResponse.json(
    { table, reserves, targets, lockAt: reservesLockAt(raid.startsAt).toISOString(), locked: reservesLocked(raid.startsAt, now), cancelled: raid.cancelledAt !== null, reservesAllowed: raid.reservesAllowed } satisfies ReserveWindowData,
    { headers: NO_STORE },
  );
}

/**
 * PUT /api/raids/[id]/reserves — set (or, with two nulls, clear) a member's two equal
 * reserves for this raid. `hr` and `sr` identify slots, not priority. Body `{ characterId, hr, sr, forUserId?, confirm? }`; a member's own switch that gives up their slot is refused with 409 `{ error: <warning>, needsConfirm: true }` until `confirm: true` (SYNC-SPEC §7, Go-ahead); `forUserId` is an
 * officer setting someone else's, which also works after the reserve lock
 * (lib/loot-rules.ts decideReserve). The unique indexes on Reserve back the rules up. A raid with
 * reserves switched off refuses every save, read under the tier lock its setter also takes.
 */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!lootEnabled()) return NextResponse.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (session.role === 'social') return NextResponse.json({ error: GUILD_MEMBERS_ONLY }, { status: 403, headers: NO_STORE });

  const body = ((await jsonBody(request)) ?? {}) as Record<string, unknown>;
  const hr = itemOrNull(body.hr);
  const sr = itemOrNull(body.sr);
  const characterId = typeof body.characterId === 'string' ? body.characterId : '';
  if (hr === undefined || sr === undefined || !characterId) return NextResponse.json({ error: 'Pick a character and items.' }, { status: 400, headers: NO_STORE });
  if (body.confirm !== undefined && typeof body.confirm !== 'boolean') return NextResponse.json({ error: 'confirm must be true or false.' }, { status: 400, headers: NO_STORE });
  const forUserId = typeof body.forUserId === 'string' && body.forUserId ? body.forUserId : null;
  const manager = await canAccessOfficerArea(session);
  if (forUserId && !manager) return NextResponse.json({ error: 'Officers and Raid Leads only.' }, { status: 403, headers: NO_STORE });

  const { id: raidId } = await params;
  const raid = await db.raid.findUnique({ where: { id: raidId }, select: { startsAt: true, cancelledAt: true, templateId: true } });
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  const target = forUserId
    ? await db.user.findUnique({ where: { id: forUserId }, select: { id: true, discordId: true, characters: { select: { id: true } } } })
    : await db.user.findUnique({ where: { discordId: session.discordId }, select: { id: true, discordId: true, characters: { select: { id: true } } } });
  if (!target) return NextResponse.json({ error: forUserId ? 'No such member.' : 'Sign up as Accept or Tentative to reserve.' }, { status: forUserId ? 404 : 409, headers: NO_STORE });

  const items = raid.templateId ? await tableItemIds(raid.templateId) : new Set<number>();
  const rows = [
    ...(hr !== null ? [{ kind: 'HR' as const, itemId: hr }] : []),
    ...(sr !== null ? [{ kind: 'SR' as const, itemId: sr }] : []),
  ];
  const elevated = manager;
  const setById = forUserId ? (await ensureUser(session)).id : null;
  const data = rows.map((r) => ({ ...r, raidId, userId: target.id, characterId, setById }));
  try {
    const removed = await db.$transaction(async (tx) => {
      if (raid.templateId) await lockReserveTier(tx, raid.templateId);
      // After the lock, so the switch can't go off between this read and the write.
      const current = await tx.raid.findUnique({ where: { id: raidId }, select: { reservesAllowed: true } });
      if (!current?.reservesAllowed) throw new ReserveRefusal(409, REASONS.reservesOff);
      const where = { raidId_userId: { raidId, userId: target.id } };
      const brought = await tx.signup.findUnique({ where, include: { character: { select: MAIN_CHARACTER.select }, user: { select: { characters: MAIN_CHARACTER } } } });
      let removed: RemovedReserve[] = [];
      // Clearing picks changes no character; legacy mismatched reserves must remain clearable.
      if (rows.length > 0 && (!brought || characterBrought(brought)?.id !== characterId)) {
        const switched = await switchCharacterInTransaction(tx, { raidId, userId: target.id, characterId, actor: { role: elevated ? 'officer' : session.role }, officerOverride: elevated && !!forUserId && target.id !== setById,
          // The member's own switch that gives up a slot needs their go-ahead, as on the character route.
          goAhead: target.discordId === session.discordId ? { confirmed: body.confirm === true } : undefined });
        if (!switched.ok) throw new ReserveRefusal(switched.status, switched.reason, 'needsConfirm' in switched);
        removed = switched.removed;
      }
      const signup = await tx.signup.findUnique({ where, select: { response: true } });
      const hrAwards = await hrAwardsFor([characterId], tx);
      const blocked = raid.templateId ? await blockedItemIds(raid.templateId, tx) : new Set<number>();
      const limits = raid.templateId ? await winLimits(raid.templateId, tx) : {};
      const existing = await tx.reserve.findMany({ where: { raidId, userId: target.id } });
      // Lock the holder's row so a rank change can't land between this check and the write.
      const [rank] = await tx.$queryRaw<{ rank: string }[]>`SELECT "rank"::text AS "rank" FROM "User" WHERE "id" = ${target.id} FOR UPDATE`;
      const result = decideReserve(
        { role: elevated ? 'officer' : session.role },
        { cancelled: raid.cancelledAt !== null, startsAt: raid.startsAt, hasLootTable: items.size > 0 },
        { characterId, hr, sr },
        { response: signupAnswer(signup?.response).response, onTrial: rank?.rank === 'TRIAL', ownCharacterIds: target.characters.map((c) => c.id), tableItemIds: items, hrAwards, blockedItemIds: blocked, winLimits: limits, existingReserves: existing },
        new Date(),
        elevated,
      );
      if (!result.ok) throw new ReserveRefusal(result.status, result.reason);
      // Do not recreate kept rows: preserve their identity, setter and timestamp.
      const kept = existing.filter((r) => blocked.has(r.itemId) && r.characterId === characterId && rows.some((row) => row.kind === r.kind && row.itemId === r.itemId));
      await tx.reserve.deleteMany({ where: { raidId, userId: target.id, ...(kept.length ? { id: { notIn: kept.map((r) => r.id) } } : {}) } });
      await tx.reserve.createMany({ data: data.filter((r) => !kept.some((k) => k.kind === r.kind)) });
      return removed;
    }, { isolationLevel: 'ReadCommitted' });
    return NextResponse.json({ hr, sr, characterId, removed }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ReserveRefusal) return NextResponse.json({ error: e.message, ...(e.needsConfirm && { needsConfirm: true }) }, { status: e.status, headers: NO_STORE });
    // decideReserve already refused the same item twice, so this is two saves racing.
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'Your reserves changed at the same moment. Reload and try again.' }, { status: 409, headers: NO_STORE });
    throw e;
  }
}
