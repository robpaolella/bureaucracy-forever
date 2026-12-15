import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { startTestDatabase } from '@/lib/test-db';

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => false, openUntilStart: () => false }));
import { answerSignup, answerSignupInTransaction, prepareAnswerSignup, type AnswerInput } from './character-switch';
import { REASONS } from './signup-rules';

// SIGNUP_ANSWER_INTEGRATION=1 npx vitest run lib/signup-answer.integration.test.ts
// Owns a throwaway loopback-only Postgres; never uses an existing database.
describe.skipIf(process.env.SIGNUP_ANSWER_INTEGRATION !== '1')('prepared sign-up answers on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const future = new Date('2099-06-01T20:00:00Z');
  const input = (overrides: Partial<AnswerInput> = {}): AnswerInput => ({
    raid: { id: 'raid', templateId: null, discordThreadId: 'thread' }, userId: 'member',
    characterId: 'alt', notOwned: 'Not your character.', actor: { role: 'member' },
    decide: () => ({ ok: true, response: 'accept' }),
    fields: () => ({ response: 'ACCEPT', source: 'WEB', reason: null, setByUserId: null }),
    ...overrides,
  });
  const signup = (client: Pick<PrismaClient, 'signup'> = db) => client.signup.findUniqueOrThrow({ where: { id: 'signup' } });
  const snapshot = async () => ({
    signup: await signup(), user: await db.user.findUniqueOrThrow({ where: { id: 'member' } }),
    core: await db.raidCore.findMany(), reserves: await db.reserve.findMany(), outbox: await db.outboxJob.findMany(),
  });

  beforeAll(async () => {
    const started = await startTestDatabase('signup_answer_test');
    container = started.container;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/signup_answer_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) }); state.db = db;
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect(); await pool?.end();
    if (container) execFileSync('docker', ['stop', container], { timeout: 120_000 });
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE "User", "Raid", "OutboxJob" CASCADE');
    await db.user.create({ data: { id: 'member', discordId: 'member', discordName: 'Sample', role: 'MEMBER', rank: 'RAIDER' } });
    for (const [id, isMain, raidRole, wowClass] of [['main', true, 'TANK', 'WARRIOR'], ['alt', false, 'HEALER', 'PRIEST']] as const) {
      await db.character.create({ data: { id, userId: 'member', name: id, isMain, raidRole, class: wowClass, spec: 'Sample' } });
    }
    await db.raid.create({ data: { id: 'raid', name: 'Sample night', startsAt: future, locksAt: future, requirements: { tank: 1, healer: 0, dps: 0 }, discordThreadId: 'thread' } });
    await db.signup.create({ data: { id: 'signup', raidId: 'raid', userId: 'member', characterId: 'main', response: 'ACCEPT', source: 'WEB' } });
  });

  it('prepare reports a slot go-ahead without writing, including when its transaction commits', async () => {
    const before = await snapshot();
    const result = await db.$transaction((tx) => prepareAnswerSignup(tx, input({ goAhead: { confirmed: false }, makeDefault: true })));
    expect(result).toMatchObject({ ok: false, status: 409, needsConfirm: true, reason: expect.stringMatching(/^Healers are full/) });
    expect(await snapshot()).toEqual(before);
  });

  it('prepare reports an overlap go-ahead without saving a first answer', async () => {
    await db.signup.deleteMany();
    await db.raid.create({ data: { id: 'other', name: 'Other night', startsAt: future, locksAt: future, requirements: {} } });
    await db.raidCore.create({ data: { raidId: 'other', userId: 'member', characterId: 'main' } });
    const result = await db.$transaction((tx) => prepareAnswerSignup(tx, input({ goAhead: { confirmed: false } })));
    expect(result).toMatchObject({ ok: false, status: 409, needsConfirm: true, overlap: true, reason: expect.stringContaining('Other night') });
    expect(await db.signup.count()).toBe(0);
    expect(await db.raidCore.count()).toBe(1);
    expect(await db.outboxJob.count()).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: 'member' } })).defaultCharacterId).toBeNull();
  });

  it('successful prepare also writes nothing until explicitly executed', async () => {
    const before = await snapshot();
    await db.$transaction(async (tx) => {
      expect(await prepareAnswerSignup(tx, input({ makeDefault: true }))).toMatchObject({ ok: true });
    });
    expect(await snapshot()).toEqual(before);
  });

  it('an early rule refusal writes nothing', async () => {
    const before = await snapshot();
    expect(await db.$transaction((tx) => prepareAnswerSignup(tx, input({ decide: () => ({ ok: false, status: 409, reason: REASONS.locked }) })))).toEqual({ ok: false, status: 409, reason: REASONS.locked });
    expect(await snapshot()).toEqual(before);
  });

  it('a late switch refusal undoes the upsert but commits another outer write', async () => {
    await db.signup.update({ where: { id: 'signup' }, data: { response: 'TENTATIVE' } });
    // A stale surface snapshot permits the answer, but bringCharacter rechecks the real raid.
    await db.raid.update({ where: { id: 'raid' }, data: { status: 'LOCKED' } });
    const before = await snapshot();
    await db.$transaction(async (tx) => {
      await tx.user.update({ where: { id: 'member' }, data: { discordName: 'Outer write' } });
      const prepared = await prepareAnswerSignup(tx, input({ makeDefault: true }));
      if (!prepared.ok) throw new Error('Expected a prepared answer');
      expect(await answerSignupInTransaction(tx, prepared)).toEqual({ ok: false, status: 409, reason: REASONS.locked });
      expect(await signup(tx)).toEqual(before.signup);
      // The outer transaction remains usable, including a later successful answer.
      await tx.raid.update({ where: { id: 'raid' }, data: { status: 'SCHEDULED' } });
      const next = await prepareAnswerSignup(tx, input({ characterId: null, keepCharacter: true }));
      if (!next.ok) throw new Error('Expected another prepared answer');
      expect(await answerSignupInTransaction(tx, next)).toMatchObject({ ok: true, characterId: 'main' });
    });
    expect((await signup()).response).toBe('ACCEPT');
    expect((await signup()).characterId).toBe('main');
    expect((await db.user.findUniqueOrThrow({ where: { id: 'member' } })).discordName).toBe('Outer write');
    expect((await db.user.findUniqueOrThrow({ where: { id: 'member' } })).defaultCharacterId).toBeNull();
  });

  it('a refused new answer leaves no inserted row', async () => {
    await db.signup.deleteMany();
    await db.raid.update({ where: { id: 'raid' }, data: { status: 'LOCKED' } });
    await db.$transaction(async (tx) => {
      const prepared = await prepareAnswerSignup(tx, input());
      if (!prepared.ok) throw new Error('Expected a prepared answer');
      expect(await answerSignupInTransaction(tx, prepared)).toMatchObject({ ok: false, reason: REASONS.locked });
      await tx.user.update({ where: { id: 'member' }, data: { discordName: 'Committed' } });
    });
    expect(await db.signup.count()).toBe(0);
    expect(await db.outboxJob.count()).toBe(0);
  });

  it('an outer failure rolls back a successful execution and its default, core and outbox effects', async () => {
    await db.raidCore.create({ data: { raidId: 'raid', userId: 'member', characterId: 'main' } });
    const before = await snapshot();
    await expect(db.$transaction(async (tx) => {
      const prepared = await prepareAnswerSignup(tx, input({ makeDefault: true }));
      if (!prepared.ok) throw new Error('Expected a prepared answer');
      expect(await answerSignupInTransaction(tx, prepared)).toMatchObject({ ok: true, characterId: 'alt', place: 'standby' });
      expect(await tx.outboxJob.count()).toBeGreaterThan(0);
      expect((await tx.user.findUniqueOrThrow({ where: { id: 'member' } })).defaultCharacterId).toBe('alt');
      expect((await tx.raidCore.findFirstOrThrow()).releasedAt).not.toBeNull();
      throw new Error('Outer failure');
    })).rejects.toThrow('Outer failure');
    expect(await snapshot()).toEqual(before);
  });

  it('rejects execution in a different transaction without writing', async () => {
    const before = await snapshot();
    const prepared = await db.$transaction((tx) => prepareAnswerSignup(tx, input()));
    if (!prepared.ok) throw new Error('Expected a prepared answer');
    await expect(db.$transaction((tx) => answerSignupInTransaction(tx, prepared))).rejects.toThrow('transaction that prepared it');
    expect(await snapshot()).toEqual(before);
  });

  it('executes a prepared answer only once', async () => {
    await db.$transaction(async (tx) => {
      const prepared = await prepareAnswerSignup(tx, input());
      if (!prepared.ok) throw new Error('Expected a prepared answer');
      expect(await answerSignupInTransaction(tx, prepared)).toMatchObject({ ok: true });
      const jobs = await tx.outboxJob.count();
      await expect(answerSignupInTransaction(tx, prepared)).rejects.toThrow('only be executed once');
      expect(await tx.outboxJob.count()).toBe(jobs);
    });
  });

  it('restores a locked-in slot snapshot when a write after fillSlots fails', async () => {
    await db.raid.update({ where: { id: 'raid' }, data: { lockedInAt: new Date() } });
    await db.user.create({ data: { id: 'waiting', discordId: 'waiting', discordName: 'Waiting', role: 'MEMBER', rank: 'RAIDER' } });
    await db.character.create({ data: { id: 'waiting-main', userId: 'waiting', name: 'Waiting', isMain: true, raidRole: 'TANK', class: 'WARRIOR', spec: 'Sample' } });
    await db.signup.create({ data: { raidId: 'raid', userId: 'waiting', characterId: 'waiting-main', response: 'TENTATIVE', standing: 'BENCH', source: 'WEB' } });
    // A sequence deliberately survives rollback: only the first final raid.update enqueue fails.
    await pool.query(`CREATE SEQUENCE fail_once;
      CREATE FUNCTION fail_after_fill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.type = 'raid.update' AND nextval('fail_once') = 1 THEN RAISE EXCEPTION 'After fill failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_after_fill BEFORE INSERT ON "OutboxJob" FOR EACH ROW EXECUTE FUNCTION fail_after_fill()`);
    try {
      await db.$transaction(async (tx) => {
        const decline = input({ characterId: null, actor: { role: 'officer' }, officerOverride: true,
          decide: () => ({ ok: true, response: 'absent' }),
          fields: () => ({ response: 'ABSENT', source: 'WEB', reason: 'Away', setByUserId: null }),
        });
        const first = await prepareAnswerSignup(tx, decline);
        if (!first.ok) throw new Error('Expected a prepared answer');
        await expect(answerSignupInTransaction(tx, first)).rejects.toThrow();
        expect((await signup(tx)).response).toBe('ACCEPT');
        expect(await tx.outboxJob.count()).toBe(0);
        const retry = await prepareAnswerSignup(tx, decline);
        if (!retry.ok) throw new Error('Expected a prepared retry');
        expect(await answerSignupInTransaction(tx, retry)).toMatchObject({ ok: true });
      });
      // Without restoration, the retry compares an already-empty snapshot and misses this post.
      const posts = await db.outboxJob.findMany({ where: { type: 'raid.officers.post' } });
      expect(posts.map((p) => p.payload)).toEqual([expect.objectContaining({ kind: 'slot_free', role: 'tank' })]);
    } finally { await pool.query('DROP TRIGGER fail_after_fill ON "OutboxJob"; DROP FUNCTION fail_after_fill(); DROP SEQUENCE fail_once'); }
  });

  it('the single-answer wrapper keeps its late-refusal result and rollback', async () => {
    await db.raid.update({ where: { id: 'raid' }, data: { status: 'LOCKED' } });
    const before = await snapshot();
    expect(await answerSignup(input())).toEqual({ ok: false, status: 409, reason: REASONS.locked });
    expect(await snapshot()).toEqual(before);
  });
});
