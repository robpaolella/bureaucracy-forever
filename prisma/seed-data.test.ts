import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseTemplateInput } from '@/lib/raid-series-rules';
import { FOREVER_DUNGEON_TEMPLATES, buildApplications, buildClassNeeds, buildBenchGuests, buildFixtureRaids, buildRaids, buildRaidTemplates, buildRoster, mondayIndex, officerNames, paintWeek, rng } from './seed-data';

describe('roster', () => {
  const roster = buildRoster();

  it('has 41 members with unique names and Discord ids', () => {
    expect(roster).toHaveLength(41);
    expect(new Set(roster.map((m) => m.name)).size).toBe(41);
    expect(new Set(roster.map((m) => m.discordId)).size).toBe(41);
  });

  it('is a 40-player composition plus one social', () => {
    const count = (r: string) => roster.filter((m) => m.raidRole === r && m.rank !== 'SOCIAL').length;
    expect(count('tank')).toBe(3);
    expect(count('healer')).toBe(10);
    expect(count('melee')).toBe(12);
    expect(count('ranged')).toBe(15);
    expect(roster.filter((m) => m.rank === 'SOCIAL')).toHaveLength(1);
  });

  it('names the About page officers, in order, and keeps rank and role consistent', () => {
    expect(officerNames(roster)).toEqual(['Ledgerline', 'Redtape', 'Subclause']);
    for (const m of roster) {
      if (m.rank === 'OFFICER') expect(m.role).toBe('OFFICER');
      if (m.rank === 'SOCIAL') expect(m.role).toBe('SOCIAL');
      if (m.rank === 'RAIDER' || m.rank === 'RAID_LEAD' || m.rank === 'TRIAL') expect(m.role).toBe('MEMBER');
    }
  });

  it('adds two and seven sample alts without changing the member composition', () => {
    expect(roster.filter((m) => m.alts.length).map((m) => [m.name, m.alts.length])).toEqual([['Ledgerline', 2], ['Redtape', 7]]);
    const names = roster.flatMap((m) => [m.name, ...m.alts.map((alt) => alt.name)]);
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(names.length);
    expect(roster.every((m) => m.alts.length <= 7)).toBe(true);
  });

  it('is deterministic', () => {
    expect(buildRoster()).toEqual(roster);
  });
});

describe('paintWeek', () => {
  const from = new Date('2026-09-30T12:00:00Z'); // a Wednesday

  it('covers the progression nights in the member’s own local slots', () => {
    // Los Angeles is guild time: Tue/Thu 20:00–23:00, slots 40..45
    const la = paintWeek('America/Los_Angeles', rng(1), from);
    for (const day of [1, 3]) for (const slot of [40, 41, 42, 43, 44, 45]) expect(la[`${day}:${slot}`]).toBeDefined();
    // Chicago: 22:00–01:00 → slots 44..47, then 0..1 of the next day
    const chi = paintWeek('America/Chicago', rng(1), from);
    for (const slot of [44, 45, 46, 47]) expect(chi[`1:${slot}`]).toBeDefined();
    for (const slot of [0, 1]) expect(chi[`2:${slot}`]).toBeDefined();
    expect(chi['1:40']).toBeUndefined();
  });

  it('rolls a European member past midnight into the next day', () => {
    // Berlin: Tue 20:00 Los Angeles = Wed 05:00 Berlin → day 2, slots 10..15
    const ber = paintWeek('Europe/Berlin', rng(1), from);
    for (const slot of [10, 11, 12, 13, 14, 15]) expect(ber[`2:${slot}`]).toBeDefined();
  });

  it('only uses valid keys and states', () => {
    const week = paintWeek('America/New_York', rng(7), from);
    for (const [key, state] of Object.entries(week)) {
      const [d, s] = key.split(':').map(Number);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(6);
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(47);
      expect(['available', 'if-needed']).toContain(state);
    }
  });

  it('maps JS weekdays to Monday-first indices', () => {
    expect(mondayIndex(1)).toBe(0);
    expect(mondayIndex(0)).toBe(6);
    expect(mondayIndex(6)).toBe(5);
  });
});

