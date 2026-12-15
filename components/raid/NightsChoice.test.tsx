import { describe, expect, it } from 'vitest';
import { bothNightsDetail } from './NightsChoice';

describe('both-nights roster result copy', () => {
  it('uses a separate, useful outcome for each night', () => {
    expect(bothNightsDetail([
      { startsAt: '2030-01-01T04:00:00Z', outcome: 'saved', message: null, place: 'roster', role: 'healer', name: 'First' },
      { startsAt: '2030-01-03T04:00:00Z', outcome: 'saved', message: null, place: 'standby', role: 'HEALER', name: 'Second' },
    ])).toBe('Monday: on the roster. Wednesday: on stand-by for Healer.');
  });

  it('calls an unchanged night already marked and preserves a skipped-night reason', () => {
    expect(bothNightsDetail([
      { startsAt: '2030-01-01T04:00:00Z', outcome: 'unchanged', message: null, place: 'roster', role: 'healer', name: 'First' },
      { startsAt: '2030-01-03T04:00:00Z', outcome: 'skipped', message: 'This raid was cancelled.', place: null, role: null, name: 'Second' },
    ])).toBe("Monday: already marked. Wednesday wasn't changed: This raid was cancelled.");
  });
});
