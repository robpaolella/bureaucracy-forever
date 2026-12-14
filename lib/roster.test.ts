import { describe, expect, it } from 'vitest';
import { countActiveFilters, EMPTY_FILTERS, filterRoster, formatAttendance, groupRoster, matchingAltNames, NO_MAIN_GROUP, sortRoster, type RosterRow } from './roster';

const row = (name: string, extra: Partial<RosterRow> = {}): RosterRow => ({
  id: name,
  name,
  character: `${name}main`,
  alts: [],
  wowClass: 'warrior',
  spec: 'Fury',
  role: 'melee',
  level: 60,
  rank: 'raider',
  attendance: 0.9,
  joinedAt: '2026-01-01T00:00:00Z',
  ...extra,
});

const ROWS: RosterRow[] = [
  row('Ledgerline', { rank: 'officer', role: 'tank', spec: 'Protection', attendance: 0.98, joinedAt: '2025-01-01T00:00:00Z' }),
  row('Redtape', { rank: 'officer', wowClass: 'priest', role: 'healer', spec: 'Holy', attendance: 0.95 }),
  row('Binder', { wowClass: 'mage', role: 'ranged', spec: 'Frost', attendance: 0.7, joinedAt: '2026-09-01T00:00:00Z' }),
  row('Addendum', { rank: 'trial', wowClass: 'mage', role: 'ranged', spec: 'Fire', attendance: null, joinedAt: '2026-09-20T00:00:00Z' }),
  row('Quorum', { rank: 'social', wowClass: 'druid', role: 'healer', spec: 'Restoration', attendance: 0 }),
];

describe('filterRoster', () => {
  it('matches name substrings case-insensitively and combines filters with AND', () => {
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, search: 'RED' }).map((r) => r.name)).toEqual(['Redtape']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, search: 'bindermain' }).map((r) => r.name)).toEqual(['Binder']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, classes: ['mage'] }).map((r) => r.name)).toEqual(['Binder', 'Addendum']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, classes: ['mage'], ranks: ['trial'] }).map((r) => r.name)).toEqual(['Addendum']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, roles: ['healer', 'tank'] }).length).toBe(3);
    expect(filterRoster(ROWS, EMPTY_FILTERS).length).toBe(5);
  });

  it('filters by any of several ranks, and by none as all', () => {
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, ranks: [] }).length).toBe(5);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, ranks: ['social'] }).map((r) => r.name)).toEqual(['Quorum']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, ranks: ['trial', 'social'] }).map((r) => r.name)).toEqual(['Addendum', 'Quorum']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, ranks: ['officer', 'trial'], roles: ['healer'] }).map((r) => r.name)).toEqual(['Redtape']);
    expect(filterRoster(ROWS, { ...EMPTY_FILTERS, ranks: ['officer', 'trial'], search: 'add' }).map((r) => r.name)).toEqual(['Addendum']);
  });

  it('counts active filters, ignoring whitespace-only search', () => {
    expect(countActiveFilters(EMPTY_FILTERS)).toBe(0);
    expect(countActiveFilters({ search: '  ', classes: ['mage'], roles: [], ranks: ['trial'] })).toBe(2);
    expect(countActiveFilters({ ...EMPTY_FILTERS, ranks: ['trial', 'social'] })).toBe(1);
  });
});

describe('alts', () => {
  const alts: RosterRow['alts'] = [{ id: 'alt', name: 'Inkwell', wowClass: 'rogue', spec: 'Combat', role: 'melee', level: 60 }, { id: 'alt2', name: 'Inktray', wowClass: 'shaman', spec: 'Restoration', role: 'healer', level: 60 }];

  it('finds alt-name matches only, case-insensitively, and ignores empty search', () => {
    expect(matchingAltNames(alts, ' INK ')).toEqual(['Inkwell', 'Inktray']);
    expect(matchingAltNames(alts, 'well')).toEqual(['Inkwell']);
    expect(matchingAltNames(alts, '')).toEqual([]);
    expect(matchingAltNames([], 'Ledgerline')).toEqual([]);
  });
  const expanded = ROWS.map((r) => ({ ...r, alts }));
  const ids = (rows: RosterRow[]) => rows.map((r) => r.id);

  it('searches every alt, case-insensitively, returning each whole member only once', () => {
    const member = { ...ROWS[0], alts };
    expect(filterRoster([member, ROWS[1]], { ...EMPTY_FILTERS, search: ' INK ' })).toEqual([member]);
    expect(filterRoster([member], { ...EMPTY_FILTERS, search: 'inktray' })).toEqual([member]);
    expect(filterRoster([member], { ...EMPTY_FILTERS, search: 'ink', classes: ['rogue'] })).toEqual([]);
  });

  it('keeps class, role and rank filters on members and their mains', () => {
    for (const filters of [{ ...EMPTY_FILTERS, classes: ['mage'] as const }, { ...EMPTY_FILTERS, roles: ['healer'] as const }, { ...EMPTY_FILTERS, ranks: ['trial'] as const }]) {
      const f = { ...filters, classes: [...filters.classes], roles: [...filters.roles], ranks: [...filters.ranks] };
      expect(ids(filterRoster(expanded, f))).toEqual(ids(filterRoster(ROWS, f)));
    }
  });

  it('does not change any sort, grouping or member count', () => {
    for (const key of ['name', 'rank', 'attendance', 'joinedAt'] as const) for (const dir of ['asc', 'desc'] as const) {
      expect(ids(sortRoster(expanded, key, dir))).toEqual(ids(sortRoster(ROWS, key, dir)));
    }
    const label = (s: string) => s;
    for (const by of ['flat', 'class', 'role'] as const) {
      const summary = (rows: RosterRow[]) => groupRoster(rows, by, label, label).map((g) => [g.key, g.label, ids(g.rows)]);
      expect(summary(expanded)).toEqual(summary(ROWS));
    }
  });
});