describe('raids, needs, applications', () => {
  it('schedules three weeks of the raid week in order', () => {
    const raids = buildRaids(new Date('2026-09-30T12:00:00Z'));
    expect(raids).toHaveLength(6);
    for (let i = 1; i < raids.length; i++) expect(raids[i].startsAt.getTime()).toBeGreaterThan(raids[i - 1].startsAt.getTime());
    expect(raids[0].requirements).toEqual({ tank: 3, healer: 12, dps: 25 });
    expect(raids.every((raid) => ['Hyjal Summit', "Onyxia's Lair"].includes(raid.template))).toBe(true);
  });

  it('uses only the Forever raid templates configured in production', () => {
    expect(buildRaidTemplates()).toEqual([
      { name: 'Barrow Deeps', short: 'BD', size: 10, durationMin: 180, requirements: { tank: 2, healer: 2, dps: 6 }, instance: null },
      { name: 'Hyjal Summit', short: 'HS', size: 20, durationMin: 180, requirements: { tank: 2, healer: 3, dps: 15 }, instance: null },
      { name: "Onyxia's Lair", short: 'Ony', size: 40, durationMin: 60, requirements: { tank: 3, healer: 12, dps: 25 }, instance: null },
      ...FOREVER_DUNGEON_TEMPLATES,
    ]);
  });

  it('seeds the max-level dungeons exactly as their migration inserts them, each one a valid template', () => {
    const sql = readFileSync('prisma/migrations/20261205120000_forever_dungeon_templates/migration.sql', 'utf8');
    const row = /\('([^']+)', '((?:[^']|'')+)', '([^']+)', (\d+), (\d+), '(\{[^']+\})', true, (\d+|NULL)\)/g;
    const inserted = [...sql.matchAll(row)].map(([, id, name, short, size, durationMin, requirements, instance]) => ({
      id, name: name.replace(/''/g, "'"), short, size: Number(size), durationMin: Number(durationMin), requirements: JSON.parse(requirements), instance: instance === 'NULL' ? null : Number(instance),
    }));
    expect(inserted).toEqual(FOREVER_DUNGEON_TEMPLATES);
    expect(new Set(inserted.map((t) => t.name)).size).toBe(inserted.length);
    for (const t of FOREVER_DUNGEON_TEMPLATES) expect(parseTemplateInput(t)).toMatchObject({ ok: true });
  });

  it('only adds templates and fills a missing instance, never changing anything else', () => {
    const sql = readFileSync('prisma/migrations/20261205120000_forever_dungeon_templates/migration.sql', 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/\b(DELETE|DROP|TRUNCATE|ALTER)\b/i);
    expect(sql.match(/\bUPDATE\b/gi)).toHaveLength(1);
    expect(sql).toMatch(/ON CONFLICT \("name"\) DO UPDATE SET "instance" = EXCLUDED\."instance"\s+WHERE "RaidTemplate"\."instance" IS NULL;\s*$/);
  });

  it('expands class needs to one row per spec with unique class+spec', () => {
    const rows = buildClassNeeds();
    const keys = rows.map((r) => `${r.wowClass}:${r.spec}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(rows.find((r) => r.wowClass === 'warrior' && r.spec === 'Arms')?.status).toBe('CLOSED');
    expect(rows.find((r) => r.wowClass === 'priest' && r.spec === 'Holy')?.status).toBe('HIGH');
    expect(rows.find((r) => r.wowClass === 'druid' && r.spec === 'Feral Tank')).toMatchObject({ roles: ['tank'], status: 'CLOSED' });
    expect(rows.find((r) => r.wowClass === 'druid' && r.spec === 'Feral Melee DPS')).toMatchObject({ roles: ['melee'], status: 'CLOSED' });
  });

  it('seeds seven pending raider applications for the inbox badge', () => {
    const apps = buildApplications();
    expect(apps.filter((a) => a.status === 'PENDING' && a.path === 'RAIDER')).toHaveLength(7);
    expect(apps.some((a) => a.status === 'ACCEPTED')).toBe(true);
    expect(apps.some((a) => a.status === 'DECLINED')).toBe(true);
  });

  describe('sample interviews', () => {
    const apps = buildApplications();
    const all = apps.flatMap((a) => (a.interviews ?? []).map((i) => ({ app: a, ...i })));

    it('covers every state of the officer Interview card, with a second attempt and one application left without', () => {
      expect(new Set(all.map((i) => i.status))).toEqual(new Set(['AWAITING_TIMES', 'TIMES_RECEIVED', 'PROPOSED', 'BOOKED', 'DONE', 'CANCELLED', 'NO_TIME', 'CLOSED']));
      expect(apps.some((a) => (a.interviews?.length ?? 0) > 1 && a.interviews!.at(-1)!.status === 'AWAITING_TIMES')).toBe(true);
      expect(apps.some((a) => a.status === 'PENDING' && !a.interviews)).toBe(true);
    });

    it('keeps the lifecycle consistent: one active attempt, last, on a pending application; bookings among the times', () => {
      for (const a of apps) {
        const list = a.interviews ?? [];
        const active = list.filter((i) => ['AWAITING_TIMES', 'TIMES_RECEIVED', 'PROPOSED', 'BOOKED'].includes(i.status));
        expect(active.length).toBeLessThanOrEqual(1);
        if (active.length) {
          expect(list.at(-1)).toBe(active[0]);
          expect(a.status).toBe('PENDING');
        }
      }
      for (const i of all) {
        if (i.booked && i.slotMins) expect(i.slotMins).toContain(i.booked.startMin);
        if (i.status === 'BOOKED' || i.status === 'DONE') expect(i.booked).toBeDefined();
        if (i.status === 'PROPOSED') expect(i.proposed).toBeDefined();
        if (!['AWAITING_TIMES', 'TIMES_RECEIVED', 'PROPOSED', 'BOOKED'].includes(i.status)) expect(i.ended).toBeDefined();
        expect(-i.requestedMin).toBeLessThanOrEqual(i.app.daysAgo * 24 * 60);
      }
    });

    it('uses half-hour moments and sample names only', () => {
      for (const i of all) {
        for (const m of [i.requestedMin, ...(i.slotMins ?? []), i.booked?.startMin, i.proposed?.startMin, i.ended?.min]) if (m !== undefined) expect(Math.abs(m) % 30).toBe(0);
        expect(['Footnote', 'Loophole', 'Indexcard', 'Smallprint', 'Backlog', 'Redline', 'Fineprint', 'Sidebar', 'Stapler', 'Typo']).toContain(i.app.character);
      }
    });
  });
});

describe('fixture raids', () => {
  const from = new Date('2026-09-30T12:00:00Z');
  const fixtures = buildFixtureRaids(from);
  const answerers = buildRoster().filter((m) => m.role !== 'SOCIAL').length;

  it('adds a finished raid, a cancelled one and a full 40-person raid with eleven on stand-by', () => {
    expect(fixtures.map((f) => f.fixture)).toEqual(['past', 'cancelled', 'bench']);
    expect(fixtures[0].startsAt.getTime()).toBeLessThan(from.getTime());
    expect(fixtures[1].startsAt.getTime()).toBeGreaterThan(from.getTime());
    expect(fixtures[1].cancelReason).toBeTruthy();
    const bench = fixtures[2];
    expect(bench.bench + bench.tentative).toBe(11);
    expect(bench.rosterSize).toBe(40);
    expect(Object.values(bench.requirements).reduce((a, b) => a + b, 0)).toBe(40);
  });

  it('gives every raid a roster that adds up and that the sample members can fill', () => {
    for (const f of fixtures) {
      expect(f.accept + f.tentative + f.absent + f.none).toBe(f.rosterSize);
      expect(f.rosterSize).toBeLessThanOrEqual(answerers);
      expect(f.bench).toBeLessThanOrEqual(buildBenchGuests().length);
    }
  });

  it('uses only configured templates', () => {
    const known = buildRaidTemplates().map((t) => t.name);
    expect(fixtures.every((f) => known.includes(f.template))).toBe(true);
  });

  it('gives the bench guests Forever-style character names and long Discord names, with unique ids', () => {
    const guests = buildBenchGuests();
    for (const g of guests) expect(g.character).toMatch(/^[A-Za-z]{2,12} [A-Za-z]{2,12}$/);
    expect(guests.every((g) => g.name.length === 32)).toBe(true);
    const ids = new Set([...guests.map((g) => g.discordId), ...buildRoster().map((m) => m.discordId)]);
    expect(ids.size).toBe(guests.length + 41);
    expect(guests.every((g) => /^1000000000\d{8}$/.test(g.discordId))).toBe(true);
  });
});
