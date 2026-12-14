import 'server-only';

/**
 * The characters an officer can pick as a raid's core members (decision 12; design 613): every
 * Raider, Raid Lead, Trial and Officer character, plus any already core, each with the notes the picker
 * shows. The notes mirror the warnings a save replies with (lib/core-list.ts), shown before saving.
 */
import { coreCandidates, overlapWarnings, removalEffect, type CoreCandidate } from '@/lib/core-list';
import { holdState, type CoreHold } from '@/lib/core-hold';
import { slotRows, type SlotRow } from '@/lib/character-switch';
import { db } from '@/lib/db';
import { CLASS_COLORS, type Role, type WowClass } from '@/lib/design/class-colors';
import { isRaider } from '@/lib/signup-slots';

export type CoreNote = { tone: 'warn' | 'stop' | 'muted'; text: string };
export type CoreOption = {
  id: string;
  name: string;
  wowClass: WowClass;
  spec: string;
  role: Role;
  /** The owner's Discord name; one character per owner can be core. */
  member: string;
  userId: string;
  rank: 'officer' | 'raid_lead' | 'raider' | 'trial' | 'social';
  /** Already on this raid's core list. */
  core: boolean;
  /** Its owner can still sign up for raids (a member or officer in the guild); a saved core that is not stays listed only so it can be unticked. */
  eligible: boolean;
  /** Taking it off moves a Tentative member to stand-by, so the picker asks first. */
  removalMovesToStandby: boolean;
  notes: CoreNote[];
};
export type CoreOptions = { characters: CoreOption[]; /** The raid's own roster lock-in, when a raid was named. */ lockInHours: number | null };

const ANSWERED = { accept: 'Accepted', tentative: 'Tentative' } as const;

/** ", a Shadow Priest" (or "an Arms Warrior"), or nothing when the class or spec is unknown. */
function brought(row: SlotRow): string {
  if (!row.characterClass || !row.characterSpec) return '';
  const label = `${row.characterSpec} ${CLASS_COLORS[row.characterClass].label}`;
  return `, ${/^[aeiou]/i.test(label) ? 'an' : 'a'} ${label}`;
}

/** What the member's sign-up says about picking `character` for this raid, or null when it says nothing. */
export function signupNote(character: { id: string; name: string }, row: SlotRow | null, isCore: boolean): CoreNote | null {
  if (!row || row.response === null) return null;
  if (row.response === 'absent') return { tone: 'stop', text: 'Declined this raid. Stays declined unless they accept.' };
  if (row.characterId !== character.id) return { tone: 'warn', text: `Signed up with ${row.characterName ?? 'another character'}${row.characterName ? brought(row) : ''}. Holds no core slot unless they switch to ${character.name} before lock-in.` };
  if (row.standing === 'BENCH' && !isCore) return { tone: 'muted', text: `${ANSWERED[row.response]} and on stand-by. Adding them gives them a slot.` };
  return null;
}

export const INELIGIBLE_NOTE: CoreNote = { tone: 'warn', text: 'Can no longer sign up for raids. Untick to remove them.' };

/**
 * `raidId` reads that raid's core list, lock-in and sign-ups; `when` overrides its time for the overlap check;
 * `seriesId` adds that series' own saved core characters, read here and never taken from the caller.
 */
export async function loadCoreOptions(raidId: string | null, when: { startsAt: Date; durationMin: number } | null, seriesId: string | null = null): Promise<CoreOptions | null> {
  const raid = raidId
    ? await db.raid.findUnique({ where: { id: raidId }, select: { id: true, startsAt: true, durationMin: true, lockInHours: true, core: { select: { characterId: true, releasedAt: true } } } })
    : null;
  if (raidId && !raid) return null;
  const series = seriesId ? await db.raidSeries.findUnique({ where: { id: seriesId }, select: { core: { select: { characterId: true } } } }) : null;
  if (seriesId && !series) return null;
  const coreIds = [...(raid?.core.map((c) => c.characterId) ?? []), ...(series?.core.map((c) => c.characterId) ?? [])];
  const found = await db.character.findMany({
    where: { OR: [{ user: { rank: { in: ['RAIDER', 'RAID_LEAD', 'TRIAL', 'OFFICER'] }, role: { not: 'SOCIAL' }, inGuild: true } }, { id: { in: coreIds } }] },
    select: { id: true, name: true, userId: true, class: true, spec: true, raidRole: true, user: { select: { discordName: true, rank: true, role: true, inGuild: true } } },
    orderBy: { name: 'asc' },
  });
  const candidates: CoreCandidate[] = await coreCandidates(db, found.map((c) => c.id));
  const at = when ?? (raid ? { startsAt: raid.startsAt, durationMin: raid.durationMin } : null);
  const overlaps = at ? await overlapWarnings(db, { id: raid?.id, ...at }, candidates) : [];
  const rows = raid ? await slotRows(db, raid.id) : [];
  const released = new Map((raid?.core ?? []).map((c) => [c.characterId, c.releasedAt]));
  const characters: CoreOption[] = found.map((c) => {
    const isCore = released.has(c.id);
    const row = rows.find((r) => r.userId === c.userId) ?? null;
    const hold: CoreHold = { userId: c.userId, characterId: c.id, role: c.raidRole.toLowerCase() as Role, releasedAt: released.get(c.id) ?? null };
    const eligible = c.user.role !== 'SOCIAL' && c.user.inGuild;
    const notes = [eligible ? null : INELIGIBLE_NOTE, signupNote(c, row, isCore), ...overlaps.filter((o) => o.kind === 'overlap' && o.characterId === c.id).map((o) => ({ tone: 'warn' as const, text: o.message }))].filter((n): n is CoreNote => n !== null);
    return {
      id: c.id,
      name: c.name,
      wowClass: c.class.toLowerCase() as WowClass,
      spec: c.spec,
      role: hold.role as Role,
      member: c.user.discordName,
      userId: c.userId,
      rank: isRaider(c.user.rank) ? (c.user.rank.toLowerCase() as 'officer' | 'raid_lead' | 'raider' | 'trial') : 'social',
      core: isCore,
      eligible,
      removalMovesToStandby: isCore && row !== null && holdState(hold, row) === 'answered' && removalEffect(hold, row) === 'standby',
      notes,
    };
  });
  return { characters, lockInHours: raid?.lockInHours ?? null };
}
