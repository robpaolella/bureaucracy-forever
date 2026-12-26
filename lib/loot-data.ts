/**
 * Loot reads shared by the raid detail page and the reserve route. Reserves count only while
 * their holder's sign-up is Accept or Tentative (lib/loot-rules.ts isEligible).
 */
import 'server-only';

import { db } from '@/lib/db';
import type { Prisma } from '@/lib/generated/prisma/client';
import type { WowClass } from '@/lib/design/class-colors';
import { blockedItemIds, winLimits } from '@/lib/loot-blocks';
import { toItemView, type ItemView } from '@/lib/loot-items';
import type { LoggedAward, LoggedHr } from '@/lib/loot-log-state';
import { hrBlocked, isEligible, reserveSlots, winLimitOf, type LootMethod, type ReserveKind, type WinLimits } from '@/lib/loot-rules';
import type { RaidResponse } from '@/lib/raids';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { loadPair, pairRaidIds, type ReservePair, type ReservePairInfo } from '@/lib/reserve-pair';

export type LootTableView = {
  bosses: { id: string; name: string; isTrash: boolean; itemIds: number[] }[];
  items: Record<number, ItemView>;
  /** Items officers closed to new reserves for the whole tier (lib/loot-blocks.ts). */
  blocked: number[];
  /** Items whose win limit is above 1, for drop resolution; any other item's limit is 1. */
  winLimits?: WinLimits;
};

/**
 * A raid tier's table for pickers and the loot log, or null when it has no items yet.
 * `allowEmpty` returns the empty view instead, for the officer loot log, which can add the first item.
 */
export async function loadLootTable(templateId: string, { allowEmpty = false } = {}): Promise<LootTableView | null> {
  const [bosses, blocked, limits] = await Promise.all([db.lootBoss.findMany({
    where: { templateId },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: { id: true, name: true, isTrash: true, entries: { orderBy: [{ position: 'asc' }, { itemId: 'asc' }], select: { item: true } } },
  }), blockedItemIds(templateId), winLimits(templateId)]);
  const items: Record<number, ItemView> = {};
  for (const b of bosses) for (const e of b.entries) items[e.item.id] = toItemView(e.item);
  if (!allowEmpty && Object.keys(items).length === 0) return null;
  return { bosses: bosses.map((b) => ({ id: b.id, name: b.name, isTrash: b.isTrash, itemIds: b.entries.map((e) => e.item.id) })), items, blocked: [...blocked].filter((id) => items[id]).sort((a, b) => a - b), winLimits: limits };
}

/** Every item id in a raid tier's table. */
export async function tableItemIds(templateId: string): Promise<Set<number>> {
  const rows = await db.lootTableEntry.findMany({ where: { boss: { templateId } }, select: { itemId: true } });
  return new Set(rows.map((r) => r.itemId));
}

export type ReserveView = {
  userId: string;
  /** Discord name first (the site's convention); the character is secondary. */
  name: string;
  characterId: string;
  characterName: string;
  wowClass: WowClass;
  itemId: number;
  kind: ReserveKind;
  /** The holder is on trial: the reserve is listed but doesn't count for a drop. */
  onTrial: boolean;
};

const lower = <T extends string>(v: T) => v.toLowerCase() as Lowercase<T>;

/**
 * The reserves this raid's page shows, in a stable order: the pair's picks (lib/reserve-pair.ts)
 * of members whose sign-up on THIS night is Accept or Tentative, each under the character they
 * bring this night. None while the pair's reserves are off. `stored` is the officers' list: every
 * member holding picks on the pair, under the character saved when they have no sign-up here.
 */
