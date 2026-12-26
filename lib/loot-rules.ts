/**
 * Pure, unit-tested reserve and drop rules, applied by routes to loaded rows. Each eligible member picks
 * up to the raid's reserve count (1 to 5) of different items for one of their own characters; the slot kinds identify equal slots.
 * All eligible holders contend together. A character cannot reserve an item after reaching
 * its win limit (one unless an officer raises it). `exceptions` reserves the place for
 * officer-granted exceptions when those are implemented.
 */
import { openUntilStart } from '@/lib/flags';
import type { RaidResponse } from '@/lib/raids';

/** Slot identifiers, not priority: HR and SR are slots 1 and 2, kept so rows saved before the count existed read unchanged. */
export const RESERVE_KINDS = ['HR', 'SR', 'SLOT_3', 'SLOT_4', 'SLOT_5'] as const;
export type ReserveKind = (typeof RESERVE_KINDS)[number];
export const RESERVE_COUNT_MIN = 1;
export const RESERVE_COUNT_MAX = 5;
export const DEFAULT_RESERVE_COUNT = 2;

/** A reserve count from a request body: a whole number from 1 to 5, or the reason it isn't. */
export function parseReserveCount(value: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < RESERVE_COUNT_MIN || value > RESERVE_COUNT_MAX) return { ok: false, error: `Reserves per member must be a whole number from ${RESERVE_COUNT_MIN} to ${RESERVE_COUNT_MAX}.` };
  return { ok: true, value };
}

/** The slot kinds a member's picks take, lowest free first; `taken` are kinds already held. */
export function freeKinds(taken: readonly ReserveKind[], needed: number): ReserveKind[] {
  return RESERVE_KINDS.filter((k) => !taken.includes(k)).slice(0, needed);
}
/**
 * A member's picks by slot number: each sits under the kind it was saved with, so a lone second
 * reserve stays Reserve 2. A pick whose kind lies past `count` (the count was lowered) takes the first free slot.
 */
export function reserveSlots(rows: readonly { kind: ReserveKind; itemId: number }[], count: number): (number | null)[] {
  const slots: (number | null)[] = Array.from({ length: count }, () => null);
  const spare: { slot: number; itemId: number }[] = [];
  for (const r of rows) {
    const slot = RESERVE_KINDS.indexOf(r.kind);
    if (slot < count && slots[slot] === null) slots[slot] = r.itemId;
    else spare.push({ slot, itemId: r.itemId });
  }
  // By stored number, so every reader of the same rows, whatever order it loaded them in, shows the same numbers.
  spare.sort((x, y) => x.slot - y.slot);
  for (const { itemId } of spare) {
    const free = slots.indexOf(null);
    if (free >= 0) slots[free] = itemId;
  }
  return slots;
}
export type LootMethod = 'HR' | 'SR' | 'MAIN_SPEC' | 'OFF_SPEC' | 'OPEN_ROLL' | 'DISENCHANT_BANK' | 'LOOT_COUNCIL';
export const LOOT_METHODS: readonly LootMethod[] = ['HR', 'SR', 'MAIN_SPEC', 'OFF_SPEC', 'OPEN_ROLL', 'DISENCHANT_BANK', 'LOOT_COUNCIL'];
/** Methods officers can select for new loot-log records. Legacy records still use LOOT_METHODS. */
export const LOOT_LOG_METHODS: readonly LootMethod[] = ['HR', 'OPEN_ROLL', 'LOOT_COUNCIL', 'DISENCHANT_BANK'];
/** Loot council decides without a roll, so a roll sent with it is refused. */
export const NO_ROLL = 'Loot council has no roll.';
export type ItemSource = 'CLASSIC' | 'FOREVER';

export type Refusal = { ok: false; status: 403 | 404 | 409; reason: string };

export const tooMany = (count: number) => `This raid allows ${count} reserve${count === 1 ? '' : 's'}.`;

/** Reserves lock this long before the raid starts (before a pair's first night), whatever the sign-up lock is. */
export const RESERVE_LOCK_MINUTES = 120;

export const REASONS = {
  social: 'Reserves are for guild members.',
  cancelled: 'This raid was cancelled.',
  noTable: 'This raid has no loot table yet.',
  reservesOff: "Reserves aren't open for this raid.",
  notEligible: 'Sign up as Accept or Tentative to reserve.',
  trial: 'Reserves open once your trial ends.',
  locked: 'Reserves are locked. Ask an officer to change them.',
  notYourCharacter: 'That character is not yours.',
  notInTable: "That item isn't in this raid's loot table.",
  sameItem: 'Each reserve must be a different item.',
  itemBlocked: 'Not open to reserves',
  hrReceived: 'This character already won that item.',
  alreadyVoided: 'That record is already void.',
};

