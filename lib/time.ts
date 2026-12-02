/**
 * Time helpers built on Intl only. docs/01 § Time: no time is ever rendered unlabelled, the
 * guild zone is one constant, and offsets are real (DST transitions differ by zone).
 */
import { GUILD_TIMEZONE } from '@/lib/config';

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

const SHORT_DAYS: Record<string, Weekday> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: Weekday };

const partFormatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(zone: string): Intl.DateTimeFormat {
  let f = partFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    partFormatters.set(zone, f);
  }
  return f;
}

/** Wall-clock parts of `date` as seen in `zone`. */
export function zonedParts(date: Date, zone: string): ZonedParts {
  const map: Record<string, string> = {};
  for (const p of partsFormatter(zone).formatToParts(date)) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: SHORT_DAYS[map.weekday],
  };
}

/** Offset of `zone` from UTC at `date`, in milliseconds (positive east of UTC). */
export function tzOffsetMs(date: Date, zone: string): number {
  const p = zonedParts(date, zone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const utc = Math.floor(date.getTime() / 1000) * 1000;
  return wall - utc;
}

/**
 * The instant at which `zone`'s clocks read the given wall time.
 *
 * DST edges: a wall time that does not exist (the spring-forward gap) is moved forward
 * past the gap, so 02:30 on a day the clocks jump 02:00→03:00 becomes 03:30. A wall time
 * that occurs twice (the fall-back hour) resolves to the earlier instant.
 */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, zone: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  // Two passes handle a DST boundary between the guess and the answer.
  let utc = guess - tzOffsetMs(new Date(guess), zone);
  utc = guess - tzOffsetMs(new Date(utc), zone);
  // In a gap the clocks never read the requested time; the result lands before the gap.
  // Add the shortfall so it lands after it instead.
  const back = zonedParts(new Date(utc), zone);
  const got = Date.UTC(back.year, back.month - 1, back.day, back.hour, back.minute);
  if (got !== guess) utc += guess - got;
  return new Date(utc);
}

export function parseHHMM(hhmm: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) throw new Error(`Bad time "${hhmm}", expected HH:MM`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`Bad time "${hhmm}", hour must be 0–23 and minute 0–59`);
  return { hour, minute };
}

/**
 * The next instant (at or after `from`) when it is `hhmm` on `weekday` in `zone`.
 * Walks the zone's own calendar, so the answer is right across DST changes.
 */
export function nextOccurrence(weekday: Weekday, hhmm: string, zone: string = GUILD_TIMEZONE, from: Date = new Date()): Date {
  const today = zonedParts(from, zone);
  const { hour, minute } = parseHHMM(hhmm);
  for (let add = 0; add <= 7; add++) {
    const cal = new Date(Date.UTC(today.year, today.month - 1, today.day + add));
    if (cal.getUTCDay() !== weekday) continue;
    const candidate = zonedTimeToUtc(cal.getUTCFullYear(), cal.getUTCMonth() + 1, cal.getUTCDate(), hour, minute, zone);
    if (candidate.getTime() >= from.getTime()) return candidate;
  }
  throw new Error('unreachable: a weekday recurs within eight days');
}

/** "8:00 PM" in `zone`. `withPeriod: false` drops the AM/PM. */
export function formatClock(date: Date, zone: string, withPeriod = true): string {
  const s = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true }).format(date);
  return withPeriod ? s.replace(' ', ' ') : s.replace(/\s*[AP]M$/i, '');
}

export function periodOf(date: Date, zone: string): 'AM' | 'PM' {
  return zonedParts(date, zone).hour < 12 ? 'AM' : 'PM';
}

/** "8:00 – 11:00 PM", or "11:00 AM – 1:00 PM" when the range crosses noon. */
export function formatRange(start: Date, end: Date, zone: string): string {
  const same = periodOf(start, zone) === periodOf(end, zone);
  return `${formatClock(start, zone, !same)} – ${formatClock(end, zone)}`;
}

