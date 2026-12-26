/**
 * Raid calendar logic (docs/04 § Raid calendar, § Sign-up confirmation). Pure: the page
 * and the sign-up hook lean on these so the optimistic update and the toast copy are
 * unit-tested rather than improvised in components.
 */
import type { CompositionRole, Role, WowClass } from '@/lib/design/class-colors';
import { GUILD_TIMEZONE, SITE_URL } from '@/lib/config';
import type { ViewerPlace } from '@/lib/raid-detail';
import type { LinkedNight } from '@/lib/raid-link';
import { openUntilStart } from '@/lib/flags';
import { DEFAULT_RESERVE_COUNT, parseReserveCount, reservesLocked } from '@/lib/loot-rules';
import { parseTitleAddition } from '@/lib/series';
import { nextOccurrence, viewerTime, zonedParts, zonedTimeToUtc, type Weekday } from '@/lib/time';

export type RaidResponse = 'accept' | 'tentative' | 'absent';
export const RESPONSES: readonly RaidResponse[] = ['accept', 'tentative', 'absent'];

export type RoleCounts = Record<Role, number>;
export const ZERO_COUNTS: RoleCounts = { tank: 0, healer: 0, melee: 0, ranged: 0 };

/** A role as the four count buckets take it (lib/signup-slots.ts signupCountRole): a character's own, or a chosen slot role. */
export type CountRole = Role | CompositionRole;
/** The bucket a role counts in: a chosen DPS counts with melee, which the cards read with ranged as one (toComposition). */
const bucket = (role: CountRole): Role => (role === 'dps' ? 'melee' : role);

/** One raid as the calendar card needs it. Instants are ISO strings so it crosses the server boundary. */
export type RaidCard = {
  /** Other night; loaders always supply null for a standalone raid. Optional for older callers. */
  linked?: LinkedNight | null;
  id: string;
  name: string;
  startsAt: string;
  durationMin: number;
  notes: string | null;
  cancelled: boolean;
  requirements: Composition;
  /** Roster Accepts per role (SYNC-SPEC §9.4): Tentatives and held core slots are not counted. DPS is melee plus ranged. */
  counts: RoleCounts;
  /** The viewer's own response, if any. */
  mine: RaidResponse | null;
  /** The role this raid's sign-up counts in (lib/signup-slots.ts signupCountRole); undefined when there is no sign-up yet. */
  signupRole?: CountRole | null;
  /** SYNC-SPEC additions; optional so older callers and tests still build cards. */
  status?: 'SCHEDULED' | 'LOCKED' | 'DONE' | 'CANCELLED';
  locksAt?: string;
  /** Template short name for calendar chips ("MC"); null for a raid made without a template. */
  short?: string | null;
  /** The viewer holds a roster row on this raid (answered or not). */
  onRoster?: boolean;
  /** Where the viewer stands (a pill beside the name); `answer` is the answer it was worked out for, so a newer local answer hides it until the page refreshes. */
  place?: (ViewerPlace & { answer: RaidResponse | null }) | null;
  /** The viewer has an active (unreleased) core hold on this raid: a first answer brings the core character, so no character question (decision 17). */
  coreHold?: boolean;
  /** The character that active core hold brings (its id); null or undefined without one. */
  coreCharacterId?: string | null;
  /** Officers have not switched reserves off for this raid; the edit form shows it. */
  reservesAllowed?: boolean;
  /** Reserves per member, 1 to 5 (both nights of a linked pair); the edit form shows it. */
  reserveCount?: number;
  /** A linked pair scheduled after shared reserves: one set of picks for both nights (lib/reserve-pair.ts). */
  sharedReserves?: boolean;
  /** The raid takes stand-by sign-ups (SYNC-SPEC §7, Stand-by off); the edit form shows it. */
  standbyAllowed?: boolean;
  /** The words after the template name in the title ("Key Run"); the edit form starts with them. */
  titleAddition?: string | null;
};

export function isRaidResponse(value: unknown): value is RaidResponse {
  return typeof value === 'string' && (RESPONSES as readonly string[]).includes(value);
}

/** Tanks, Healers and DPS: what templates and raids store, the forms edit, and displays and the bot show. */
export type Composition = Record<CompositionRole, number>;

/**
 * Requirements come from a JSON column in either shape: a stored `dps` is used as is,
 * otherwise DPS is the older melee plus ranged. Anything malformed reads as zero rather than throwing.
 */
