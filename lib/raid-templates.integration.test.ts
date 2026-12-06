import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { FOREVER_DUNGEON_TEMPLATES } from '@/prisma/seed-data';

// DUNGEON_TEMPLATES_INTEGRATION=1 npx vitest run lib/raid-templates.integration.test.ts
// Owns a new loopback-only Postgres, never an existing DB. Applies every migration before the
// dungeon one, adds officer-made templates by the same names, then runs the dungeon migration twice.
const MIGRATION = '20261205120000_forever_dungeon_templates';

describe.skipIf(process.env.DUNGEON_TEMPLATES_INTEGRATION !== '1')('max-level dungeon templates migration on PostgreSQL', () => {
  let container: string, pool: Pool;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const sql = readFileSync(`prisma/migrations/${MIGRATION}/migration.sql`, 'utf8');
  const all = async () => (await pool.query('SELECT id, name, short, size, "durationMin", requirements, active, instance FROM "RaidTemplate" ORDER BY name')).rows;
  let afterFirst: Awaited<ReturnType<typeof all>>;

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=dungeon_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/dungeon_test` });
    for (let attempt = 0; ; attempt++) {
      try { await pool.query('SELECT 1'); break; } catch (error) {
        if (attempt === 60) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    const folders = readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort();
    const at = folders.indexOf(MIGRATION);
    expect(at).toBeGreaterThan(0);
    for (const folder of folders.slice(0, at)) await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));

    // Officer-made: one with no instance, one with its own, and an unrelated raid template.
    await pool.query(`INSERT INTO "RaidTemplate" (id, name, short, size, "durationMin", requirements, active, instance) VALUES
      ('officer-ubrs', 'Upper Blackrock Spire', 'U', 5, 90, '{"tank":1,"healer":1,"dps":3}', false, NULL),
      ('officer-scholo', 'Scholomance', 'Sch', 5, 60, '{"tank":1,"healer":2,"dps":2}', true, 999),
      ('officer-ony', 'Onyxia''s Lair', 'Ony', 40, 60, '{"tank":3,"healer":12,"dps":25}', true, NULL)`);
    await pool.query(sql);
    afterFirst = await all();
  }, 120_000);
  afterAll(async () => { await pool?.end(); if (container) docker('stop', container); });

  const byName = (rows: Awaited<ReturnType<typeof all>>, name: string) => rows.find((r) => r.name === name);

  it('adds every missing dungeon with its fixed id, fields and instance, active', () => {
    for (const t of FOREVER_DUNGEON_TEMPLATES.filter((t) => !['Upper Blackrock Spire', 'Scholomance'].includes(t.name))) {
      expect(byName(afterFirst, t.name)).toEqual({ id: t.id, name: t.name, short: t.short, size: t.size, durationMin: t.durationMin, requirements: t.requirements, active: true, instance: t.instance });
    }
    expect(afterFirst).toHaveLength(FOREVER_DUNGEON_TEMPLATES.length + 1);
  });

  it('fills only the instance of a same-named template that had none', () => {
    expect(byName(afterFirst, 'Upper Blackrock Spire')).toEqual({ id: 'officer-ubrs', name: 'Upper Blackrock Spire', short: 'U', size: 5, durationMin: 90, requirements: { tank: 1, healer: 1, dps: 3 }, active: false, instance: 229 });
  });

  it('leaves a same-named template with its own instance, and other templates, untouched', () => {
    expect(byName(afterFirst, 'Scholomance')).toEqual({ id: 'officer-scholo', name: 'Scholomance', short: 'Sch', size: 5, durationMin: 60, requirements: { tank: 1, healer: 2, dps: 2 }, active: true, instance: 999 });
    expect(byName(afterFirst, "Onyxia's Lair")).toMatchObject({ id: 'officer-ony', instance: null });
  });

  it('changes nothing when run again', async () => {
    await pool.query(sql);
    expect(await all()).toEqual(afterFirst);
  });
});
