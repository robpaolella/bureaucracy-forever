import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

// STANDBY_MIGRATION_INTEGRATION=1 npx vitest run lib/standby-migration.integration.test.ts
// Owns a new loopback-only Postgres, never an existing DB. Applies every migration before the
// stand-by one, writes sample sign-ups the way the old code did, then runs the launch conversion.
const MIGRATION = '20261201120000_standby_signups';

describe.skipIf(process.env.STANDBY_MIGRATION_INTEGRATION !== '1')('stand-by launch conversion on PostgreSQL', () => {
  let container: string, pool: Pool;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const saved = (minute: number) => new Date(Date.UTC(2026, 10, 20, 20, minute));
  type Row = { id: string; standing: string; response: string | null; queuedAt: Date | null; movedOffAt: Date | null; updatedAt: Date };
  let rows: Map<string, Row>;
  let jobsBefore: number;

  // [signup id, user rank, raid, standing, response, saved minute]
  const SAMPLE: [string, string, string, string, string | null, number][] = [
    // A full tank role (1 tank): both roster Accepts keep their slots past the number.
    ['tank-a', 'RAIDER', 'raid', 'ROSTER', 'ACCEPT', 1],
    ['tank-b', 'OFFICER', 'raid', 'ROSTER', 'ACCEPT', 2],
    ['raider-tentative', 'RAIDER', 'raid', 'ROSTER', 'TENTATIVE', 3],
    ['trial-tentative', 'TRIAL', 'raid', 'ROSTER', 'TENTATIVE', 4],
    ['raider-unanswered', 'RAIDER', 'raid', 'ROSTER', null, 5],
    ['raider-declined', 'RAIDER', 'raid', 'ROSTER', 'ABSENT', 6],
    ['social-bench-accept', 'SOCIAL', 'raid', 'BENCH', 'ACCEPT', 7],
    ['social-bench-tentative', 'SOCIAL', 'raid', 'BENCH', 'TENTATIVE', 8],
    ['raider-benched', 'RAIDER', 'raid', 'BENCH', 'ACCEPT', 9],
    ['raider-benched-withdrew', 'RAIDER', 'raid', 'BENCH', null, 10],
    ['social-bench-declined', 'SOCIAL', 'raid', 'BENCH', 'ABSENT', 11],
    // A finished raid converts too.
    ['done-tentative', 'RAIDER', 'done', 'ROSTER', 'TENTATIVE', 12],
    ['done-accept', 'RAIDER', 'done', 'ROSTER', 'ACCEPT', 13],
  ];

  beforeAll(async () => {
    container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', 'POSTGRES_DB=standby_test', 'postgres:17');
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/standby_test` });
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

    for (const [id, status] of [['raid', 'SCHEDULED'], ['done', 'DONE']]) {
      await pool.query(`INSERT INTO "Raid" (id, name, "startsAt", "locksAt", requirements, status, "updatedAt") VALUES ($1, $1, now(), now(), '{"tank":1,"healer":0,"dps":0}', $2, now())`, [id, status]);
    }
    for (const [id, rank, raidId, standing, response, minute] of SAMPLE) {
      await pool.query(`INSERT INTO "User" (id, "discordId", "discordName", role, rank, "inGuild") VALUES ($1, $1, $1, $2, $3, true)`, [`u-${id}`, rank === 'SOCIAL' ? 'SOCIAL' : 'MEMBER', rank]);
      await pool.query(`INSERT INTO "Character" (id, "userId", name, class, spec, "raidRole") VALUES ($1, $1, $1, 'WARRIOR', 'Sample', 'TANK')`, [`u-${id}`]);
      await pool.query(`INSERT INTO "Signup" (id, "raidId", "userId", "characterId", response, standing, source, "updatedAt") VALUES ($1, $2, $3, $3, $4, $5, 'WEB', $6)`, [id, raidId, `u-${id}`, response, standing, saved(minute)]);
    }
    jobsBefore = Number((await pool.query('SELECT count(*) FROM "OutboxJob"')).rows[0].count);
    await pool.query(readFileSync(`prisma/migrations/${MIGRATION}/migration.sql`, 'utf8'));
    const result = await pool.query<Row>('SELECT id, standing, response, "queuedAt", "movedOffAt", "updatedAt" FROM "Signup"');
    rows = new Map(result.rows.map((r) => [r.id, r]));
  }, 120_000);
  afterAll(async () => { await pool?.end(); if (container) docker('stop', container); });

  const shape = (id: string) => { const r = rows.get(id)!; return [r.standing, r.response, r.movedOffAt !== null]; };

  it('keeps every roster Accept in its slot, even past the role number, on live and finished raids', () => {
    expect(shape('tank-a')).toEqual(['ROSTER', 'ACCEPT', false]);
    expect(shape('tank-b')).toEqual(['ROSTER', 'ACCEPT', false]);
    expect(shape('done-accept')).toEqual(['ROSTER', 'ACCEPT', false]);
  });

  it("moves raiders' Tentatives to stand-by without flagging them moved off", () => {
    expect(shape('raider-tentative')).toEqual(['BENCH', 'TENTATIVE', false]);
    expect(shape('trial-tentative')).toEqual(['BENCH', 'TENTATIVE', false]);
    expect(shape('done-tentative')).toEqual(['BENCH', 'TENTATIVE', false]);
  });

  it("keeps socials' bench rows on stand-by, unflagged, so they sit at the bottom as socials", () => {
    expect(shape('social-bench-accept')).toEqual(['BENCH', 'ACCEPT', false]);
    expect(shape('social-bench-tentative')).toEqual(['BENCH', 'TENTATIVE', false]);
  });

  it('flags raiders an officer benched as moved off, and a withdrawn one goes back to the roster still flagged', () => {
    expect(shape('raider-benched')).toEqual(['BENCH', 'ACCEPT', true]);
    expect(shape('raider-benched-withdrew')).toEqual(['ROSTER', null, true]);
  });

  it('leaves unanswered and declined rows holding nothing, and never on stand-by', () => {
    expect(shape('raider-unanswered')).toEqual(['ROSTER', null, false]);
    expect(shape('raider-declined')).toEqual(['ROSTER', 'ABSENT', false]);
    expect(shape('social-bench-declined')).toEqual(['ROSTER', 'ABSENT', false]);
    expect([...rows.values()].filter((r) => r.standing === 'BENCH' && (r.response === null || r.response === 'ABSENT'))).toEqual([]);
  });

  it('sets the place in line from each answered row’s save time, leaves unanswered rows without one, and keeps updatedAt', () => {
    for (const [id, , , , response, minute] of SAMPLE) {
      const row = rows.get(id)!;
      expect(row.updatedAt).toEqual(saved(minute));
      expect(row.queuedAt).toEqual(response === null ? null : saved(minute));
    }
  });

  it('queues no jobs', async () => {
    expect(jobsBefore).toBe(0);
    expect(Number((await pool.query('SELECT count(*) FROM "OutboxJob"')).rows[0].count)).toBe(0);
  });
});
