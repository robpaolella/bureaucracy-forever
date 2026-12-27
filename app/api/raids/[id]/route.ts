import { after, NextResponse } from 'next/server';
import { Prisma } from '@/lib/generated/prisma/client';
import { applySeriesCore, coreCandidates, coreListError, editCoreList, lockCoreRaids, overlapWarnings, overWarnings, sameCoreList, seriesRaidsAfter, type CoreCandidate, type CoreWarning } from '@/lib/core-list';
import { checkReserveSettings, writeReserveSettings, lockReserveTier, type ReserveSettingsResult } from '@/lib/loot-blocks';
import { loadPair } from '@/lib/reserve-pair';
import { enqueue } from '@/lib/outbox';
import { queueLinkedPostUpdate } from '@/lib/raid-link-outbox';
import { queueClosingPost } from '@/lib/officer-thread';
import { db } from '@/lib/db';
import { editRoleNumbers } from '@/lib/raid-edit';
import { editLinkedNights } from '@/lib/raid-edit-both-nights';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';
import { lockInError, lockMinutesFor, lockOffsetMinutes, locksAtFor, neededError, parseRaidInput, PICK_TEMPLATE, toComposition } from '@/lib/raids';
import { instanceName, raidNameError, skippedDatesFor } from '@/lib/series';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { getSession } from '@/lib/session';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const STARTED = "This raid has already started, so its core list can't change.";
class RaidStarted extends Error {}
class ReserveSettingsRefused extends Error { constructor(readonly refusal: Extract<ReserveSettingsResult, { ok: false }>) { super(refusal.error); } }
const LOOT_RECORDED = 'This raid has loot recorded. Cancel it instead.';