export async function loadActiveReserves(raidId: string, opts: { pair?: ReservePair | null; stored?: boolean } = {}): Promise<ReserveView[]> {
  const pair = opts.pair === undefined ? await loadPair(raidId) : opts.pair;
  if (!pair || !pair.reservesAllowed) return [];
  const rows = await db.reserve.findMany({
    where: { raidId: pair.homeId, ...(opts.stored ? {} : { user: { signups: { some: { raidId, response: { in: ['ACCEPT', 'TENTATIVE'] } } } } }) },
    orderBy: [{ itemId: 'asc' }, { kind: 'asc' }, { userId: 'asc' }],
    select: {
      userId: true, characterId: true, itemId: true, kind: true, user: { select: { discordName: true, rank: true, characters: MAIN_CHARACTER, signups: { where: { raidId }, select: { character: { select: { id: true, name: true, class: true } } } } } },
      character: { select: { name: true, class: true } },
    },
  });
  return rows.map((r) => {
    // A pair's picks count for the character brought on the viewed night; a single raid's row already names it.
    const brought = pair.shared && r.user.signups.length > 0 ? (r.user.signups[0].character ?? r.user.characters[0] ?? null) : null;
    const character = brought ?? { id: r.characterId, name: r.character.name, class: r.character.class };
    return { userId: r.userId, name: r.user.discordName, characterId: 'id' in character ? character.id : r.characterId, characterName: character.name, wowClass: lower(character.class) as WowClass, itemId: r.itemId, kind: r.kind, onTrial: r.user.rank === 'TRIAL' };
  });
}

/** Non-voided HR/SR wins across all raids, including the current raid. Keeps the legacy HR name. */
export async function hrAwardsFor(characterIds: readonly string[], client: Pick<Prisma.TransactionClient, 'lootAward'> = db): Promise<LoggedHr[]> {
  if (characterIds.length === 0) return [];
  // Open roll, disenchant/bank and legacy main/off spec awards do not block reserves.
  const rows = await client.lootAward.findMany({ where: { characterId: { in: [...characterIds] }, method: { in: ['HR', 'SR'] }, voidedAt: null }, select: { id: true, characterId: true, itemId: true } });
  return rows.flatMap((r) => (r.characterId ? [{ id: r.id, characterId: r.characterId, itemId: r.itemId }] : []));
}

/** The sign-up answer as lib/raids spells it, and whether it can reserve. */
export function signupAnswer(response: 'ACCEPT' | 'TENTATIVE' | 'ABSENT' | null | undefined): { response: RaidResponse | null; eligible: boolean } {
  const r = response ? (lower(response) as RaidResponse) : null;
  return { response: r, eligible: isEligible(r) };
}

export type ReserveTargetRow = {
  userId: string;
  name: string;
  self: boolean;
  /** The night whose eligible sign-up the member brings a character on; a character switch goes to it. */
  signupRaidId?: string;
  characters: { id: string; name: string; wowClass: WowClass; isMain: boolean }[];
  /** The member's picks in slot order, at most the raid's count. */
  current: { characterId: string | null; /** The character the stored picks belong to, which may differ from the one brought tonight. */ savedCharacterId: string | null; picks: number[]; /** One entry per slot of the raid's count, each pick under the number it was saved with. */ slots: (number | null)[] };
  /** Items won as many times as their win limit, blocked for both HR and SR; legacy field name. */
  blockedHr: Record<string, number[]>;
};

/**
 * Whose reserves the viewer may set on this raid: themselves when their sign-up is eligible
 * and they have a character; an officer also everyone else who is eligible. `reason` says
 * why the viewer has nothing to set. While the raid's reserves are off, no one has current picks.
 */
