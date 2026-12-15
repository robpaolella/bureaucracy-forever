import { describe, expect, it } from 'vitest';
import { bothNightsOpen } from './signup-both-nights';

const startsAt = new Date('2099-06-01T20:00:00Z');
const now = new Date('2099-06-01T19:00:00Z');
const night = { status: 'SCHEDULED' as const, startsAt, locksAt: startsAt, cancelledAt: null, durationMin: 120 };
describe('bothNightsOpen uses the ordinary member closing rule', () => {
  it('is open only when both are open', () => {
    expect(bothNightsOpen(night, night, now)).toBe(true);
    for (const status of ['LOCKED', 'DONE', 'CANCELLED'] as const) {
      expect(bothNightsOpen({ ...night, status }, night, now)).toBe(false);
      expect(bothNightsOpen(night, { ...night, status }, now)).toBe(false);
    }
  });
  it('uses stored effective locksAt, including the OPEN_UNTIL_START start-time boundary', () => {
    expect(bothNightsOpen(night, { ...night, locksAt: now }, now)).toBe(false);
    expect(bothNightsOpen(night, night, startsAt)).toBe(false);
    expect(bothNightsOpen(night, night, new Date(startsAt.getTime() - 1))).toBe(true);
  });
  it('checks cancellation and elapsed duration even before the tick updates status', () => {
    expect(bothNightsOpen({ ...night, cancelledAt: now }, night, now)).toBe(false);
    const past = { ...night, startsAt: new Date('2099-05-01'), locksAt: new Date('2099-07-01') };
    expect(bothNightsOpen(past, night, now)).toBe(false);
  });
});