/**
 * PATCH /api/raids/[id] — edit or cancel a raid (officers and Raid Leads; docs/04 § Raid detail officer
 * actions). Body is either `{ cancelled: boolean }` or the schedule form's fields. A raid
 * that has finished is history and cannot change. The form's `core` and `lockInHours` are as
 * for POST /api/raids; left out, the stored ones stay. A change to the core list follows
 * lib/core-list.ts editCoreList, and the reply's `warnings` never stop the save. On a raid
 * of a series, a change to the core list needs `coreScope`: "this" (this raid only) or "future"
 * (this raid, every later one and the series' own list); other edits ignore it. Linked
 * nights instead require `scope: 'both' | 'this'` for a shared-field change, and return
 * per-night `results`. Date/time always stay on the requested night.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (!(await canAccessOfficerArea(session))) return NextResponse.json({ error: 'Officers and Raid Leads manage raids.' }, { status: 403, headers: NO_STORE });

  const { id } = await params;
  const raid = await db.raid.findUnique({ where: { id }, select: { id: true, seriesId: true, startsAt: true, durationMin: true, cancelledAt: true, discordThreadId: true, locksAt: true, templateId: true, titleAddition: true, notes: true, requirements: true, lockInHours: true, reservesAllowed: true, reserveCount: true, standbyAllowed: true, template: { select: { name: true, size: true } }, ...LINKED_NIGHTS } });
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  const body: unknown = await request.json().catch(() => null);
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  // Linked form edits are checked again under both nights' ordered locks. Cancellation
  // keeps its existing single-night contract; scope never turns a cancel into two cancels.
  if (typeof b.cancelled !== 'boolean' && (linkedNight(raid) || b.scope === 'both')) {
    const result = await editLinkedNights(id, b);
    return NextResponse.json(result.body, { status: result.status, headers: NO_STORE });
  }
  if (raid.startsAt.getTime() + raid.durationMin * 60_000 < Date.now()) {
    return NextResponse.json({ error: 'This raid has already happened.' }, { status: 409, headers: NO_STORE });
  }

  if (typeof b.cancelled === 'boolean') {
    // Already in the requested state: answer without queuing a duplicate job.
    if (b.cancelled === (raid.cancelledAt !== null)) return NextResponse.json({ id: raid.id, cancelled: b.cancelled }, { headers: NO_STORE });
    const now = new Date();
    // Restoring lands on SCHEDULED, or LOCKED if the lock time has already passed.
    const status = b.cancelled ? 'CANCELLED' : raid.locksAt.getTime() <= now.getTime() ? 'LOCKED' : 'SCHEDULED';
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
    // Conditional on the state read, so of two requests at once only one changes it and queues
    // its jobs; the officers' closing line commits with the cancel (SYNC-SPEC §5, raid.cancel).
    const updated = await db.$transaction(async (tx) => {
      const { count } = await tx.raid.updateMany({ where: { id: raid.id, cancelledAt: b.cancelled ? null : { not: null } }, data: { cancelledAt: b.cancelled ? now : null, cancelReason: b.cancelled ? reason || null : null, status, lockedAt: status === 'LOCKED' ? now : null } });
      if (count === 0) return null;
      const saved = await tx.raid.findUniqueOrThrow({ where: { id: raid.id }, select: { id: true, cancelledAt: true, discordThreadId: true, officerThreadId: true } });
      if (b.cancelled) await queueClosingPost(tx, saved, 'cancelled');
      await queueLinkedPostUpdate(tx, raid.id);
      return saved;
    });
    if (!updated) return NextResponse.json({ id: raid.id, cancelled: b.cancelled }, { headers: NO_STORE });
    // Only a raid the bot has posted needs the thread told (SYNC-SPEC §5). Cancelling also
    // lists who had accepted, so the bot can DM them.
    if (updated.discordThreadId) {
      const accepted = b.cancelled ? await db.signup.findMany({ where: { raidId: raid.id, response: 'ACCEPT' }, select: { user: { select: { discordId: true } } } }) : [];
      after(() => enqueue(b.cancelled ? 'raid.cancel' : 'raid.update', { raidId: raid.id, reason, acceptedDiscordIds: accepted.map((s) => s.user.discordId) }));
    }
    return NextResponse.json({ id: updated.id, cancelled: updated.cancelledAt !== null }, { headers: NO_STORE });
  }

  // Restore first, then edit: the page disables Edit on a cancelled raid, and the route agrees.
  if (raid.cancelledAt) return NextResponse.json({ error: 'Restore the raid before editing it.' }, { status: 409, headers: NO_STORE });
  // A raid keeps the template it was made from; one made without a template must be given an active one.
  const sent = typeof b.templateId === 'string' ? b.templateId : null;
  if (raid.templateId && sent !== null && sent !== raid.templateId) {
    return NextResponse.json({ error: "A raid's template can't be changed. Delete it and schedule it again." }, { status: 400, headers: NO_STORE });
  }
  const parsed = parseRaidInput({ ...b, templateId: raid.templateId ?? sent });
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  if (parsed.startsAt.getTime() + parsed.value.durationMin * 60_000 < Date.now()) {
    return NextResponse.json({ error: 'That start is already in the past.' }, { status: 400, headers: NO_STORE });
  }
  const { value } = parsed;
  // An older raid without a template only needs someone, even while it is given one here.
  const needed = neededError(value.requirements, raid.template ? raid.template.size : null);
  if (needed) return NextResponse.json({ error: needed }, { status: 400, headers: NO_STORE });
  let templateName = raid.template?.name;
  if (!raid.templateId) {
    const picked = await db.raidTemplate.findFirst({ where: { id: value.templateId, active: true }, select: { name: true } });
    if (!picked) return NextResponse.json({ error: PICK_TEMPLATE }, { status: 400, headers: NO_STORE });
    templateName = picked.name;
  }
  // Left out (an older form), the stored title addition stays; empty clears it.
  const addition = value.titleAddition === undefined ? raid.titleAddition : value.titleAddition;
  const tooLong = raidNameError(templateName!, addition, parsed.startsAt);
  if (tooLong) return NextResponse.json({ error: tooLong }, { status: 400, headers: NO_STORE });
  // The name is recomputed from the template's current name, the title addition and the date. Moving the start moves the lock with it; an edited instance leaves its series' edits (SYNC-SPEC §3 detached).
  const locksAt = locksAtFor(parsed.startsAt, lockMinutesFor(value.closeBeforeStart, lockOffsetMinutes(raid.startsAt, raid.locksAt)));
  const lockInHours = value.lockInHours ?? raid.lockInHours;
  const lateLockIn = lockInError(parsed.startsAt, locksAt, lockInHours);
  if (lateLockIn) return NextResponse.json({ error: lateLockIn }, { status: 400, headers: NO_STORE });
  let core: CoreCandidate[] | null = null;
  if (value.core) {
    core = await coreCandidates(db, value.core);
    const refused = coreListError(value.core, core);
    if (refused) return NextResponse.json({ error: refused }, { status: 400, headers: NO_STORE });
  }
  // Whether the list changes, and for which raids (decision 12). A series raid needs a scope to change its list; an unchanged list ignores one.
  let scope: 'this' | 'future' = 'this';
  let listChanges = false;
  if (core && raid.seriesId) {
    const stored = await db.raidCore.findMany({ where: { raidId: raid.id }, select: { characterId: true } });
    if (!sameCoreList(value.core ?? [], stored.map((c) => c.characterId))) {
      // A series raid that has started never has its list changed, as the series' other raids never do.
      if (raid.startsAt.getTime() <= Date.now()) return NextResponse.json({ error: STARTED }, { status: 409, headers: NO_STORE });
      if (b.coreScope !== 'this' && b.coreScope !== 'future') {
        return NextResponse.json({ error: 'Choose whether the new core list applies to this raid only or to this and future raids.' }, { status: 400, headers: NO_STORE });
      }
      scope = b.coreScope;
      listChanges = true;
    }
  }
  const fields = { name: instanceName(templateName!, parsed.startsAt, addition), titleAddition: addition, templateId: value.templateId, startsAt: parsed.startsAt, locksAt, durationMin: value.durationMin, requirements: value.requirements, notes: value.notes || null, lockInHours, standbyAllowed: value.standbyAllowed ?? raid.standbyAllowed };
  // Any change but the core list leaves the series' edits (SYNC-SPEC §3 detached; decision 12): a core-list-only edit stays attached.
  const detach = fields.titleAddition !== raid.titleAddition || fields.templateId !== raid.templateId
    || fields.startsAt.getTime() !== raid.startsAt.getTime() || locksAt.getTime() !== raid.locksAt.getTime() || fields.durationMin !== raid.durationMin
    || JSON.stringify(fields.requirements) !== JSON.stringify(toComposition(raid.requirements)) || fields.notes !== raid.notes || lockInHours !== raid.lockInHours || fields.standbyAllowed !== raid.standbyAllowed
    || (value.reservesAllowed !== undefined && value.reservesAllowed !== raid.reservesAllowed) || (value.reserveCount !== undefined && value.reserveCount !== raid.reserveCount);
  // A raised role number fills its new slots in the same transaction; a lowered one moves nobody (SYNC-SPEC §7). The core list
  // changes first, so that fill sees the slots it holds, and its messages commit with the edit (finding 9).
  let edited: CoreWarning[] = [];
  const updated = await db.$transaction(async (tx) => {
    // The reserve settings are judged first, under the tier lock, and a refusal rolls back everything below; left out, the
    // stored values stay. They are written last: the posting tick takes a slot lock before it writes a Raid row, so this
    // edit must take its slot locks before any row write too.
    const settings = { allowed: value.reservesAllowed, count: value.reserveCount };
    const checked = value.reservesAllowed !== undefined || value.reserveCount !== undefined ? await checkReserveSettings(tx, raid.id, settings) : null;
    if (checked && !checked.ok) throw new ReserveSettingsRefused(checked);
    // Lock this raid (and with "future" every later one) before changing any, slot locks then rows (lockRaidSlots),
    // and read each again: a raid that started or was cancelled while this request waited is not changed.
    const later = listChanges && scope === 'future' && raid.seriesId ? await seriesRaidsAfter(tx, raid.seriesId, raid.startsAt) : [];
    const open = listChanges ? await lockCoreRaids(tx, [raid.id, ...later]) : null;
    if (open && !open.delete(raid.id)) throw new RaidStarted();
    const result = await editRoleNumbers(tx, raid.id, value.requirements, async () => {
      const before = await tx.raid.findUniqueOrThrow({ where: { id: raid.id }, select: { name: true, startsAt: true, durationMin: true, locksAt: true } });
      const saved = await tx.raid.update({
        where: { id: raid.id },
        data: { ...fields, ...(detach ? { detached: true } : {}) },
        select: { id: true, name: true, startsAt: true, discordThreadId: true },
      });
      // Reopen atomically with the edit and the partner's redraw, not after commit.
      const reopened = locksAt.getTime() > Date.now()
        ? await tx.raid.updateMany({ where: { id: raid.id, status: 'LOCKED' }, data: { status: 'SCHEDULED', lockedAt: null } })
        : { count: 0 };
      if (reopened.count || before.name !== fields.name || before.startsAt.getTime() !== fields.startsAt.getTime()
        || before.durationMin !== fields.durationMin || before.locksAt.getTime() !== fields.locksAt.getTime()) {
        await queueLinkedPostUpdate(tx, raid.id);
      }
      // A list change refreshes this raid's post with the change; the refresh below follows the rest of the edit.
      if (core) edited = await editCoreList(tx, raid.id, core);
      // Later raids (a detached one too) and the series' list follow, each raid on its own, all in this transaction.
      if (core && open && scope === 'future' && raid.seriesId) edited = [...edited, ...await applySeriesCore(tx, raid.seriesId, open, core)];
      return saved;
    });
    if (checked?.ok) await writeReserveSettings(tx, checked.pair, settings);
    return result;
  }, { isolationLevel: 'ReadCommitted' }).catch((error) => {
    if (error instanceof RaidStarted) return null;
    if (error instanceof ReserveSettingsRefused) return error;
    throw error;
  });
  if (!updated) return NextResponse.json({ error: STARTED }, { status: 409, headers: NO_STORE });
  if (updated instanceof ReserveSettingsRefused) return NextResponse.json({ error: updated.refusal.error }, { status: updated.refusal.status, headers: NO_STORE });
  if (updated.discordThreadId) after(() => enqueue('raid.update', { raidId: raid.id }));
  // Left out, the stored list is still warned about against the new time and numbers.
  const listed = core ?? await coreCandidates(db, (await db.raidCore.findMany({ where: { raidId: raid.id }, select: { characterId: true } })).map((c) => c.characterId));
  const warnings = [...await overlapWarnings(db, { id: raid.id, startsAt: parsed.startsAt, durationMin: value.durationMin }, listed), ...overWarnings(value.requirements, listed), ...edited];
  return NextResponse.json({ id: updated.id, name: updated.name, startsAt: updated.startsAt.toISOString(), warnings }, { headers: NO_STORE });
}

/**
 * DELETE /api/raids/[id] — remove a raid and its sign-ups for good (officers and Raid Leads). Unlike cancel,
 * nothing is announced: the bot takes the #raid-signups post and thread down quietly. A
 * series instance's guild date is remembered on the series so tick does not generate it again.
 */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (!(await canAccessOfficerArea(session))) return NextResponse.json({ error: 'Officers and Raid Leads manage raids.' }, { status: 403, headers: NO_STORE });

  const { id } = await params;
  const raid = await db.raid.findUnique({ where: { id }, select: { id: true, name: true, startsAt: true, seriesId: true, templateId: true, firstNightId: true, sharedReserves: true } });
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  // Loot records are never deleted, so neither is their raid (the foreign key restricts it too).
  if ((await db.lootAward.count({ where: { raidId: raid.id } })) > 0) return NextResponse.json({ error: LOOT_RECORDED }, { status: 409, headers: NO_STORE });

  try {
    await db.$transaction(async (tx) => {
      if (raid.seriesId) {
        const series = await tx.raidSeries.findUnique({ where: { id: raid.seriesId }, select: { weekday: true, startTime: true, skippedDates: true } });
        if (series) {
          const add = skippedDatesFor(raid.startsAt, series).filter((d) => !series.skippedDates.includes(d));
          if (add.length > 0) await tx.raidSeries.update({ where: { id: raid.seriesId }, data: { skippedDates: { push: add } } });
        }
      }
      // Jobs still waiting on this raid have nothing left to act on. RUNNING ones are left to
      // the ack path (lib/outbox.ts): a late raid.post takes its post down again, and any
      // other raid job that fails against the missing raid is closed rather than retried.
      await tx.outboxJob.updateMany({ where: { status: 'PENDING', type: { startsWith: 'raid.' }, payload: { path: ['raidId'], equals: raid.id } }, data: { status: 'DONE', lastError: 'raid deleted' } });
      // A shared pair keeps its picks on the first night. Deleting that night hands them to the follow-up in the same transaction, so nobody loses a reserve.
      // Deleting the follow-up leaves them on the first night, which is alone from then on and counts them for the character brought to it.
      // The pair is read under the reserve lock: a request queued behind the other night's deletion sees it gone and hands nothing to a vanished night.
      // An older pair keeps one set per night, so there is nothing to hand over and its deletion stays independent of reserve work in the tier.
      const linked = raid.sharedReserves && (!!raid.firstNightId || (await tx.raid.count({ where: { firstNightId: raid.id } })) > 0);
      if (linked && raid.templateId) await lockReserveTier(tx, raid.templateId);
      const pair = linked ? await loadPair(raid.id, tx) : null;
      const next = pair?.shared ? pair.nights.find((n) => n.id !== raid.id) ?? null : null;
      const homeId = pair?.homeId ?? raid.id;
      const deletingFirst = homeId === raid.id;
      if (next) {
        // The link is gone after the delete, so each pick is its own night's: it moves as the same row and names the character brought to the surviving night now, a blocked pick included, since the loot log and win limit count it for that character.
        // Locks are taken in the order removeCharacter takes them: the picks first, then the characters. The picks are read after their lock, so a removal that rehomed them first is seen.
        const moved = await tx.$queryRaw<{ id: string; userId: string; characterId: string }[]>`SELECT "id", "userId", "characterId" FROM "Reserve" WHERE "raidId" = ${homeId} ORDER BY "id" FOR UPDATE`;
        const signups = await tx.signup.findMany({ where: { raidId: next.id, userId: { in: [...new Set(moved.map((r) => r.userId))] } }, select: { userId: true, character: { select: { id: true } }, user: { select: { characters: MAIN_CHARACTER } } } });
        const candidates = new Map(signups.map((s) => [s.userId, [characterBrought(s)?.id, s.user.characters[0]?.id].filter((id): id is string => !!id)]));
        const wanted = [...new Set([...candidates.values()].flat())].sort();
        // A key-share lock keeps a character from being removed before the write, and one already gone is skipped; a pick with no such character keeps the one it has.
        const alive = new Set(wanted.length ? (await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Character" WHERE "id" IN (${Prisma.join(wanted)}) ORDER BY "id" FOR KEY SHARE`).map((c) => c.id) : []);
        const rebinds = new Map<string, string[]>();
        const unchanged: string[] = [];
        for (const r of moved) {
          const target = (candidates.get(r.userId) ?? []).find((id) => alive.has(id));
          if (!target || target === r.characterId) unchanged.push(r.id);
          else rebinds.set(target, [...(rebinds.get(target) ?? []), r.id]);
        }
        // Picks already on the surviving night and already under the right character are left alone, so their timestamps and the tier lock's hold time stay as they were.
        if (deletingFirst && unchanged.length) await tx.reserve.updateMany({ where: { id: { in: unchanged } }, data: { raidId: next.id } });
        for (const [characterId, ids] of rebinds) await tx.reserve.updateMany({ where: { id: { in: ids } }, data: deletingFirst ? { raidId: next.id, characterId } : { characterId } });
      }
      await queueLinkedPostUpdate(tx, raid.id);
      // The ids as deleted, not as first read: an ack that stored one in between is kept.
      const gone = await tx.raid.delete({ where: { id: raid.id }, select: { discordThreadId: true, discordMessageId: true, officerThreadId: true } });
      if (gone.discordThreadId || gone.discordMessageId || gone.officerThreadId) {
        await enqueue('raid.delete', { raidId: raid.id, threadId: gone.discordThreadId, messageId: gone.discordMessageId, officerThreadId: gone.officerThreadId }, tx);
      }
    });
  } catch (error) {
    // Another officer deleted it first.
    if ((error as { code?: string }).code === 'P2025') return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
    // Loot was recorded between the check and the delete.
    if ((error as { code?: string }).code === 'P2003') return NextResponse.json({ error: LOOT_RECORDED }, { status: 409, headers: NO_STORE });
    throw error;
  }
  return NextResponse.json({ id: raid.id, name: raid.name, deleted: true }, { headers: NO_STORE });
}