export function parseRequirements(value: unknown): Composition {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const n = (k: string) => (typeof v[k] === 'number' && Number.isFinite(v[k]) && (v[k] as number) >= 0 ? Math.floor(v[k] as number) : 0);
  return { tank: n('tank'), healer: n('healer'), dps: typeof v.dps === 'number' ? n('dps') : n('melee') + n('ranged') };
}

/** Display adapter for stored requirements or per-role sign-up counts. */
export function toComposition(value: unknown): Composition {
  return parseRequirements(value);
}

export const REQUIREMENTS_RANGE = 'Requirements are whole numbers from 0 to 40.';

/** The template-size rule's message, shared by templates and events made from them. */
export function mustAddUpTo(size: number): string {
  return `Tank, healer and DPS must add up to ${size}.`;
}

/**
 * Needed against the raid's template: a raid with one must add up to its current size, so one
 * made before the template was resized is fixed before it saves; an older raid without one
 * (`size` null) only needs someone.
 */
export function neededError(requirements: Composition, size: number | null): string | null {
  if (size !== null) return totalCounts(requirements) === size ? null : mustAddUpTo(size);
  return totalCounts(requirements) === 0 ? 'A raid needs at least one person.' : null;
}

/**
 * Strictly validate requirements a form or client sends, before they are stored as exactly
 * `{ tank, healer, dps }`. A body without `dps` is the older four-number shape (a form opened
 * before the change), so DPS is melee plus ranged; with `dps`, melee and ranged are ignored.
 */
export function parseRequirementsInput(value: unknown): { ok: true; value: Composition } | { ok: false; error: string } {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const valid = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 40;
  const parts = v.dps !== undefined ? [v.tank, v.healer, v.dps] : [v.tank, v.healer, v.melee, v.ranged];
  if (!parts.every(valid)) return { ok: false, error: REQUIREMENTS_RANGE };
  const [tank, healer, ...dps] = parts as number[];
  const total = dps.reduce((a, b) => a + b, 0);
  if (total > 40) return { ok: false, error: REQUIREMENTS_RANGE };
  return { ok: true, value: { tank, healer, dps: total } };
}

/** Accepted sign-ups per role. Members without a character brought have no role and are not counted; an unanswered row (null) counts nothing. */
export function countAccepted(signups: { response: RaidResponse | null; role: CountRole | null }[]): RoleCounts {
  const counts = { ...ZERO_COUNTS };
  for (const s of signups) if (s.response === 'accept' && s.role) counts[bucket(s.role)] += 1;
  return counts;
}

/** An existing sign-up's role (including no role) wins over the viewer's current main. */
export function signupRoleFor(raid: Pick<RaidCard, 'signupRole'>, mainRole: Role | null): CountRole | null {
  return raid.signupRole === undefined ? mainRole : raid.signupRole;
}

/** The counts after the viewer changes their own answer, for the optimistic row. */
export function applyResponse(counts: RoleCounts, role: CountRole | null, from: RaidResponse | null, to: RaidResponse | null): RoleCounts {
  if (!role || from === to) return counts;
  const next = { ...counts };
  const key = bucket(role);
  if (from === 'accept') next[key] = Math.max(0, next[key] - 1);
  if (to === 'accept') next[key] += 1;
  return next;
}

/** The viewer's optimistic answer and the counts that went with it, held apart from the server's card. */
export type LocalAnswer = Pick<RaidCard, 'mine' | 'counts' | 'signupRole'>;

/**
 * The server's cards with the viewer's local answers on top. A local answer is dropped
 * once the server's own card already carries it: that fetch reflects the write, so its
 * counts are at least as fresh as anything held locally (other members' answers included).
 */
export function mergeLocal(cards: RaidCard[], local: ReadonlyMap<string, LocalAnswer>): RaidCard[] {
  return cards.map((card) => {
    const mine = local.get(card.id);
    if (!mine || (mine.mine === card.mine && (mine.signupRole === undefined || mine.signupRole === card.signupRole))) return card;
    return { ...card, ...mine };
  });
}

/** warn below the requirement, stop at zero, ok otherwise (docs/04 § Raid calendar § Rows). */
export function countTone(count: number, required: number): 'ok' | 'warn' | 'stop' {
  if (count <= 0 && required > 0) return 'stop';
  if (count < required) return 'warn';
  return 'ok';
}

/** Past raids shown on the calendar: the last eight weeks. Older history is a report, not a calendar. */
export const PAST_WINDOW_MS = 8 * 7 * 24 * 3600_000;

export function pastWindowStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - PAST_WINDOW_MS);
}