describe('sortRoster', () => {
  it('defaults to rank high to low, then name', () => {
    expect(sortRoster(ROWS, 'rank', 'asc').map((r) => r.name)).toEqual(['Ledgerline', 'Redtape', 'Binder', 'Addendum', 'Quorum']);
    expect(sortRoster(ROWS, 'rank', 'desc').map((r) => r.name)).toEqual(['Quorum', 'Addendum', 'Binder', 'Ledgerline', 'Redtape']);
  });

  it('puts Raid Lead between Officer and Raider, and Trial below Raider', () => {
    const rows = [row('Social', { rank: 'social' }), row('Trial', { rank: 'trial' }), row('Raider'), row('Lead', { rank: 'raid_lead' }), row('Officer', { rank: 'officer' })];
    expect(sortRoster(rows, 'rank', 'asc').map((r) => r.name)).toEqual(['Officer', 'Lead', 'Raider', 'Trial', 'Social']);
  });

  it('sorts by name, attendance and joined date with unknown attendance last', () => {
    expect(sortRoster(ROWS, 'name', 'asc').map((r) => r.name)).toEqual(['Addendum', 'Binder', 'Ledgerline', 'Quorum', 'Redtape']);
    expect(sortRoster(ROWS, 'attendance', 'desc').map((r) => r.name)).toEqual(['Ledgerline', 'Redtape', 'Binder', 'Quorum', 'Addendum']);
    expect(sortRoster(ROWS, 'attendance', 'asc').map((r) => r.name)).toEqual(['Quorum', 'Binder', 'Redtape', 'Ledgerline', 'Addendum']);
    expect(sortRoster(ROWS, 'joinedAt', 'desc').map((r) => r.name)[0]).toBe('Addendum');
    expect(sortRoster(ROWS, 'joinedAt', 'asc').map((r) => r.name)[0]).toBe('Ledgerline');
  });

  it('does not mutate its input', () => {
    const copy = [...ROWS];
    sortRoster(ROWS, 'name', 'desc');
    expect(ROWS).toEqual(copy);
  });
});

describe('groupRoster', () => {
  const classLabel = (c: string) => c[0].toUpperCase() + c.slice(1);
  const roleLabel = (r: string) => r.toUpperCase();

  it('keeps flat as one unnamed group', () => {
    const g = groupRoster(ROWS, 'flat', classLabel, roleLabel);
    expect(g).toHaveLength(1);
    expect(g[0].rows).toHaveLength(5);
  });

  it('groups by role in tank, healer, melee, ranged order and drops empty roles', () => {
    const g = groupRoster(ROWS, 'role', classLabel, roleLabel);
    expect(g.map((x) => [x.label, x.rows.length])).toEqual([
      ['TANK', 1],
      ['HEALER', 2],
      ['RANGED', 2],
    ]);
  });

  it('groups by class alphabetically by label', () => {
    expect(groupRoster(ROWS, 'class', classLabel, roleLabel).map((x) => x.label)).toEqual(['Druid', 'Mage', 'Priest', 'Warrior']);
  });
});

it('formats attendance', () => {
  expect(formatAttendance(0.946)).toBe('95%');
  expect(formatAttendance(0)).toBe('0%');
  expect(formatAttendance(null)).toBe('—');
});

describe('members without a main', () => {
  const bare = row('Konvett', { character: null, wowClass: null, spec: null, role: null, rank: 'raider', attendance: null });
  it('are left out of class and role filters but kept otherwise', () => {
    expect(filterRoster([...ROWS, bare], { ...EMPTY_FILTERS, classes: ['warrior'] }).map((r) => r.name)).toEqual(['Ledgerline']);
    expect(filterRoster([...ROWS, bare], { ...EMPTY_FILTERS, roles: ['tank'] }).map((r) => r.name)).toEqual(['Ledgerline']);
    expect(filterRoster([...ROWS, bare], { ...EMPTY_FILTERS, ranks: ['raider'] }).map((r) => r.name)).toEqual(['Binder', 'Konvett']);
  });
  it('gather in a last group under by-role and by-class', () => {
    const label = (x: string) => x.toUpperCase();
    expect(groupRoster([...ROWS, bare], 'role', label, label).map((g) => g.label)).toEqual(['TANK', 'HEALER', 'RANGED', NO_MAIN_GROUP]);
    expect(groupRoster([...ROWS, bare], 'class', label, label).at(-1)?.rows.map((r) => r.name)).toEqual(['Konvett']);
    expect(groupRoster(ROWS, 'class', label, label).map((g) => g.label)).not.toContain(NO_MAIN_GROUP);
  });
});
