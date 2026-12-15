import 'server-only';

import { db } from '@/lib/db';
import { Prisma } from '@/lib/generated/prisma/client';
import { answerSignupInTransaction, coreHolds, HoldChanged, HOLD_CHANGED, lockRaidSlots, lockSignup, prepareAnswerSignup, type AnswerPreparation, type RemovedReserve } from '@/lib/character-switch';
import { holdState } from '@/lib/core-hold';
import { lockReserveTier } from '@/lib/loot-blocks';
import { LINKED_NIGHTS, linkedNight } from '@/lib/raid-link';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { placement, type Place } from '@/lib/signup-placement';
import { decideRespond, raidClosed, REASONS, type Actor, type RaidState } from '@/lib/signup-rules';
import { signupCountRole, signupRole } from '@/lib/signup-slots';
import type { CompositionRole, Role } from '@/lib/design/class-colors';
import type { RaidResponse } from '@/lib/raids';

type Tx = Prisma.TransactionClient;
type NightState = RaidState & { startsAt: Date; durationMin: number; cancelledAt: Date | null };
/** Use the actual stored closing time (locksAtFor includes OPEN_UNTIL_START), never an officer override. */
export function bothNightsOpen(first: NightState, other: NightState, now = new Date()): boolean {
  return [first, other].every((night) => !closedNight(night, now, false));
}
function closedNight(night: NightState, now: Date, officerOverride: boolean) {
  const status = night.cancelledAt ? 'CANCELLED' : night.startsAt.getTime() + night.durationMin * 60_000 < now.getTime() ? 'DONE' : night.status;
  return raidClosed({ ...night, status }, now, officerOverride);
}

export type BothNightResult = {
  raidId: string; name: string; startsAt: string;
  outcome: 'saved' | 'unchanged' | 'skipped'; reason: null | 'closed' | 'refused'; message: string | null;
  place: Place | null; placement: string | null;
  removedReserves: Omit<RemovedReserve, 'itemId'>[];
  response: RaidResponse | null; previousResponse: RaidResponse | null;
  characterId: string | null; role: Role | CompositionRole | null;
};
export type BothNightsResult =
  | { kind: 'not_found' }
  | { kind: 'not_linked' }
  | { kind: 'needs_confirm'; reason: string; overlap?: true }
  | { kind: 'refused'; reason: string }
  | { kind: 'results'; results: BothNightResult[] };
export type BothNightsInput = {
  raidId: string; userId: string; actor: Actor; response: RaidResponse;
  source: 'WEB' | 'DISCORD'; reason?: string | null; setByUserId?: string | null;
  officerOverride?: boolean; confirmed?: boolean;
  /** Runs for every typed reply, inside the same transaction (including go-aheads for replay). */
  complete?: (tx: Tx, result: BothNightsResult) => Promise<void>;
};
const NIGHT = {
  id: true, name: true, startsAt: true, durationMin: true, cancelledAt: true,
  status: true, locksAt: true, templateId: true, discordThreadId: true, ...LINKED_NIGHTS,
} as const;
const RESPONSE = { accept: 'ACCEPT', tentative: 'TENTATIVE', absent: 'ABSENT' } as const;
const signupState = async (tx: Tx, raidId: string, userId: string) => {
  const row = await tx.signup.findUnique({ where: { raidId_userId: { raidId, userId } }, include: { character: { select: MAIN_CHARACTER.select }, user: { select: { rank: true, characters: MAIN_CHARACTER } } } });
  const character = row && characterBrought(row);
  const response = row?.response?.toLowerCase() as RaidResponse | undefined;
  const hold = (await coreHolds(tx, raidId)).find((h) => h.userId === userId);
  const core = hold ? { characterName: hold.characterName, state: holdState(hold, row && { userId, response: response ?? null, characterId: character?.id ?? null }) } : null;
  const role = row ? signupCountRole(row.chosenRole, character) : null;
  const { standbyAllowed } = await tx.raid.findUniqueOrThrow({ where: { id: raidId }, select: { standbyAllowed: true } });
  return {
    response: response ?? null, characterId: character?.id ?? null, role,
    ...placement({ standing: row?.standing ?? 'BENCH', response: response ?? null, role: signupRole(row?.chosenRole ?? null, character), rank: row?.user.rank ?? null, movedOffAt: row?.movedOffAt ?? null, standbyAllowed }, core),
  };
};

/**
 * Each night follows the ordinary answer rules. Prelock the entire pair in global lock order,
 * reread the link under row locks, prepare BOTH before writing, then execute sequentially.
 * Callers validate their surface's allowed answers; this function never chooses HTTP statuses.
 */