export async function loadReserveTargets(raidId: string, viewerDiscordId: string, officer: boolean, loaded?: ReservePair | null): Promise<{ targets: ReserveTargetRow[]; reason: 'notEligible' | 'noCharacter' | 'trial' | null; trialClear: { characterId: string } | null }> {
  const pair = loaded === undefined ? await loadPair(raidId) : loaded;
  const raid = pair && { templateId: pair.templateId };
  // A shared pair's picks are the same on both nights: Accept or Tentative on either night opens them.
  const signupRows = await db.signup.findMany({
    where: { raidId: { in: pair ? pairRaidIds(pair) : [raidId] }, ...(officer ? {} : { user: { discordId: viewerDiscordId } }) },
    select: {
      raidId: true,
      response: true,
      character: { select: { id: true } },
      user: {
        select: {
          id: true,
          discordId: true,
          discordName: true,
          rank: true,
          characters: { orderBy: [{ isMain: 'desc' }, { name: 'asc' }], select: { id: true, name: true, class: true, isMain: true } },
          reserves: { where: { raidId: pair?.homeId ?? raidId, raid: { reservesAllowed: true } }, orderBy: { kind: 'asc' }, select: { characterId: true, itemId: true, kind: true } },
        },
      },
    },
  });
  // One row per member: this night's sign-up, unless only the other night's can reserve.
  const byUser = new Map<string, (typeof signupRows)[number]>();
  for (const s of signupRows) {
    const had = byUser.get(s.user.id);
    if (!had || (!signupAnswer(had.response).eligible && signupAnswer(s.response).eligible) || (s.raidId === raidId && signupAnswer(s.response).eligible === signupAnswer(had.response).eligible)) byUser.set(s.user.id, s);
  }
  const signups = [...byUser.values()];
  const mine = signups.find((s) => s.user.discordId === viewerDiscordId);
  // Trials can't set reserves, so they are no one's target; they can still take theirs back.
  const usable = signups.filter((s) => signupAnswer(s.response).eligible && s.user.characters.length > 0 && s.user.rank !== 'TRIAL');
  const [awards, limits] = await Promise.all([
    hrAwardsFor(usable.flatMap((s) => s.user.characters.map((c) => c.id))),
    raid?.templateId ? winLimits(raid.templateId) : Promise.resolve({}),
  ]);
  const targets = usable
    .map((s): ReserveTargetRow => {
      const blockedHr: Record<string, number[]> = {};
      for (const c of s.user.characters) {
        const won = [...new Set(awards.filter((a) => a.characterId === c.id).map((a) => a.itemId))];
        const atLimit = won.filter((itemId) => hrBlocked(c.id, itemId, awards, [], winLimitOf(itemId, limits)));
        if (atLimit.length) blockedHr[c.id] = atLimit;
      }
      return {
        userId: s.user.id,
        name: s.user.discordName,
        self: s.user.discordId === viewerDiscordId,
        signupRaidId: s.raidId,
        characters: s.user.characters.map((c) => ({ id: c.id, name: c.name, wowClass: lower(c.class) as WowClass, isMain: c.isMain })),
        current: {
          // The character brought on the night the picks are saved against (the viewed night, else the other eligible one), not the one last saved on the shared rows.
          characterId: characterBrought({ character: s.character, user: { characters: s.user.characters.filter((c) => c.isMain) } })?.id ?? s.user.reserves[0]?.characterId ?? null,
          savedCharacterId: s.user.reserves[0]?.characterId ?? null,
          picks: s.user.reserves.map((r) => r.itemId),
          slots: reserveSlots(s.user.reserves, pair?.reserveCount ?? 2),
        },
        blockedHr,
      };
    })
    .sort((a, b) => Number(b.self) - Number(a.self) || a.name.localeCompare(b.name));
  const reason = targets.some((t) => t.self) ? null : !mine || !signupAnswer(mine.response).eligible ? 'notEligible' : mine.user.rank === 'TRIAL' ? 'trial' : 'noCharacter';
  const held = mine?.user.rank === 'TRIAL' ? mine.user.reserves[0] : undefined;
  return { targets, reason, trialClear: held ? { characterId: held.characterId } : null };
}

/** GET /api/raids/[id]/reserves: what the reserves window needs away from the raid page. */
export type ReserveWindowData = {
  table: LootTableView; reserves: ReserveView[]; targets: ReserveTargetRow[]; lockAt: string; locked: boolean; cancelled: boolean;
  pair: ReservePairInfo;
  /** Off: officers switched reserves off for this raid; `reserves` is empty and no target has picks. */
  reservesAllowed: boolean;
};

