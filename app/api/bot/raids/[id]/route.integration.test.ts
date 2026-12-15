import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { startTestDatabase } from '@/lib/test-db';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/lib/generated/prisma/client';

// Opt-in real PostgreSQL proof of the viewer's reserve fields. Owns a fresh loopback-only container, never an existing DB.
// RAID_VIEW_INTEGRATION=1 npx vitest run 'app/api/bot/raids/[id]/route.integration.test.ts'
const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, loot: true }));
vi.mock('@/lib/db', () => ({ get db() { return state.db; } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => state.loot, openUntilStart: () => false }));
import { GET } from './route';
import { POST } from './respond/route';
import { POST as BENCH } from './bench/route';
import { REASONS } from '@/lib/signup-rules';

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000 }).trim();
const HOUR = 60 * 60_000;
const SECRET = 'raid-view-test-secret';
const ME = '100000000000000001';
const viewer = async (raidId: string, discordId = ME) => {
  const res = await GET(new Request(`http://localhost/api/bot/raids/${raidId}?discordId=${discordId}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: raidId }) });
  expect(res.status).toBe(200);
  return (await res.json()).viewer;
};

// All data is synthetic; the database and container are created and removed by this suite.
describe.skipIf(process.env.RAID_VIEW_INTEGRATION !== '1')('GET /api/bot/raids/:id viewer reserves on real PostgreSQL', () => {
  let container: string;
  let pool: Pool;
  let client: PrismaClient;

  beforeAll(async () => {
    process.env.BOT_SHARED_SECRET = SECRET;
    const started = await startTestDatabase('raid_view_test');
    container = started.container;
    const binding = started.binding;
    pool = new Pool({ connectionString: `postgresql://worker:worker@${binding}/raid_view_test` });
    for (const folder of readdirSync('prisma/migrations').filter((f) => /^\d/.test(f)).sort()) {
      await pool.query(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    client = new PrismaClient({ adapter: new PrismaPg(pool) });
    state.db = client;
    await client.raidTemplate.create({ data: { id: 't-table', name: 'With table', short: 'WT', size: 10, requirements: {} } });
    await client.raidTemplate.create({ data: { id: 't-empty', name: 'No table', short: 'NT', size: 10, requirements: {} } });
    await client.user.create({ data: { id: 'u1', discordId: ME, discordName: 'Sample one', role: 'MEMBER', rank: 'RAIDER', characters: { create: { id: 'c1', name: 'Sampleone', class: 'MAGE', spec: 'Frost', raidRole: 'RANGED', isMain: true } } } });
    const startsAt = new Date(Date.now() + 72 * HOUR);
    for (const [id, templateId, at] of [['r-one', 't-table', startsAt], ['r-two', 't-table', startsAt], ['r-empty', 't-empty', startsAt], ['r-locked', 't-table', new Date(Date.now() + HOUR)]] as const) {
      await client.raid.create({ data: { id, name: `Raid ${id}`, templateId, startsAt: at, locksAt: at, requirements: {}, signups: { create: { userId: 'u1', response: 'ACCEPT', source: 'WEB' } } } });
    }
    await client.raid.create({ data: { id: 'r-unsigned', name: 'Raid unsigned', templateId: 't-table', startsAt, locksAt: startsAt, requirements: {} } });
    for (const id of [100, 101]) await client.lootItem.create({ data: { id, name: `Item ${id}`, quality: 4, icon: '', tooltipHtml: '', source: 'CLASSIC', fetchedAt: new Date() } });
    await client.lootBoss.create({ data: { templateId: 't-table', name: 'Sample boss', position: 0, entries: { create: [{ itemId: 100, position: 0 }, { itemId: 101, position: 1 }] } } });
    // A hard reserve on r-one, and a soft reserve only on r-two: neither raid is complete.
    await client.reserve.create({ data: { raidId: 'r-one', userId: 'u1', characterId: 'c1', itemId: 100, kind: 'HR' } });
    await client.reserve.create({ data: { raidId: 'r-two', userId: 'u1', characterId: 'c1', itemId: 101, kind: 'SR' } });
  }, 120_000);

  afterAll(async () => {
    await client?.$disconnect();
    await pool?.end();
    if (container) docker('stop', container);
  });

  it('sends lockInAt and lockedInAt before and after lock-in, with a non-default lockInHours', async () => {
    const get = async (query = '') => (await GET(new Request(`http://localhost/api/bot/raids/r-one${query}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'r-one' }) })).json();
    const { startsAt } = await client.raid.findUniqueOrThrow({ where: { id: 'r-one' } });
    await client.raid.update({ where: { id: 'r-one' }, data: { lockInHours: 36, lockedInAt: null } });
    for (const query of ['', `?discordId=${ME}`]) {
      const before = await get(query);
      expect(before.lockInAt).toBe(new Date(startsAt.getTime() - 36 * HOUR).toISOString());
      expect(before.lockedInAt).toBeNull();
    }
    const lockedAt = new Date(startsAt.getTime() - 36 * HOUR + 1000);
    await client.raid.update({ where: { id: 'r-one' }, data: { lockedInAt: lockedAt } });
    for (const query of ['', `?discordId=${ME}`]) expect((await get(query)).lockedInAt).toBe(lockedAt.toISOString());
    await client.raid.update({ where: { id: 'r-one' }, data: { lockInHours: 24, lockedInAt: null } });
  });

  it("counts only this raid's reserves, and is complete with both", async () => {
    expect(await viewer('r-one')).toEqual({
      standing: 'ROSTER',
      response: 'accept',
      place: 'roster',
      placement: "You're on the roster as DPS.",
      core: null,
      character: { id: 'c1', name: 'Sampleone', wowClass: 'mage', spec: 'Frost', raidRole: 'ranged', level: null, underRaidLevel: false },
      role: 'dps',
      roleChosen: false,
      lootTable: true,
      reservesLocked: false,
      reservesComplete: false,
      reservesUrl: 'https://www.bureauguild.com/members/calendar/r-one?reserves=1',
    });
    expect((await viewer('r-two')).reservesComplete).toBe(false);
    await client.reserve.create({ data: { raidId: 'r-one', userId: 'u1', characterId: 'c1', itemId: 101, kind: 'SR' } });
    expect((await viewer('r-one')).reservesComplete).toBe(true);
  });

  it('has no loot table for an empty tier or while loot is off, and locks at the reserve lock', async () => {
    expect((await viewer('r-empty')).lootTable).toBe(false);
    state.loot = false;
    try {
      expect((await viewer('r-one')).lootTable).toBe(false);
    } finally {
      state.loot = true;
    }
    expect((await viewer('r-locked')).reservesLocked).toBe(true);
  });

  it('sends requirements and bars as exactly tank, healer and dps', async () => {
    await client.raid.create({ data: { id: 'r-comp', name: 'r-comp', templateId: 't-table', startsAt: new Date('2099-06-01'), locksAt: new Date('2099-06-01'), requirements: { tank: 2, healer: 8, melee: 9, ranged: 11 } } });
    const res = await GET(new Request('http://localhost/api/bot/raids/r-comp', { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'r-comp' }) });
    const body = await res.json();
    expect(body.requirements).toEqual({ tank: 2, healer: 8, dps: 20 });
    expect(body.bars).toEqual({ tank: 0, healer: 0, dps: 0 });
  });

  it('sends who the first post pings: null until queued, then the recorded decision, core with the active core members now (#808)', async () => {
    const read = async () => (await GET(new Request('http://localhost/api/bot/raids/r-ping', { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id: 'r-ping' }) })).json();
    for (const n of [3, 4, 5]) await client.user.create({ data: { id: `p${n}`, discordId: `20000000000000000${n}`, discordName: `Sample ${n}`, rank: 'RAIDER', characters: { create: { id: `pc${n}`, name: `Sample${n}`, class: 'MAGE', spec: 'Frost', raidRole: 'RANGED', isMain: true } } } });
    await client.raid.create({ data: { id: 'r-ping', name: 'r-ping', templateId: 't-table', startsAt: new Date('2099-07-01'), locksAt: new Date('2099-07-01'), requirements: { tank: 1, healer: 1, dps: 1 },
      core: { create: [3, 4, 5].map((n) => ({ characterId: `pc${n}`, userId: `p${n}`, createdAt: new Date(Date.UTC(2099, 0, n)) })) } } });
    expect(await read()).toMatchObject({ postPing: null, postPingDiscordIds: [] });
    await client.raid.update({ where: { id: 'r-ping' }, data: { postedAt: new Date(), postPing: 'CORE' } });
    expect(await read()).toMatchObject({ postPing: 'core', postPingDiscordIds: ['200000000000000003', '200000000000000004', '200000000000000005'] });
    // Taken off before the bot runs the job: not pinged, and the recorded decision stands.
    await client.raidCore.update({ where: { raidId_characterId: { raidId: 'r-ping', characterId: 'pc4' } }, data: { releasedAt: new Date(), releaseReason: 'OFFICER' } });
    expect(await read()).toMatchObject({ postPing: 'core', postPingDiscordIds: ['200000000000000003', '200000000000000005'] });
    await client.raid.update({ where: { id: 'r-ping' }, data: { postPing: 'RAIDER' } });
    expect(await read()).toMatchObject({ postPing: 'raider', postPingDiscordIds: [] });
  });

  it('gives no viewer to a member without a sign-up', async () => {
    expect(await viewer('r-unsigned')).toBeNull();
  });

  it('sends the other linked night and bothOpen without a viewer', async () => {
    const first = new Date('2099-08-01T20:00:00Z'), followUp = new Date('2099-08-02T20:00:00Z');
    await client.raid.create({ data: { id: 'linked-first', name: 'Linked first', templateId: 't-table', startsAt: first, locksAt: first, requirements: {} } });
    await client.raid.create({ data: { id: 'linked-follow', name: 'Linked follow-up', templateId: 't-table', startsAt: followUp, locksAt: followUp, firstNightId: 'linked-first', requirements: {} } });
    const read = async (id: string) => (await GET(new Request(`http://localhost/api/bot/raids/${id}`, { headers: { authorization: `Bearer ${SECRET}` } }), { params: Promise.resolve({ id }) })).json();
    expect((await read('linked-first')).linked).toEqual({ id: 'linked-follow', name: 'Linked follow-up', startsAt: followUp.toISOString(), night: 'first', bothOpen: true });
    expect((await read('linked-follow')).linked).toEqual({ id: 'linked-first', name: 'Linked first', startsAt: first.toISOString(), night: 'follow_up', bothOpen: true });
    await client.raid.update({ where: { id: 'linked-follow' }, data: { cancelledAt: new Date() } });
    expect((await read('linked-first')).linked).toMatchObject({ bothOpen: false });
  });

  const answer = (id: string, body: object = {}, key?: string, bench = false) => (bench ? BENCH : POST)(new Request(`http://localhost/api/bot/raids/${id}/${bench ? 'bench' : 'respond'}`, {
    method: 'POST', headers: { authorization: `Bearer ${SECRET}`, ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify({ discordId: ME, response: 'ACCEPT', ...body }),
  }), { params: Promise.resolve({ id }) });
  const saved = (raidId: string) => client.signup.findUniqueOrThrow({ where: { raidId_userId: { raidId, userId: 'u1' } } });
  const fresh = (id: string) => client.raid.create({ data: { id, name: id, templateId: 't-table', startsAt: new Date('2099-06-01'), locksAt: new Date('2099-06-01'), requirements: { tank: 5, healer: 5, dps: 5 }, discordThreadId: `${id}-thread` } });

  it('answers linked nights atomically and replays the complete per-night reply', async () => {
    await fresh('pair-first');
    await client.raid.create({ data: { id: 'pair-follow', name: 'pair-follow', templateId: 't-table', startsAt: new Date('2099-06-02'), locksAt: new Date('2099-06-02'), firstNightId: 'pair-first', requirements: { tank: 5, healer: 5, dps: 5 }, discordThreadId: 'pair-follow-thread' } });
    const first = await answer('pair-first', { bothNights: true }, 'pair-answer');
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body.results).toHaveLength(2);
    expect(body.results).toEqual(expect.arrayContaining([expect.objectContaining({ raidId: 'pair-first', outcome: 'saved' }), expect.objectContaining({ raidId: 'pair-follow', outcome: 'saved' })]));
    const before = await client.signup.findMany({ where: { raidId: { in: ['pair-first', 'pair-follow'] } }, orderBy: { raidId: 'asc' } });
    const replay = await answer('pair-first', { bothNights: true }, 'pair-answer');
    expect(replay.headers.get('Idempotent-Replay')).toBe('true');
    expect(await replay.json()).toEqual(body);
    expect(await client.signup.findMany({ where: { raidId: { in: ['pair-first', 'pair-follow'] } }, orderBy: { raidId: 'asc' } })).toEqual(before);
  });

  it('rolls back both nights and releases the idempotency key when storing the pair reply fails', async () => {
    await fresh('hook-first');
    await client.raid.create({ data: { id: 'hook-follow', name: 'hook-follow', templateId: 't-table', startsAt: new Date('2099-06-02'), locksAt: new Date('2099-06-02'), firstNightId: 'hook-first', requirements: { tank: 5, healer: 5, dps: 5 }, discordThreadId: 'hook-follow-thread' } });
    await pool.query(`CREATE SEQUENCE bot_reply_failure; CREATE FUNCTION fail_first_bot_reply() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.key = 'pair-hook-failure' AND nextval('bot_reply_failure') = 1 THEN RAISE EXCEPTION 'reply storage failure'; END IF;
      RETURN NEW;
    END $$; CREATE TRIGGER fail_first_bot_reply BEFORE UPDATE ON "BotRequest" FOR EACH ROW EXECUTE FUNCTION fail_first_bot_reply()`);
    try {
      await expect(answer('hook-first', { bothNights: true }, 'pair-hook-failure')).rejects.toThrow('reply storage failure');
      expect(await client.signup.count({ where: { raidId: { in: ['hook-first', 'hook-follow'] } } })).toBe(0);
      expect(await client.botRequest.count({ where: { key: 'pair-hook-failure' } })).toBe(0);
      expect((await answer('hook-first', { bothNights: true }, 'pair-hook-failure')).status).toBe(200);
    } finally {
      await pool.query('DROP TRIGGER fail_first_bot_reply ON "BotRequest"; DROP FUNCTION fail_first_bot_reply(); DROP SEQUENCE bot_reply_failure');
    }
  });

  it('creates with the main, preserves a saved choice when omitted, and exposes alts only to their viewer', async () => {
    await fresh('choice');
    const first = await answer('choice');
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ removedReserves: [], viewer: { character: { id: 'c1' } } });
    expect((await saved('choice')).characterId).toBe('c1');
    expect(await viewer('choice')).not.toHaveProperty('characters');
    await client.character.create({ data: { id: 'alt', userId: 'u1', name: 'Altone', isMain: false, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER' } });
    const selected = await answer('choice', { characterId: 'alt' });
    expect(selected.status).toBe(200);
    expect(await selected.json()).toMatchObject({ removedReserves: [], viewer: {
      character: { id: 'alt', name: 'Altone', wowClass: 'priest', spec: 'Holy', raidRole: 'healer' },
      characters: [{ id: 'c1', isMain: true }, { id: 'alt', isMain: false }],
    } });
    expect((await answer('choice', { response: 'TENTATIVE', confirm: true })).status).toBe(200);
    expect((await saved('choice')).characterId).toBe('alt');
    expect((await viewer('choice')).character.id).toBe('alt');
    expect(await viewer('choice', '100000000000000009')).toBeNull();
    await fresh('new-alt');
    expect((await answer('new-alt', { characterId: 'alt' })).status).toBe(200);
    expect((await saved('new-alt')).characterId).toBe('alt');
  });

  it.each([null, '', '   ', 42, {}, 'foreign'])('rejects invalid or foreign character %j without writing', async (characterId) => {
    if (characterId === 'foreign') await client.user.create({ data: { id: 'stranger', discordId: '100000000000000002', discordName: 'Sample stranger', characters: { create: { id: 'foreign', name: 'Foreign', class: 'MAGE', spec: 'Frost', raidRole: 'RANGED' } } } });
    const before = await saved('choice');
    expect((await answer('choice', { characterId })).status).toBe(400);
    expect(await saved('choice')).toEqual(before);
  });
  it.each(['ABSENT', 'decline'])('rejects a character with %s but accepts an absent answer without one', async (response) => {
    await client.signup.update({ where: { raidId_userId: { raidId: 'choice', userId: 'u1' } }, data: { standing: 'ROSTER' } });
    expect((await answer('choice', { response, characterId: 'alt' })).status).toBe(400);
    expect((await answer('choice', { response, reason: 'Away', confirm: true })).status).toBe(200);
    expect(await saved('choice')).toMatchObject({ response: 'ABSENT', reason: 'Away', characterId: 'alt' });
  });

  it('answers before switching, removes incompatible reserves, and replays the complete reply', async () => {
    await fresh('removals');
    await client.signup.create({ data: { raidId: 'removals', userId: 'u1', characterId: 'c1', response: 'ABSENT', source: 'WEB' } });
    for (const [itemId, kind] of [[100, 'HR'], [101, 'SR']] as const) await client.reserve.create({ data: { raidId: 'removals', userId: 'u1', characterId: 'c1', itemId, kind } });
    await client.lootReserveSetting.create({ data: { templateId: 't-table', itemId: 100, blocked: true } });
    const res = await answer('removals', { characterId: 'alt' }, 'choose-alt');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.removedReserves).toEqual([{ kind: 'HR', itemName: 'Item 100', reason: 'Not open to reserves' }]);
    expect(body.viewer.character.id).toBe('alt');
    expect(body.bars).toEqual({ tank: 0, healer: 1, dps: 0 });
    expect(Object.keys(body.bars).sort()).toEqual(['dps', 'healer', 'tank']);
    expect(await saved('removals')).toMatchObject({ characterId: 'alt', response: 'ACCEPT', source: 'DISCORD' });
    expect(await client.reserve.findMany({ where: { raidId: 'removals' } })).toMatchObject([{ kind: 'SR', characterId: 'alt' }]);
    const replay = await answer('removals', { characterId: 'alt' }, 'choose-alt');
    expect(replay.headers.get('Idempotent-Replay')).toBe('true');
    const replayBody = await replay.json();
    expect(body.viewer.character).toMatchObject({ level: null, underRaidLevel: false });
    expect(replayBody.viewer.character).not.toHaveProperty('level');
    expect(replayBody.viewer.character).not.toHaveProperty('underRaidLevel');
    const noLevel = (c: Record<string, unknown>) => Object.fromEntries(Object.entries(c).filter(([key]) => key !== 'level' && key !== 'underRaidLevel'));
    expect(replayBody).toEqual({ ...body, viewer: { ...body.viewer, character: noLevel(body.viewer.character), characters: body.viewer.characters.map(noLevel) } });
    expect((await (await answer('removals', { characterId: 'alt' })).json()).removedReserves).toEqual([]);
  });

  it('rolls the answer and outbox back on a real switch refusal', async () => {
    await fresh('rollback');
    // decideRespond uses the stored status; the shared switch additionally checks cancelledAt.
    await client.raid.update({ where: { id: 'rollback' }, data: { cancelledAt: new Date() } });
    await client.signup.create({ data: { raidId: 'rollback', userId: 'u1', characterId: 'c1', response: 'ABSENT', reason: 'Original', source: 'WEB' } });
    await client.reserve.create({ data: { raidId: 'rollback', userId: 'u1', characterId: 'c1', itemId: 101, kind: 'SR' } });
    const before = await saved('rollback');
    const reserves = await client.reserve.findMany({ where: { raidId: 'rollback' } });
    const jobs = await client.outboxJob.count();
    const res = await answer('rollback', { characterId: 'alt' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ reason: REASONS.cancelled });
    expect(await saved('rollback')).toEqual(before);
    expect(await client.reserve.findMany({ where: { raidId: 'rollback' } })).toEqual(reserves);
    expect(await client.outboxJob.count()).toBe(jobs);
  });

  it.each(['locked', 'CANCELLED', 'DONE'] as const)('keeps the existing %s response refusal', async (kind) => {
    const id = `refuse-${kind}`;
    await fresh(id);
    await client.raid.update({ where: { id }, data: kind === 'locked' ? { locksAt: new Date(0) } : { status: kind } });
    const res = await answer(id, { characterId: 'alt' });
    expect(res.status).toBe(409);
    expect(await client.signup.count({ where: { raidId: id } })).toBe(0);
  });
  it('leaves bench character choice untouched and supports a viewer with no character', async () => {
    await fresh('bench');
    expect((await answer('bench', { characterId: 'alt' }, undefined, true)).status).toBe(200);
    expect((await saved('bench')).characterId).toBe('c1');
    await client.user.create({ data: { id: 'empty', discordId: '100000000000000003', discordName: 'Sample empty', role: 'MEMBER' } });
    const res = await answer('bench', { discordId: '100000000000000003' });
    expect(res.status).toBe(200);
    expect((await res.json()).viewer).toMatchObject({ character: null });
    expect(await viewer('bench', '100000000000000003')).not.toHaveProperty('characters');
  });

  it('replays a both-night confirmation warning without writing either night', async () => {
    await fresh('warning-first');
    await client.raid.create({ data: { id: 'warning-follow', name: 'warning-follow', templateId: 't-table', startsAt: new Date('2099-06-02'), locksAt: new Date('2099-06-02'), firstNightId: 'warning-first', requirements: { tank: 5, healer: 5, dps: 5 }, discordThreadId: 'warning-follow-thread' } });
    await client.raid.create({ data: { id: 'warning-overlap', name: 'warning-overlap', templateId: 't-table', startsAt: new Date('2099-06-01'), locksAt: new Date('2099-06-01'), requirements: {} } });
    await client.raidCore.create({ data: { raidId: 'warning-overlap', userId: 'u1', characterId: 'c1' } });
    const first = await answer('warning-first', { bothNights: true }, 'pair-warning');
    expect(first.status).toBe(409);
    const body = await first.json();
    expect(body).toMatchObject({ needsConfirm: true, overlap: true });
    expect(await client.signup.count({ where: { raidId: { in: ['warning-first', 'warning-follow'] } } })).toBe(0);
    const replay = await answer('warning-first', { bothNights: true }, 'pair-warning');
    expect(replay.headers.get('Idempotent-Replay')).toBe('true');
    expect(await replay.json()).toEqual(body);
    expect(await client.signup.count({ where: { raidId: { in: ['warning-first', 'warning-follow'] } } })).toBe(0);
  });
});
