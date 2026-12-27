import 'server-only';

import { db } from '@/lib/db';
import { Prisma } from '@/lib/generated/prisma/client';
import { lockRaidSlots } from '@/lib/character-switch';
import { coreCandidates, coreListError, editCoreList, overlapWarnings, overWarnings, sameCoreList, type CoreWarning } from '@/lib/core-list';
import { lockReserveTier } from '@/lib/loot-blocks';
import { membersOverCount, overCountMessage } from '@/lib/reserve-pair';
import { enqueue } from '@/lib/outbox';
import { editRoleNumbers } from '@/lib/raid-edit';
import { LINKED_NIGHTS, linkedNight, raidLinkEditError } from '@/lib/raid-link';
import { raidDate, lockInError, lockMinutesFor, lockOffsetMinutes, locksAtFor, neededError, parseRaidInput, toComposition } from '@/lib/raids';
import { instanceName, raidNameError } from '@/lib/series';
import { GUILD_TIMEZONE } from '@/lib/config';

export const NO_LONGER_LINKED = 'This raid is no longer linked. Save the changes to this night only.';
export type EditNightResult = {
  raidId: string; name: string; startsAt: string; outcome: 'saved' | 'unchanged' | 'skipped';
  reason: null | 'closed' | 'refused'; message: string | null; warnings: CoreWarning[];
};
const NIGHT = {
  id: true, name: true, templateId: true, titleAddition: true, startsAt: true, durationMin: true,
  locksAt: true, lockInHours: true, notes: true, requirements: true, reservesAllowed: true, reserveCount: true, sharedReserves: true, standbyAllowed: true,
  cancelledAt: true, status: true, discordThreadId: true, template: { select: { name: true, size: true } }, ...LINKED_NIGHTS,
} as const;
type Night = Prisma.RaidGetPayload<{ select: typeof NIGHT }>;
class EditRefusal extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/** Linked edits share one transaction, tier → all slot locks → all rows, each in id order.
 * Build both proposals before writing: a refusal skips only that night, but an invalid pair
 * refuses the entire save. The touched mask is read under these locks, never from the form's
 * stale snapshot, and is the only information copied to the partner.
 */