/** Upcoming means not yet finished: a raid in progress stays on the upcoming list. */
export function isUpcoming(raid: { startsAt: string; durationMin: number }, now: Date): boolean {
  return Date.parse(raid.startsAt) + raid.durationMin * 60_000 >= now.getTime();
}

/** Same calendar day as `now` in the viewer's zone. */
export function isTonight(startsAt: string, now: Date, zone: string): boolean {
  const a = zonedParts(new Date(startsAt), zone);
  const b = zonedParts(now, zone);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

const WEEKDAY_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** "Wednesday", in guild time, as the raid is announced. */
export function raidWeekday(startsAt: string): string {
  return WEEKDAY_LONG[zonedParts(new Date(startsAt), GUILD_TIMEZONE).weekday];
}

/** "Wednesday, Oct 7", in guild time like `raidWeekday`. */
export function raidDate(startsAt: string): string {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: GUILD_TIMEZONE }).format(new Date(startsAt));
}

/**
 * Whether answering opens the reserves window: only Accept or Tentative, on a raid with loot on
 * and a table (`window` is null otherwise), not cancelled, before the lock, for a viewer who can
 * reserve and has no reserves yet, so switching Accept and Tentative after reserving never asks again.
 */
export function promptsReserves(
  answer: RaidResponse | null,
  window: { locked: boolean; cancelled: boolean; reservesAllowed?: boolean; targets: readonly { self: boolean; current: { picks: readonly number[] } }[] } | null,
): boolean {
  const me = window?.targets.find((t) => t.self);
  return (answer === 'accept' || answer === 'tentative') && !!window && window.reservesAllowed !== false && !window.locked && !window.cancelled && !!me && me.current.picks.length === 0;
}

/** The query that opens the raid page with the reserves window up, for the bot's messages. */
export const RESERVES_PARAM = 'reserves';

/** The raid page link that opens the signed-in member's own reserves window. */
export function reservesUrl(raidId: string): string {
  return `${SITE_URL}/members/calendar/${raidId}?${RESERVES_PARAM}=1`;
}

/**
 * Whether the reserves link opens the window on page load: the link asked for it, loot is on
 * with a table for this member (`window` is null otherwise, as for social members), the raid
 * is not cancelled or locked, and the viewer can reserve for themselves (Accept or Tentative
 * with a character). It opens whether or not they have reserves, so they can change them, and
 * never for anyone else, officers included.
 */
export function linkOpensReserves(param: string | readonly string[] | undefined, window: { locked: boolean; cancelled: boolean; targets: readonly { self: boolean }[] } | null): boolean {
  return param === '1' && !!window && !window.locked && !window.cancelled && window.targets.some((t) => t.self);
}

/**
 * The reserve fields of the bot's `viewer` block (SYNC-SPEC §4). `lootTable` is false while loot
 * is off; `reservesLocked` is the reserve lock, not the sign-up lock (a linked pair's is its first
 * night's: `lockStartsAt`); `reservesComplete` means the viewer holds all of the raid's reserves
 * (`count`), like the reserve reminder.
 */
export function viewerReserves(raid: { id: string; lockStartsAt: Date; hasLootTable: boolean }, held: number, count: number, now: Date, enabled: boolean) {
  return {
    lootTable: enabled && raid.hasLootTable,
    reservesLocked: reservesLocked(raid.lockStartsAt, now),
    reservesComplete: held >= count,
    reservesUrl: reservesUrl(raid.id),
  };
}

/**
 * Toast copy for a response (docs/04 § Sign-up confirmation): "You're in for Wednesday —
 * Blackwing Lair" with the viewer's time and zone beneath ("10:00 PM CDT"); the guild
 * zone's abbreviation ("8:00 PM PDT") until the zone is known. A toast can't be hovered, so it carries one time like the
 * rows behind it. Clearing an answer reads as withdrawn. `locale` names the zone; it defaults to
 * the browser's language, since toasts are only built in the browser.
 */
export function responseToast(
  raid: { name: string; startsAt: string },
  response: RaidResponse | null,
  viewerZone: string | null,
  locale: string | undefined = typeof navigator === 'undefined' ? undefined : navigator.language,
): { title: string; detail: string } {
  const day = raidWeekday(raid.startsAt);
  const title =
    response === 'accept'
      ? `You're in for ${day} — ${raid.name}`
      : response === 'tentative'
        ? `Marked tentative for ${day} — ${raid.name}`
        : response === 'absent'
          ? `Marked absent for ${day} — ${raid.name}`
          : `Answer withdrawn for ${day} — ${raid.name}`;
  return { title, detail: viewerTime(new Date(raid.startsAt), 0, viewerZone, locale).text };
}