/** Guild wall time as text, no date needed: "20:00" → "8:00 PM". */
export function formatGuildClock(hhmm: string, withPeriod = true): string {
  const { hour, minute } = parseHHMM(hhmm);
  const d = new Date(Date.UTC(2026, 0, 4, hour, minute));
  return formatClock(d, 'UTC', withPeriod);
}

export function formatGuildRange(startHHMM: string, endHHMM: string): string {
  const s = parseHHMM(startHHMM);
  const e = parseHHMM(endHHMM);
  const same = s.hour < 12 === e.hour < 12;
  return `${formatGuildClock(startHHMM, !same)} – ${formatGuildClock(endHHMM)}`;
}

/** "8 PM" / "8:30 PM": like formatClock but drops ":00". Week-strip cells use this. */
export function formatClockShort(date: Date, zone: string, withPeriod = true): string {
  return formatClock(date, zone, withPeriod).replace(/:00(?=\s|$)/, '');
}

/** "8 – 11 PM", or "11 AM – 1 PM" across noon. */
export function formatRangeShort(start: Date, end: Date, zone: string): string {
  const same = periodOf(start, zone) === periodOf(end, zone);
  return `${formatClockShort(start, zone, !same)} – ${formatClockShort(end, zone)}`;
}

export function formatGuildRangeShort(startHHMM: string, endHHMM: string): string {
  const s = parseHHMM(startHHMM);
  const e = parseHHMM(endHHMM);
  const same = s.hour < 12 === e.hour < 12;
  const short = (clock: string) => clock.replace(/:00(?=\s|$)/, '');
  return `${short(formatGuildClock(startHHMM, !same))} – ${short(formatGuildClock(endHHMM))}`;
}

/**
 * Minutes from one guild wall time to the next occurrence of another, e.g. "20:00" →
 * "23:00" = 180. A range that crosses midnight ("23:00" → "01:00") is 120, not negative.
 */
export function minutesBetween(startHHMM: string, endHHMM: string): number {
  const s = parseHHMM(startHHMM);
  const e = parseHHMM(endHHMM);
  const diff = e.hour * 60 + e.minute - (s.hour * 60 + s.minute);
  return diff < 0 ? diff + 24 * 60 : diff;
}

