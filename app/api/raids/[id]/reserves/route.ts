import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { switchCharacterInTransaction, type RemovedReserve } from '@/lib/character-switch';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { lootEnabled } from '@/lib/flags';
import { hrAwardsFor, loadActiveReserves, loadLootTable, loadReserveTargets, signupAnswer, tableItemIds, type ReserveWindowData } from '@/lib/loot-data';
import { decideReserve, freeKinds, REASONS, RESERVE_COUNT_MAX, RESERVE_KINDS, reserveSlots } from '@/lib/loot-rules';
import { loadPair, pairRaidIds, pairWindow } from '@/lib/reserve-pair';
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
  const pair = lootEnabled() ? await loadPair(raidId) : null;
  const table = pair?.templateId ? await loadLootTable(pair.templateId) : null;
  if (!pair || !table) return NextResponse.json({ error: 'Not found.' }, { status: 404, headers: NO_STORE });
  const officer = await canAccessOfficerArea(session);
  const [reserves, { targets }] = await Promise.all([loadActiveReserves(raidId, { pair, stored: officer }), loadReserveTargets(raidId, session.discordId, officer, pair)]);
  const now = new Date();
  return NextResponse.json(
    { table, reserves, targets, ...pairWindow(pair, now), reservesAllowed: pair.reservesAllowed } satisfies ReserveWindowData,
    { headers: NO_STORE },
  );
}

