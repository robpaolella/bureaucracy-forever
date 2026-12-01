import { describe, expect, it } from 'vitest';
import { attendanceCandidates, groupByRole, overByRole, signupsClosed, splitStanding, type DetailRow } from './raid-detail';

const row = (over: Partial<DetailRow>): DetailRow => ({
  userId: over.name ?? 'u',
  name: 'Redtape',
  character: 'Redtape',
  wowClass: 'warrior',
  spec: 'Protection',
  role: 'tank',
  level: 60,
  standing: 'ROSTER',
  response: 'accept',
  attended: null,
  source: 'web',
  reason: null,
  setBy: null,
  updatedAt: '2026-11-19T00:00:00.000Z',
  ...over,
});

describe('groupByRole', () => {
  it('orders tank, healer, DPS (melee and ranged together), then answered members without a main', () => {
    const groups = groupByRole([row({ name: 'Rangy', role: 'ranged' }), row({ name: 'Stabby', role: 'melee' }), row({ name: 'Nomain', role: null, wowClass: null }), row({ name: 'Tanky', role: 'tank' }), row({ name: 'Healy', role: 'healer' })]);
    expect(groups.map((g) => g.role)).toEqual(['tank', 'healer', 'dps', 'none']);
    expect(groups[2].rows.map((r) => r.name).sort()).toEqual(['Rangy', 'Stabby']);
  });

  it('keeps the three role groups even when empty, and drops "none" when nobody is in it', () => {
    expect(groupByRole([]).map((g) => [g.role, g.rows.length])).toEqual([['tank', 0], ['healer', 0], ['dps', 0]]);
  });

  it('holds only Accept and Tentative, accepted first then by name', () => {
    const [group] = groupByRole([row({ name: 'Zed', response: 'absent' }), row({ name: 'Bob', response: null }), row({ name: 'Cat', response: 'tentative' }), row({ name: 'Bea' }), row({ name: 'Al' })]);
    expect(group.rows.map((r) => r.name)).toEqual(['Al', 'Bea', 'Cat']);
  });

  it('leaves stand-by out of the role groups, even when given every row', () => {
    const [group] = groupByRole([row({ name: 'Slot' }), row({ name: 'Waiting', standing: 'BENCH' })]);
    expect(group.rows.map((r) => r.name)).toEqual(['Slot']);
  });

  it('keeps an answered member without a character visible', () => {
    const none = groupByRole([row({ name: 'Nomain', role: null, wowClass: null, character: null, response: 'tentative' })]).find((g) => g.role === 'none');
    expect(none?.rows.map((r) => r.name)).toEqual(['Nomain']);
  });
});

describe('splitStanding', () => {
  it('puts slot holders and the unanswered and declined rows on the roster, and Accept or Tentative bench rows on stand-by', () => {
    const split = splitStanding([
      row({ name: 'Quiet', response: null }),
      row({ name: 'Away', response: 'absent', reason: 'Family' }),
      row({ name: 'Waiting', standing: 'BENCH' }),
      row({ name: 'Maybe', standing: 'BENCH', response: 'tentative' }),
      row({ name: 'Aaa', response: null }),
      row({ name: 'In' }),
    ]);
    expect(split.roster.map((r) => r.name)).toEqual(['Quiet', 'Away', 'Aaa', 'In']);
    expect(split.standby.map((r) => r.name)).toEqual(['Waiting', 'Maybe']);
    expect(split.noResponse.map((r) => r.name)).toEqual(['Aaa', 'Quiet']);
    expect(split.absent.map((r) => r.name)).toEqual(['Away']);
    expect(groupByRole(split.roster)[0].rows.map((r) => r.name)).toEqual(['In']);
  });

  it('drops nobody: a bench row with no answer or a Decline lands in the No response or Absent list', () => {
    const rows = [row({ name: 'BenchQuiet', standing: 'BENCH', response: null }), row({ name: 'BenchAway', standing: 'BENCH', response: 'absent' }), row({ name: 'Slot' }), row({ name: 'Wait', standing: 'BENCH' })];
    const split = splitStanding(rows);
    expect(split.noResponse.map((r) => r.name)).toEqual(['BenchQuiet']);
    expect(split.absent.map((r) => r.name)).toEqual(['BenchAway']);
    const shown = [...groupByRole(split.roster).flatMap((g) => g.rows), ...split.standby, ...split.noResponse, ...split.absent];
    expect(shown.map((r) => r.name).sort()).toEqual(rows.map((r) => r.name).sort());
  });
});

describe('overByRole', () => {
  it('reports a lowered number as over by 1 without moving anyone', () => {
    const rows = [row({ userId: 'a', role: 'tank', response: 'accept' }), row({ userId: 'b', role: 'tank', response: 'accept' }), row({ userId: 'c', role: 'tank', standing: 'BENCH', response: 'accept' })];
    expect(overByRole({ tank: 1, healer: 0, dps: 0 }, { tank: 0, healer: 0, dps: 0 }, rows)).toEqual({ tank: 1, healer: 0, dps: 0 });
  });

  it('counts held core slots as taken', () => {
    const rows = [row({ userId: 'a', role: 'tank', response: 'accept' })];
    expect(overByRole({ tank: 1, healer: 0, dps: 0 }, { tank: 1, healer: 0, dps: 0 }, rows)).toEqual({ tank: 1, healer: 0, dps: 0 });
  });
});

describe('attendanceCandidates', () => {
  it('lists accepted and tentative from both standings, ticking accepted unless already recorded', () => {
    const c = attendanceCandidates([row({ name: 'A' }), row({ name: 'T', response: 'tentative' }), row({ name: 'B', standing: 'BENCH' }), row({ name: 'X', response: 'absent' }), row({ name: 'N', response: null }), row({ name: 'Skipped', attended: false })]);
    expect(c.map((x) => [x.row.name, x.checked])).toEqual([
      ['A', true],
      ['B', true],
      ['Skipped', false],
      ['T', false],
    ]);
  });
});

describe('signupsClosed', () => {
  const now = new Date('2026-11-20T02:30:00.000Z');
  it('closes on lock time, LOCKED status, cancellation or a finished raid', () => {
    expect(signupsClosed({ status: 'SCHEDULED', locksAt: '2026-11-20T03:00:00.000Z', cancelled: false }, false, now)).toBe(false);
    expect(signupsClosed({ status: 'SCHEDULED', locksAt: '2026-11-20T02:00:00.000Z', cancelled: false }, false, now)).toBe(true);
    expect(signupsClosed({ status: 'LOCKED', cancelled: false }, false, now)).toBe(true);
    expect(signupsClosed({ status: 'SCHEDULED', cancelled: true }, false, now)).toBe(true);
    expect(signupsClosed({ cancelled: false }, true, now)).toBe(true);
  });
});