/** The reserve lock's gap before the start: none while OPEN_UNTIL_START is on (staging tests). */
export function reserveLockMinutes(env: Record<string, string | undefined> = process.env): number {
  return openUntilStart(env) ? 0 : RESERVE_LOCK_MINUTES;
}

export function reservesLockAt(startsAt: Date): Date {
  return new Date(startsAt.getTime() - reserveLockMinutes() * 60_000);
}

export function reservesLocked(startsAt: Date, now: Date): boolean {
  return now.getTime() >= reservesLockAt(startsAt).getTime();
}

/** Accept or Tentative. Unanswered and Absent sign-ups neither reserve nor roll. */
export function isEligible(response: RaidResponse | null | undefined): boolean {
  return response === 'accept' || response === 'tentative';
}

/** A non-voided HR or SR award. Legacy HR names also cover SR wins. */
export type HrAward = { characterId: string; itemId: number };
/** An officer's permission for a character to reserve an item again. None exist yet. */
export type HrException = { characterId: string; itemId: number };

/** Officers set each item's win limit per tier, 1 to 5; items not listed have limit 1. */
export const WIN_LIMIT_MAX = 5;
export type WinLimits = Readonly<Record<number, number>>;

export function winLimitOf(itemId: number, limits: WinLimits = {}): number {
  return limits[itemId] ?? 1;
}

/** A win limit from a request body: a whole number from 1 to 5, or the reason it isn't. */
export function parseWinLimit(value: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > WIN_LIMIT_MAX) return { ok: false, error: `The win limit must be a whole number from 1 to ${WIN_LIMIT_MAX}.` };
  return { ok: true, value };
}

export function hrBlocked(characterId: string, itemId: number, hrAwards: readonly HrAward[], exceptions: readonly HrException[] = [], allowedCount = 1): boolean {
  const match = (r: { characterId: string; itemId: number }) => r.characterId === characterId && r.itemId === itemId;
  return hrAwards.filter(match).length >= allowedCount && !exceptions.some(match);
}

/** Why the picker can't choose an item for the slot being chosen. */
export type PickUnavailable = 'won' | 'otherSlot' | 'blocked';

/**
 * One reason per item: previously won is the strongest fact about this member, then the
 * other slot's pick, then an officer's block. A saved pick in this slot still shows its
 * reason but keeps Remove; the picker checks `picked` first.
 */
export function pickUnavailable(itemId: number, ctx: { won: ReadonlySet<number>; otherSlotPicks: ReadonlySet<number>; blocked: ReadonlySet<number> }): PickUnavailable | null {
  if (ctx.won.has(itemId)) return 'won';
  if (ctx.otherSlotPicks.has(itemId)) return 'otherSlot';
  if (ctx.blocked.has(itemId)) return 'blocked';
  return null;
}

/**
 * A draft pick after the member picks `characterId` in the window. A pick on a blocked item stays only for the character
 * brought tonight (`saved.characterId`), since saving as that character commits no switch and decideReserve keeps the
 * unchanged row even if that character also won the item; any other character is a real switch, which drops it. Other picks
 * are dropped when the character already won the item. Returning to the brought character restores a dropped blocked
 * pick to its slot, since it can't be chosen again.
 */
export function draftPickFor(slot: number, draft: number | null, characterId: string, ctx: { won: readonly number[]; blocked: readonly number[]; saved: { characterId: string | null; /** Each pick under its slot number; empty slots are null. */ picks: readonly (number | null)[] } }): number | null {
  const saved = ctx.saved.characterId === characterId ? (ctx.saved.picks[slot] ?? null) : null;
  const kept = saved !== null && ctx.blocked.includes(saved) ? saved : null;
  if (draft === null) return kept;
  if (draft === kept) return draft;
  if (ctx.won.includes(draft)) return null;
  return ctx.blocked.includes(draft) ? null : draft;
}

export type ReserveRaid = { cancelled: boolean; startsAt: Date; hasLootTable: boolean; /** Reserves per member, 1 to 5. */ reserveCount: number };
export type ReserveInput = { characterId: string; /** Different item ids; empty clears. */ picks: readonly number[] };
export type ReserveContext = {
  /** The sign-up answer of the member the reserves are for. */
  response: RaidResponse | null;
  /** The member the reserves are for is on trial: they may clear reserves, not set them. */
  onTrial?: boolean;
  ownCharacterIds: readonly string[];
  tableItemIds: ReadonlySet<number>;
  hrAwards: readonly HrAward[];
  exceptions?: readonly HrException[];
  blockedItemIds?: ReadonlySet<number>;
  /** Read under the tier lock, like the blocks. */
  winLimits?: WinLimits;
  /** Current rows for this member and raid (a pair's first night), read under the tier lock. */
  existingReserves?: readonly { characterId: string; itemId: number; kind: ReserveKind }[];
};

