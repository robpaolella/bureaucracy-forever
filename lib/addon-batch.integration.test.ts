import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '@/lib/generated/prisma/client';
const holder = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock('@/lib/db', () => ({ get db() { return holder.db; } }));
// Recorded Wowhead answers (sample data), without the pause between requests. `open` counts the batch transactions in flight.
const wowhead = vi.hoisted(() => ({
  answers: new Map<number, 'down' | 'none' | string>(), asked: [] as number[], askedInTransaction: 0, open: 0,
  /** Runs while Wowhead answers, and on each batch transaction's client before it runs. */
  whileAsking: null as (() => Promise<void>) | null, onTransaction: null as ((tx: Prisma.TransactionClient) => void) | null,
}));
vi.mock('@/lib/wowhead', async (importOriginal) => {
  const real = await importOriginal<typeof import('./wowhead')>();
  return { ...real, throttled: <T>(ids: readonly number[], fn: (id: number) => Promise<T | 'skip'>) => real.throttled(ids, fn, 0) };
});
import { LOOKUPS, NOT_FOREVER_REUSE_MS, writeOperationBatch } from './addon-batch';
import { parseOperation, type Operation } from './addon-operations';
import { lockReserveTier } from './loot-blocks';
import { hrAwardsFor } from './loot-data';
import { loadProblems } from './helper-problems';

// The worked examples of ADDON-SPEC.md section 4.3 (sample data).
const RAID = 'cm9xr2k4a0001';
const AWARD = { type: 'award', id: 'aw-7f3k2m9q', formatVersion: 1, raid: RAID, env: 'staging', boss: 'lb_lucifron', item: 16805, char: 'Ana Vale', user: 'u_ana', method: 'HR', roll: 91, sender: 'Rae Quill', at: 1792001200 };
const CONFIRM = { type: 'confirm', id: 'cf-1x8p4d2s', formatVersion: 1, raid: RAID, env: 'staging', key: AWARD.id, at: 1792001204 };
const VOID = { type: 'void', id: 'vd-5b2n8c1w', formatVersion: 1, raid: RAID, env: 'staging', key: AWARD.id, reason: 'wrong winner', at: 1792001260 };
const NEW_AWARD = { type: 'award', id: 'aw-2h6j9z4b', formatVersion: 1, raid: RAID, env: 'staging', boss: 'lb_lucifron', item: 16805, char: 'Bo Marsh', user: 'u_bo', method: 'SR', roll: 77, sender: 'Rae Quill', at: 1792001300 };
const REPLACE = { type: 'replace', id: 'rp-9c4v6t0e', formatVersion: 1, raid: RAID, env: 'staging', key: AWARD.id, at: 1792001300, award: NEW_AWARD };