export type SignupSource = 'web' | 'discord';

/** One sign-up as the raid detail lists it (docs/04 § Raid detail § Sign-up list). */
export type SignupRow = {
  userId: string;
  /** The member's Discord name. */
  name: string;
  wowClass: WowClass | null;
  spec: string | null;
  role: Role | null;
  response: RaidResponse;
  source: SignupSource;
  reason: string | null;
  /** The officer who answered on the member's behalf, if any. */
  setBy: string | null;
  updatedAt: string;
};

export type SignupSections = Record<RaidResponse, SignupRow[]>;

/** Accepted / Tentative / Absent, each newest answer first. */
export function groupSignups(rows: SignupRow[]): SignupSections {
  const sections: SignupSections = { accept: [], tentative: [], absent: [] };
  for (const row of rows) sections[row.response].push(row);
  for (const key of RESPONSES) sections[key].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return sections;
}

/** "12 via web · 9 via Discord": how the answers split by surface, all responses counted. */
export function sourceSplit(rows: { source: SignupSource }[]): { web: number; discord: number } {
  let web = 0;
  let discord = 0;
  for (const row of rows) if (row.source === 'discord') discord += 1; else web += 1;
  return { web, discord };
}

export function totalCounts(counts: RoleCounts | Composition): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

/** What the schedule form submits: guild-time wall clock, never an instant. */
export type RaidInput = {
  /** The raid template the event starts from; the name is derived from it. */
  templateId: string;
  /** YYYY-MM-DD in guild time. */
  date: string;
  /** HH:MM, 24-hour, in guild time. */
  time: string;
  durationMin: number;
  requirements: Composition;
  notes: string;
  /** Reserves allowed for this raid. Left out, a new raid stores yes and an edit keeps the stored value. */
  reservesAllowed?: boolean;
  /** Reserves per member, 1 to 5. Left out, a new raid stores 2 and an edit keeps the stored value. */
  reserveCount?: number;
  /** Stand-by allowed for this raid. Left out, a new raid stores yes and an edit keeps the stored value. */
  standbyAllowed?: boolean;
  /** Words added to the title ("Key Run"); empty or null means none. Left out, an edit keeps the stored value. */
  titleAddition?: string | null;
  /** Sign-ups close before the start (on) or stay open until it (off). Left out, a new raid closes 2 hours before and an edit keeps its lock offset. */
  closeBeforeStart?: boolean;
  /** The core list, as character ids (SYNC-SPEC §7, Core characters). Left out, a new raid has none and an edit keeps its list. */
  core?: string[];
  /** Roster lock-in, whole hours before the start. Left out, a new raid takes 24 and an edit keeps its own. */
  lockInHours?: number;
};

export const RAID_NOTES_MAX = 500;
/** The Length dropdown's usual choices; any template length is added when it is not one of them. */
export const DURATIONS = [90, 120, 150, 180, 210, 240, 270, 300, 330, 360] as const;
/** The lengths a raid may have: the same as a template's (30–480 minutes, quarter hours). */
export const RAID_MIN_DURATION = 30;
export const RAID_MAX_DURATION = 480;
export const RAID_DURATION_STEP = 15;
export const PICK_TEMPLATE = 'Pick a raid template.';

export function isRaidLength(min: number): boolean {
  return Number.isInteger(min) && min >= RAID_MIN_DURATION && min <= RAID_MAX_DURATION && min % RAID_DURATION_STEP === 0;
}

/** The Length dropdown's choices, with `current` added when it is not a usual one. */
export function durationOptions(current: number): number[] {
  const all: number[] = [...DURATIONS];
  if (isRaidLength(current) && !all.includes(current)) all.push(current);
  return all.sort((a, b) => a - b);
}

/** "45 minutes", "1 hour 15 minutes", "1½ hours", "3 hours". */
export function durationLabel(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const hours = (n: number) => `${n} ${n === 1 ? 'hour' : 'hours'}`;
  if (h === 0) return `${m} minutes`;
  if (m === 0) return hours(h);
  if (m === 30) return `${h}½ hours`;
  return `${hours(h)} ${m} minutes`;
}

/** An active raid template as the schedule form needs it. */
export type RaidTemplateOption = { id: string; name: string; durationMin: number; requirements: Composition };
export const DEFAULT_REQUIREMENTS: Composition = { tank: 2, healer: 8, dps: 20 };