/** "UTC−5", "UTC+1", "UTC+5:30", "UTC+0" for `zone` at `date`. Uses a real minus sign. */
export function formatUtcOffset(date: Date, zone: string): string {
  const minutes = Math.round(tzOffsetMs(date, zone) / 60_000);
  const sign = minutes < 0 ? '−' : '+';
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

/** "CDT", "PDT", "GMT+1" for `zone` at `date`. `locale` picks the naming: en-GB says "BST". */
export function zoneAbbreviation(date: Date, zone: string, locale = 'en-US'): string {
  const part = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: 'short' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName');
  // Some browsers' Intl data says "GMT+0" where Node says "GMT"; show the plain name.
  return part?.value.replace(/^(GMT|UTC)[+−-]0$/, '$1') ?? zone;
}

export type ViewerTime = {
  /** What the page shows: the viewer's time with its zone (the guild zone's abbreviation when they share it). */
  text: string;
  /** Guild time for the hover/tap/focus popup; null when `text` already is guild time. */
  guild: string | null;
  /** Both, for the accessible name. */
  label: string;
};

const SHORT_WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const SHORT_MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** "Saturday 17 Oct": `date`'s calendar day in `zone`. */
export function formatLongDate(date: Date, zone: string): string {
  const p = zonedParts(date, zone);
  return `${WEEKDAY_NAMES[p.weekday]} ${p.day} ${SHORT_MONTH[p.month - 1]}`;
}

/** "Wed, Dec 2": `date`'s calendar day in `zone`, short. */
export function formatShortDate(date: Date, zone: string): string {
  const p = zonedParts(date, zone);
  return `${SHORT_WEEKDAY[p.weekday]}, ${SHORT_MONTH[p.month - 1]} ${p.day}`;
}

export type ViewerTimeOptions = {
  /**
   * When both times carry a weekday: only when the days differ (default), always, or never.
   * 'guild' is 'differs' for the popup only, for a time shown beside a date in the viewer's zone.
   */
  weekday?: 'differs' | 'always' | 'never' | 'guild';
  /** false drops the viewer's zone name from `text` (a column header names it); `label` keeps it. */
  zoneName?: boolean;
  /** true leads each time with its own long date ("Saturday 17 Oct, 10:00 PM"), in place of a weekday; 'short' with a short one ("Wed, Dec 2 · 10:00 PM"). */
  date?: boolean | 'short';
};

/**
 * A time as the viewer reads it: "8:00 – 11:00 PM EDT", with guild time
 * ("5:00 – 8:00 PM guild time (PDT)") kept for the popup. Before the viewer's zone is known,
 * or when it matches guild time, the guild time shows once with the guild zone's abbreviation
 * ("8:00 – 11:00 PM PDT"), and only the accessible name says "guild time". When the viewer's day
 * differs from the guild's, both carry their weekday so a date shown in guild time still reads
 * right. `durationMin` 0 is a single instant. `locale` (the browser's language) names the
 * viewer's zone the way they know it, "BST" rather than "GMT+1" in en-GB; clocks stay en-US.
 */
export function viewerTime(start: Date, durationMin: number, viewerZone: string | null, locale = 'en-US', options: ViewerTimeOptions = {}): ViewerTime {
  const { weekday = 'differs', zoneName = true, date = false } = options;
  const end = new Date(start.getTime() + durationMin * 60_000);
  const text = (zone: string) => `${date === 'short' ? `${formatShortDate(start, zone)} · ` : date ? `${formatLongDate(start, zone)}, ` : ''}${durationMin > 0 ? formatRange(start, end, zone) : formatClock(start, zone)}`;
  const sameAsGuild = (zone: string) => [start, end].every((d) => tzOffsetMs(d, zone) === tzOffsetMs(d, GUILD_TIMEZONE));
  const home = zonedParts(start, GUILD_TIMEZONE);
  const local = viewerZone ? zonedParts(start, viewerZone) : home;
  const showDay = !date && (weekday === 'always' || ((weekday === 'differs' || weekday === 'guild') && local.day !== home.day));
  const day = (p: ZonedParts) => (showDay ? `${SHORT_WEEKDAY[p.weekday]} ` : '');
  if (!viewerZone || sameAsGuild(viewerZone)) {
    const clock = `${day(home)}${text(GUILD_TIMEZONE)}`;
    const named = `${clock} ${zoneAbbreviation(start, GUILD_TIMEZONE)}`;
    return { text: zoneName ? named : clock, guild: null, label: `${named}, guild time` };
  }
  const clock = `${weekday === 'guild' ? '' : day(local)}${text(viewerZone)}`;
  const named = `${clock} ${zoneAbbreviation(start, viewerZone, locale)}`;
  const guild = `${day(home)}${text(GUILD_TIMEZONE)} guild time (${zoneAbbreviation(start, GUILD_TIMEZONE)})`;
  return { text: zoneName ? named : clock, guild, label: `${named}, ${guild}` };
}

/** The viewer's IANA zone. Falls back to UTC where Intl cannot say. */
export function detectTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * A coarse relative date for things like "Joined": "today", "3 days ago", "2 months ago",
 * "1 year ago". Rounds to the nearest whole unit; a future date reads "today".
 */
export function relativeDate(then: Date, now: Date = new Date()): string {
  const days = Math.floor((now.getTime() - then.getTime()) / 86_400_000);
  if (days < 1) return 'today';
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  const months = Math.round(days / 30.4375);
  if (months < 12) return `${months} month${months === 1 ? '' : 's'} ago`;
  const years = Math.round(days / 365.25);
  return `${years} year${years === 1 ? '' : 's'} ago`;
}
