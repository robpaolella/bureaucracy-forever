import { describe, expect, it } from 'vitest';
import {
  formatClock,
  formatClockShort,
  formatRange,
  formatRangeShort,
  formatGuildRange,
  formatGuildRangeShort,
  formatUtcOffset,
  minutesBetween,
  nextOccurrence,
  parseHHMM,
  relativeDate,
  tzOffsetMs,
  viewerTime,
  zoneAbbreviation,
  zonedTimeToUtc,
} from './time';

const CHI = 'America/Chicago';
const LA = 'America/Los_Angeles';
const LON = 'Europe/London';

describe('zonedTimeToUtc', () => {
  it('8:00 PM Chicago is 6:00 PM Los Angeles during US DST', () => {
    const t = zonedTimeToUtc(2026, 9, 29, 20, 0, CHI);
    expect(formatClock(t, LA)).toBe('6:00 PM');
    expect(formatClock(t, CHI)).toBe('8:00 PM');
  });

  it('follows each zone through its own DST change', () => {
    // London leaves DST on 25 Oct 2026; Chicago on 1 Nov 2026. The gap moves for a week.
    const before = zonedTimeToUtc(2026, 10, 21, 20, 0, CHI);
    const between = zonedTimeToUtc(2026, 10, 28, 20, 0, CHI);
    const after = zonedTimeToUtc(2026, 11, 4, 20, 0, CHI);
    expect(formatClock(before, LON)).toBe('2:00 AM');
    expect(formatClock(between, LON)).toBe('1:00 AM');
    expect(formatClock(after, LON)).toBe('2:00 AM');
  });

  it('moves a nonexistent spring-forward time past the gap', () => {
    // Chicago jumps 02:00 → 03:00 on 8 March 2026; 02:30 never happens.
    const t = zonedTimeToUtc(2026, 3, 8, 2, 30, CHI);
    expect(formatClock(t, CHI)).toBe('3:30 AM');
    expect(t.toISOString()).toBe('2026-03-08T08:30:00.000Z');
  });

  it('resolves an ambiguous fall-back time to the earlier instant', () => {
    // Chicago repeats 01:00–02:00 on 1 November 2026.
    const t = zonedTimeToUtc(2026, 11, 1, 1, 30, CHI);
    expect(t.toISOString()).toBe('2026-11-01T06:30:00.000Z'); // CDT, the first pass
    expect(formatClock(t, CHI)).toBe('1:30 AM');
  });

  it('rejects out-of-range wall times', () => {
    expect(() => parseHHMM('24:00')).toThrow();
    expect(() => parseHHMM('12:60')).toThrow();
    expect(() => parseHHMM('8pm')).toThrow();
    expect(parseHHMM('23:59')).toEqual({ hour: 23, minute: 59 });
  });

  it('reports offsets with the right sign', () => {
    const summer = new Date('2026-07-01T12:00:00Z');
    expect(tzOffsetMs(summer, CHI)).toBe(-5 * 3600_000);
    expect(tzOffsetMs(summer, LON)).toBe(1 * 3600_000);
    expect(tzOffsetMs(summer, 'UTC')).toBe(0);
  });
});

describe('nextOccurrence', () => {
  it('finds next Tuesday 8 PM guild time from a Wednesday', () => {
    const from = new Date('2026-09-30T12:00:00Z'); // a Wednesday
    const t = nextOccurrence(2, '20:00', CHI, from);
    expect(t.toISOString()).toBe('2026-10-07T01:00:00.000Z');
  });

  it('returns today when the time has not passed yet', () => {
    const from = new Date('2026-09-29T12:00:00Z'); // Tuesday 07:00 Chicago
    expect(nextOccurrence(2, '20:00', CHI, from).toISOString()).toBe('2026-09-30T01:00:00.000Z');
  });

  it('skips to next week when today’s time has passed', () => {
    const from = new Date('2026-09-30T02:00:00Z'); // Tuesday 21:00 Chicago
    expect(nextOccurrence(2, '20:00', CHI, from).toISOString()).toBe('2026-10-07T01:00:00.000Z');
  });

  it('uses the zone’s calendar, not the server’s', () => {
    // 03:00Z on Wednesday is still Tuesday evening in Los Angeles.
    const from = new Date('2026-09-30T03:00:00Z');
    expect(nextOccurrence(2, '21:00', LA, from).toISOString()).toBe('2026-09-30T04:00:00.000Z');
  });
});