/** SYNC-SPEC §3: sign-ups close this long before the start unless a series says otherwise. */
export const DEFAULT_LOCK_MINUTES = 120;

export function locksAtFor(startsAt: Date, lockMinutesBefore = DEFAULT_LOCK_MINUTES): Date {
  if (openUntilStart()) return new Date(startsAt.getTime());
  return new Date(startsAt.getTime() - lockMinutesBefore * 60_000);
}

/** How many minutes before the start a raid's sign-ups close; 0 when they stay open until the start. */
export function lockOffsetMinutes(startsAt: Date, locksAt: Date): number {
  return Math.max(0, Math.round((startsAt.getTime() - locksAt.getTime()) / 60_000));
}

/**
 * The lock offset a save stores. Off is 0. On keeps the raid's own offset when it has one
 * (a series' custom lock), else 2 hours. Left out, a new raid (`current` null) takes 2 hours
 * and an edit keeps what it has.
 */
export function lockMinutesFor(closeBeforeStart: boolean | undefined, current: number | null): number {
  if (closeBeforeStart === false) return 0;
  if (closeBeforeStart === undefined) return current ?? DEFAULT_LOCK_MINUTES;
  return current !== null && current > 0 ? current : DEFAULT_LOCK_MINUTES;
}

/** SYNC-SPEC §7, Roster lock-in: 24 hours before the start unless set, at most a week. */
export const DEFAULT_LOCK_IN_HOURS = 24;
export const MAX_LOCK_IN_HOURS = 168;
/** A raid's core list is never longer than the biggest raid. */
export const MAX_CORE = 40;

/**
 * Lock-in can't be later than "Sign-ups close" (SYNC-SPEC §7, Roster lock-in): `lockInHours`
 * must reach at least as far before the start as the lock does. Null when it does.
 */
export function lockInError(startsAt: Date, locksAt: Date, lockInHours: number): string | null {
  const close = lockOffsetMinutes(startsAt, locksAt);
  if (lockInHours * 60 >= close) return null;
  const least = Math.ceil(close / 60);
  return `Lock-in can't be later than sign-ups close, ${durationLabel(close)} before the start. Use ${least} ${least === 1 ? 'hour' : 'hours'} or more.`;
}

export type ParsedRaid = { ok: true; value: RaidInput; startsAt: Date } | { ok: false; error: string };

/**
 * Validate a schedule / edit body. Every failure names the field so the form can show
 * it; the instant is derived here so the route and the form agree on guild time.
 */
