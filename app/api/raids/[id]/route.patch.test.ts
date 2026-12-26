import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: null as { role: string; discordId?: string } | null,
  rank: vi.fn(),
  findUnique: vi.fn(),
  findTemplate: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  checkReserveSettings: vi.fn(), writeReserveSettings: vi.fn(),
  editRoleNumbers: vi.fn(),
  editCoreList: vi.fn(),
  applySeriesCore: vi.fn(),
  lockCoreRaids: vi.fn(),
  seriesRaidsAfter: vi.fn(),
  characters: vi.fn(),
  coreElsewhere: vi.fn(),
  editLinkedNights: vi.fn(),
}));

vi.mock('@/lib/raid-edit-both-nights', () => ({ editLinkedNights: mocks.editLinkedNights }));
vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/loot-blocks', () => ({ checkReserveSettings: mocks.checkReserveSettings, writeReserveSettings: mocks.writeReserveSettings, lockReserveTier: vi.fn() }));
vi.mock('@/lib/outbox', () => ({ enqueue: vi.fn() }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: vi.fn() }));
vi.mock('@/lib/raid-edit', () => ({ editRoleNumbers: mocks.editRoleNumbers }));
// The edit rules themselves are lib/core-list.test.ts's and the integration test's; the checks and warnings run for real.
vi.mock('@/lib/core-list', async (orig) => ({ ...(await orig<typeof import('@/lib/core-list')>()), editCoreList: mocks.editCoreList, applySeriesCore: mocks.applySeriesCore, lockCoreRaids: mocks.lockCoreRaids, seriesRaidsAfter: mocks.seriesRaidsAfter }));
vi.mock('@/lib/db', () => {
  const db = { user: { findUnique: mocks.rank }, raid: { findUnique: mocks.findUnique, findUniqueOrThrow: mocks.findUnique, update: mocks.update, updateMany: mocks.updateMany }, raidTemplate: { findFirst: mocks.findTemplate }, character: { findMany: mocks.characters }, raidCore: { findMany: mocks.coreElsewhere } };
  return { db: { ...db, $transaction: (fn: (tx: typeof db) => unknown) => fn(db) } };
});

import { decideRespond } from '@/lib/signup-rules';
import { PATCH } from './route';

const form = { date: '2099-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: 'n' };
const raid = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  startsAt: new Date('2099-10-01T03:00:00.000Z'),
  durationMin: 180,
  cancelledAt: null,
  discordThreadId: null,
  locksAt: new Date('2099-10-01T01:00:00.000Z'),
  templateId: 't1',
  template: { name: 'Molten Core', size: 30 },
  lockInHours: 24,
  ...over,
});
const patch = (over: Record<string, unknown> = {}) => PATCH(new Request('https://example.test/api/raids/r1', { method: 'PATCH', body: JSON.stringify({ ...form, ...over }) }), { params: Promise.resolve({ id: 'r1' }) });

