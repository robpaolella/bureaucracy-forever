/**
 * The loot log's view of this raid's awards between a save and the page refresh that
 * brings it back from the server. Pure, so the merge is unit-tested.
 */
import type { HrAward, LootMethod, RaidAward } from '@/lib/loot-rules';

export type LoggedAward = RaidAward & { id: string };
export type LoggedHr = HrAward & { id: string };
/** A record saved in this tab. */
export type LocalAward = LoggedAward & { characterId: string | null; method: LootMethod };

/**
 * Merge pending awards and remove locally voided ones so both reserve-win methods
 * affect the win limit immediately.
 */
export function mergeAwards(
  server: readonly LoggedAward[],
  serverHr: readonly LoggedHr[],
  local: readonly LocalAward[],
  voided: ReadonlySet<string>,
): { raidAwards: LoggedAward[]; hrAwards: HrAward[] } {
  const known = new Set(server.map((a) => a.id));
  const knownHr = new Set(serverHr.map((a) => a.id));
  const fresh = local.filter((a) => !voided.has(a.id));
  return {
    raidAwards: [...server.filter((a) => !voided.has(a.id)), ...fresh.filter((a) => !known.has(a.id))],
    hrAwards: [
      ...serverHr.filter((a) => !voided.has(a.id)),
      ...fresh.flatMap((a) => ((a.method === 'HR' || a.method === 'SR') && a.characterId && !knownHr.has(a.id) ? [{ id: a.id, characterId: a.characterId, itemId: a.itemId }] : [])),
    ],
  };
}