/**
 * Setting (or clearing, with no picks) a member's reserves for a raid. `officerOverride` is an
 * officer acting on the web, which the lock does not stop. `raid.startsAt` is the night the lock
 * counts from: a linked pair's first night that isn't cancelled (lib/reserve-pair.ts).
 */
export function decideReserve(actor: { role: 'social' | 'member' | 'officer' }, raid: ReserveRaid, input: ReserveInput, ctx: ReserveContext, now: Date, officerOverride = false): { ok: true } | Refusal {
  if (actor.role === 'social') return { ok: false, status: 403, reason: REASONS.social };
  if (raid.cancelled) return { ok: false, status: 409, reason: REASONS.cancelled };
  if (!raid.hasLootTable) return { ok: false, status: 409, reason: REASONS.noTable };
  if (reservesLocked(raid.startsAt, now) && !(officerOverride && actor.role === 'officer')) return { ok: false, status: 409, reason: REASONS.locked };
  // Clearing is always allowed before the lock, so a member who turned Absent can take theirs back.
  if (input.picks.length === 0) return { ok: true };
  // Before the lock override matters: it lifts the lock, not this.
  if (ctx.onTrial) return { ok: false, status: 409, reason: REASONS.trial };
  if (!isEligible(ctx.response)) return { ok: false, status: 409, reason: REASONS.notEligible };
  if (!ctx.ownCharacterIds.includes(input.characterId)) return { ok: false, status: 403, reason: REASONS.notYourCharacter };
  if (new Set(input.picks).size !== input.picks.length) return { ok: false, status: 409, reason: REASONS.sameItem };
  if (input.picks.length > raid.reserveCount) return { ok: false, status: 409, reason: tooMany(raid.reserveCount) };
  for (const id of input.picks) {
    if (ctx.blockedItemIds?.has(id)) {
      const kept = ctx.existingReserves?.some((r) => r.itemId === id && r.characterId === input.characterId);
      if (!kept) return { ok: false, status: 409, reason: REASONS.itemBlocked };
      // A kept blocked reserve survives later table changes and awards too.
      continue;
    }
    if (!ctx.tableItemIds.has(id)) return { ok: false, status: 409, reason: REASONS.notInTable };
    if (hrBlocked(input.characterId, id, ctx.hrAwards, ctx.exceptions, winLimitOf(id, ctx.winLimits))) return { ok: false, status: 409, reason: REASONS.hrReceived };
  }
  return { ok: true };
}

/** A reserve whose holder is eligible for this raid (the caller filters on the sign-up and drops trials). */
export type ActiveReserve = { userId: string; characterId: string; itemId: number; kind: ReserveKind; /** Held by a member on trial: shown, but never rolls. */ onTrial?: boolean };
/** A non-voided award on this raid. */
export type RaidAward = { itemId: number; userId: string | null };

export type DropMode = 'RESERVE' | 'OPEN';
export type Resolution = { mode: DropMode; contenders: ActiveReserve[] };

/** A reserve is spent when its holder receives the item on this raid (both nights of a linked pair); trial and win-limit restrictions still apply. */
export function resolveDrop(itemId: number, reserves: readonly ActiveReserve[], raidAwards: readonly RaidAward[], hrAwards: readonly HrAward[], exceptions: readonly HrException[] = [], winLimits: WinLimits = {}): Resolution {
  const received = new Set(raidAwards.filter((a) => a.itemId === itemId && a.userId).map((a) => a.userId));
  const limit = winLimitOf(itemId, winLimits);
  const live = reserves.filter((r) => r.itemId === itemId && !r.onTrial && !received.has(r.userId) && !hrBlocked(r.characterId, itemId, hrAwards, exceptions, limit));
  const contenders = [...live].sort((a, b) => a.userId.localeCompare(b.userId) || a.characterId.localeCompare(b.characterId));
  return contenders.length ? { mode: 'RESERVE', contenders } : { mode: 'OPEN', contenders: [] };
}

/** The method the loot log preselects for a resolution. */
export function defaultMethodFor(mode: DropMode): LootMethod {
  return mode === 'OPEN' ? 'OPEN_ROLL' : 'HR';
}

/** Who reserved each item, in input order. */
export function reserveHolders<T extends ActiveReserve>(reserves: readonly T[]): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const r of reserves) {
    const holders = out.get(r.itemId) ?? [];
    holders.push(r);
    out.set(r.itemId, holders);
  }
  return out;
}

const MAX_ITEM_ID = 10_000_000;

