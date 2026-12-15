import { describe, expect, it } from 'vitest';
import { linkedNight, raidLinkError, raidLinkEditError, raidWeekReset } from './raid-link';
import { GUILD_TIMEZONE } from './config';
import { zonedParts, zonedTimeToUtc } from './time';

const guild = (year: number, month: number, day: number, hour = 20, minute = 0) => zonedTimeToUtc(year, month, day, hour, minute, GUILD_TIMEZONE);
const first = (startsAt: Date, durationMin = 180) => ({ startsAt, durationMin });
describe('linked raid week and order', () => {
  it('uses Tuesday 7 AM inclusive, down to the last millisecond of the old week', () => {
    const reset = guild(2026, 12, 22, 7);
    expect(raidWeekReset(guild(2026, 12, 22, 6, 59))).toEqual(reset);
    expect(raidWeekReset(new Date(reset.getTime() - 1))).toEqual(reset);
    expect(raidWeekReset(reset)).toEqual(guild(2026, 12, 29, 7));
  });
  it.each([[2027, 3, 9, 16, 167], [2027, 11, 2, 9, 169]])('keeps reset at 7 AM across DST in %i/%i', (year, month, start, end, hours) => {
    const from = guild(year, month, start, 7);
    const reset = raidWeekReset(from);
    expect(reset).toEqual(guild(year, month, end, 7));
    expect((reset.getTime() - from.getTime()) / 3600_000).toBe(hours);
    expect(zonedParts(reset, GUILD_TIMEZONE).hour).toBe(7);
    expect(raidLinkError(first(from), { startsAt: new Date(reset.getTime() - 1) })).toBeNull();
    expect(raidLinkError(first(from), { startsAt: reset })).toMatch(/same raid week/);
  });
  it('allows Tuesday and Thursday but refuses Monday and Wednesday with the named reset', () => {
    expect(raidLinkError(first(guild(2026, 12, 15)), { startsAt: guild(2026, 12, 17) })).toBeNull();
    expect(raidLinkError(first(guild(2026, 12, 21)), { startsAt: guild(2026, 12, 23) })).toBe('The follow-up night has to be in the same raid week. Raids reset Tuesday, Dec 22 at 7:00 AM guild time.');
  });
  it('refuses before and exactly at the end; order wins even when the week is wrong', () => {
    for (const startsAt of [guild(2026, 12, 8), guild(2026, 12, 15, 22, 59), guild(2026, 12, 15, 23)]) {
      expect(raidLinkError(first(guild(2026, 12, 15)), { startsAt })).toBe('The follow-up night has to start after the first night ends (11:00 PM guild time).');
    }
    expect(raidLinkError(first(guild(2026, 12, 15)), { startsAt: guild(2026, 12, 15, 23, 1) })).toBeNull();
  });
  it('formats an end after midnight on the guild clock', () => {
    expect(raidLinkError(first(guild(2026, 12, 15, 23)), { startsAt: guild(2026, 12, 16, 1) })).toMatch(/\(2:00 AM guild time\)/);
  });
});
describe('linked edit wording', () => {
  it('names the follow-up start when editing the first night, and its end when editing the follow-up', () => {
    const a = first(guild(2026, 12, 17, 19), 120), b = { startsAt: guild(2026, 12, 17) };
    expect(raidLinkEditError(a, b, false, false)).toBe('This night has to end before the follow-up night starts (Thursday, Dec 17, 8:00 PM guild time).');
    expect(raidLinkEditError(a, b, true, false)).toBe('The follow-up night has to start after the first night ends (9:00 PM guild time).');
  });
  it('uses edit-only week wording and leaves a legacy week alone for a length edit', () => {
    const a = first(guild(2026, 12, 21)), b = { startsAt: guild(2026, 12, 23) };
    expect(raidLinkEditError(a, b, true, true)).toBe('Both nights have to be in the same raid week. Raids reset Tuesday, Dec 22 at 7:00 AM guild time.');
    expect(raidLinkEditError(a, b, true, false)).toBeNull();
    expect(raidLinkError(a, b)).toMatch(/^The follow-up night has to be in the same raid week/);
  });
});
describe('linked card/detail projection', () => {
  const other = { id: 'r2', name: 'Sample', startsAt: guild(2026, 12, 17), durationMin: 180, cancelledAt: null };
  it('is null without a link', () => { expect(linkedNight({ firstNight: null, followUp: null })).toBeNull(); });
  it('identifies the night being read, not the partner', () => {
    const expected = { id: 'r2', name: 'Sample', startsAt: other.startsAt.toISOString(), durationMin: 180, cancelled: false };
    expect(linkedNight({ followUp: other })).toEqual({ ...expected, night: 'first' });
    expect(linkedNight({ firstNight: other })).toEqual({ ...expected, night: 'follow_up' });
    expect(linkedNight({ followUp: { ...other, cancelledAt: new Date() } })).toEqual({ ...expected, cancelled: true, night: 'first' });
  });
});
