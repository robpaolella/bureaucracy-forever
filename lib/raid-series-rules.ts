/**
 * Officer inputs for raid templates and series (SYNC-SPEC §3, §9.3). Pure validation shared
 * by the routes and the forms.
 */
import { DEFAULT_LOCK_IN_HOURS, lockInError, locksAtFor, MAX_CORE, MAX_LOCK_IN_HOURS, mustAddUpTo, parseRequirementsInput, totalCounts, type Composition } from '@/lib/raids';
import { parseReserveCount } from '@/lib/loot-rules';
import { parseTitleAddition } from '@/lib/series';

export type TemplateInput = { name: string; short: string; size: number; durationMin: number; requirements: Composition; active: boolean; /** The in-game instance id (GetInstanceInfo), or null when not set. */ instance: number | null };
/** `titleAddition` is the words after the template name in every raid the series makes; empty or null means none. */
export type SeriesInput = { templateId: string; weekday: number; startTime: string; durationMin: number; notes: string; titleAddition: string | null; postAheadDays: number; lockMinutesBefore: number; horizonWeeks: number; active: boolean;
  /** Roster lock-in, in hours before each raid's start (default 24). */
  lockInHours?: number;
  /** Reserves per member on each raid it makes, 1 to 5; left out, a new series uses 2 and an edit keeps the stored value. Raids already made keep their own. */
  reserveCount?: number;
  /** The series' core list as character ids; left out, an edit keeps the stored list and a new series has none. */
  core?: string[];
};

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const int = (v: unknown) => (typeof v === 'number' ? v : Number(v));
/** The column is a 32-bit integer. */
const INSTANCE_MAX = 2_147_483_647;
export const INSTANCE_ERROR = 'The instance number is a whole number above 0, or leave it blank.';

/** Blank (or missing) means not set; anything else must be a whole number from 1 up. */
function parseInstance(v: unknown): { ok: true; value: number | null } | { ok: false } {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return { ok: true, value: null };
    if (!/^\d+$/.test(t)) return { ok: false };
    v = Number(t);
  }
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= INSTANCE_MAX ? { ok: true, value: v } : { ok: false };
}

const inRange = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;

export function parseTemplateInput(body: unknown): Parsed<TemplateInput> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 60) return { ok: false, error: 'Give the template a name under 60 characters.' };
  const short = typeof b.short === 'string' ? b.short.trim() : '';
  if (!short || short.length > 8) return { ok: false, error: 'The short name is 1 to 8 characters.' };
  const size = int(b.size);
  if (!inRange(size, 5, 40)) return { ok: false, error: 'Size is 5 to 40.' };
  const durationMin = int(b.durationMin);
  if (!inRange(durationMin, 30, 480) || durationMin % 15 !== 0) return { ok: false, error: 'Length is 30 to 480 minutes, in quarter hours.' };
  const parsedReq = parseRequirementsInput(b.requirements);
  if (!parsedReq.ok) return parsedReq;
  const requirements = parsedReq.value;
  if (totalCounts(requirements) !== size) return { ok: false, error: mustAddUpTo(size) };
  const instance = parseInstance(b.instance);
  if (!instance.ok) return { ok: false, error: INSTANCE_ERROR };
  return { ok: true, value: { name, short, size, durationMin, requirements, active: b.active !== false, instance: instance.value } };
}

export function parseSeriesInput(body: unknown): Parsed<SeriesInput> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const templateId = typeof b.templateId === 'string' && b.templateId ? b.templateId : '';
  if (!templateId) return { ok: false, error: 'Pick a template.' };
  const weekday = int(b.weekday);
  if (!inRange(weekday, 0, 6)) return { ok: false, error: 'Pick a weekday.' };
  const startTime = typeof b.startTime === 'string' ? b.startTime : '';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) return { ok: false, error: 'Start is HH:MM in guild time.' };
  const durationMin = int(b.durationMin);
  if (!inRange(durationMin, 30, 480) || durationMin % 15 !== 0) return { ok: false, error: 'Length is 30 to 480 minutes, in quarter hours.' };
  const notes = typeof b.notes === 'string' ? b.notes.trim().slice(0, 500) : '';
  // The whole name's length is checked against the template (`raidNameError`) by the route and the form.
  const addition = parseTitleAddition(b.titleAddition);
  if (!addition.ok) return addition;
  const postAheadDays = b.postAheadDays === undefined ? 14 : int(b.postAheadDays);
  if (!inRange(postAheadDays, 1, 60)) return { ok: false, error: 'Post ahead is 1 to 60 days.' };
  const lockMinutesBefore = b.lockMinutesBefore === undefined ? 120 : int(b.lockMinutesBefore);
  if (!inRange(lockMinutesBefore, 0, 1440)) return { ok: false, error: 'Lock is 0 to 1440 minutes before the start.' };
  const horizonWeeks = b.horizonWeeks === undefined ? 4 : int(b.horizonWeeks);
  if (!inRange(horizonWeeks, 1, 12)) return { ok: false, error: 'Horizon is 1 to 12 weeks.' };
  const lockInHours = b.lockInHours === undefined ? DEFAULT_LOCK_IN_HOURS : int(b.lockInHours);
  if (!inRange(lockInHours, 0, MAX_LOCK_IN_HOURS)) return { ok: false, error: `Lock-in is 0 to ${MAX_LOCK_IN_HOURS} hours before the start.` };
  const reserveCount = b.reserveCount === undefined ? undefined : parseReserveCount(b.reserveCount);
  if (reserveCount && !reserveCount.ok) return { ok: false, error: reserveCount.error };
  // Lock-in against "Sign-ups close": the same rule as a raid's, on the series' offset.
  const at = new Date(0);
  const lateLockIn = lockInError(at, locksAtFor(at, lockMinutesBefore), lockInHours);
  if (lateLockIn) return { ok: false, error: lateLockIn };
  if (b.core !== undefined && !(Array.isArray(b.core) && b.core.every((c) => typeof c === 'string' && c !== ''))) return { ok: false, error: 'Pick core members from the list.' };
  const core = b.core === undefined ? undefined : [...new Set(b.core as string[])];
  if (core && core.length > MAX_CORE) return { ok: false, error: `Pick at most ${MAX_CORE} core characters.` };
  return { ok: true, value: { templateId, weekday, startTime, durationMin, notes, titleAddition: addition.value, postAheadDays, lockMinutesBefore, horizonWeeks, active: b.active !== false, lockInHours, ...(reserveCount?.ok ? { reserveCount: reserveCount.value } : {}), ...(core === undefined ? {} : { core }) } };
}

export const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
