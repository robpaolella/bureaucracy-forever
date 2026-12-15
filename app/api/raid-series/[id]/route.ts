import { NextResponse } from 'next/server';
import { lockRaidSlots } from '@/lib/character-switch';
import { checkedCoreList, editSeriesCore, overWarnings, sameCoreList, seriesOverlapWarnings, type CoreCandidate, type CoreWarning } from '@/lib/core-list';
import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import { lockReserveTier } from '@/lib/loot-blocks';
import { enqueue } from '@/lib/outbox';
import { editRoleNumbers } from '@/lib/raid-edit';
import { parseSeriesInput } from '@/lib/raid-series-rules';
import { locksAtFor, parseRequirements } from '@/lib/raids';
import { instanceName, occurrenceInWeekOf, raidNameError } from '@/lib/series';
import { generateInstances, rosterUserIds } from '@/lib/tick';
import { jsonBody, NO_STORE, requireOfficerOrRaidLead } from '../../_officer';

/** The new tier plus each distinct old tier of the raids, sorted by id; none when no raid changes tier. */
function tiersToLock(raids: { templateId: string | null }[], newTier: string): string[] {
  if (!raids.some((raid) => raid.templateId !== newTier)) return [];
  const tiers = new Set([newTier, ...raids.flatMap((raid) => (raid.templateId ? [raid.templateId] : []))]);
  return [...tiers].sort();
}