describe('formatting', () => {
  it('drops the first period when both ends share it', () => {
    const s = zonedTimeToUtc(2026, 9, 29, 20, 0, CHI);
    const e = zonedTimeToUtc(2026, 9, 29, 23, 0, CHI);
    expect(formatRange(s, e, CHI)).toBe('8:00 – 11:00 PM');
    expect(formatRange(s, e, LA)).toBe('6:00 – 9:00 PM');
  });

  it('keeps both periods across noon', () => {
    const s = zonedTimeToUtc(2026, 9, 29, 11, 0, CHI);
    const e = zonedTimeToUtc(2026, 9, 29, 13, 0, CHI);
    expect(formatRange(s, e, CHI)).toBe('11:00 AM – 1:00 PM');
  });

  it('formats guild wall times without a date', () => {
    expect(formatGuildRange('20:00', '23:00')).toBe('8:00 – 11:00 PM');
    expect(formatGuildRange('19:00', '22:00')).toBe('7:00 – 10:00 PM');
  });

  it('drops :00 in short ranges but keeps other minutes', () => {
    const s = zonedTimeToUtc(2026, 9, 29, 20, 0, CHI);
    const e = zonedTimeToUtc(2026, 9, 29, 23, 0, CHI);
    expect(formatRangeShort(s, e, CHI)).toBe('8 – 11 PM');
    expect(formatRangeShort(s, e, LA)).toBe('6 – 9 PM');
    expect(formatClockShort(zonedTimeToUtc(2026, 9, 29, 19, 50, CHI), CHI)).toBe('7:50 PM');
    expect(formatGuildRangeShort('20:00', '23:00')).toBe('8 – 11 PM');
    expect(formatGuildRangeShort('19:30', '22:00')).toBe('7:30 – 10 PM');
  });

  it('formats UTC offsets with a real minus sign', () => {
    const summer = new Date('2026-07-01T12:00:00Z');
    expect(formatUtcOffset(summer, CHI)).toBe('UTC−5');
    expect(formatUtcOffset(summer, LON)).toBe('UTC+1');
    expect(formatUtcOffset(summer, 'Asia/Kolkata')).toBe('UTC+5:30');
    expect(formatUtcOffset(summer, 'UTC')).toBe('UTC+0');
  });

  it('measures a night in minutes, wrapping past midnight', () => {
    expect(minutesBetween('20:00', '23:00')).toBe(180);
    expect(minutesBetween('19:00', '22:00')).toBe(180);
    expect(minutesBetween('23:00', '01:00')).toBe(120);
    expect(minutesBetween('22:30', '00:15')).toBe(105);
  });

  it('keeps both periods in a short guild range across noon or midnight', () => {
    expect(formatGuildRangeShort('11:00', '13:00')).toBe('11 AM – 1 PM');
    expect(formatGuildRangeShort('23:00', '01:00')).toBe('11 PM – 1 AM');
  });

  it('names zones', () => {
    expect(zoneAbbreviation(new Date('2026-09-29T00:00:00Z'), CHI)).toBe('CDT');
    expect(zoneAbbreviation(new Date('2026-12-29T00:00:00Z'), CHI)).toBe('CST');
  });
});