export type AwardView = {
  id: string;
  itemId: number;
  /** The award's own cached item, so an item that isn't on the loot table still has a name. */
  item: ItemView;
  bossName: string | null;
  /** Null for disenchant/bank. */
  winner: { name: string | null; characterName: string; wowClass: WowClass | null } | null;
  method: LootMethod;
  roll: number | null;
  note: string | null;
  createdAt: string;
  recordedBy: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  /** Set for an add-on award only; a hand-typed one has none. */
  addon: { handedOutBy: string | null; via: 'helper' | 'import' | null; confirmed: boolean; practice: boolean } | null;
};

/** A raid's loot records, newest first, voided ones included (the caller decides who sees them). */
export async function loadAwards(raidId: string): Promise<AwardView[]> {
  const rows = await db.lootAward.findMany({
    where: { raidId },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, itemId: true, bossName: true, characterName: true, method: true, roll: true, note: true, createdAt: true, recordedById: true, voidedAt: true, voidReason: true,
      source: true, handedOutByName: true, deliveredVia: true, confirmation: true, practice: true,
      user: { select: { discordName: true } },
      character: { select: { class: true } },
      item: { select: { id: true, name: true, quality: true, icon: true, tooltipHtml: true } },
    },
  });
  const officers = new Map((await db.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.recordedById))] } }, select: { id: true, discordName: true } })).map((u) => [u.id, u.discordName]));
  return rows.map((r) => ({
    id: r.id,
    itemId: r.itemId,
    item: toItemView(r.item),
    bossName: r.bossName,
    winner: r.characterName ? { name: r.user?.discordName ?? null, characterName: r.characterName, wowClass: r.character ? (lower(r.character.class) as WowClass) : null } : null,
    method: r.method,
    roll: r.roll,
    note: r.note,
    createdAt: r.createdAt.toISOString(),
    recordedBy: officers.get(r.recordedById) ?? null,
    voidedAt: r.voidedAt?.toISOString() ?? null,
    voidReason: r.voidReason,
    addon: r.source === 'ADDON' ? { handedOutBy: r.handedOutByName, via: r.deliveredVia === null ? null : r.deliveredVia === 'HELPER' ? 'helper' : 'import', confirmed: r.confirmation !== 'NOT_CONFIRMED', practice: r.practice } : null,
  }));
}

export type { LoggedAward, LoggedHr };

export type Candidate = { userId: string; name: string; characters: { id: string; name: string; wowClass: WowClass; isMain: boolean }[] };

/**
 * For the loot log: everyone eligible on the raid with their characters, the non-voided
 * awards on it and, for a shared pair, on its other night (who already got what), and HR/SR wins for resolveDrop.
 */
export async function loadLootLogContext(raidId: string, loaded?: ReservePair | null): Promise<{ candidates: Candidate[]; raidAwards: LoggedAward[]; hrAwards: LoggedHr[] }> {
  const pair = loaded === undefined ? await loadPair(raidId) : loaded;
  const [signups, awards] = await Promise.all([
    db.signup.findMany({
      where: { raidId, response: { in: ['ACCEPT', 'TENTATIVE'] } },
      select: { user: { select: { id: true, discordName: true, characters: { orderBy: [{ isMain: 'desc' }, { name: 'asc' }], select: { id: true, name: true, class: true, isMain: true } } } } },
    }),
    // A pick is spent once its holder receives the item on either night of a shared pair.
    db.lootAward.findMany({ where: { raidId: { in: pair ? pairRaidIds(pair) : [raidId] }, voidedAt: null }, select: { id: true, itemId: true, userId: true } }),
  ]);
  const candidates = signups
    .filter((s) => s.user.characters.length > 0)
    .map((s) => ({ userId: s.user.id, name: s.user.discordName, characters: s.user.characters.map((c) => ({ id: c.id, name: c.name, wowClass: lower(c.class) as WowClass, isMain: c.isMain })) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const hrAwards = await hrAwardsFor(candidates.flatMap((c) => c.characters.map((ch) => ch.id)));
  return { candidates, raidAwards: awards, hrAwards };
}