/**
 * PATCH /api/raid-series/:id — "this and future raids" (SYNC-SPEC §9.3). The series changes,
 * and every future instance that was not edited on its own moves with it, in place: same
 * guild week, the new weekday and time, the new length, notes, template and title addition. Sign-ups stay,
 * links stay, and a posted instance gets a `raid.update` so its Discord post follows. New
 * dates the rule now covers are generated at once. New role numbers follow the template: a raised
 * one fills its new slots, a lowered one moves nobody (SYNC-SPEC §7). `{ active: false }` deactivates: future
 * unposted instances are removed (the modal says so); posted ones stay to be cancelled one
 * by one.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { id } = await params;
  const existing = await db.raidSeries.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: 'No such series.' }, { status: 404, headers: NO_STORE });
  const body = (await jsonBody(request)) as Record<string, unknown> | null;
  const merged = { ...existing, notes: existing.notes ?? '', ...(body ?? {}) };
  const parsed = parseSeriesInput(merged);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  const { core: coreIds, ...value } = parsed.value;
  const template = await db.raidTemplate.findUnique({ where: { id: value.templateId }, select: { id: true, name: true, requirements: true, active: true } });
  if (!template || !template.active) return NextResponse.json({ error: 'Pick an active template.' }, { status: 400, headers: NO_STORE });
  // Every save that keeps the series on renames its raids, so the title must fit; switching it off never fails on its title.
  const tooLong = value.active ? raidNameError(template.name, value.titleAddition) : null;
  if (tooLong) return NextResponse.json({ error: tooLong }, { status: 400, headers: NO_STORE });

  // A core list in the series form counts as "This and future raids", from the next raid that hasn't started (decision 12).
  let core: CoreCandidate[] | null = null;
  let coreChanged = false;
  if (coreIds) {
    const checked = await checkedCoreList(db, coreIds);
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400, headers: NO_STORE });
    core = checked.list;
    const stored = await db.raidSeriesCore.findMany({ where: { seriesId: id }, select: { characterId: true } });
    coreChanged = !sameCoreList(coreIds, stored.map((c) => c.characterId));
  }

  const now = new Date();
  // One transaction for the series and every raid whose list changes: a failure on one raid changes nothing.
  let edited: CoreWarning[] = [];
  if (core && coreChanged) {
    const next = core;
    edited = await db.$transaction(async (tx) => {
      await tx.raidSeries.update({ where: { id }, data: value });
      // Each changed posted raid, a detached or locked one too, gets its refresh here, with its change.
      return editSeriesCore(tx, id, now, next, now);
    }, { isolationLevel: 'ReadCommitted' });
  } else {
    await db.raidSeries.update({ where: { id }, data: value });
  }
  // Warnings only come with a list in the body; the reply never depends on them.
  const warnings = async (): Promise<CoreWarning[]> => {
    if (!core) return [];
    return [...await seriesOverlapWarnings(db, id, core, now), ...overWarnings(parseRequirements(template.requirements), core), ...edited];
  };

  if (!value.active) {
    const gone = await db.raid.deleteMany({ where: { seriesId: id, status: 'SCHEDULED', startsAt: { gt: now }, postedAt: null, detached: false, lootAwards: { none: {} } } });
    return NextResponse.json({ id, moved: 0, dropped: gone.count, generated: 0, warnings: await warnings() }, { headers: NO_STORE });
  }

  // Move the instances the rule still owns. One that would land in the past, or on an
  // instant another instance already holds, is left where it is.
  const ownedWhere = { seriesId: id, status: 'SCHEDULED', startsAt: { gt: now }, detached: false } as const;
  const ownedSelect = { id: true, startsAt: true, discordThreadId: true, templateId: true } as const;
  const numbers = parseRequirements(template.requirements);
  const requirements = numbers as unknown as Prisma.InputJsonValue;
  const moveData = (startsAt: Date) => ({
    name: instanceName(template.name, startsAt, value.titleAddition),
    titleAddition: value.titleAddition,
    startsAt,
    locksAt: locksAtFor(startsAt, value.lockMinutesBefore),
    durationMin: value.durationMin,
    lockInHours: value.lockInHours,
    notes: value.notes || null,
    requirements,
    templateId: template.id,
  });
  const preview = await db.raid.findMany({ where: ownedWhere, select: ownedSelect });
  let moved = 0;
  if (!preview.some((raid) => raid.templateId !== template.id)) {
    for (const raid of preview) {
      const startsAt = occurrenceInWeekOf(raid.startsAt, value);
      if (startsAt.getTime() <= now.getTime()) continue;
      try {
        // A raised role number fills in the same transaction as the move (SYNC-SPEC §7).
        await db.$transaction((tx) => editRoleNumbers(tx, raid.id, numbers, () => tx.raid.update({ where: { id: raid.id }, data: moveData(startsAt) })), { isolationLevel: 'ReadCommitted' });
      } catch (error) {
        if ((error as { code?: string }).code === 'P2002') continue;
        throw error;
      }
      moved += 1;
      if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id });
    }
  } else {
    // The tier changes, so the moves take the lock of every tier involved (#236), in id order
    // so two opposite edits cannot deadlock. The raids are read again once the locks are held;
    // if a concurrent change added a tier we do not hold, release and lock again.
    let held = tiersToLock(preview, template.id);
    for (;;) {
      const outcome = await db.$transaction(async (tx) => {
        for (const tier of held) await lockReserveTier(tx, tier);
        // Every raid's slot lock, by id, before any row changes (lockRaidSlots).
        const owned = await tx.raid.findMany({ where: ownedWhere, select: ownedSelect, orderBy: { id: 'asc' } });
        for (const raid of owned) await lockRaidSlots(tx, raid.id);
        const needed = tiersToLock(owned, template.id);
        if (needed.some((tier) => !held.includes(tier))) return { retry: needed, count: null };
        let count = 0;
        for (const raid of owned) {
          const startsAt = occurrenceInWeekOf(raid.startsAt, value);
          if (startsAt.getTime() <= now.getTime()) continue;
          // A unique violation aborts the whole transaction, so a collision rolls back to a savepoint.
          await tx.$executeRaw`SAVEPOINT series_move`;
          try {
            await editRoleNumbers(tx, raid.id, numbers, () => tx.raid.update({ where: { id: raid.id }, data: moveData(startsAt) }));
          } catch (error) {
            if ((error as { code?: string }).code !== 'P2002') throw error;
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT series_move`;
            continue;
          }
          await tx.$executeRaw`RELEASE SAVEPOINT series_move`;
          count += 1;
          if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id }, tx);
        }
        return { retry: null, count };
      }, { isolationLevel: 'ReadCommitted' });
      if (outcome.retry === null) { moved = outcome.count; break; }
      held = outcome.retry;
    }
  }
  const generated = await generateInstances(now, await rosterUserIds(), id);
  return NextResponse.json({ id, moved, dropped: 0, generated, warnings: await warnings() }, { headers: NO_STORE });
}

/**
 * DELETE /api/raid-series/:id — remove a series for good (officers). Like deactivating, its
 * future unposted instances go; posted and past raids stay on the calendar as one-off raids
 * (their seriesId is cleared by the relation). Frees its template to be deleted.
 */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOfficerOrRaidLead();
  if ('deny' in auth) return auth.deny;
  const { id } = await params;
  const now = new Date();
  try {
    const dropped = await db.$transaction(async (tx) => {
      const gone = await tx.raid.deleteMany({ where: { seriesId: id, status: 'SCHEDULED', startsAt: { gt: now }, postedAt: null, detached: false, lootAwards: { none: {} } } });
      await tx.raidSeries.delete({ where: { id } });
      return gone.count;
    });
    return NextResponse.json({ id, dropped }, { headers: NO_STORE });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2025') return NextResponse.json({ error: 'No such series.' }, { status: 404, headers: NO_STORE });
    throw error;
  }
}