export async function editLinkedNights(raidId: string, body: Record<string, unknown>) {
  try {
    return await db.$transaction(async (tx) => {
      const discovered = await tx.raid.findUnique({ where: { id: raidId }, select: NIGHT });
      if (!discovered) throw new EditRefusal('No such raid.', 404);
      const partner = linkedNight(discovered);
      if (!partner && body.scope === 'both') throw new EditRefusal(NO_LONGER_LINKED);
      const ids = [raidId, ...(partner ? [partner.id] : [])].sort();
      const beforeLocks = await tx.raid.findMany({ where: { id: { in: ids } }, select: NIGHT });
      for (const tier of [...new Set(beforeLocks.flatMap((r) => r.templateId ? [r.templateId] : []))].sort()) await lockReserveTier(tx, tier);
      for (const id of ids) {
        // A concurrent delete can remove the partner before its advisory lock is won.
        try { await lockRaidSlots(tx, id); }
        catch (error) {
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
        }
      }
      for (const id of ids) await tx.$queryRaw`SELECT id FROM "Raid" WHERE id = ${id} FOR NO KEY UPDATE`;
      const nights = await tx.raid.findMany({ where: { id: { in: ids } }, select: NIGHT, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }] });
      const current = nights.find((r) => r.id === raidId);
      if (!current) throw new EditRefusal('No such raid.', 404);
      const other = nights.find((r) => r.id === linkedNight(current)?.id);
      if (partner && (!other || other.id !== partner.id)) throw new EditRefusal(NO_LONGER_LINKED);
      if (!other && body.scope === 'both') throw new EditRefusal(NO_LONGER_LINKED);
      // Linked raids have immutable templates. Do not acquire a new tier lock out of order.
      if (nights.some((r) => r.templateId !== beforeLocks.find((n) => n.id === r.id)?.templateId)) throw new EditRefusal('This raid changed while you were editing. Open Edit raid again.');
      if (typeof body.templateId === 'string' && body.templateId !== current.templateId) throw new EditRefusal("A raid's template can't be changed. Delete it and schedule it again.");
      const parsed = parseRaidInput({ ...body, templateId: current.templateId });
      if (!parsed.ok) throw new EditRefusal(parsed.error);
      const { value } = parsed;
      const core = value.core ? await coreCandidates(tx, value.core) : null;
      const coreError = core && coreListError(value.core!, core);
      if (coreError) throw new EditRefusal(coreError);
      const storedCore = await tx.raidCore.findMany({ where: { raidId }, select: { characterId: true } });
      // A shared pair's reserve switch and count belong to the pair: saving either never asks "both nights or this one", and a "this night" save still sets both.
      const pairWide = !!other && current.sharedReserves;
      const touched = {
        titleAddition: value.titleAddition !== undefined && value.titleAddition !== current.titleAddition,
        durationMin: value.durationMin !== current.durationMin,
        requirements: JSON.stringify(value.requirements) !== JSON.stringify(toComposition(current.requirements)),
        notes: (value.notes || null) !== current.notes,
        reservesAllowed: !pairWide && value.reservesAllowed !== undefined && value.reservesAllowed !== current.reservesAllowed,
        reserveCount: !pairWide && value.reserveCount !== undefined && value.reserveCount !== current.reserveCount,
        standbyAllowed: value.standbyAllowed !== undefined && value.standbyAllowed !== current.standbyAllowed,
        closeBeforeStart: value.closeBeforeStart !== undefined && value.closeBeforeStart !== (current.locksAt.getTime() !== current.startsAt.getTime()),
        lockInHours: value.lockInHours !== undefined && value.lockInHours !== current.lockInHours,
        core: !!core && !sameCoreList(value.core!, storedCore.map((c) => c.characterId)),
      };
      const shared = Object.values(touched).some(Boolean);
      if (other && shared && body.scope !== 'both' && body.scope !== 'this') throw new EditRefusal('Choose whether to change both nights or this night only.');
      if (body.scope !== undefined && body.scope !== 'both' && body.scope !== 'this') throw new EditRefusal('Choose whether to change both nights or this night only.');
      const pairAllowed = pairWide && value.reservesAllowed !== undefined && value.reservesAllowed !== current.reservesAllowed ? value.reservesAllowed : undefined;
      const pairCount = pairWide && value.reserveCount !== undefined && value.reserveCount !== current.reserveCount ? value.reserveCount : undefined;
      if (pairCount !== undefined && pairCount < current.reserveCount) {
        const over = await membersOverCount(tx, [nights[0].id], pairCount);
        if (over.length > 0) throw new EditRefusal(overCountMessage(over, pairCount), 409);
      }
      const targets = body.scope === 'both' && shared ? nights : [current];
      const proposals = targets.map((night) => {
        const startsAt = night.id === raidId ? parsed.startsAt : night.startsAt;
        const addition = touched.titleAddition ? value.titleAddition! : night.titleAddition;
        const durationMin = touched.durationMin ? value.durationMin : night.durationMin;
        const requirements = touched.requirements ? value.requirements : toComposition(night.requirements);
        const lockInHours = touched.lockInHours ? value.lockInHours! : night.lockInHours;
        const locksAt = locksAtFor(startsAt, lockMinutesFor(touched.closeBeforeStart ? value.closeBeforeStart : undefined, lockOffsetMinutes(night.startsAt, night.locksAt)));
        const fields = {
          name: instanceName(night.template!.name, startsAt, addition), titleAddition: addition,
          startsAt, durationMin, requirements, locksAt, lockInHours,
          notes: touched.notes ? value.notes || null : night.notes,
          reservesAllowed: touched.reservesAllowed ? value.reservesAllowed! : night.reservesAllowed,
          reserveCount: touched.reserveCount ? value.reserveCount! : night.reserveCount,
          standbyAllowed: touched.standbyAllowed ? value.standbyAllowed! : night.standbyAllowed,
        };
        const closed = night.cancelledAt !== null || night.status === 'CANCELLED' || night.status === 'DONE' || night.startsAt.getTime() + night.durationMin * 60_000 < Date.now();
        const refusal = closed ? (night.cancelledAt || night.status === 'CANCELLED' ? 'it was cancelled while you were editing.' : 'it has ended.')
          : startsAt.getTime() + durationMin * 60_000 < Date.now() ? 'That start is already in the past.'
          : neededError(requirements, night.template!.size) || raidNameError(night.template!.name, addition, startsAt) || lockInError(startsAt, locksAt, lockInHours);
        const changed = fields.name !== night.name || fields.titleAddition !== night.titleAddition || startsAt.getTime() !== night.startsAt.getTime()
          || durationMin !== night.durationMin || JSON.stringify(requirements) !== JSON.stringify(toComposition(night.requirements))
          || locksAt.getTime() !== night.locksAt.getTime() || lockInHours !== night.lockInHours || fields.notes !== night.notes
          || fields.reservesAllowed !== night.reservesAllowed || fields.reserveCount !== night.reserveCount || fields.standbyAllowed !== night.standbyAllowed;
        return { night, fields, refusal, closed, changed };
      });
      const effective = (night: Night) => proposals.find((p) => p.night.id === night.id && !p.refusal)?.fields ?? night;
      if (other) {
        const first = current.firstNight ? other : current;
        const follow = first.id === current.id ? other : current;
        const dateChanged = proposals.some((p) => !p.refusal && p.fields.startsAt.getTime() !== p.night.startsAt.getTime());
        const lengthChanged = proposals.some((p) => !p.refusal && p.fields.durationMin !== p.night.durationMin);
        if (dateChanged || lengthChanged) {
          const error = raidLinkEditError(effective(first), effective(follow), raidId === follow.id, dateChanged);
          if (error) throw new EditRefusal(error);
        }
      }
      // Without a shared-field change the old single-night reply/refusal contract stays intact.
      const scoped = !!other && shared;
      if (!scoped && proposals[0].refusal) {
        const ended = current.startsAt.getTime() + current.durationMin * 60_000 < Date.now();
        throw new EditRefusal(proposals[0].closed ? (!ended && current.cancelledAt ? 'Restore the raid before editing it.' : 'This raid has already happened.') : proposals[0].refusal, proposals[0].closed ? 409 : 400);
      }
      // Older pairs keep one set per night, so each night judges its own picks against its own old and new limit.
      for (const p of proposals) {
        if (pairWide || p.refusal || p.fields.reserveCount >= p.night.reserveCount) continue;
        const over = await membersOverCount(tx, [p.night.id], p.fields.reserveCount);
        if (over.length > 0) throw new EditRefusal(overCountMessage(over, p.fields.reserveCount, raidDate(p.night.startsAt.toISOString())), 409);
      }
      // The pair's shared settings follow the edit only when the requested night's own edit stands; a skipped night writes none.
      const requested = proposals.find((p) => p.night.id === raidId);
      const pairData = requested?.refusal ? {} : { ...(pairAllowed === undefined ? {} : { reservesAllowed: pairAllowed }), ...(pairCount === undefined ? {} : { reserveCount: pairCount }) };
      const pairChanged = Object.keys(pairData).length > 0;
      const results: EditNightResult[] = [];
      // One refresh per posted night: it changed itself, or its partner did (SYNC-SPEC §5).
      const refresh = new Set<string>();
      for (const { night, fields, refusal, closed, changed } of proposals) {
        let warnings: CoreWarning[] = [];
        let listChanges = false;
        if (!refusal && touched.core) {
          const stored = await tx.raidCore.findMany({ where: { raidId: night.id }, select: { characterId: true } });
          listChanges = !sameCoreList(value.core!, stored.map((c) => c.characterId));
        }
                if (!refusal && (changed || listChanges)) {
          await editRoleNumbers(tx, night.id, fields.requirements, async () => {
            await tx.raid.update({ where: { id: night.id }, data: fields });
            if (fields.locksAt.getTime() > Date.now()) await tx.raid.updateMany({ where: { id: night.id, status: 'LOCKED' }, data: { status: 'SCHEDULED', lockedAt: null } });
            if (listChanges) warnings = await editCoreList(tx, night.id, core!, new Date(), false);
          });
          for (const n of nights) if (n.discordThreadId) refresh.add(n.id);
        }
        if (!refusal) {
          const listed = touched.core ? core! : await coreCandidates(tx, (await tx.raidCore.findMany({ where: { raidId: night.id }, select: { characterId: true } })).map((c) => c.characterId));
          warnings = [...await overlapWarnings(tx, { id: night.id, startsAt: fields.startsAt, durationMin: fields.durationMin }, listed), ...overWarnings(fields.requirements, listed), ...warnings];
        }
        const day = new Intl.DateTimeFormat('en-US', { timeZone: GUILD_TIMEZONE, weekday: 'long' }).format(night.startsAt);
        results.push({
          raidId: night.id, name: refusal ? night.name : fields.name, startsAt: (refusal ? night.startsAt : fields.startsAt).toISOString(),
          outcome: refusal ? 'skipped' : changed || listChanges || pairChanged ? 'saved' : 'unchanged', reason: refusal ? closed ? 'closed' : 'refused' : null,
          message: refusal ? `${day} wasn't changed: ${refusal.charAt(0).toLowerCase()}${refusal.slice(1)}` : null, warnings,
        });
      }
      // Written once, after every night's own edit, so a night's stale copy of a pair setting can never put the old value back.
      if (pairChanged) await tx.raid.updateMany({ where: { id: { in: nights.map((n) => n.id) } }, data: pairData });
      // A pair-wide setting redraws both posts, whichever night the scope reached.
      if (pairChanged) for (const n of nights) if (n.discordThreadId) refresh.add(n.id);
      for (const id of [...refresh].sort()) await enqueue('raid.update', { raidId: id }, tx);
      results.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.raidId.localeCompare(b.raidId));
      const own = results.find((r) => r.raidId === raidId)!;
      return { status: 200, body: { id: own.raidId, name: own.name, startsAt: own.startsAt, warnings: own.warnings, ...(scoped ? { results } : {}) } };
    }, { isolationLevel: 'ReadCommitted' });
  } catch (error) {
    if (error instanceof EditRefusal) return { status: error.status, body: { error: error.message } };
    throw error;
  }
}