/**
 * PUT /api/raids/[id]/reserves — set (or, with no picks, clear) a member's equal reserves for this
 * raid, up to its count. On a shared pair the picks are the pair's, stored on its first night
 * (lib/reserve-pair.ts), so a save from either night's page writes the same rows. Body
 * `{ characterId, picks: number[], slots?: number[], forUserId?, confirm? }` (`slots` is the optional zero-based Reserve number of each pick, same length, distinct and under the raid's count, so a pick chosen as Reserve 2 stays Reserve 2; without it a pick already held keeps the number it is shown under and new picks fill the lowest free numbers; `hr` and `sr`, two item ids or null,
 * still work as a two-item list). `{ characterId, remove: [{ slot, itemId }], forUserId? }` instead of picks deletes only the row holding that item under that zero-based Reserve number as shown now (a pick saved past a lowered count is shown in a free number), and never deletes another row or a newer item in that number; a click that matches nothing writes nothing, and a successful one may only pin a surviving displaced pick to its shown number by updating its stored kind; a member's own switch that gives up their slot is refused with 409 `{ error: <warning>, needsConfirm: true }` until `confirm: true` (SYNC-SPEC §7, Go-ahead); `forUserId` is an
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
  const characterId = typeof body.characterId === 'string' ? body.characterId : '';
  let picks: number[] | undefined;
  // `remove` names the exact rows to delete, each as the zero-based slot and the item the member clicked, matched against the numbers the rows are shown under now
  // (under the lock): a row that changed since is left alone and every other row keeps its identity.
  const removeOk = Array.isArray(body.remove) && body.remove.length <= RESERVE_COUNT_MAX && body.remove.every((v) => !!v && typeof v === 'object'
    && Number.isInteger((v as { slot?: unknown }).slot) && (v as { slot: number }).slot >= 0 && (v as { slot: number }).slot < RESERVE_COUNT_MAX && Number.isSafeInteger((v as { itemId?: unknown }).itemId))
    && new Set((body.remove as { slot: number }[]).map((v) => v.slot)).size === body.remove.length;
  const remove = removeOk ? (body.remove as { slot: number; itemId: number }[]) : null;
  if (body.remove !== undefined && (!remove || body.picks !== undefined || body.hr !== undefined || body.sr !== undefined || body.slots !== undefined)) return NextResponse.json({ error: 'Pick a character and items.' }, { status: 400, headers: NO_STORE });
  if (remove) picks = [];
  else if (Array.isArray(body.picks)) {
    picks = body.picks.length <= RESERVE_COUNT_MAX && body.picks.every((v) => typeof v === 'number' && Number.isSafeInteger(v)) ? (body.picks as number[]) : undefined;
  } else if (body.picks === undefined) {
    // Only a request with no picks at all is the legacy hr/sr form; a malformed picks value must not read as a clear.
    const hr = itemOrNull(body.hr);
    const sr = itemOrNull(body.sr);
    picks = hr === undefined || sr === undefined ? undefined : [hr, sr].filter((v): v is number => v !== null);
  }
  if (picks === undefined || !characterId) return NextResponse.json({ error: 'Pick a character and items.' }, { status: 400, headers: NO_STORE });
  if (body.confirm !== undefined && typeof body.confirm !== 'boolean') return NextResponse.json({ error: 'confirm must be true or false.' }, { status: 400, headers: NO_STORE });
  // Optional: the numbered slot of each pick, so a sparse selection (Reserve 2 only) round-trips; the PUT contract above says what an absent one does.
  const slotsGiven = body.slots !== undefined;
  const slots = Array.isArray(body.slots) && body.slots.length === picks.length && body.slots.every((v) => Number.isInteger(v) && v >= 0 && v < RESERVE_COUNT_MAX) && new Set(body.slots).size === picks.length
    ? (body.slots as number[]) : null;
  if (slotsGiven && !slots) return NextResponse.json({ error: 'Pick a character and items.' }, { status: 400, headers: NO_STORE });
  const forUserId = typeof body.forUserId === 'string' && body.forUserId ? body.forUserId : null;
  const manager = await canAccessOfficerArea(session);
  if (forUserId && !manager) return NextResponse.json({ error: 'Officers and Raid Leads only.' }, { status: 403, headers: NO_STORE });

  const { id: raidId } = await params;
  const raid = await loadPair(raidId);
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  const target = forUserId
    ? await db.user.findUnique({ where: { id: forUserId }, select: { id: true, discordId: true, characters: { select: { id: true } } } })
    : await db.user.findUnique({ where: { discordId: session.discordId }, select: { id: true, discordId: true, characters: { select: { id: true } } } });
  if (!target) return NextResponse.json({ error: forUserId ? 'No such member.' : 'Sign up as Accept or Tentative to reserve.' }, { status: forUserId ? 404 : 409, headers: NO_STORE });

  const items = raid.templateId ? await tableItemIds(raid.templateId) : new Set<number>();
  const elevated = manager;
  const setById = forUserId ? (await ensureUser(session)).id : null;
  try {
    const { removed, left } = await db.$transaction(async (tx) => {
      if (raid.templateId) await lockReserveTier(tx, raid.templateId);
      // After the lock, so the switch and the count can't change between this read and the write.
      const pair = await loadPair(raidId, tx);
      if (!pair) throw new ReserveRefusal(404, 'No such raid.');
      if (!pair.reservesAllowed) throw new ReserveRefusal(409, REASONS.reservesOff);
      const nights = await tx.signup.findMany({ where: { raidId: { in: pairRaidIds(pair) }, userId: target.id }, include: { character: { select: MAIN_CHARACTER.select }, user: { select: { characters: MAIN_CHARACTER } } } });
      // Picks are open on Accept or Tentative on either night; the switch rule runs on the viewed night when it can.
      const eligibleNights = nights.filter((n) => signupAnswer(n.response).eligible);
      const brought = eligibleNights.find((n) => n.raidId === raidId) ?? eligibleNights[0] ?? nights.find((n) => n.raidId === raidId);
      let removed: RemovedReserve[] = [];
      let switchedNow = false;
      // Clearing picks changes no character; legacy mismatched reserves must remain clearable.
      if (picks.length > 0 && brought && signupAnswer(brought.response).eligible && characterBrought(brought)?.id !== characterId) {
        const switched = await switchCharacterInTransaction(tx, { raidId: brought.raidId, userId: target.id, characterId, actor: { role: elevated ? 'officer' : session.role }, officerOverride: elevated && !!forUserId && target.id !== setById,
          // The member's own switch that gives up a slot needs their go-ahead, as on the character route.
          goAhead: target.discordId === session.discordId ? { confirmed: body.confirm === true } : undefined });
        if (!switched.ok) throw new ReserveRefusal(switched.status, switched.reason, 'needsConfirm' in switched);
        removed = switched.removed;
        switchedNow = true;
      }
      const response = eligibleNights.length ? signupAnswer(eligibleNights[0].response).response : signupAnswer(brought?.response).response;
      const hrAwards = await hrAwardsFor([characterId], tx);
      const blocked = pair.templateId ? await blockedItemIds(pair.templateId, tx) : new Set<number>();
      const limits = pair.templateId ? await winLimits(pair.templateId, tx) : {};
      const existing = await tx.reserve.findMany({ where: { raidId: pair.homeId, userId: target.id } });
      const wantPicks = picks;
      const wantSlots = slots;
      // Lock the holder's row so a rank change can't land between this check and the write.
      const [rank] = await tx.$queryRaw<{ rank: string }[]>`SELECT "rank"::text AS "rank" FROM "User" WHERE "id" = ${target.id} FOR UPDATE`;
      const result = decideReserve(
        { role: elevated ? 'officer' : session.role },
        { cancelled: pair.cancelled, startsAt: pair.lockNight.startsAt, hasLootTable: items.size > 0, reserveCount: pair.reserveCount },
        { characterId, picks: wantPicks },
        { response, onTrial: rank?.rank === 'TRIAL', ownCharacterIds: target.characters.map((c) => c.id), tableItemIds: items, hrAwards, blockedItemIds: blocked, winLimits: limits,
          // Without a character switch the saved picks are the member's own whichever character they were stored under, so a blocked one stays.
          existingReserves: switchedNow ? existing : existing.map((r) => ({ ...r, characterId })) },
        new Date(),
        elevated,
      );
      if (!result.ok) throw new ReserveRefusal(result.status, result.reason);
      // The number each stored pick is shown under (reserveSlots, as the picker and the officers' table read it); a pick saved past a lowered count sits in a free number.
      const shown = reserveSlots(existing, pair.reserveCount);
      const shownKind = (r: { itemId: number }) => RESERVE_KINDS[shown.indexOf(r.itemId)];
      if (remove) {
        // Only the clicked item in the number it is shown under goes; a newer item in that number is never deleted, and no other row is deleted.
        const gone = existing.filter((r) => remove.some((x) => x.itemId === r.itemId && shown[x.slot] === r.itemId));
        if (gone.length) await tx.reserve.deleteMany({ where: { id: { in: gone.map((r) => r.id) } } });
        // A pick saved past a lowered count stays under the number it was shown, as the same row, so a removal above it does not renumber it; a click that removed nothing writes nothing.
        if (gone.length) for (const r of existing) if (!gone.includes(r) && r.kind !== shownKind(r)) await tx.reserve.update({ where: { id: r.id }, data: { kind: shownKind(r), updatedAt: r.updatedAt } });
        return { removed, left: existing.filter((r) => !gone.includes(r)).map((r) => r.itemId) };
      }
      // Rows that stay as they are keep their identity, setter and timestamp (a pick saved past a lowered count only has its stored number pinned to the one it is shown under), so a save that changes one pick leaves the others
      // under the numbers they had; a blocked item's row stays even past the count, as no new reserve may take it.
      if (wantSlots && wantSlots.some((n) => n >= pair.reserveCount)) throw new ReserveRefusal(400, 'Pick a character and items.');
      // A blocked item is allowed only as the row it was saved as, so an explicit move to another number is refused before any write.
      const grandfathered = switchedNow ? existing.filter((r) => r.characterId === characterId) : existing;
      if (wantSlots && wantPicks.some((id, i) => blocked.has(id) && grandfathered.some((r) => r.itemId === id && shownKind(r) !== RESERVE_KINDS[wantSlots[i]]))) {
        throw new ReserveRefusal(409, 'A blocked item can stay only in the reserve it was saved in.');
      }
      const slotOf = new Map(wantPicks.map((id, i) => [id, wantSlots ? RESERVE_KINDS[wantSlots[i]] : undefined] as const));
      // Without a switch just now the rows are the member's whichever character they were saved under, and an unchanged pick stays the same row, past the count or not.
      const kept = existing.filter((r) => (!switchedNow || r.characterId === characterId) && wantPicks.includes(r.itemId)
        && (slotOf.get(r.itemId) === undefined || slotOf.get(r.itemId) === shownKind(r)));
      await tx.reserve.deleteMany({ where: { raidId: pair.homeId, userId: target.id, ...(kept.length ? { id: { notIn: kept.map((r) => r.id) } } : {}) } });
      // A kept pick saved past a lowered count moves, as the same row, to the number it was shown under, so reopening shows it where it was saved.
      // Rows are rebound to the character brought now unless they are the pair's (one set for two nights, each night counting it for its own character) or blocked (they stay with the character that saved them); a single night's row left on a character that is gone from it would use that character's win limit.
      const rebind = (k: { itemId: number; characterId: string }) => !pair.shared && !blocked.has(k.itemId) && k.characterId !== characterId;
      for (const k of kept) if (k.kind !== shownKind(k) || rebind(k)) await tx.reserve.update({ where: { id: k.id }, data: { kind: shownKind(k), ...(rebind(k) && { characterId }), updatedAt: k.updatedAt } });
      const fresh = wantPicks.filter((id) => !kept.some((k) => k.itemId === id));
      // A new pick takes the number it names, else the one a row of the same item had if still free, else the lowest free one.
      const taken = kept.map(shownKind);
      const wanted = fresh.map((id) => { const was = slotOf.get(id) ?? existing.find((r) => r.itemId === id)?.kind; return was && RESERVE_KINDS.indexOf(was) < pair.reserveCount && !taken.includes(was) ? was : null; });
      const claimed = [...taken, ...wanted.filter((k): k is NonNullable<typeof k> => k !== null)];
      const spare = freeKinds(claimed, fresh.length);
      const kinds = wanted.map((k) => k ?? spare.shift()!);
      await tx.reserve.createMany({ data: fresh.map((itemId, i) => ({ raidId: pair.homeId, userId: target.id, characterId, itemId, kind: kinds[i], setById })) });
      return { removed, left: null };
    }, { isolationLevel: 'ReadCommitted' });
    return NextResponse.json({ picks: left ?? picks, characterId, removed }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof ReserveRefusal) return NextResponse.json({ error: e.message, ...(e.needsConfirm && { needsConfirm: true }) }, { status: e.status, headers: NO_STORE });
    // decideReserve already refused the same item twice, so this is two saves racing.
    if (isUniqueViolation(e)) return NextResponse.json({ error: 'Your reserves changed at the same moment. Reload and try again.' }, { status: 409, headers: NO_STORE });
    throw e;
  }
}