export async function answerBothNights(input: BothNightsInput): Promise<BothNightsResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        const finish = async (result: BothNightsResult) => { await input.complete?.(tx, result); return result; };
        const requested = await tx.raid.findUnique({ where: { id: input.raidId }, select: NIGHT });
        if (!requested) return finish({ kind: 'not_found' });
        const partner = linkedNight(requested);
        if (!partner) return finish({ kind: 'not_linked' });
        const ids = [requested.id, partner.id].sort();
        for (const id of ids) await lockSignup(tx, id, input.userId);
        const discovered = await tx.raid.findMany({ where: { id: { in: ids } }, select: NIGHT });
        for (const tier of [...new Set(discovered.flatMap((r) => r.templateId ? [r.templateId] : []))].sort()) await lockReserveTier(tx, tier);
        try {
          for (const id of ids) await lockRaidSlots(tx, id);
        } catch (error) {
          // findUniqueOrThrow can see a raid deleted since discovery; it does not abort PostgreSQL.
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
          return finish(await tx.raid.count({ where: { id: input.raidId } }) ? { kind: 'not_linked' } : { kind: 'not_found' });
        }
        for (const id of ids) await tx.$queryRaw`SELECT "id" FROM "Raid" WHERE "id" = ${id} FOR UPDATE`;
        const nights = await tx.raid.findMany({ where: { id: { in: ids } }, select: NIGHT, orderBy: [{ startsAt: 'asc' }, { id: 'asc' }] });
        const current = nights.find((r) => r.id === input.raidId);
        if (!current) return finish({ kind: 'not_found' });
        if (nights.length !== 2 || linkedNight(current)?.id !== partner.id) return finish({ kind: 'not_linked' });
        // A template edit could otherwise make prepare acquire a new reserve lock after slot locks.
        if (nights.some((n) => n.templateId !== discovered.find((r) => r.id === n.id)?.templateId)) throw new HoldChanged();
        const before = await Promise.all(nights.map((night) => signupState(tx, night.id, input.userId)));
        const preparations: (AnswerPreparation | null)[] = [];
        for (const [index, night] of nights.entries()) {
          const stop = closedNight(night, new Date(), input.officerOverride === true);
          if (stop) { preparations.push(stop); continue; }
          // Repeated answers must not reset queue position, rewrite audit fields or bring a default.
          if (input.response === 'accept' && before[index].response === 'accept') { preparations.push(null); continue; }
          preparations.push(await prepareAnswerSignup(tx, {
            raid: night, userId: input.userId, actor: input.actor, characterId: null,
            keepCharacter: !input.officerOverride && before[index].response !== null, notOwned: 'That character is no longer available.',
            officerOverride: input.officerOverride,
            goAhead: input.officerOverride ? undefined : { confirmed: input.confirmed === true },
            decide: () => decideRespond(input.actor, night, input.response, new Date(), input.officerOverride === true),
            fields: (outcome) => ({ response: RESPONSE[outcome.response], source: input.source, reason: outcome.response === 'absent' ? input.reason ?? null : null, setByUserId: input.setByUserId ?? null }),
          }));
        }
        const warnings = preparations.flatMap((p, i) => p && !p.ok && p.needsConfirm ? [{ text: `${nights[i].name}: ${p.reason}`, overlap: p.overlap }] : []);
        if (warnings.length) return finish({ kind: 'needs_confirm', reason: warnings.map((w) => w.text).join('\n'), ...(warnings.some((w) => w.overlap) && { overlap: true as const }) });
        const results: BothNightResult[] = [];
        for (const [index, night] of nights.entries()) {
          const prepared = preparations[index];
          const saved = prepared?.ok ? await answerSignupInTransaction(tx, prepared) : prepared;
          const skipped = saved && !saved.ok;
          const now = skipped || !saved ? before[index] : await signupState(tx, night.id, input.userId);
          const closed = skipped && ([REASONS.cancelled, REASONS.done, REASONS.started, REASONS.locked].includes(saved.reason) || closedNight(night, new Date(), input.officerOverride === true));
          results.push({
            raidId: night.id, name: night.name, startsAt: night.startsAt.toISOString(),
            outcome: skipped ? 'skipped' : saved ? 'saved' : 'unchanged',
            reason: skipped ? (closed ? 'closed' : 'refused') : null,
            message: skipped ? saved.reason : null, previousResponse: before[index].response, ...now,
            removedReserves: saved?.ok ? saved.removed.map(({ kind, itemName, reason }) => ({ kind, itemName, reason })) : [],
          });
        }
        return finish({ kind: 'results', results });
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      if (!(error instanceof HoldChanged)) throw error;
      if (attempt < 3) continue;
      // Normally impossible under prelocks, but keeps the single-answer retry rule.
      return db.$transaction(async (tx) => {
        const result: BothNightsResult = { kind: 'refused', reason: HOLD_CHANGED };
        await input.complete?.(tx, result);
        return result;
      });
    }
  }
}