describe('viewerTime', () => {
  const NY = 'America/New_York';
  // Tue 29 Sep 2026, 5:00 PM in Los Angeles (guild time).
  const start = zonedTimeToUtc(2026, 9, 29, 17, 0, LA);

  it("shows the viewer's time with its zone and keeps guild time for the popup", () => {
    expect(viewerTime(start, 180, NY)).toEqual({
      text: '8:00 – 11:00 PM EDT',
      guild: '5:00 – 8:00 PM guild time (PDT)',
      label: '8:00 – 11:00 PM EDT, 5:00 – 8:00 PM guild time (PDT)',
    });
    expect(viewerTime(start, 0, NY).text).toBe('8:00 PM EDT');
  });

  it('leads each time with its own date, across the midnight between the zones', () => {
    const late = zonedTimeToUtc(2026, 10, 17, 22, 0, LA);
    expect(viewerTime(late, 0, NY, 'en-US', { date: true })).toEqual({
      text: 'Sunday 18 Oct, 1:00 AM EDT',
      guild: 'Saturday 17 Oct, 10:00 PM guild time (PDT)',
      label: 'Sunday 18 Oct, 1:00 AM EDT, Saturday 17 Oct, 10:00 PM guild time (PDT)',
    });
    expect(viewerTime(late, 0, null, 'en-US', { date: true }).text).toBe('Saturday 17 Oct, 10:00 PM PDT');
    expect(viewerTime(late, 0, null, 'en-US', { date: 'short' }).text).toBe('Sat, Oct 17 · 10:00 PM PDT');
  });

  it('shows the guild zone abbreviation once when the viewer is in guild time', () => {
    const once = { text: '5:00 – 8:00 PM PDT', guild: null, label: '5:00 – 8:00 PM PDT, guild time' };
    expect(viewerTime(start, 180, LA)).toEqual(once);
    // Another zone on the same clock counts as guild time too.
    expect(viewerTime(start, 180, 'America/Vancouver')).toEqual(once);
  });

  it('uses the guild zone abbreviation before the viewer is known', () => {
    expect(viewerTime(start, 0, null)).toEqual({ text: '5:00 PM PDT', guild: null, label: '5:00 PM PDT, guild time' });
  });

  it('computes PDT or PST for the instant, for Tijuana too', () => {
    const winter = zonedTimeToUtc(2026, 12, 1, 17, 0, LA);
    const tj = 'America/Tijuana';
    for (const zone of [null, LA, tj]) {
      expect(viewerTime(start, 0, zone)).toMatchObject({ text: '5:00 PM PDT', guild: null });
      expect(viewerTime(winter, 0, zone)).toEqual({ text: '5:00 PM PST', guild: null, label: '5:00 PM PST, guild time' });
    }
    expect(viewerTime(winter, 0, NY).guild).toBe('5:00 PM guild time (PST)');
  });

  it('follows each zone across a DST change', () => {
    // London falls back on 25 Oct, Los Angeles on 1 Nov: the gap is 7 hours, then 8.
    const before = zonedTimeToUtc(2026, 10, 20, 8, 0, LA);
    const between = zonedTimeToUtc(2026, 10, 27, 8, 0, LA);
    const after = zonedTimeToUtc(2026, 11, 3, 8, 0, LA);
    expect(viewerTime(before, 0, LON)).toMatchObject({ text: '4:00 PM GMT+1', guild: '8:00 AM guild time (PDT)' });
    expect(viewerTime(between, 0, LON)).toMatchObject({ text: '3:00 PM GMT', guild: '8:00 AM guild time (PDT)' });
    expect(viewerTime(after, 0, LON)).toMatchObject({ text: '4:00 PM GMT', guild: '8:00 AM guild time (PST)' });
  });

  it("names the viewer's zone in their language, keeping the clock as is", () => {
    expect(viewerTime(start, 180, LON, 'en-GB').text).toBe('Wed 1:00 – 4:00 AM BST');
    expect(viewerTime(start, 180, 'Australia/Sydney', 'en-AU').text).toBe('Wed 10:00 AM – 1:00 PM AEST');
    expect(viewerTime(start, 180, LON, 'en-GB').guild).toBe('Tue 5:00 – 8:00 PM guild time (PDT)');
  });

  it("names the weekday when the viewer's day is not the guild's", () => {
    const late = zonedTimeToUtc(2026, 9, 29, 20, 0, LA);
    expect(viewerTime(late, 180, LON)).toMatchObject({ text: 'Wed 4:00 – 7:00 AM GMT+1', guild: 'Tue 8:00 – 11:00 PM guild time (PDT)' });
  });

  it('names the weekday always or never when asked', () => {
    expect(viewerTime(start, 0, NY, 'en-US', { weekday: 'always' })).toMatchObject({ text: 'Tue 8:00 PM EDT', guild: 'Tue 5:00 PM guild time (PDT)' });
    expect(viewerTime(start, 0, LON, 'en-US', { weekday: 'never' })).toMatchObject({ text: '1:00 AM GMT+1', guild: '5:00 PM guild time (PDT)' });
    expect(viewerTime(start, 0, LA, 'en-US', { weekday: 'always' }).text).toBe('Tue 5:00 PM PDT');
    // 'guild': the shown time sits beside a date in the viewer's zone, so only the popup names a day.
    expect(viewerTime(start, 0, LON, 'en-US', { weekday: 'guild' })).toMatchObject({ text: '1:00 AM GMT+1', guild: 'Tue 5:00 PM guild time (PDT)' });
    expect(viewerTime(start, 0, NY, 'en-US', { weekday: 'guild' })).toMatchObject({ text: '8:00 PM EDT', guild: '5:00 PM guild time (PDT)' });
    expect(viewerTime(start, 0, LA, 'en-US', { weekday: 'guild' }).text).toBe('5:00 PM PDT');
  });

  it('drops the zone name from the text, never from the accessible name', () => {
    expect(viewerTime(start, 0, NY, 'en-US', { zoneName: false })).toEqual({ text: '8:00 PM', guild: '5:00 PM guild time (PDT)', label: '8:00 PM EDT, 5:00 PM guild time (PDT)' });
    expect(viewerTime(start, 0, LA, 'en-US', { zoneName: false })).toEqual({ text: '5:00 PM', guild: null, label: '5:00 PM PDT, guild time' });
  });
});

describe('relativeDate', () => {
  const now = new Date('2026-11-04T12:00:00Z');
  it('rounds to whole days, months and years', () => {
    expect(relativeDate(new Date('2026-11-04T09:00:00Z'), now)).toBe('today');
    expect(relativeDate(new Date('2026-11-03T09:00:00Z'), now)).toBe('1 day ago');
    expect(relativeDate(new Date('2026-10-20T12:00:00Z'), now)).toBe('15 days ago');
    expect(relativeDate(new Date('2026-09-04T12:00:00Z'), now)).toBe('2 months ago');
    expect(relativeDate(new Date('2024-10-01T12:00:00Z'), now)).toBe('2 years ago');
    expect(relativeDate(new Date('2027-01-01T12:00:00Z'), now)).toBe('today');
  });
});
