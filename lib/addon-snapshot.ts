/**
 * The reserve snapshot (ADDON-SPEC.md section 3.1): one data tree holding what the loot add-on
 * needs to run a raid's loot without the site. The Copy reserves bar and the helper's API both
 * build it here; lib/addon-snapshot-text.ts writes it as pasted text. Optional fields are left
 * out, never null, because the text grammar has no nil.
 */
import 'server-only';
import { raidLeadConfigured } from '@/lib/rank-rules';

import { addonForSnapshot, ADDON_RELEASES_URL, getAddonRelease } from '@/lib/addon-release';
import { FORMAT_VERSION, type SiteEnv } from '@/lib/addon-operations';
import type { WowClass } from '@/lib/design/class-colors';
import { db } from '@/lib/db';
import { encounterId } from '@/lib/encounter-ids';
import { isStagingDeployment } from '@/lib/deploy-env';
import { loadPair, pairLockAt, pairRaidIds } from '@/lib/reserve-pair';
import { loadActiveReserves, loadLootTable } from '@/lib/loot-data';
import { buildRaidRows, rosterLists, type RosterEntry } from '@/lib/raid-rows';
import { MAIN_CHARACTER } from '@/lib/signup-character';
import { hrBlocked, reservesLockAt, winLimitOf, type HrAward, type LootMethod, type ReserveKind, type WinLimits } from '@/lib/loot-rules';

export type SnapshotHolder = { user: string; char: string; kind: ReserveKind; trial: boolean; blocked?: 'win-limit'; class?: WowClass };
/** `encounter` is the game's encounter id; absent for Trash and for a boss the table doesn't know (section 3.1). */
export type SnapshotBoss = { id: string; name: string; trash: boolean; items: number[]; encounter?: number };
export type SnapshotAward = { key: string; boss?: string; item: number; char?: string; user?: string; method: LootMethod; roll?: number; voided: boolean };
/** One person on the raid's roster or stand-by: the site user, the character the raid page shows, and the role it groups them under. */
export type SnapshotPerson = RosterEntry;
export type Snapshot = {
  formatVersion: typeof FORMAT_VERSION;
  raid: string;
  code: string;
  env: SiteEnv;
  name: string;
  startsAt: number;
  durationMin: number;
  /** The raid template's in-game instance id; absent when it has none (section 3.1). */
  instance?: number;
  generated: number;
  /** When the raid's reserves lock, Unix seconds (section 3.1). */
  reservesLockAt: number;
  addon: { version: string; url: string };
  bosses: SnapshotBoss[];
  /** Item ids as string keys; the text writes them as integer keys. */
  reserves: Record<string, SnapshotHolder[]>;
  awards: SnapshotAward[];
  /** The raid's roster and stand-by (section 3.1); both present or both absent, `[]` when empty. Absent means not sent. */
  roster?: SnapshotPerson[];
  standby?: SnapshotPerson[];
  /** Every officer's characters, "First Last", sorted; absent when over `OFFICERS_CAP` or none (section 3.1). */
  officers?: string[];
};

/** The most names `officers` may carry; over it the field is left out, never cut short (section 3.1). */
export const OFFICERS_CAP = 60;

/** The `addon` field when no release has been seen (#280 fills it from the lookup otherwise). */
export const ADDON_PLACEHOLDER = { version: '', url: `${ADDON_RELEASES_URL}/latest` };

export type SnapshotInput = {
  raid: { id: string; name: string; startsAt: Date; durationMin: number; /** From the template; null or absent when not set. */ instance?: number | null };
  env: SiteEnv;
  now: Date;
  /** The latest add-on version and where to get it; the placeholder when omitted. */
  addon?: { version: string; url: string };
  /** As the loot table gives them; `buildSnapshot` adds each boss's `encounter`. */
  bosses: Omit<SnapshotBoss, 'encounter'>[];
  reserves: { userId: string; characterId: string; characterName: string; itemId: number; kind: ReserveKind; onTrial: boolean; wowClass?: WowClass }[];
  winLimits: WinLimits;
  /** Names of every officer's characters, read when the snapshot is made, in any order and with repeats. */
  officers?: string[];
  /** Non-voided HR/SR wins from other raids; this raid's own are the add-on's to subtract. */
  earlierWins: HrAward[];
  /** A shared pair's lock, which counts from its first night that isn't cancelled; the raid's own start otherwise. */
  lockAt?: Date;
  /** Every award on this raid, voided ones included, oldest first. */
  /** Present only when the roster is asked for. */
  people?: { roster: SnapshotPerson[]; standby: SnapshotPerson[] };
  awards: { id: string; requestKey: string | null; bossId: string | null; itemId: number; characterName: string | null; userId: string | null; method: LootMethod; roll: number | null; voidedAt: Date | null }[];
};

const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

/** `P` or `S`, then the last five characters of the raid id, upper-case (section 2). */
export const raidCode = (env: SiteEnv, raidId: string) => (env === 'staging' ? 'S' : 'P') + raidId.slice(-5).toUpperCase();

type AwardRow = SnapshotInput['awards'][number];

/** One award as the baseline carries it; the catch-up (lib/helper-catchup.ts) builds on it so both agree on keys. */
export function baselineAward(a: AwardRow): SnapshotAward {
  return {
    // An award recorded by hand has no key; the site makes the same one every time.
    key: a.requestKey ?? `site-${a.id}`,
    ...(a.bossId ? { boss: a.bossId } : {}),
    item: a.itemId,
    ...(a.characterName ? { char: a.characterName } : {}),
    ...(a.userId ? { user: a.userId } : {}),
    method: a.method,
    ...(a.roll !== null ? { roll: a.roll } : {}),
    voided: a.voidedAt !== null,
  };
}