export function parseRaidInput(body: unknown): ParsedRaid {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const templateId = typeof b.templateId === 'string' ? b.templateId : '';
  if (!templateId) return { ok: false, error: PICK_TEMPLATE };

  const date = typeof b.date === 'string' ? b.date : '';
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const time = typeof b.time === 'string' ? b.time : '';
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) return { ok: false, error: 'Pick a date and a start time.' };
  const [year, month, day] = [Number(dm[1]), Number(dm[2]), Number(dm[3])];
  const [hour, minute] = [Number(tm[1]), Number(tm[2])];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return { ok: false, error: 'That date or time is not real.' };
  const startsAt = zonedTimeToUtc(year, month, day, hour, minute, GUILD_TIMEZONE);
  const back = zonedParts(startsAt, GUILD_TIMEZONE);
  // Also catches a wall time inside the spring-forward gap, which zonedTimeToUtc moves forward.
  if (back.month !== month || back.day !== day || back.hour !== hour || back.minute !== minute) {
    return { ok: false, error: 'That date or time is not real.' };
  }

  const durationMin = typeof b.durationMin === 'number' ? b.durationMin : Number(b.durationMin);
  if (!isRaidLength(durationMin)) return { ok: false, error: 'Pick a raid length.' };

  // The total is checked by the route against the template (`neededError`).
  const parsedReq = parseRequirementsInput(b.requirements);
  if (!parsedReq.ok) return parsedReq;
  const req = parsedReq.value;

  const notes = typeof b.notes === 'string' ? b.notes.trim() : '';
  if (notes.length > RAID_NOTES_MAX) return { ok: false, error: `Keep the notes under ${RAID_NOTES_MAX} characters.` };

  if (b.reservesAllowed !== undefined && typeof b.reservesAllowed !== 'boolean') return { ok: false, error: 'Reserves allowed must be on or off.' };
  const reserveCount = b.reserveCount === undefined ? undefined : parseReserveCount(b.reserveCount);
  if (reserveCount && !reserveCount.ok) return { ok: false, error: reserveCount.error };
  if (b.standbyAllowed !== undefined && typeof b.standbyAllowed !== 'boolean') return { ok: false, error: 'Allow stand-by must be on or off.' };

  if (b.closeBeforeStart !== undefined && typeof b.closeBeforeStart !== 'boolean') return { ok: false, error: 'Close sign-ups before the start must be on or off.' };

  // The whole name's length is checked by the route against the template (`raidNameError`).
  const addition = parseTitleAddition(b.titleAddition);
  if (!addition.ok) return addition;

  // Lock-in against "Sign-ups close" and the characters themselves are checked by the route (`lockInError`, lib/core-list.ts).
  const lockInHours = b.lockInHours;
  if (lockInHours !== undefined && !(typeof lockInHours === 'number' && Number.isInteger(lockInHours) && lockInHours >= 0 && lockInHours <= MAX_LOCK_IN_HOURS)) {
    return { ok: false, error: `Roster lock-in is a whole number of hours, up to ${MAX_LOCK_IN_HOURS}.` };
  }
  if (b.core !== undefined && !(Array.isArray(b.core) && b.core.every((c) => typeof c === 'string' && c !== ''))) return { ok: false, error: 'Pick core members from the list.' };
  const core = b.core === undefined ? undefined : [...new Set(b.core as string[])];
  if (core && core.length > MAX_CORE) return { ok: false, error: `Pick at most ${MAX_CORE} core characters.` };

  return {
    ok: true,
    value: { templateId, date, time, durationMin, requirements: req, notes, ...(b.reservesAllowed === undefined ? {} : { reservesAllowed: b.reservesAllowed }), ...(reserveCount?.ok ? { reserveCount: reserveCount.value } : {}), ...(b.standbyAllowed === undefined ? {} : { standbyAllowed: b.standbyAllowed }), ...(b.titleAddition === undefined ? {} : { titleAddition: addition.value }), ...(b.closeBeforeStart === undefined ? {} : { closeBeforeStart: b.closeBeforeStart }), ...(core === undefined ? {} : { core }), ...(lockInHours === undefined ? {} : { lockInHours: lockInHours as number }) },
    startsAt,
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The form values for an existing raid, in guild time. */
export function raidToInput(raid: { templateId?: string | null; startsAt: string; durationMin: number; requirements: Composition; notes: string | null; reservesAllowed?: boolean; reserveCount?: number; standbyAllowed?: boolean; titleAddition?: string | null; locksAt?: string }): RaidInput {
  const p = zonedParts(new Date(raid.startsAt), GUILD_TIMEZONE);
  return {
    templateId: raid.templateId ?? '',
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time: `${pad(p.hour)}:${pad(p.minute)}`,
    durationMin: raid.durationMin,
    requirements: raid.requirements,
    notes: raid.notes ?? '',
    reservesAllowed: raid.reservesAllowed ?? true,
    reserveCount: raid.reserveCount ?? DEFAULT_RESERVE_COUNT,
    standbyAllowed: raid.standbyAllowed ?? true,
    titleAddition: raid.titleAddition ?? '',
    // On unless the lock is at the start; a raid without a lock time reads as on.
    closeBeforeStart: raid.locksAt ? Date.parse(raid.locksAt) !== Date.parse(raid.startsAt) : true,
  };
}

/**
 * A blank form, optionally prefilled from a heatmap window: `weekday` (0 = Sunday) and
 * `time` in guild time become the next such date; `length` is minutes.
 */
export function emptyRaidInput(prefill: { weekday?: Weekday; time?: string; length?: number } = {}, now: Date = new Date()): RaidInput {
  const time = prefill.time && /^\d{2}:\d{2}$/.test(prefill.time) ? prefill.time : '19:00';
  const at = prefill.weekday !== undefined ? nextOccurrence(prefill.weekday, time, GUILD_TIMEZONE, now) : now;
  const p = zonedParts(at, GUILD_TIMEZONE);
  const length = prefill.length && (DURATIONS as readonly number[]).includes(prefill.length) ? prefill.length : 180;
  return {
    templateId: '',
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`,
    time,
    durationMin: length,
    requirements: DEFAULT_REQUIREMENTS,
    notes: '',
    reservesAllowed: true,
    reserveCount: DEFAULT_RESERVE_COUNT,
    standbyAllowed: true,
    titleAddition: '',
    closeBeforeStart: true,
  };
}