function op(input: Record<string, unknown>): Operation {
  const parsed = parseOperation(input);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

// ADDON_BATCH_INTEGRATION=1 npx vitest run lib/addon-batch.integration.test.ts
// Owns a new loopback-only database; never connects to existing data or a settings file.
describe.skipIf(process.env.ADDON_BATCH_INTEGRATION !== '1')('writing add-on operation batches on PostgreSQL', () => {
  let container: string, pool: Pool, db: PrismaClient;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
  const write = (inputs: Record<string, unknown>[], { raidId = RAID, officerId = 'officer-1', via = 'helper' as 'helper' | 'import' } = {}) =>
    writeOperationBatch({ raidId, operations: inputs.map(op), env: 'staging', officerId, receivedAt: new Date(), via });
  const statuses = (results: { status: string; code?: string }[]) => results.map((r) => r.code ?? r.status);
  const awards = () => db.lootAward.findMany({ orderBy: { requestKey: 'asc' } });

  beforeAll(async () => {
    const started = await startTestDatabase('addon_batch_test');
    container = started.container;
    const binding = started.binding;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/addon_batch_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
    const transaction = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    db.$transaction = (async (fn: unknown, ...rest: unknown[]) => {
      wowhead.open++;
      const run = typeof fn === 'function' ? (tx: Prisma.TransactionClient) => { wowhead.onTransaction?.(tx); return fn(tx); } : fn;
      try { return await transaction(run, ...rest); } finally { wowhead.open--; }
    }) as typeof db.$transaction;
    holder.db = db;
    vi.stubGlobal('fetch', async (url: string) => {
      const id = Number(url.split('/').pop());
      wowhead.asked.push(id);
      if (wowhead.open > 0) wowhead.askedInTransaction++;
      await wowhead.whileAsking?.();
      const answer = wowhead.answers.get(id) ?? 'down';
      if (answer === 'down') throw new TypeError('fetch failed');
      if (answer === 'none') return Response.json({ error: 'Entity not found' }, { status: 404 });
      return Response.json({ name: answer, quality: 2, icon: 'inv_misc_gem_01', tooltip: `<b>${answer}</b>` });
    });
  }, 120_000);
  afterAll(async () => {
    await db?.$disconnect();
    await pool?.end();
    if (container) docker('stop', container);
    vi.unstubAllGlobals();
  });
  beforeEach(async () => {
    wowhead.answers.clear();
    wowhead.asked = [];
    wowhead.askedInTransaction = 0;
    wowhead.whileAsking = null;
    wowhead.onTransaction = null;
    await db.lootOperationRejection.deleteMany();
    await db.lootOperation.deleteMany();
    await db.lootAward.deleteMany();
    await db.raid.deleteMany();
    await db.raidTemplate.deleteMany();
    await db.lootItem.deleteMany();
    await db.user.deleteMany();
    for (const id of [16805, 17011]) await db.lootItem.create({ data: { id, name: `Item ${id}`, quality: 4, icon: 'sample', tooltipHtml: '', source: 'CLASSIC', fetchedAt: new Date() } });
    for (const [tier, boss] of [['tier', 'lb_lucifron'], ['other-tier', 'lb_other']]) {
      await db.raidTemplate.create({ data: {
        id: tier, name: tier, short: tier, size: 40, requirements: {}, durationMin: 180,
        lootBosses: { create: { id: boss, name: `Boss ${boss}`, position: 0, entries: { create: { itemId: 16805, position: 0 } } } },
      } });
    }
    await db.raid.create({ data: { id: RAID, name: 'Raid', startsAt: new Date(), locksAt: new Date(), requirements: {}, templateId: 'tier' } });
    await db.raid.create({ data: { id: 'other-raid', name: 'Other', startsAt: new Date(), locksAt: new Date(), requirements: {}, templateId: 'other-tier' } });
    for (const [user, name] of [['u_ana', 'Ana Vale'], ['u_bo', 'Bo Marsh'], ['u_rae', 'Rae Quill']]) {
      await db.user.create({ data: { id: user, discordId: `d-${user}`, discordName: user, characters: { create: { name, class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    }
    await db.user.update({ where: { id: 'u_rae' }, data: { role: 'OFFICER' } });
  });

  it('records an award the way the loot log does, marked as the add-on\'s', async () => {
    expect(statuses(await write([AWARD]))).toEqual(['recorded']);
    const [award] = await awards();
    expect(award).toMatchObject({
      raidId: RAID, bossId: 'lb_lucifron', bossName: 'Boss lb_lucifron', itemId: 16805, characterName: 'Ana Vale', userId: 'u_ana',
      method: 'HR', roll: 91, recordedById: 'officer-1', requestKey: AWARD.id, source: 'ADDON', awardedAt: new Date(AWARD.at * 1000),
      handedOutByName: 'Rae Quill', handedOutById: 'u_rae', deliveredVia: 'HELPER', confirmation: 'ANNOUNCED', practice: false, voidedAt: null,
    });
    expect(await db.lootOperation.findUnique({ where: { opId: AWARD.id } })).toMatchObject({ type: 'AWARD', key: AWARD.id, status: 'APPLIED', deliveredById: 'officer-1' });
  });

  it('stores how the batch arrived: import for a pasted one, helper for an upload', async () => {
    await write([AWARD], { via: 'import' });
    await write([NEW_AWARD], { via: 'helper' });
    expect((await awards()).map((a) => [a.requestKey, a.deliveredVia])).toEqual([[NEW_AWARD.id, 'HELPER'], [AWARD.id, 'IMPORT']]);
  });

  it('answers every operation in the batch\'s order with its outcome word', async () => {
    const results = await write([{ ...VOID, key: NEW_AWARD.id, id: 'vd-pending1' }, AWARD, AWARD, CONFIRM, VOID, { ...NEW_AWARD, id: 'aw-badbad01', item: 17011 }]);
    expect(results.map((r) => r.id)).toEqual(['vd-pending1', AWARD.id, AWARD.id, CONFIRM.id, VOID.id, 'aw-badbad01']);
    expect(statuses(results)).toEqual(['pending', 'recorded', 'replayed', 'recorded', 'voided', 'item-not-forever']);
    expect(results[5]).toEqual({ id: 'aw-badbad01', status: 'rejected', code: 'item-not-forever' });
    expect(await awards()).toMatchObject([{ requestKey: AWARD.id, confirmation: 'CONFIRMED', confirmedAt: new Date(CONFIRM.at * 1000), voidReason: 'wrong winner' }]);
  });

  it.each([
    ['raid-cancelled', AWARD, () => db.raid.update({ where: { id: RAID }, data: { cancelledAt: new Date() } })],
    ['item-not-forever', { ...AWARD, item: 17011 }, null],
    ['item-lookup-failed', { ...AWARD, item: 18999 }, null],
    ['unknown-boss', { ...AWARD, boss: 'lb_other' }, null],
    ['unknown-character', { ...AWARD, char: 'Nobody Here' }, null],
    ['user-mismatch', { ...AWARD, user: 'u_bo' }, null],
    ['unknown-sender', { ...AWARD, sender: 'Ana Vale' }, null],
    ['unknown-sender', { ...AWARD, sender: 'Nobody Here' }, null],
    ['unknown-sender', AWARD, () => db.user.update({ where: { id: 'u_rae' }, data: { role: 'MEMBER' } })],
    ['unknown-sender', AWARD, () => db.character.update({ where: { name: 'Rae Quill' }, data: { name: 'Rae Renamed' } })],
    ['unknown-sender', { ...AWARD, method: 'DISENCHANT_BANK', char: undefined, user: undefined, sender: 'Ana Vale' }, null],
  ] as const)('refuses an award with %s, changes no loot, keeps it as a problem and goes on with the batch', async (code, bad, setup) => {
    await setup?.();
    const results = await write([bad, { ...VOID, key: 'aw-nothing1' }]);
    expect(results).toEqual([{ id: AWARD.id, status: 'rejected', code }, { id: VOID.id, status: 'pending' }]);
    expect(await awards()).toEqual([]);
    expect(await db.lootOperation.findMany({ select: { opId: true } })).toEqual([{ opId: VOID.id }]);
    expect(await db.lootOperationRejection.findMany()).toMatchObject([{ raidId: RAID, opId: AWARD.id, code, deliveredById: 'officer-1' }]);
    // The helper sending it again is still one problem.
    await write([bad]);
    expect(await db.lootOperationRejection.count()).toBe(1);
  });

  it('records an award whose sender is a current officer\'s alt on the site', async () => {
    await db.character.create({ data: { userId: 'u_rae', name: 'Rae Alt', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false } });
    expect(statuses(await write([{ ...AWARD, sender: 'Rae Alt' }]))).toEqual(['recorded']);
    expect(await awards()).toMatchObject([{ handedOutByName: 'Rae Alt', handedOutById: 'u_rae' }]);
  });

  it('accepts Raid Lead senders and alts, then refuses new awards after demotion or missing configuration', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-lead-role');
    await db.user.update({ where: { id: 'u_rae' }, data: { role: 'MEMBER', rank: 'RAID_LEAD', inGuild: true } });
    await db.character.create({ data: { userId: 'u_rae', name: 'Rae Alt', class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', isMain: false } });
    expect(statuses(await write([{ ...AWARD, sender: 'Rae Alt' }]))).toEqual(['recorded']);
    await db.user.update({ where: { id: 'u_rae' }, data: { rank: 'RAIDER' } });
    expect(statuses(await write([NEW_AWARD]))).toEqual(['unknown-sender']);
    await db.user.update({ where: { id: 'u_rae' }, data: { rank: 'RAID_LEAD' } });
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    expect(statuses(await write([{ ...NEW_AWARD, id: 'aw-noconfig' }]))).toEqual(['unknown-sender']);
    vi.unstubAllEnvs();
  });

  it('answers an award recorded before its sender stopped being an officer replayed, not refused', async () => {
    await write([AWARD]);
    await db.user.update({ where: { id: 'u_rae' }, data: { role: 'MEMBER' } });
    expect(statuses(await write([AWARD]))).toEqual(['replayed']);
    expect(await db.lootOperationRejection.count()).toBe(0);
  });

  it.each([
    ['item-not-forever', { item: 17011 }],
    ['item-lookup-failed', { item: 18999 }],
    ['unknown-character', { char: 'Nobody Here' }],
    ['user-mismatch', { user: 'u_bo' }],
  ] as const)('gives an award failing %s and the sender check the earlier code', async (code, bad) => {
    expect(statuses(await write([{ ...AWARD, ...bad, sender: 'Ana Vale' }]))).toEqual([code]);
  });

  it.each([
    ['a non-officer', 'Bo Marsh', null],
    ['no character', 'Nobody Here', null],
    ['a former officer', 'Rae Quill', () => db.user.update({ where: { id: 'u_rae' }, data: { role: 'MEMBER' } })],
    ['a renamed character\'s old name', 'Rae Quill', () => db.character.update({ where: { name: 'Rae Quill' }, data: { name: 'Rae Renamed' } })],
  ] as const)('refuses a replace whose new award\'s sender is %s, held original or not', async (_case, sender, change) => {
    const bad = { ...REPLACE, award: { ...NEW_AWARD, sender } };
    // The original is recorded while Rae is a current officer under that name.
    expect(statuses(await write([AWARD]))).toEqual(['recorded']);
    await change?.();
    const unheld = { ...bad, id: 'rp-unheld01', key: 'aw-nothing1' };
    expect(statuses(await write([unheld, bad]))).toEqual(['unknown-sender', 'unknown-sender']);
    expect(await awards()).toMatchObject([{ requestKey: AWARD.id, voidedAt: null }]);
    expect(await db.lootOperation.findMany({ select: { opId: true } })).toEqual([{ opId: AWARD.id }]);
    expect(await db.lootOperationRejection.findMany({ select: { opId: true, code: true }, orderBy: { opId: 'asc' } })).toEqual([
      { opId: REPLACE.id, code: 'unknown-sender' }, { opId: 'rp-unheld01', code: 'unknown-sender' },
    ]);
  });

  it('records disenchant/bank with no winner', async () => {
    expect(statuses(await write([{ ...AWARD, method: 'DISENCHANT_BANK', char: undefined, user: undefined }]))).toEqual(['recorded']);
    expect(await awards()).toMatchObject([{ characterId: null, characterName: null, userId: null, method: 'DISENCHANT_BANK' }]);
  });

  it('records loot council with its winner and no roll, from the helper and from Import awards', async () => {
    const council = { ...AWARD, method: 'LOOT_COUNCIL', roll: undefined };
    expect(statuses(await write([council]))).toEqual(['recorded']);
    expect(statuses(await write([{ ...council, id: 'aw-3c9k2m9q', char: 'Bo Marsh', user: 'u_bo' }], { via: 'import' }))).toEqual(['recorded']);
    expect(await awards()).toMatchObject([
      { requestKey: 'aw-3c9k2m9q', characterName: 'Bo Marsh', userId: 'u_bo', method: 'LOOT_COUNCIL', roll: null },
      { requestKey: AWARD.id, characterName: 'Ana Vale', userId: 'u_ana', method: 'LOOT_COUNCIL', roll: null },
    ]);
  });

  it('refuses a replace whose new award can\'t be recorded, whether its original is held or not, and holds nothing', async () => {
    const bad = { ...REPLACE, award: { ...NEW_AWARD, item: 17011 } };
    expect(statuses(await write([bad]))).toEqual(['item-not-forever']);
    expect(await db.lootOperation.count()).toBe(0);
    await write([AWARD]);
    expect(statuses(await write([bad]))).toEqual(['item-not-forever']);
    expect(await awards()).toMatchObject([{ requestKey: AWARD.id, voidedAt: null }]);
    expect(await db.lootOperation.findMany({ where: { status: 'PENDING' } })).toEqual([]);
  });

  it('a void that arrives before its award, then the award in a later batch, ends with the award voided', async () => {
    expect(statuses(await write([VOID], { officerId: 'officer-2' }))).toEqual(['pending']);
    expect(statuses(await write([AWARD]))).toEqual(['voided']);
    expect(await awards()).toMatchObject([{ requestKey: AWARD.id, voidedById: 'officer-2', voidReason: 'wrong winner' }]);
    expect(await db.lootOperation.findUnique({ where: { opId: VOID.id } })).toMatchObject({ status: 'APPLIED' });
  });

  it('a replacement held for its original records its new award when the original arrives later', async () => {
    expect(statuses(await write([REPLACE], { officerId: 'officer-2' }))).toEqual(['pending']);
    expect(statuses(await write([AWARD]))).toEqual(['voided']);
    expect(await awards()).toMatchObject([
      { requestKey: NEW_AWARD.id, characterName: 'Bo Marsh', userId: 'u_bo', recordedById: 'officer-2', voidedAt: null },
      { requestKey: AWARD.id, voidedById: 'officer-2' },
    ]);
  });

  describe('an award recorded by hand on the site, named site-<id> by the snapshot and catch-up', () => {
    const hand = (id: string, raidId = RAID) => db.lootAward.create({ data: {
      id, raidId, bossId: raidId === RAID ? 'lb_lucifron' : 'lb_other', itemId: 16805, characterName: 'Ana Vale', userId: 'u_ana', method: 'OPEN_ROLL', recordedById: 'u_rae',
    } });
    const handVoid = (key: string, id = 'vd-hand0001') => ({ ...VOID, id, key });

    it('is voided by a void naming site-<id>, and the same void again is replayed', async () => {
      await hand('hand0001');
      expect(statuses(await write([handVoid('site-hand0001')]))).toEqual(['voided']);
      expect(await db.lootAward.findUniqueOrThrow({ where: { id: 'hand0001' } })).toMatchObject({ voidReason: 'wrong winner', voidedById: 'officer-1', requestKey: null });
      expect(statuses(await write([handVoid('site-hand0001')]))).toEqual(['replayed']);
      expect((await loadProblems(RAID))?.pending).toEqual([]);
    });

    it('is replaced by a replace naming site-<id>: the original voided, the new award recorded', async () => {
      await hand('hand0002');
      expect(statuses(await write([{ ...REPLACE, key: 'site-hand0002' }]))).toEqual(['recorded']);
      expect((await db.lootAward.findUniqueOrThrow({ where: { id: 'hand0002' } })).voidedAt).not.toBeNull();
      expect(await db.lootAward.findUniqueOrThrow({ where: { requestKey: NEW_AWARD.id } })).toMatchObject({ characterName: 'Bo Marsh', voidedAt: null });
    });

    it('never reaches another raid\'s hand-recorded award: the void is held, that award untouched', async () => {
      await hand('hand0003', 'other-raid');
      expect(statuses(await write([handVoid('site-hand0003')]))).toEqual(['pending']);
      expect((await db.lootAward.findUniqueOrThrow({ where: { id: 'hand0003' } })).voidedAt).toBeNull();
    });

    it('refuses a new award claiming a hand-recorded award\'s site-<id> as key-conflict', async () => {
      await hand('hand0005');
      expect(statuses(await write([{ ...AWARD, id: 'site-hand0005' }]))).toEqual(['key-conflict']);
      expect(await db.lootAward.count()).toBe(1);
    });

    it('leaves an award stored with the key site-<id> to that key', async () => {
      await hand('hand0004');
      await db.lootAward.create({ data: { raidId: RAID, bossId: 'lb_lucifron', itemId: 16805, characterName: 'Bo Marsh', userId: 'u_bo', method: 'OPEN_ROLL', recordedById: 'u_rae', requestKey: 'site-hand0004' } });
      expect(statuses(await write([handVoid('site-hand0004')]))).toEqual(['voided']);
      expect((await db.lootAward.findUniqueOrThrow({ where: { requestKey: 'site-hand0004' } })).voidedAt).not.toBeNull();
      expect((await db.lootAward.findUniqueOrThrow({ where: { id: 'hand0004' } })).voidedAt).toBeNull();
    });
  });

  it('reads an add-on award stored without a delivery way as unknown, not as either', async () => {
    await db.lootAward.create({ data: { id: 'legacy-1', raidId: RAID, itemId: 16805, characterName: 'Ana Vale', method: 'OPEN_ROLL', recordedById: 'officer-1', source: 'ADDON', handedOutByName: 'Rae Quill' } });
    expect(await db.lootAward.findUnique({ where: { id: 'legacy-1' }, select: { deliveredVia: true, recordedById: true } })).toEqual({ deliveredVia: null, recordedById: 'officer-1' });
  });

  it('does not claim a way of delivery for a replacement held from another officer\'s batch', async () => {
    await write([REPLACE], { officerId: 'officer-2', via: 'import' });
    await write([AWARD], { officerId: 'officer-1', via: 'helper' });
    expect((await awards()).map((a) => [a.requestKey, a.recordedById, a.deliveredVia])).toEqual([[NEW_AWARD.id, 'officer-2', null], [AWARD.id, 'officer-1', 'HELPER']]);
  });

  it('does the same when a clashing award with the held replacement\'s id arrives with the original', async () => {
    await write([REPLACE], { via: 'import' });
    expect(statuses(await write([AWARD, { ...NEW_AWARD, item: 17011 }], { via: 'helper' }))).toEqual(['voided', 'key-conflict']);
    expect((await awards()).map((a) => [a.requestKey, a.deliveredVia])).toEqual([[NEW_AWARD.id, null], [AWARD.id, 'HELPER']]);
  });

  it('does the same when one officer sent both batches', async () => {
    await write([REPLACE], { via: 'import' });
    await write([AWARD], { via: 'helper' });
    expect((await awards()).map((a) => [a.requestKey, a.deliveredVia])).toEqual([[NEW_AWARD.id, null], [AWARD.id, 'HELPER']]);
  });

  it('two helpers uploading overlapping batches at once record each award once and apply every void', async () => {
    for (let round = 0; round < 10; round++) {
      await db.lootOperation.deleteMany();
      await db.lootAward.deleteMany();
      const second = { ...VOID, id: 'vd-second01', key: NEW_AWARD.id };
      // The third shares no id with the others, so only the raid's lock keeps its void from being held forever.
      const [a, b, c] = await Promise.all([
        write([AWARD, CONFIRM, NEW_AWARD], { officerId: 'officer-1' }),
        write([NEW_AWARD, VOID, AWARD, second], { officerId: 'officer-2' }),
        write([{ ...VOID, id: 'vd-third001' }], { officerId: 'officer-3' }),
      ]);
      expect([...statuses(a), ...statuses(b), ...statuses(c)]).not.toContain('rejected');
      expect(await awards()).toMatchObject([
        { requestKey: NEW_AWARD.id, voidReason: 'wrong winner' },
        { requestKey: AWARD.id, voidReason: 'wrong winner', confirmation: 'CONFIRMED' },
      ]);
      expect(await db.lootOperation.count()).toBe(6);
      expect(await db.lootOperation.count({ where: { status: 'PENDING' } })).toBe(0);
    }
  });

  it('two raids claiming one key at the same moment: one records it, the other is told key-conflict', async () => {
    for (let round = 0; round < 5; round++) {
      await db.lootOperation.deleteMany();
      await db.lootAward.deleteMany();
      await db.lootOperationRejection.deleteMany();
      const results = await Promise.all([
        write([AWARD]),
        write([{ ...AWARD, raid: 'other-raid', boss: 'lb_other' }], { raidId: 'other-raid' }),
      ]);
      expect(results.map(statuses).flat().sort()).toEqual(['key-conflict', 'recorded']);
      expect(await db.lootAward.count()).toBe(1);
    }
  });

  it('a held replacement and another raid\'s award claiming its new key at once: one is told key-conflict', async () => {
    for (let round = 0; round < 10; round++) {
      await db.lootOperationRejection.deleteMany();
      await db.lootOperation.deleteMany();
      await db.lootAward.deleteMany();
      const results = await Promise.all([
        write([REPLACE]),
        write([{ ...NEW_AWARD, raid: 'other-raid', boss: 'lb_other' }], { raidId: 'other-raid' }),
      ]);
      expect([['key-conflict', 'pending'], ['key-conflict', 'recorded']]).toContainEqual(results.map(statuses).flat().sort());
      // The original arriving later still saves.
      expect(statuses(await write([AWARD]))).toHaveLength(1);
      expect(await db.lootAward.count({ where: { requestKey: NEW_AWARD.id } })).toBe(1);
    }
  });

  it('a held replacement keeps the winner it was checked against when the name later belongs to someone else', async () => {
    await write([REPLACE]);
    await db.character.update({ where: { name: 'Bo Marsh' }, data: { name: 'Bo Renamed' } });
    await db.user.create({ data: { id: 'u_cy', discordId: 'd-u_cy', discordName: 'u_cy', characters: { create: { name: 'Bo Marsh', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    await write([AWARD]);
    expect(await db.lootAward.findUnique({ where: { requestKey: NEW_AWARD.id } })).toMatchObject({ characterId: null, characterName: 'Bo Marsh', userId: 'u_bo' });
  });

  it('does the same for a held replacement that names its winner by character only, and replays when sent again', async () => {
    const byName = { ...NEW_AWARD, user: undefined };
    const replace = { ...REPLACE, award: byName };
    expect(statuses(await write([replace]))).toEqual(['pending']);
    await db.character.update({ where: { name: 'Bo Marsh' }, data: { name: 'Bo Renamed' } });
    await db.user.create({ data: { id: 'u_cy', discordId: 'd-u_cy', discordName: 'u_cy', characters: { create: { name: 'Bo Marsh', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    expect(statuses(await write([replace, AWARD]))).toEqual(['replayed', 'voided']);
    expect(await db.lootAward.findUnique({ where: { requestKey: NEW_AWARD.id } })).toMatchObject({ characterId: null, characterName: 'Bo Marsh', userId: 'u_bo' });
  });

  it('the held replacement\'s new award arriving on its own after a rename still goes to the account checked first', async () => {
    const byName = { ...NEW_AWARD, user: undefined };
    expect(statuses(await write([{ ...REPLACE, award: byName }]))).toEqual(['pending']);
    await db.character.update({ where: { name: 'Bo Marsh' }, data: { name: 'Bo Renamed' } });
    await db.user.create({ data: { id: 'u_cy', discordId: 'd-u_cy', discordName: 'u_cy', characters: { create: { name: 'Bo Marsh', class: 'MAGE', spec: 'Fire', raidRole: 'RANGED' } } } });
    expect(statuses(await write([byName]))).toEqual(['user-mismatch']);
    expect(statuses(await write([AWARD]))).toEqual(['voided']);
    expect(await db.lootAward.findUnique({ where: { requestKey: NEW_AWARD.id } })).toMatchObject({ characterId: null, characterName: 'Bo Marsh', userId: 'u_bo' });
  });

  it('two voids held from one batch apply first-come when their award arrives later', async () => {
    expect(statuses(await write([{ ...VOID, id: 'vd-zzzzzzzz', reason: 'first undo' }, { ...VOID, id: 'vd-aaaaaaaa', reason: 'second undo' }]))).toEqual(['pending', 'pending']);
    expect(statuses(await write([AWARD]))).toEqual(['voided']);
    expect(await db.lootAward.findUniqueOrThrow({ where: { requestKey: AWARD.id } })).toMatchObject({ voidReason: 'first undo' });
  });

  it('an award by chat line and by upload, in either order, is recorded once and replayed (9.5)', async () => {
    const chat = { ...AWARD, user: undefined };
    expect(statuses(await write([chat]))).toEqual(['recorded']);
    expect(statuses(await write([{ ...AWARD, note: 'from the upload' }]))).toEqual(['replayed']);
    await db.lootOperation.deleteMany();
    await db.lootAward.deleteMany();
    expect(statuses(await write([AWARD]))).toEqual(['recorded']);
    expect(statuses(await write([chat], { via: 'helper' }))).toEqual(['replayed']);
    expect(await db.lootAward.count()).toBe(1);
  });

  it('waits for a loot-table edit holding the tier lock, as the loot log does', async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const holding = db.$transaction(async (tx) => {
      await lockReserveTier(tx, 'tier');
      locked();
      await hold;
      // The edit removes the item before the batch may look.
      await tx.lootTableEntry.deleteMany({ where: { itemId: 16805 } });
    }, { timeout: 10_000 });
    await ready;
    const writing = write([AWARD]);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const r = await pool.query('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0) AS waiting');
      waiting = r.rows[0].waiting;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);
    release();
    await holding;
    expect(statuses(await writing)).toEqual(['item-not-forever']);
  });

  it('refuses everything for a raid the site doesn\'t hold, and keeps it as a problem', async () => {
    const results = await write([{ ...AWARD, raid: 'missing-raid' }, { ...VOID, env: 'production', raid: 'missing-raid' }], { raidId: 'missing-raid' });
    expect(statuses(results)).toEqual(['unknown-raid', 'wrong-environment']);
    expect(await db.lootOperationRejection.count()).toBe(2);
  });
  describe('an award for an item off the raid\'s table', () => {
    const OFF = { ...AWARD, item: 18001 };
    const tableSize = () => db.lootTableEntry.count();
    const item = (id: number) => db.lootItem.findUnique({ where: { id }, select: { name: true, source: true, tooltipHtml: true } });

    it('records a cached Forever item against the award\'s boss, without asking Wowhead or adding it to the table', async () => {
      await db.lootItem.create({ data: { id: 18001, name: 'Sample Drop', quality: 2, icon: 'sample', tooltipHtml: '', source: 'FOREVER', fetchedAt: new Date() } });
      const before = await tableSize();
      expect(statuses(await write([OFF]))).toEqual(['recorded']);
      expect(await awards()).toMatchObject([{ requestKey: AWARD.id, itemId: 18001, bossId: 'lb_lucifron', bossName: 'Boss lb_lucifron' }]);
      expect(await tableSize()).toBe(before);
      expect(wowhead.asked).toEqual([]);
    });

    it('records an uncached item Wowhead Forever has, caching it as Forever first, asked before the transaction', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      const before = await tableSize();
      expect(statuses(await write([OFF]))).toEqual(['recorded']);
      expect(await item(18001)).toEqual({ name: 'Sample Drop', source: 'FOREVER', tooltipHtml: '<b>Sample Drop</b>' });
      expect(await awards()).toMatchObject([{ itemId: 18001, bossId: 'lb_lucifron' }]);
      expect(await tableSize()).toBe(before);
      expect(wowhead.asked).toEqual([18001]);
      expect(wowhead.askedInTransaction).toBe(0);
    });

    it('asks once for an item two awards in the batch share', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      expect(statuses(await write([OFF, { ...NEW_AWARD, item: 18001 }]))).toEqual(['recorded', 'recorded']);
      expect(wowhead.asked).toEqual([18001]);
    });

    it.each([
      ['a Classic item in the cache', 17011, null, 'item-not-forever'],
      ['an id Wowhead Forever doesn\'t know', 18001, 'none', 'item-not-forever'],
      ['Wowhead being down', 18001, 'down', 'item-lookup-failed'],
    ] as const)('refuses %s, caching and recording nothing', async (_case, id, answer, code) => {
      if (answer) wowhead.answers.set(id, answer);
      const cached = await db.lootItem.count();
      expect(statuses(await write([{ ...AWARD, item: id }]))).toEqual([code]);
      expect(await db.lootItem.count()).toBe(cached);
      expect(await awards()).toEqual([]);
      expect(await db.lootOperation.count()).toBe(0);
    });

    it('stops asking Wowhead once it fails to answer', async () => {
      wowhead.answers.set(18002, 'Second Drop');
      expect(statuses(await write([OFF, { ...NEW_AWARD, item: 18002 }]))).toEqual(['item-lookup-failed', 'item-lookup-failed']);
      expect(wowhead.asked).toEqual([18001]);
    });

    it('counts toward reserves like any award: an HR or SR win counts, an open roll doesn\'t, and no reserve or table row appears', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      const before = { entries: await tableSize(), reserves: await db.reserve.count(), settings: await db.lootReserveSetting.count() };
      expect(statuses(await write([OFF, { ...NEW_AWARD, char: 'Ana Vale', user: 'u_ana', item: 18001, method: 'OPEN_ROLL' }]))).toEqual(['recorded', 'recorded']);
      const ana = await db.character.findUniqueOrThrow({ where: { name: 'Ana Vale' } });
      expect(await hrAwardsFor([ana.id])).toEqual([{ id: expect.any(String), characterId: ana.id, itemId: 18001 }]);
      expect({ entries: await tableSize(), reserves: await db.reserve.count(), settings: await db.lootReserveSetting.count() }).toEqual(before);
    });

    it('records an award refused while Wowhead was down once it answers again', async () => {
      expect(statuses(await write([OFF]))).toEqual(['item-lookup-failed']);
      wowhead.answers.set(18001, 'Sample Drop');
      expect(statuses(await write([OFF]))).toEqual(['recorded']);
    });

    it(`asks Wowhead about at most ${LOOKUPS} items a batch; the rest are told to try again, and a later paste records them`, async () => {
      const batch = Array.from({ length: LOOKUPS + 2 }, (_, i) => ({ ...AWARD, id: `aw-cap${String(i).padStart(5, '0')}`, item: 18100 + i }));
      batch.forEach((a) => wowhead.answers.set(a.item, `Drop ${a.item}`));
      expect(statuses(await write(batch))).toEqual([...Array(LOOKUPS).fill('recorded'), 'item-lookup-failed', 'item-lookup-failed']);
      expect(wowhead.asked).toHaveLength(LOOKUPS);
      expect(await db.lootItem.count({ where: { id: { gte: 18100 } } })).toBe(LOOKUPS);
      wowhead.asked = [];
      expect(statuses(await write(batch))).toEqual([...Array(LOOKUPS).fill('replayed'), 'recorded', 'recorded']);
      expect(wowhead.asked).toEqual([18100 + LOOKUPS, 18101 + LOOKUPS]);
    });

    it('takes a recent item-not-forever refusal as the answer, so unknown items past the cap can\'t keep a real one waiting', async () => {
      const unknown = Array.from({ length: LOOKUPS + 1 }, (_, i) => ({ ...AWARD, id: `aw-unk${String(i).padStart(5, '0')}`, item: 18200 + i }));
      unknown.forEach((a) => wowhead.answers.set(a.item, 'none'));
      const real = { ...NEW_AWARD, item: 18001 };
      wowhead.answers.set(18001, 'Sample Drop');
      const batch = [...unknown, real];
      expect(statuses(await write(batch))).toEqual([...Array(LOOKUPS).fill('item-not-forever'), 'item-lookup-failed', 'item-lookup-failed']);
      wowhead.asked = [];
      // The second paste asks only about what wasn't answered: the last unknown id and the real item.
      expect(statuses(await write(batch))).toEqual([...Array(LOOKUPS + 1).fill('item-not-forever'), 'recorded']);
      expect(wowhead.asked).toEqual([18200 + LOOKUPS, 18001]);
      expect(await db.lootItem.count({ where: { id: { gte: 18200 } } })).toBe(0);
      expect(await awards()).toMatchObject([{ requestKey: NEW_AWARD.id, itemId: 18001 }]);
    });

    it('lists a refusal for a Classic-cached item at the time the site received it', async () => {
      const receivedAt = new Date(Date.now() - 60 * 60_000);
      const results = await writeOperationBatch({ raidId: RAID, operations: [op({ ...AWARD, item: 17011 })], env: 'staging', officerId: 'officer-1', receivedAt, via: 'import' });
      expect(statuses(results)).toEqual(['item-not-forever']);
      expect((await loadProblems(RAID))?.rejected).toEqual([{ id: AWARD.id, code: 'item-not-forever', type: 'award', at: Math.floor(receivedAt.getTime() / 1000) }]);
      expect(wowhead.asked).toEqual([]);
    });

    it('renews a refusal Wowhead confirms again after a day, so the next paste still gets past the unknown items', async () => {
      const unknown = Array.from({ length: LOOKUPS }, (_, i) => ({ ...AWARD, id: `aw-old${String(i).padStart(5, '0')}`, item: 18300 + i }));
      unknown.forEach((a) => wowhead.answers.set(a.item, 'none'));
      expect(statuses(await write(unknown))).toEqual(Array(LOOKUPS).fill('item-not-forever'));
      await db.lootOperationRejection.updateMany({ data: { receivedAt: new Date(Date.now() - NOT_FOREVER_REUSE_MS - 60_000) } });
      wowhead.answers.set(18001, 'Sample Drop');
      const batch = [...unknown, { ...NEW_AWARD, item: 18001 }];
      // A day later every unknown item is asked about again, which uses up the lookups; the answers renew the refusals.
      expect(statuses(await write(batch))).toEqual([...Array(LOOKUPS).fill('item-not-forever'), 'item-lookup-failed']);
      expect(await db.lootOperationRejection.count({ where: { code: 'item-not-forever' } })).toBe(LOOKUPS);
      wowhead.asked = [];
      expect(statuses(await write(batch))).toEqual([...Array(LOOKUPS).fill('item-not-forever'), 'recorded']);
      expect(wowhead.asked).toEqual([18001]);
    });

    it('does not renew a refusal it only reused, so it is asked about again once the day is up', async () => {
      wowhead.answers.set(18001, 'none');
      expect(statuses(await write([OFF]))).toEqual(['item-not-forever']);
      const stamp = new Date(Date.now() - NOT_FOREVER_REUSE_MS + 60_000);
      await db.lootOperationRejection.updateMany({ data: { receivedAt: stamp } });
      wowhead.asked = [];
      expect(statuses(await write([OFF]))).toEqual(['item-not-forever']);
      expect(wowhead.asked).toEqual([]);
      expect(await db.lootOperationRejection.findMany({ select: { receivedAt: true } })).toEqual([{ receivedAt: stamp }]);
    });

    it('gives another award refused on a reused answer the answer\'s time, so the day still counts from Wowhead', async () => {
      wowhead.answers.set(18001, 'none');
      expect(statuses(await write([OFF]))).toEqual(['item-not-forever']);
      const answered = new Date(Date.now() - NOT_FOREVER_REUSE_MS + 60 * 60_000);
      await db.lootOperationRejection.updateMany({ data: { receivedAt: answered } });
      // An hour before the day is up, a second award for the item is refused on the reused answer.
      expect(statuses(await write([{ ...NEW_AWARD, item: 18001 }]))).toEqual(['item-not-forever']);
      expect(await db.lootOperationRejection.findMany({ select: { opId: true, receivedAt: true }, orderBy: { opId: 'asc' } })).toEqual([
        { opId: NEW_AWARD.id, receivedAt: answered }, { opId: AWARD.id, receivedAt: answered },
      ]);
      // The helper's problems list says so too (ADDON-SPEC 7.4).
      expect((await loadProblems(RAID))?.rejected).toEqual([
        { id: AWARD.id, code: 'item-not-forever', type: 'award', at: Math.floor(answered.getTime() / 1000) },
        { id: NEW_AWARD.id, code: 'item-not-forever', type: 'award', at: Math.floor(answered.getTime() / 1000) },
      ]);
      // Once that day is up, Wowhead is asked again and now knows the item.
      await db.lootOperationRejection.updateMany({ data: { receivedAt: new Date(answered.getTime() - 2 * 60 * 60_000) } });
      wowhead.answers.set(18001, 'Sample Drop');
      wowhead.asked = [];
      expect(statuses(await write([{ ...NEW_AWARD, item: 18001 }]))).toEqual(['recorded']);
      expect(wowhead.asked).toEqual([18001]);
    });

    it('asks Wowhead again about an item refused item-not-forever more than a day ago, or on another raid', async () => {
      wowhead.answers.set(18001, 'none');
      expect(statuses(await write([OFF]))).toEqual(['item-not-forever']);
      await db.lootOperationRejection.updateMany({ data: { receivedAt: new Date(Date.now() - NOT_FOREVER_REUSE_MS - 60_000) } });
      wowhead.answers.set(18001, 'Sample Drop');
      expect(statuses(await write([OFF]))).toEqual(['recorded']);
      wowhead.answers.set(18003, 'none');
      expect(statuses(await write([{ ...NEW_AWARD, item: 18003 }]))).toEqual(['item-not-forever']);
      await db.lootOperationRejection.updateMany({ where: { opId: NEW_AWARD.id }, data: { raidId: 'other-raid' } });
      wowhead.asked = [];
      wowhead.answers.set(18003, 'Third Drop');
      expect(statuses(await write([{ ...NEW_AWARD, item: 18003 }]))).toEqual(['recorded']);
      expect(wowhead.asked).toEqual([18003]);
    });

    it('answers a recorded one sent again replayed, with no second record and no Wowhead call', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      await write([OFF]);
      wowhead.asked = [];
      wowhead.answers.clear();
      expect(statuses(await write([OFF]))).toEqual(['replayed']);
      expect(await db.lootAward.count()).toBe(1);
      expect(wowhead.asked).toEqual([]);
    });

    it('records a replace\'s new award off the table, whether its original is held or not', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      const replace = { ...REPLACE, award: { ...NEW_AWARD, item: 18001 } };
      // Held pending: the item is cached now, since the award that will reference it was accepted.
      expect(statuses(await write([replace]))).toEqual(['pending']);
      expect(await item(18001)).toMatchObject({ source: 'FOREVER' });
      expect(statuses(await write([AWARD]))).toEqual(['voided']);
      expect(await awards()).toMatchObject([{ requestKey: NEW_AWARD.id, itemId: 18001, voidedAt: null }, { requestKey: AWARD.id }]);
      expect(wowhead.asked).toEqual([18001]);
    });

    it.each([
      ['item-not-forever', 'none'],
      ['item-lookup-failed', 'down'],
    ] as const)('rejects a replace whole with %s when its new award\'s item fails', async (code, answer) => {
      wowhead.answers.set(18001, answer);
      await write([AWARD]);
      expect(statuses(await write([{ ...REPLACE, award: { ...NEW_AWARD, item: 18001 } }]))).toEqual([code]);
      expect(await awards()).toMatchObject([{ requestKey: AWARD.id, voidedAt: null }]);
      expect(await item(18001)).toBeNull();
    });

    it('still refuses an unknown boss, and asks Wowhead about nothing for a cancelled raid', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      expect(statuses(await write([{ ...OFF, boss: 'lb_other' }]))).toEqual(['unknown-boss']);
      expect(await item(18001)).toBeNull();
      wowhead.asked = [];
      await db.raid.update({ where: { id: RAID }, data: { cancelledAt: new Date() } });
      expect(statuses(await write([OFF]))).toEqual(['raid-cancelled']);
      expect(wowhead.asked).toEqual([]);
    });

    const classic = () => db.lootItem.create({ data: { id: 18001, name: 'Classic Drop', quality: 2, icon: 'sample', tooltipHtml: '', source: 'CLASSIC', fetchedAt: new Date() } });

    it('refuses an item cached as Classic while Wowhead answered', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      wowhead.whileAsking = async () => { await classic(); };
      expect(statuses(await write([OFF]))).toEqual(['item-not-forever']);
      expect(await item(18001)).toMatchObject({ source: 'CLASSIC', name: 'Classic Drop' });
      expect(await awards()).toEqual([]);
    });

    it('runs the batch again, and refuses it, when an item is cached as Classic just before the batch caches it', async () => {
      wowhead.answers.set(18001, 'Sample Drop');
      let raced = false;
      wowhead.onTransaction = (tx) => {
        const upsert = tx.lootItem.upsert.bind(tx.lootItem) as (args: unknown) => Promise<unknown>;
        tx.lootItem.upsert = (async (args: unknown) => {
          // Saved on another connection, so it commits under the batch.
          if (!raced) { raced = true; await classic(); }
          return upsert(args);
        }) as unknown as typeof tx.lootItem.upsert;
      };
      expect(statuses(await write([OFF]))).toEqual(['item-not-forever']);
      expect(raced).toBe(true);
      expect(await item(18001)).toMatchObject({ source: 'CLASSIC', name: 'Classic Drop' });
      expect(await awards()).toEqual([]);
      expect(await db.lootOperation.count()).toBe(0);
    });
  });
});