export function buildSnapshot(input: SnapshotInput): Snapshot {
  const { raid, env, now } = input;
  const reserves: Record<string, SnapshotHolder[]> = {};
  const listed = new Set<string>();
  for (const r of input.reserves) {
    // One entry per member per item: a legacy raid's HR and SR on the same item are one holder.
    const key = `${r.userId}:${r.itemId}`;
    if (listed.has(key)) continue;
    listed.add(key);
    const holder: SnapshotHolder = { user: r.userId, char: r.characterName, kind: 'HR', trial: r.onTrial };
    if (r.wowClass) holder.class = r.wowClass;
    if (hrBlocked(r.characterId, r.itemId, input.earlierWins, [], winLimitOf(r.itemId, input.winLimits))) holder.blocked = 'win-limit';
    (reserves[String(r.itemId)] ??= []).push(holder);
  }
  const awards = input.awards.map(baselineAward);
  const officers = [...new Set(input.officers ?? [])].sort();
  return {
    formatVersion: FORMAT_VERSION,
    raid: raid.id,
    code: raidCode(env, raid.id),
    env,
    name: raid.name,
    startsAt: seconds(raid.startsAt),
    durationMin: raid.durationMin,
    ...(raid.instance ? { instance: raid.instance } : {}),
    generated: seconds(now),
    reservesLockAt: seconds(input.lockAt ?? reservesLockAt(raid.startsAt)),
    addon: { ...(input.addon ?? ADDON_PLACEHOLDER) },
    bosses: input.bosses.map((b) => {
      const encounter = b.trash ? undefined : encounterId(raid.instance, b.name);
      return encounter ? { ...b, encounter } : { ...b };
    }),
    reserves,
    awards,
    ...(input.people ? { roster: input.people.roster.map((p) => ({ ...p })), standby: input.people.standby.map((p) => ({ ...p })) } : {}),
    ...(officers.length > 0 && officers.length <= OFFICERS_CAP ? { officers } : {}),
  };
}

const SIGNUP_CHARACTER = { ...MAIN_CHARACTER.select, level: true, levelCheckedAt: true } as const;

/** The raid's roster and stand-by, from the same rows the raid page shows (lib/raid-rows.ts). */
async function loadPeople(raidId: string, now: Date) {
  const raid = await db.raid.findUnique({
    where: { id: raidId },
    select: {
      core: { select: { userId: true, characterId: true, releasedAt: true, character: { select: SIGNUP_CHARACTER }, user: { select: { discordName: true } } } },
      signups: {
        select: {
          id: true, userId: true, response: true, standing: true, attended: true, queuedAt: true, movedOffAt: true, chosenRole: true, source: true, reason: true, updatedAt: true,
          character: { select: SIGNUP_CHARACTER },
          user: { select: { discordName: true, rank: true, characters: { ...MAIN_CHARACTER, select: SIGNUP_CHARACTER } } },
          setBy: { select: { discordName: true } },
        },
      },
    },
  });
  return rosterLists(buildRaidRows(raid ?? { core: [], signups: [] }, false, [], now));
}

/** All officers' and in-guild Raid Leads' characters, using the current stored authority. */
async function loadOfficerNames(): Promise<string[]> {
  const users = await db.user.findMany({
    where: { OR: [{ role: 'OFFICER' }, ...(raidLeadConfigured() ? [{ role: 'MEMBER' as const, rank: 'RAID_LEAD' as const, inGuild: true }] : [])] },
    select: { characters: { select: { name: true } } },
  });
  return users.flatMap((u) => u.characters.map((c) => c.name));
}

/** A raid's snapshot from the database, or null when the raid doesn't exist. `roster` adds the raid's roster and stand-by. */
export async function loadSnapshot(raidId: string, now: Date = new Date(), options: { roster?: boolean } = {}): Promise<Snapshot | null> {
  const raid = await db.raid.findUnique({ where: { id: raidId }, select: { id: true, name: true, startsAt: true, durationMin: true, templateId: true, template: { select: { instance: true } } } });
  if (!raid) return null;
  const pair = await loadPair(raid.id);
  // A shared pair is one raid for loot: the other night's awards ride in `awards`, so the add-on spends a pick won on either night.
  const nightIds = pair ? pairRaidIds(pair) : [raid.id];
  const [table, reserves, awards, addon, people, officers] = await Promise.all([
    raid.templateId ? loadLootTable(raid.templateId, { allowEmpty: true }) : null,
    loadActiveReserves(raid.id, { pair }),
    db.lootAward.findMany({
      where: { raidId: { in: nightIds } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, requestKey: true, bossId: true, itemId: true, characterName: true, userId: true, method: true, roll: true, voidedAt: true },
    }),
    getAddonRelease().then(addonForSnapshot),
    options.roster ? loadPeople(raidId, now) : undefined,
    loadOfficerNames(),
  ]);
  const wins = await db.lootAward.findMany({
    where: { raidId: { notIn: nightIds }, characterId: { in: [...new Set(reserves.map((r) => r.characterId))] }, method: { in: ['HR', 'SR'] }, voidedAt: null },
    select: { characterId: true, itemId: true },
  });
  return buildSnapshot({
    raid: { ...raid, instance: raid.template?.instance },
    env: isStagingDeployment() ? 'staging' : 'production',
    now,
    addon,
    bosses: (table?.bosses ?? []).map((b) => ({ id: b.id, name: b.name, trash: b.isTrash, items: b.itemIds })),
    reserves,
    winLimits: table?.winLimits ?? {},
    earlierWins: wins.flatMap((w) => (w.characterId ? [{ characterId: w.characterId, itemId: w.itemId }] : [])),
    awards,
    ...(pair ? { lockAt: pairLockAt(pair) } : {}),
    people,
    officers,
  });
}