/**
 * An item id typed by an officer: "17076", "item=17076", or a Wowhead link such as
 * https://www.wowhead.com/classic/item=17076/bonereavers-edge. The source is set only when
 * the link names the classic or forever database.
 */
export function parseItemRef(text: string): { id: number; source?: ItemSource } | null {
  const t = text.trim();
  const m = /^(\d+)$/.exec(t) ?? /(?:^|[?&/])item=(\d+)(?![\d\w])/.exec(t);
  if (!m) return null;
  const id = Number(m[1]);
  if (!Number.isSafeInteger(id) || id < 1 || id >= MAX_ITEM_ID) return null;
  const db = /wowhead\.com\/(classic|forever)\//i.exec(t)?.[1]?.toLowerCase();
  return db ? { id, source: db === 'forever' ? 'FOREVER' : 'CLASSIC' } : { id };
}

export const NOT_FOREVER = 'That isn’t a WoW Forever item link. Use a link from wowhead.com/forever, or the item’s number.';

/**
 * An unlisted drop's item: a bare id or a link into Wowhead's Forever database, such as
 * wowhead.com/forever/item=231044/whelp-scale-bracers. Stricter than parseItemRef: any other
 * link, including Classic, is refused, so the item is always fetched as a Forever item.
 */
export function parseForeverItemRef(text: string): number | null {
  const t = text.trim();
  const m = /^(\d+)$/.exec(t) ?? /^(?:https?:\/\/)?(?:www\.)?wowhead\.com\/forever\/(?:[a-z]{2}\/)?item=(\d+)(?:[/?#][^\s]*)?$/i.exec(t);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id >= 1 && id < MAX_ITEM_ID ? id : null;
}

/** A client-made key for one submission, so a retry after a timeout can't record twice. */
export function parseRequestKey(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : null;
}

export type AwardInput = { bossId: string | null; itemId: number; characterId: string | null; method: LootMethod; roll: number | null; note: string };
/** `fromWowhead`: the item came as `itemRef` and is added to the boss's table if it isn't on the tier's. */
export type AwardRequest = AwardInput & { fromWowhead: boolean; requestKey: string | null };
type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * The loot log's record form. Rolls are /roll 1–100; disenchant/bank has no character and
 * loot council no roll.
 * An unlisted drop sends `itemRef` (a Forever link or id) instead of `itemId`, and must name
 * the boss and carry a `requestKey`; any record may carry one.
 */
export function parseAwardInput(body: unknown): Parsed<AwardRequest> | { ok: false; error: string; code: 'not-forever' } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);
  const fromWowhead = b.itemRef !== undefined;
  const itemId = fromWowhead ? (typeof b.itemRef === 'string' ? parseForeverItemRef(b.itemRef) : null) : num(b.itemId);
  if (fromWowhead && itemId === null) return { ok: false, error: NOT_FOREVER, code: 'not-forever' };
  if (itemId === null || !Number.isSafeInteger(itemId) || itemId < 1) return { ok: false, error: 'Pick an item.' };
  const requestKey = parseRequestKey(b.requestKey);
  if (!requestKey && (fromWowhead || (b.requestKey !== undefined && b.requestKey !== null))) return { ok: false, error: 'Bad request key.' };
  const method = typeof b.method === 'string' && (LOOT_METHODS as readonly string[]).includes(b.method) ? (b.method as LootMethod) : null;
  if (!method) return { ok: false, error: 'Pick how it was handed out.' };
  const characterId = typeof b.characterId === 'string' && b.characterId ? b.characterId : null;
  if (method !== 'DISENCHANT_BANK' && !characterId) return { ok: false, error: 'Pick who won it.' };
  let roll: number | null = null;
  if (b.roll !== undefined && b.roll !== null && b.roll !== '') {
    if (method === 'LOOT_COUNCIL') return { ok: false, error: NO_ROLL };
    roll = num(b.roll);
    if (!Number.isInteger(roll) || roll < 1 || roll > 100) return { ok: false, error: 'A roll is 1 to 100.' };
  }
  const bossId = typeof b.bossId === 'string' && b.bossId ? b.bossId : null;
  if (fromWowhead && !bossId) return { ok: false, error: 'Pick the boss that dropped it.' };
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
  return { ok: true, value: { bossId, itemId, characterId: method === 'DISENCHANT_BANK' ? null : characterId, method, roll, note, fromWowhead, requestKey } };
}

/** Voiding is the only correction; a void record stays void. */
export function decideVoid(award: { voidedAt: Date | null }): { ok: true } | Refusal {
  return award.voidedAt ? { ok: false, status: 409, reason: REASONS.alreadyVoided } : { ok: true };
}