describe('PATCH /api/raids/[id] (edit)', () => {
  beforeEach(() => {
    mocks.session = { role: 'officer' };
    mocks.editLinkedNights.mockReset();
    mocks.findUnique.mockReset().mockResolvedValue(raid());
    mocks.checkReserveSettings.mockReset().mockResolvedValue({ ok: true, pair: { homeId: 'r1' } });
    mocks.editRoleNumbers.mockReset().mockImplementation((_tx, _id, _after, write: () => unknown) => write());
    mocks.findTemplate.mockReset().mockResolvedValue({ name: 'Onyxia' });
    mocks.updateMany.mockReset().mockResolvedValue({ count: 0 });
    mocks.update.mockReset().mockImplementation(async ({ data }) => ({ id: 'r1', name: data.name, startsAt: data.startsAt, discordThreadId: null }));
    mocks.editCoreList.mockReset().mockResolvedValue([]);
    mocks.applySeriesCore.mockReset().mockResolvedValue([]);
    mocks.lockCoreRaids.mockReset().mockImplementation(async (_tx, ids: string[]) => new Map(ids.map((id) => [id, new Date()])));
    mocks.seriesRaidsAfter.mockReset().mockResolvedValue(['r3', 'r2']);
    mocks.characters.mockReset().mockResolvedValue([]);
    mocks.coreElsewhere.mockReset().mockResolvedValue([]);
  });

  describe('linked-night edit delegation', () => {
    const night = { id: 'r2', name: 'Thursday', startsAt: new Date('2099-11-06T03:00Z'), durationMin: 180, cancelledAt: null };
    it.each(['both', 'this'])('passes scope %s to the ordered transaction and preserves its reply', async (scope) => {
      mocks.findUnique.mockResolvedValue(raid({ followUp: night }));
      const own = { raidId: 'r1', name: 'Tuesday', startsAt: '2099-11-05T03:00:00.000Z', outcome: 'saved', reason: null, message: null, warnings: [] };
      const reply = { id: 'r1', name: own.name, startsAt: own.startsAt, warnings: [], results: scope === 'both' ? [own, { ...own, raidId: 'r2', name: 'Thursday', startsAt: night.startsAt.toISOString() }] : [own] };
      mocks.editLinkedNights.mockResolvedValue({ status: 200, body: reply });
      const res = await patch({ scope });
      expect(res.status).toBe(200); expect(await res.json()).toEqual(reply);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(mocks.editLinkedNights).toHaveBeenCalledWith('r1', expect.objectContaining({ scope }));
      expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.checkReserveSettings).not.toHaveBeenCalled();
    });
    it.each([
      'Choose whether to change both nights or this night only.',
      'This raid is no longer linked. Save the changes to this night only.',
      'The follow-up night has to start after the first night ends (11:00 PM guild time).',
      'Both nights have to be in the same raid week. Raids reset Tuesday, Dec 22 at 7:00 AM guild time.',
    ])('preserves transaction refusal: %s', async (error) => {
      mocks.editLinkedNights.mockResolvedValue({ status: 400, body: { error } });
      const res = await patch({ scope: 'both' }); expect(res.status).toBe(400); expect(await res.json()).toEqual({ error }); expect(mocks.update).not.toHaveBeenCalled();
    });
  });

  it('keeps the template when the body leaves it out, and renames from the new date', async () => {
    const res = await patch();
    expect(res.status).toBe(200);
    expect(mocks.update.mock.calls[0][0].data).toMatchObject({ templateId: 't1', name: 'Molten Core — Wed Nov 4' });
  });

  it('saves the new role numbers through the role-number edit, which fills raised roles in the same transaction', async () => {
    expect((await patch()).status).toBe(200);
    expect(mocks.editRoleNumbers).toHaveBeenCalledWith(expect.anything(), 'r1', { tank: 2, healer: 8, dps: 20 }, expect.any(Function));
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it('accepts the same template id', async () => {
    expect((await patch({ templateId: 't1' })).status).toBe(200);
  });

  it('refuses a different template and changes nothing', async () => {
    const res = await patch({ templateId: 't2' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "A raid's template can't be changed. Delete it and schedule it again." });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('uses the template’s current name on a notes-only edit', async () => {
    mocks.findUnique.mockResolvedValue(raid({ template: { name: 'Molten Core (renamed)', size: 30 }, startsAt: new Date('2099-11-05T03:00:00.000Z'), locksAt: new Date('2099-11-05T01:00:00.000Z') }));
    await patch();
    expect(mocks.update.mock.calls[0][0].data.name).toBe('Molten Core (renamed) — Wed Nov 4');
  });

  it('edits an event whose template is now inactive without looking it up', async () => {
    expect((await patch()).status).toBe(200);
    expect(mocks.findTemplate).not.toHaveBeenCalled();
  });

  it('lets a Raid Lead, by a fresh rank read, edit and cancel a raid', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    mocks.session = { role: 'member', discordId: '2' };
    mocks.rank.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect((await patch()).status).toBe(200);
    expect(mocks.update).toHaveBeenCalledTimes(1);
    const cancel = await PATCH(new Request('https://example.test/api/raids/r1', { method: 'PATCH', body: JSON.stringify({ cancelled: true }) }), { params: Promise.resolve({ id: 'r1' }) });
    expect(cancel.status).toBe(200);
    expect(mocks.updateMany.mock.lastCall?.[0].data).toMatchObject({ status: 'CANCELLED' });
    expect(mocks.rank).toHaveBeenCalledWith({ where: { discordId: '2' }, select: { rank: true, inGuild: true } });
    mocks.rank.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
    expect((await patch()).status).toBe(403);
    vi.unstubAllEnvs();
  });

  describe('title addition', () => {
    it('keeps the stored addition and moves the date part', async () => {
      mocks.findUnique.mockResolvedValue(raid({ titleAddition: 'Key Run' }));
      await patch({ titleAddition: 'Key Run', date: '2099-11-05' });
      expect(mocks.update.mock.calls[0][0].data).toMatchObject({ name: 'Molten Core: Key Run — Thu Nov 5', titleAddition: 'Key Run' });
    });

    it('keeps the stored addition when the body leaves it out', async () => {
      mocks.findUnique.mockResolvedValue(raid({ titleAddition: 'Key Run' }));
      await patch();
      expect(mocks.update.mock.calls[0][0].data).toMatchObject({ name: 'Molten Core: Key Run — Wed Nov 4', titleAddition: 'Key Run' });
    });

    it.each(['', '   ', null])('clears it on %j and brings back the plain title', async (value) => {
      mocks.findUnique.mockResolvedValue(raid({ titleAddition: 'Key Run' }));
      await patch({ titleAddition: value });
      expect(mocks.update.mock.calls[0][0].data).toMatchObject({ name: 'Molten Core — Wed Nov 4', titleAddition: null });
    });

    it('adds one to a raid that had none, tidied', async () => {
      mocks.findUnique.mockResolvedValue(raid({ titleAddition: null }));
      await patch({ titleAddition: '  Alt   Run ' });
      expect(mocks.update.mock.calls[0][0].data).toMatchObject({ name: 'Molten Core: Alt Run — Wed Nov 4', titleAddition: 'Alt Run' });
    });

    it('refuses an addition over 40 characters or a title over 100, and changes nothing', async () => {
      expect(await (await patch({ titleAddition: 'x'.repeat(41) })).json()).toEqual({ error: 'Keep the title addition to 40 characters.' });
      mocks.findUnique.mockResolvedValue(raid({ template: { name: 'T'.repeat(60), size: 30 } }));
      const res = await patch({ titleAddition: 'x'.repeat(40) });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/100 characters or fewer/);
      expect(mocks.update).not.toHaveBeenCalled();
    });
  });

  describe('allow stand-by (#868)', () => {
    it('saves it with the edit, under the raid slot lock (editRoleNumbers), and leaves the series', async () => {
      mocks.findUnique.mockResolvedValue(raid({ standbyAllowed: true }));
      mocks.editRoleNumbers.mockImplementation(async (_tx, _id, _after, write: () => unknown) => {
        expect(mocks.update).not.toHaveBeenCalled();
        return write();
      });
      expect((await patch({ standbyAllowed: false })).status).toBe(200);
      expect(mocks.update.mock.calls[0][0].data).toMatchObject({ standbyAllowed: false, detached: true });
    });

    it('keeps the stored value when the body leaves it out', async () => {
      mocks.findUnique.mockResolvedValue(raid({ standbyAllowed: false, titleAddition: null, notes: 'n', requirements: form.requirements }));
      expect((await patch()).status).toBe(200);
      expect(mocks.update.mock.calls[0][0].data.standbyAllowed).toBe(false);
    });

    it('refuses a value that is not on or off, and changes nothing', async () => {
      const res = await patch({ standbyAllowed: 'no' });
      expect(res.status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
    });
  });

  describe('reserves allowed', () => {
    it('switches it off through the setter, inside the edit transaction', async () => {
      expect((await patch({ reservesAllowed: false })).status).toBe(200);
      expect(mocks.checkReserveSettings).toHaveBeenCalledWith(expect.anything(), 'r1', { allowed: false, count: undefined });
      expect(mocks.writeReserveSettings).toHaveBeenCalledWith(expect.anything(), { homeId: 'r1' }, { allowed: false, count: undefined });
      expect(mocks.update.mock.calls[0][0].data).not.toHaveProperty('reservesAllowed');
    });

    it('switches it on through the setter', async () => {
      await patch({ reservesAllowed: true });
      expect(mocks.checkReserveSettings).toHaveBeenCalledWith(expect.anything(), 'r1', { allowed: true, count: undefined });
    });

    it('keeps the stored value when the body leaves it out', async () => {
      expect((await patch()).status).toBe(200);
      expect(mocks.checkReserveSettings).not.toHaveBeenCalled();
    });

    it('refuses a value that is not on or off, and changes nothing', async () => {
      const res = await patch({ reservesAllowed: 'no' });
      expect(res.status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.checkReserveSettings).not.toHaveBeenCalled();
    });

    it('says so when the raid was deleted meanwhile', async () => {
      mocks.checkReserveSettings.mockResolvedValue({ ok: false, status: 404, error: 'No such raid.' });
      expect((await patch({ reservesAllowed: false })).status).toBe(404);
    });

    // The captain's ask: the number of reserves is chosen per raid, and lowering it under saved picks is refused.
    it('sets the reserves per member through the setter, which holds the pair and the lock', async () => {
      expect((await patch({ reserveCount: 3 })).status).toBe(200);
      expect(mocks.checkReserveSettings).toHaveBeenCalledWith(expect.anything(), 'r1', { allowed: undefined, count: 3 });
    });

    it('refuses a count outside one to five without changing anything', async () => {
      for (const reserveCount of [0, 6, 2.5, '3']) expect((await patch({ reserveCount })).status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.checkReserveSettings).not.toHaveBeenCalled();
    });

    it('passes on the setter\'s refusal to lower the count, naming who holds more', async () => {
      const error = "Can't lower reserves per member to 2 while Ana (3) holds more. Ask them to remove reserves first.";
      mocks.checkReserveSettings.mockResolvedValue({ ok: false, status: 409, error });
      const res = await patch({ reserveCount: 2 });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error });
      // Settings go first and a refusal rolls the transaction back, so no other edit is written before it.
      expect(mocks.update).not.toHaveBeenCalled();
    });
  });

  it('ignores a typed name', async () => {
    await patch({ name: 'Typed' });
    expect(mocks.update.mock.calls[0][0].data.name).toBe('Molten Core — Wed Nov 4');
  });

  describe('Needed', () => {
    it('is stored as exactly tank, healer and DPS, from either body shape', async () => {
      expect((await patch()).status).toBe(200);
      expect((await patch({ requirements: { tank: 2, healer: 8, melee: 9, ranged: 11 } })).status).toBe(200);
      for (const [{ data }] of mocks.update.mock.calls) expect(data.requirements).toStrictEqual({ tank: 2, healer: 8, dps: 20 });
    });

    it('must add up to the template size', async () => {
      for (const requirements of [{ tank: 1, healer: 8, dps: 20 }, { tank: 0, healer: 0, dps: 0 }]) {
        const res = await patch({ requirements });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Tank, healer and DPS must add up to 30.' });
      }
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('refuses an event saved before its template was resized until the total is fixed', async () => {
      // Stored 2/8/20 = 30, then the template became 40.
      mocks.findUnique.mockResolvedValue(raid({ template: { name: 'Molten Core', size: 40 } }));
      const res = await patch();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Tank, healer and DPS must add up to 40.' });
      expect(mocks.update).not.toHaveBeenCalled();
      expect((await patch({ requirements: { tank: 2, healer: 8, dps: 30 } })).status).toBe(200);
    });

    it('refuses negative and fractional values', async () => {
      for (const requirements of [{ tank: -2, healer: 12, dps: 20 }, { tank: 2, healer: 7.5, dps: 20.5 }]) expect((await patch({ requirements })).status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
    });
  });

  describe('an event with no template', () => {
    beforeEach(() => mocks.findUnique.mockResolvedValue(raid({ templateId: null, template: null })));

    it('needs one picked', async () => {
      const res = await patch();
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Pick a raid template.' });
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('refuses an unknown or inactive one', async () => {
      mocks.findTemplate.mockResolvedValue(null);
      expect((await patch({ templateId: 'gone' })).status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('only needs someone, not the picked template size', async () => {
      expect((await patch({ templateId: 't2', requirements: { tank: 1, healer: 0, dps: 0 } })).status).toBe(200);
      const res = await patch({ templateId: 't2', requirements: { tank: 0, healer: 0, dps: 0 } });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'A raid needs at least one person.' });
    });

    it('gets the template and the name', async () => {
      expect((await patch({ templateId: 't2' })).status).toBe(200);
      expect(mocks.update.mock.calls[0][0].data).toMatchObject({ templateId: 't2', name: 'Onyxia — Wed Nov 4' });
    });
  });

  describe('closing sign-ups before the start', () => {
    const lockGap = () => {
      const { startsAt, locksAt } = mocks.update.mock.calls[0][0].data;
      return (startsAt.getTime() - locksAt.getTime()) / 60_000;
    };
    // The stored raid starts 2099-10-01T03:00Z; the form moves it to 2099-11-04 19:00 guild time.
    const withLock = (minutes: number, over: Record<string, unknown> = {}) => raid({ locksAt: new Date(Date.parse('2099-10-01T03:00:00.000Z') - minutes * 60_000), ...over });

    it('off sets the lock to the start', async () => {
      mocks.findUnique.mockResolvedValue(withLock(120));
      await patch({ closeBeforeStart: false });
      expect(lockGap()).toBe(0);
    });

    it('on sets 2 hours on a raid locked at its start', async () => {
      mocks.findUnique.mockResolvedValue(withLock(0));
      await patch({ closeBeforeStart: true });
      expect(lockGap()).toBe(120);
    });

    it('on keeps a series raid’s own 60 minutes', async () => {
      mocks.findUnique.mockResolvedValue(withLock(60));
      await patch({ closeBeforeStart: true });
      expect(lockGap()).toBe(60);
    });

    it.each([120, 60, 0])('left out keeps the %i-minute offset', async (minutes) => {
      mocks.findUnique.mockResolvedValue(withLock(minutes));
      await patch();
      expect(lockGap()).toBe(minutes);
    });

    it('refuses a value that is not on or off, and changes nothing', async () => {
      expect((await patch({ closeBeforeStart: 'no' })).status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
    });

    const reopened = { where: { id: 'r1', status: 'LOCKED' }, data: { status: 'SCHEDULED', lockedAt: null } };

    it('reopens a locked raid 1 hour before its start when the switch goes off, and a member can then accept', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const start = new Date('2099-11-05T01:00:00.000Z');
        vi.setSystemTime(new Date(start.getTime() - 3600_000));
        mocks.findUnique.mockResolvedValue(raid({ status: 'LOCKED', startsAt: start, locksAt: new Date(start.getTime() - 2 * 3600_000) }));
        const res = await patch({ closeBeforeStart: false, date: '2099-11-04', time: '19:00' });
        expect(res.status).toBe(200);
        expect(mocks.updateMany).toHaveBeenCalledWith(reopened);
        // The reopened raid is SCHEDULED with a lock still ahead, so a member's Accept goes through.
        const { locksAt } = mocks.update.mock.calls[0][0].data;
        expect(decideRespond({ role: 'member' }, { status: 'SCHEDULED', locksAt }, 'accept', new Date())).toMatchObject({ ok: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('reopens a locked raid moved a day later with the switch on', async () => {
      mocks.findUnique.mockResolvedValue(withLock(120, { status: 'LOCKED' }));
      await patch({ closeBeforeStart: true });
      expect(mocks.updateMany).toHaveBeenCalledWith(reopened);
    });

    it('also reopens a raid tick locked after the edit read it, because the write is conditional on the stored status', async () => {
      mocks.findUnique.mockResolvedValue(withLock(120, { status: 'SCHEDULED' }));
      await patch({ closeBeforeStart: true });
      expect(mocks.updateMany).toHaveBeenCalledWith(reopened);
    });

    it('does not touch the status when the new lock is already behind, leaving it to tick', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2099-11-05T02:30:00.000Z'));
        mocks.findUnique.mockResolvedValue(raid({ status: 'SCHEDULED', startsAt: new Date('2099-11-05T01:00:00.000Z'), locksAt: new Date('2099-11-04T23:00:00.000Z') }));
        await patch({ closeBeforeStart: true, date: '2099-11-04', time: '19:00' });
        expect(mocks.updateMany).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([['cancelled', { cancelledAt: new Date() }], ['finished', { status: 'DONE', startsAt: new Date('2000-01-01T00:00:00Z'), locksAt: new Date('2000-01-01T00:00:00Z') }]])('never changes a %s raid', async (_name, over) => {
      mocks.findUnique.mockResolvedValue(raid({ status: 'LOCKED', ...over }));
      expect((await patch({ closeBeforeStart: false })).status).toBe(409);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('core members and roster lock-in', () => {
    const character = (id: string, userId: string, over: Record<string, unknown> = {}) => ({ id, name: `Char ${id}`, userId, raidRole: 'HEALER', user: { discordName: `owner-${userId}`, role: 'MEMBER', inGuild: true }, ...over });
    // The stored raid as the form sends it back unchanged: Wed Nov 4, 7:00 PM guild time, sign-ups closing 2 hours before.
    const stored = (over: Record<string, unknown> = {}) => raid({
      startsAt: new Date('2099-11-05T03:00:00.000Z'), locksAt: new Date('2099-11-05T01:00:00.000Z'), titleAddition: null, notes: 'n',
      requirements: { tank: 2, healer: 8, dps: 20 }, reservesAllowed: true, seriesId: 's1', ...over,
    });

    it('saves lock-in hours, and keeps the stored ones when the body leaves them out', async () => {
      expect((await patch({ lockInHours: 36 })).status).toBe(200);
      expect(mocks.update.mock.calls[0][0].data.lockInHours).toBe(36);
      mocks.findUnique.mockResolvedValue(raid({ lockInHours: 48 }));
      expect((await patch()).status).toBe(200);
      expect(mocks.update.mock.calls[1][0].data.lockInHours).toBe(48);
    });

    it('changes the core list through the edit rules, in the same transaction, and replies with their warnings', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1')]);
      const declined = { kind: 'declined', characterId: 'c1', message: 'Declined this raid. Stays declined unless they accept.' };
      mocks.editCoreList.mockResolvedValue([declined]);
      const res = await patch({ core: ['c1'] });
      expect(res.status).toBe(200);
      expect(mocks.editCoreList).toHaveBeenCalledWith(expect.objectContaining({ raid: expect.anything() }), 'r1', [expect.objectContaining({ id: 'c1', userId: 'u1' })]);
      expect((await res.json()).warnings).toEqual([declined]);
    });

    it('leaves the core list alone when the body leaves it out, and still warns about the stored one', async () => {
      const res = await patch();
      expect(mocks.editCoreList).not.toHaveBeenCalled();
      expect((await res.json()).warnings).toEqual([]);
      mocks.coreElsewhere.mockResolvedValueOnce([{ characterId: 'c1' }, { characterId: 'c2' }]);
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u2')]);
      const lowered = await patch({ requirements: { tank: 2, healer: 1, dps: 27 } });
      expect(mocks.editCoreList).not.toHaveBeenCalled();
      expect(mocks.characters.mock.calls[0][0].where).toEqual({ id: { in: ['c1', 'c2'] } });
      expect((await lowered.json()).warnings).toEqual([{ kind: 'over', role: 'healer', message: '2 core Healers for 1 slot. Core members always get in, so Healers will be over by 1.' }]);
    });

    it('refuses a second character for the same member, an owner who can’t sign up, and a lock-in later than sign-ups close, changing nothing', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u1')]);
      expect(await (await patch({ core: ['c1', 'c2'] })).json()).toEqual({ error: "Char c1 and Char c2 are both owner-u1's characters. Pick one character per member." });
      mocks.characters.mockResolvedValue([character('c1', 'u1', { user: { discordName: 'owner-u1', role: 'SOCIAL', inGuild: true } })]);
      expect(await (await patch({ core: ['c1'] })).json()).toEqual({ error: "Char c1 can't be core: owner-u1 can't sign up for raids." });
      const late = await patch({ lockInHours: 1 });
      expect(late.status).toBe(400);
      expect(await late.json()).toEqual({ error: "Lock-in can't be later than sign-ups close, 2 hours before the start. Use 2 hours or more." });
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.editCoreList).not.toHaveBeenCalled();
    });

    it('replies with the overlap and outnumber warnings, and still saves', async () => {
      mocks.characters.mockResolvedValue([character('c1', 'u1'), character('c2', 'u2')]);
      mocks.coreElsewhere.mockResolvedValue([{ userId: 'u2', raid: { id: 'r9', name: 'Onyxia — Wed Nov 4', startsAt: new Date('2099-11-05T04:00:00.000Z'), durationMin: 120 } }]);
      const res = await patch({ core: ['c1', 'c2'], requirements: { tank: 2, healer: 1, dps: 27 } });
      expect(res.status).toBe(200);
      expect(mocks.update).toHaveBeenCalledTimes(1);
      expect((await res.json()).warnings).toEqual([
        { kind: 'overlap', characterId: 'c2', raidId: 'r9', message: 'Also core in Onyxia, Wed, Nov 4 · 8:00 PM. The times overlap.' },
        { kind: 'over', role: 'healer', message: '2 core Healers for 1 slot. Core members always get in, so Healers will be over by 1.' },
      ]);
    });

    it('keeps a series raid attached when only the core list changes', async () => {
      mocks.findUnique.mockResolvedValue(stored());
      mocks.characters.mockResolvedValue([character('c1', 'u1')]);
      expect((await patch({ core: ['c1'], coreScope: 'this', lockInHours: 24, reservesAllowed: true })).status).toBe(200);
      expect(mocks.update.mock.calls[0][0].data).not.toHaveProperty('detached');
      expect(mocks.editCoreList).toHaveBeenCalledTimes(1);
    });

    describe('core scope on a series raid', () => {
      beforeEach(() => {
        mocks.findUnique.mockResolvedValue(stored());
        mocks.characters.mockResolvedValue([character('c1', 'u1')]);
      });

      it.each([[{}], [{ coreScope: 'all' }], [{ coreScope: null }]])('refuses a list change without a scope %j, changing nothing', async (over) => {
        const res = await patch({ core: ['c1'], ...over });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Choose whether the new core list applies to this raid only or to this and future raids.');
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.editCoreList).not.toHaveBeenCalled();
      });

      it('refuses a list change on a series raid that has started, changing nothing', async () => {
        mocks.findUnique.mockResolvedValue(stored({ startsAt: new Date(Date.now() - 3600_000), locksAt: new Date(Date.now() - 3 * 3600_000) }));
        const res = await patch({ core: ['c1'], coreScope: 'this', closeBeforeStart: false, time: '19:00' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe("This raid has already started, so its core list can't change.");
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.editCoreList).not.toHaveBeenCalled();
      });

      it('refuses, and changes nothing, when the raid started or was cancelled while the edit waited for its row', async () => {
        mocks.lockCoreRaids.mockImplementation(async (_tx, ids: string[]) => new Map(ids.filter((id) => id !== 'r1').map((id) => [id, new Date()])));
        const res = await patch({ core: ['c1'], coreScope: 'future' });
        expect(res.status).toBe(409);
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.editCoreList).not.toHaveBeenCalled();
        expect(mocks.applySeriesCore).not.toHaveBeenCalled();
      });

      it('"this" changes only this raid', async () => {
        expect((await patch({ core: ['c1'], coreScope: 'this' })).status).toBe(200);
        expect(mocks.seriesRaidsAfter).not.toHaveBeenCalled();
        expect(mocks.lockCoreRaids).toHaveBeenCalledWith(expect.anything(), ['r1']);
        expect(mocks.editCoreList).toHaveBeenCalledTimes(1);
        expect(mocks.applySeriesCore).not.toHaveBeenCalled();
      });

      it('"future" also changes the series and its later raids, from this raid, in the same transaction', async () => {
        mocks.applySeriesCore.mockResolvedValue([{ kind: 'declined', characterId: 'c1', message: 'later' }]);
        const res = await patch({ core: ['c1'], coreScope: 'future' });
        expect(res.status).toBe(200);
        // This raid and the later ones are locked together, before any changes; the later ones are then changed in start order.
        expect(mocks.seriesRaidsAfter).toHaveBeenCalledWith(expect.anything(), 's1', new Date('2099-11-05T03:00:00.000Z'));
        expect(mocks.lockCoreRaids).toHaveBeenCalledWith(expect.anything(), ['r1', 'r3', 'r2']);
        expect(mocks.lockCoreRaids.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]);
        expect(mocks.applySeriesCore).toHaveBeenCalledWith(expect.anything(), 's1', new Map([['r3', expect.any(Date)], ['r2', expect.any(Date)]]), [expect.objectContaining({ id: 'c1' })]);
        expect((await res.json()).warnings).toContainEqual({ kind: 'declined', characterId: 'c1', message: 'later' });
      });

      it('needs no scope when the list is unchanged, and ignores one', async () => {
        mocks.coreElsewhere.mockResolvedValue([{ characterId: 'c1' }]);
        expect((await patch({ core: ['c1'] })).status).toBe(200);
        expect((await patch({ core: ['c1'], coreScope: 'future' })).status).toBe(200);
        expect(mocks.applySeriesCore).not.toHaveBeenCalled();
      });

      it('ignores a scope on a raid that is not from a series', async () => {
        mocks.findUnique.mockResolvedValue(stored({ seriesId: null }));
        expect((await patch({ core: ['c1'], coreScope: 'future' })).status).toBe(200);
        expect(mocks.applySeriesCore).not.toHaveBeenCalled();
        expect(mocks.editCoreList).toHaveBeenCalledTimes(1);
      });
    });

    it.each([
      ['lock-in hours', { lockInHours: 36 }],
      ['the notes', { notes: 'changed' }],
      ['the start', { time: '20:00' }],
      ['Needed', { requirements: { tank: 3, healer: 7, dps: 20 } }],
      ['reserves allowed', { reservesAllowed: false }],
    ])('detaches a series raid when %s change', async (_name, over) => {
      mocks.findUnique.mockResolvedValue(stored());
      mocks.characters.mockResolvedValue([character('c1', 'u1')]);
      expect((await patch({ core: ['c1'], coreScope: 'this', ...over })).status).toBe(200);
      expect(mocks.update.mock.calls[0][0].data.detached).toBe(true);
    });

    it.each([['finished', { startsAt: new Date('2000-01-01T00:00:00Z'), locksAt: new Date('2000-01-01T00:00:00Z') }, 'This raid has already happened.'], ['cancelled', { cancelledAt: new Date() }, 'Restore the raid before editing it.']])('never changes the core list of a %s raid', async (_name, over, error) => {
      mocks.findUnique.mockResolvedValue(raid(over));
      mocks.characters.mockResolvedValue([character('c1', 'u1')]);
      const res = await patch({ core: ['c1'] });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error });
      // Settings go first and a refusal rolls the transaction back, so no other edit is written before it.
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.editCoreList).not.toHaveBeenCalled();
    });
  });
});
