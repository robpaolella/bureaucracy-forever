import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  $queryRaw: vi.fn().mockResolvedValue([]), raid: { findMany: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), create: vi.fn(), update: vi.fn() }, character: { findMany: vi.fn() }, outboxJob: { count: vi.fn() },
  signup: { findMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn() }, raidCore: { findMany: vi.fn(), count: vi.fn() }, reserve: { findMany: vi.fn() },
  user: { findMany: vi.fn() }, raidSeries: { findMany: vi.fn() },
  application: { findMany: vi.fn(), updateMany: vi.fn() }, interview: { findMany: vi.fn(), updateMany: vi.fn() }, botRequest: { findUnique: vi.fn(), create: vi.fn() },
  enqueue: vi.fn(), enabled: vi.fn(), refresh: vi.fn(), lootWorker: vi.fn(), settle: vi.fn(), lockSlots: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: { ...mocks, $transaction: async (fn: (tx: typeof mocks) => unknown) => fn(mocks) } }));
vi.mock('@/lib/character-level-refresh', () => ({ refreshCharacterLevels: mocks.refresh }));
vi.mock('@/lib/loot-worker', () => ({ runLootWorker: mocks.lootWorker, WORKER_BUDGET_MS: 9_000 }));
vi.mock('@/lib/outbox', () => ({ enqueue: mocks.enqueue }));
vi.mock('@/lib/signup-fill', () => ({ settleSignups: mocks.settle }));
vi.mock('@/lib/character-switch', () => ({ lockRaidSlots: mocks.lockSlots }));
vi.mock('@/lib/flags', async () => ({ ...(await vi.importActual<typeof import('@/lib/flags')>('@/lib/flags')), lootEnabled: mocks.enabled }));
import { runTick } from './tick';

const now = new Date('2026-10-16T17:00:00Z');
const raid = { id: 'r', status: 'LOCKED', startsAt: new Date('2026-10-16T20:00:00Z'), postedAt: new Date('2026-10-01'), remindReservesAt: null };
const signup = (id: string, characters = [{ id: 'char' }]) => ({ userId: id, response: 'ACCEPT', standing: 'ROSTER', user: { discordId: `discord-${id}`, characters } });
let marked: boolean;
beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  marked = false;
  mocks.enabled.mockReturnValue(true);
  mocks.refresh.mockResolvedValue(0);
  mocks.lootWorker.mockResolvedValue(0);
  mocks.settle.mockImplementation((_tx, _ids, change) => change());
  mocks.user.findMany.mockResolvedValue([]);
  mocks.raidSeries.findMany.mockResolvedValue([]);
  mocks.application.findMany.mockResolvedValue([]);
  mocks.interview.findMany.mockResolvedValue([]);
  mocks.botRequest.findUnique.mockResolvedValue({ body: { at: now.toISOString() } });
  mocks.raid.findMany.mockImplementation(async (args) => args.where.remindReservesAt === null && !marked ? [raid] : []);
  mocks.raid.updateMany.mockImplementation(async () => {
    if (marked) return { count: 0 };
    marked = true;
    return { count: 1 };
  });
  mocks.raid.findUnique.mockResolvedValue({ ...raid, cancelledAt: null, templateId: 't1', reservesAllowed: true, reserveCount: 2, sharedReserves: false, firstNight: null, followUp: null });
  mocks.signup.findMany.mockResolvedValue([signup('a'), signup('b')]);
  mocks.reserve.findMany.mockResolvedValue([{ userId: 'b', kind: 'HR' }, { userId: 'b', kind: 'SR' }]);
});
describe('tick level refresh', () => {
  it('runs the refresh step and reports how many levels it refreshed', async () => {
    mocks.refresh.mockResolvedValue(3);
    expect((await runTick(now)).levelsRefreshed).toBe(3);
    expect(mocks.refresh).toHaveBeenCalledWith(now);
  });
});
describe('tick loot update', () => {
  it('runs the loot update after the level refresh and reports how many items it added', async () => {
    mocks.lootWorker.mockResolvedValue(4);
    expect((await runTick(now)).lootItemsAdded).toBe(4);
    expect(mocks.lootWorker).toHaveBeenCalledWith(now, { deadline: expect.any(Number) });
    expect(mocks.refresh.mock.invocationCallOrder[0]).toBeLessThan(mocks.lootWorker.mock.invocationCallOrder[0]);
  });
  it('keeps the loot update to the time left of the bot’s 15 seconds', async () => {
    const before = Date.now();
    await runTick(now);
    const { deadline } = mocks.lootWorker.mock.calls[0][1] as { deadline: number };
    expect(deadline).toBeGreaterThanOrEqual(before + 9_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 9_000);
  });
  it('does not run the loot update with the loot switch off', async () => {
    mocks.enabled.mockReturnValue(false);
    expect((await runTick(now)).lootItemsAdded).toBe(0);
    expect(mocks.lootWorker).not.toHaveBeenCalled();
  });
  it('still answers, with zero items, when the loot update fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.lootWorker.mockRejectedValue(new Error('foreverchanges.pro changed'));
    expect((await runTick(now)).lootItemsAdded).toBe(0);
  });
});
describe('tick reserve reminders', () => {
  it('queues the expected recipients once across repeated ticks', async () => {
    expect((await runTick(now)).reservesReminded).toBe(1);
    expect((await runTick(now)).reservesReminded).toBe(0);
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('raid.reserves.remind', { raidId: 'r', discordIds: ['discord-a'], reservesLockAt: '2026-10-16T18:00:00.000Z' }, mocks);
    expect(mocks.raid.updateMany).toHaveBeenCalledWith({ where: { id: 'r', remindReservesAt: null, reservesAllowed: true, status: { in: ['SCHEDULED', 'LOCKED'] }, startsAt: raid.startsAt }, data: { remindReservesAt: now } });
  });
  it('conditionally claims stale candidates from overlapping ticks', async () => {
    mocks.raid.findMany.mockImplementation(async (args) => args.where.remindReservesAt === null ? [raid] : []);
    const results = await Promise.all([runTick(now), runTick(now)]);
    expect(results.reduce((n, r) => n + r.reservesReminded, 0)).toBe(1);
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
  });
  it.each(['complete', 'empty', 'noCharacter'])('marks %s without enqueueing or rechecking', async (scenario) => {
    mocks.signup.findMany.mockResolvedValue(scenario === 'complete' ? [signup('b')] : scenario === 'empty' ? [] : [signup('a', [])]);
    expect((await runTick(now)).reservesReminded).toBe(0);
    await runTick(now);
    expect(marked).toBe(true);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.signup.findMany.mock.calls.filter(([args]) => args.where.raidId)).toHaveLength(1);
  });
  it('does not query reminder candidates when loot is disabled', async () => {
    mocks.enabled.mockReturnValue(false);
    await runTick(now);
    expect(mocks.raid.updateMany).not.toHaveBeenCalled();
    expect(mocks.raid.findMany.mock.calls.some(([args]) => args.where.remindReservesAt === null)).toBe(false);
  });
  it('bounds candidates by reserve time, posting, status, marker, the reserves switch and nonempty loot table', async () => {
    await runTick(now);
    expect(mocks.raid.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      status: { in: ['SCHEDULED', 'LOCKED'] }, postedAt: { not: null }, remindReservesAt: null, reservesAllowed: true,
      startsAt: { gt: new Date('2026-10-16T19:00:00Z'), lte: new Date('2026-10-16T21:00:00Z') },
      template: { lootBosses: { some: { entries: { some: {} } } } },
    } }));
  });

  it('bounds candidates by the start, not two hours before it, with OPEN_UNTIL_START on', async () => {
    vi.stubEnv('OPEN_UNTIL_START', 'true');
    await runTick(now);
    expect(mocks.raid.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      startsAt: { gt: now, lte: new Date('2026-10-16T19:00:00Z') },
    }) }));
  });
});

describe('tick interview steps', () => {
  const start = new Date('2026-10-16T20:00:00Z');
  const row = (over: object = {}) => ({ id: 'i', applicationId: 'a', status: 'BOOKED', requestedAt: new Date('2026-10-01T00:00:00Z'), proposedStart: null, bookedStart: start, bookedAt: new Date('2026-10-15T12:00:00Z'), remindedAt: null, headsUpAt: null, joinedNotifiedAt: null, ...over });
  const tickAt = (iso: string, rows: object[]) => {
    mocks.interview.findMany.mockResolvedValue(rows);
    mocks.interview.updateMany.mockResolvedValue({ count: 1 });
    mocks.raid.findMany.mockResolvedValue([]);
    mocks.botRequest.findUnique.mockResolvedValue({ body: { at: '2099-01-01T00:00:00Z' } });
    return runTick(new Date(iso));
  };
  const zero = { interviewsReminded: 0, interviewsExpired: 0, interviewsHeadsUp: 0, interviewsLapsed: 0, interviewsDone: 0 };

  it('reminds at start − 2 min (late after a restart), conditionally, and not at start + 1 min', async () => {
    const counts = await tickAt('2026-10-16T19:58:00Z', [row()]);
    expect(counts).toMatchObject({ ...zero, interviewsReminded: 1 });
    expect(mocks.interview.updateMany).toHaveBeenCalledWith({ where: { id: 'i', status: 'BOOKED', remindedAt: null, bookedStart: start, bookedAt: new Date('2026-10-15T12:00:00Z') }, data: { remindedAt: new Date('2026-10-16T19:58:00Z') } });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('interview.remind', { applicationId: 'a', interviewId: 'i', startsAt: start.toISOString(), bookedAt: '2026-10-15T12:00:00.000Z' }, mocks);
    vi.clearAllMocks();
    expect(await tickAt('2026-10-16T20:01:00Z', [row()])).toMatchObject(zero);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
  it('sends nothing when the conditional update loses to another tick', async () => {
    mocks.interview.findMany.mockResolvedValue([row()]);
    mocks.interview.updateMany.mockResolvedValue({ count: 0 });
    mocks.raid.findMany.mockResolvedValue([]);
    mocks.botRequest.findUnique.mockResolvedValue({ body: { at: '2099-01-01T00:00:00Z' } });
    expect(await runTick(new Date('2026-10-16T19:58:00Z'))).toMatchObject(zero);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
  it('expires at 7 days with an ended job and no heads-up', async () => {
    const counts = await tickAt('2026-10-08T00:00:00Z', [row({ status: 'AWAITING_TIMES', bookedStart: null })]);
    expect(counts).toMatchObject({ ...zero, interviewsExpired: 1 });
    expect(mocks.interview.updateMany).toHaveBeenCalledWith({ where: { id: 'i', status: 'AWAITING_TIMES' }, data: { status: 'NO_TIME', endReason: 'EXPIRED', activeKey: null, endedAt: new Date('2026-10-08T00:00:00Z') } });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('interview.ended', { applicationId: 'a', interviewId: 'i', outcome: 'expired' }, mocks);
  });
  it('gives the heads-up at 3 days, not before', async () => {
    expect(await tickAt('2026-10-03T23:59:00Z', [row({ status: 'AWAITING_TIMES', bookedStart: null })])).toMatchObject(zero);
    expect(await tickAt('2026-10-04T00:00:00Z', [row({ status: 'AWAITING_TIMES', bookedStart: null })])).toMatchObject({ ...zero, interviewsHeadsUp: 1 });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('interview.headsup', { applicationId: 'a', interviewId: 'i' }, mocks);
  });
  it('lapses a proposal at its start', async () => {
    const proposed = row({ status: 'PROPOSED', bookedStart: null, proposedStart: start });
    expect(await tickAt('2026-10-16T19:59:00Z', [proposed])).toMatchObject(zero);
    expect(await tickAt('2026-10-16T20:00:00Z', [proposed])).toMatchObject({ ...zero, interviewsLapsed: 1 });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('interview.ended', { applicationId: 'a', interviewId: 'i', outcome: 'lapsed' }, mocks);
  });
  it('finishes a booking an hour after its start with no job', async () => {
    expect(await tickAt('2026-10-16T20:59:00Z', [row({ remindedAt: start })])).toMatchObject(zero);
    expect(await tickAt('2026-10-16T21:00:00Z', [row({ remindedAt: start })])).toMatchObject({ ...zero, interviewsDone: 1 });
    expect(mocks.interview.updateMany).toHaveBeenLastCalledWith({ where: { id: 'i', status: 'BOOKED', bookedStart: start }, data: { status: 'DONE', activeKey: null, endedAt: new Date('2026-10-16T21:00:00Z') } });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
  it('leaves already-handled interviews alone', async () => {
    const counts = await tickAt('2026-10-16T19:58:00Z', [row({ remindedAt: new Date('2026-10-16T19:55:00Z') })]);
    expect(counts).toMatchObject(zero);
    expect(mocks.interview.updateMany).not.toHaveBeenCalled();
  });
});

describe('tick application reminders', () => {
  // Fri Oct 16 2026, 6 PM PDT: inside the evening window.
  const evening = new Date('2026-10-17T01:00:00Z');
  const created = new Date('2026-10-14T20:00:00Z');
  const app = (over: object = {}) => ({ id: 'app', status: 'PENDING', createdAt: created, reopenedAt: null, reminderTriedOn: null, reminderCount: 0, reminderActivityAt: null, reminderLastOn: null, notes: [], messages: [], interviews: [], ...over });
  const unclaimed = { status: 'PENDING', OR: [{ reminderTriedOn: null }, { reminderTriedOn: { not: '2026-10-16' } }] };
  const tickAt = (at: Date, rows: object[], won = 1) => {
    mocks.enabled.mockReturnValue(false);
    mocks.raid.findMany.mockResolvedValue([]);
    mocks.application.findMany.mockImplementation(async (args) => args.where.status === 'PENDING' ? rows : []);
    mocks.application.updateMany.mockResolvedValue({ count: won });
    mocks.botRequest.findUnique.mockResolvedValue({ body: { at: '2099-01-01T00:00:00Z' } });
    return runTick(at);
  };
  const nudges = () => mocks.enqueue.mock.calls.filter(([type]) => type === 'application.nudge');

  it("queues one keyed reminder for a due application and records today's try in the same transaction", async () => {
    expect((await tickAt(evening, [app()])).remindersQueued).toBe(1);
    expect(mocks.application.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: unclaimed }));
    expect(mocks.application.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: 'app', ...unclaimed }, data: { reminderTriedOn: '2026-10-16', reminderKey: '2026-10-14T20:00:00.000Z@2026-10-16' } });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('application.nudge', { applicationId: 'app', key: '2026-10-14T20:00:00.000Z@2026-10-16' }, mocks);
  });
  it("loads officers' relay messages, so a recent one keeps the reminder back", async () => {
    expect((await tickAt(evening, [app({ messages: [{ direction: 'TO_APPLICANT', createdAt: new Date('2026-10-16T12:00:00Z') }] })])).remindersQueued).toBe(0);
    const pendingQuery = mocks.application.findMany.mock.calls.find(([args]) => args.where.status === 'PENDING')![0];
    expect(pendingQuery.select.messages).toEqual({ where: { direction: 'TO_APPLICANT' }, select: { direction: true, createdAt: true } });
  });
  it('queues nothing when an overlapping tick already claimed the day', async () => {
    expect((await tickAt(evening, [app()], 0)).remindersQueued).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
  it('queues nothing for an application that is not due', async () => {
    const notDue = [app({ reminderTriedOn: '2026-10-16' }), app({ createdAt: new Date('2026-10-16T12:00:00Z') }), app({ interviews: [{ attempt: 1, status: 'AWAITING_TIMES', requestedAt: created, timesUpdatedAt: null, proposedAt: null, bookedAt: null, bookedStart: null, endedAt: null }] })];
    expect((await tickAt(evening, notDue)).remindersQueued).toBe(0);
    // Before 5 PM Pacific nothing is due at all.
    expect((await tickAt(new Date('2026-10-16T23:59:00Z'), [app()])).remindersQueued).toBe(0);
    expect(mocks.application.updateMany).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
  it('no longer sends the old once-only nudge', async () => {
    // Pending for two days, never nudged, empty counters: before 5 PM nothing is queued, and in
    // the window the only nudge carries a key.
    const legacy = app({ nudgedAt: null });
    expect(await tickAt(new Date('2026-10-16T17:00:00Z'), [legacy])).not.toHaveProperty('nudged');
    expect(nudges()).toEqual([]);
    await tickAt(evening, [legacy]);
    expect(nudges()).toHaveLength(1);
    expect(nudges().every(([, payload]) => typeof (payload as { key?: unknown }).key === 'string')).toBe(true);
  });
});

describe('tick generation', () => {
  it.each([
    ['an old-shape', { tank: 2, healer: 8, melee: 11, ranged: 14 }],
    ['a new-shape', { tank: 2, healer: 8, dps: 25 }],
  ])('stores exactly three requirement keys on each raid generated from %s template', async (_shape, requirements) => {
    mocks.raidSeries.findMany.mockResolvedValue([{ id: 's', templateId: 't', weekday: 3, startTime: '20:00', horizonWeeks: 1, lockMinutesBefore: 120, durationMin: 180, notes: null, lockInHours: 24, core: [], skippedDates: [], raids: [], template: { name: 'Onyxia', requirements } }]);
    mocks.character.findMany.mockResolvedValue([]);
    mocks.raid.create.mockResolvedValue({});
    await runTick(now);
    expect(mocks.raid.create).toHaveBeenCalled();
    for (const [{ data }] of mocks.raid.create.mock.calls) expect(data.requirements).toStrictEqual({ tank: 2, healer: 8, dps: 25 });
  });

  it.each([
    ['Key Run', 'Onyxia: Key Run — ', 'Key Run'],
    [null, 'Onyxia — ', null],
    // The template was renamed longer after the series was saved: cut to fit, never over 100.
    ['x'.repeat(40), `${'O'.repeat(60)}: ${'x'.repeat(25)} — `, 'x'.repeat(25), 'O'.repeat(60)],
  ])('copies the series title addition %j into every raid it generates', async (addition, prefix, stored, templateName = 'Onyxia') => {
    mocks.raidSeries.findMany.mockResolvedValue([{ id: 's', templateId: 't', weekday: 3, startTime: '20:00', horizonWeeks: 1, lockMinutesBefore: 120, durationMin: 180, notes: null, titleAddition: addition, lockInHours: 24, core: [], skippedDates: [], raids: [], template: { name: templateName, requirements: { tank: 2, healer: 8, dps: 25 } } }]);
    mocks.character.findMany.mockResolvedValue([]);
    mocks.raid.create.mockResolvedValue({});
    await runTick(now);
    expect(mocks.raid.create).toHaveBeenCalled();
    for (const [{ data }] of mocks.raid.create.mock.calls) {
      expect(data.name.startsWith(prefix)).toBe(true);
      expect(data.name.length).toBeLessThanOrEqual(100);
      expect(data.titleAddition).toBe(stored);
    }
  });
});

describe('tick generation with a core list and lock-in hours', () => {
  const series = (over: object = {}) => ({ id: 's', templateId: 't', weekday: 3, startTime: '20:00', horizonWeeks: 1, lockMinutesBefore: 120, durationMin: 180, notes: null, titleAddition: null, lockInHours: 36, core: [{ characterId: 'c1' }, { characterId: 'c2' }], skippedDates: [], raids: [], template: { name: 'Onyxia', requirements: { tank: 2, healer: 8, dps: 25 } }, ...over });
  const found = (id: string, userId: string, over: object = {}) => ({ id, name: `Char ${id}`, userId, raidRole: 'HEALER', user: { discordName: userId, role: 'MEMBER', inGuild: true }, ...over });

  it('copies the series lock-in hours and core list onto every raid it makes', async () => {
    mocks.raidSeries.findMany.mockResolvedValue([series()]);
    mocks.character.findMany.mockResolvedValue([found('c1', 'u1'), found('c2', 'u2')]);
    mocks.raid.create.mockResolvedValue({});
    await runTick(now);
    expect(mocks.raid.create).toHaveBeenCalled();
    for (const [{ data }] of mocks.raid.create.mock.calls) {
      expect(data.lockInHours).toBe(36);
      expect(data.core).toEqual({ create: [{ characterId: 'c1', userId: 'u1' }, { characterId: 'c2', userId: 'u2' }] });
    }
  });

  it('leaves off a core member who can no longer sign up', async () => {
    mocks.raidSeries.findMany.mockResolvedValue([series()]);
    mocks.character.findMany.mockResolvedValue([found('c1', 'u1'), found('c2', 'u2', { user: { discordName: 'u2', role: 'SOCIAL', inGuild: true } })]);
    mocks.raid.create.mockResolvedValue({});
    await runTick(now);
    for (const [{ data }] of mocks.raid.create.mock.calls) expect(data.core).toEqual({ create: [{ characterId: 'c1', userId: 'u1' }] });
  });
});

describe('tick roster rows (step 1b): only core members are listed unanswered (SYNC-SPEC §14)', () => {
  const user = (id: string, rank = 'RAIDER') => ({ id, rank });
  const existing = (userId: string, over: object = {}) => ({ userId, response: null, standing: 'ROSTER', movedOffAt: null, ...over });
  const future = (core: string[], signups: object[]) => ({ id: 'future', core: core.map((userId) => ({ userId })), signups });
  const series = { id: 's', templateId: 't', weekday: 3, startTime: '20:00', horizonWeeks: 1, lockMinutesBefore: 120, durationMin: 180, notes: null, titleAddition: null, lockInHours: 36, core: [{ characterId: 'c1' }], skippedDates: [], raids: [], template: { name: 'Onyxia', requirements: { tank: 2, healer: 8, dps: 25 } } };

  function setUp(raids: object[]) {
    mocks.user.findMany.mockImplementation(async (args) => args.where.inGuild === true ? [user('core'), user('other'), user('trial', 'TRIAL'), user('released')] : []);
    mocks.character.findMany.mockResolvedValue([]);
    mocks.raid.findMany.mockImplementation(async (args) => args.where.status === 'SCHEDULED' ? raids : []);
    mocks.signup.createMany.mockResolvedValue({ count: 1 });
    mocks.signup.deleteMany.mockResolvedValue({ count: 1 });
  }

  it('creates the unanswered row of a new raid only for its core member', async () => {
    setUp([]);
    mocks.raidSeries.findMany.mockResolvedValue([series]);
    mocks.character.findMany.mockImplementation(async (args) => args.where.id ? [{ id: 'c1', name: 'Char c1', userId: 'core', raidRole: 'HEALER', user: { discordName: 'core', role: 'MEMBER', inGuild: true } }] : []);
    mocks.raid.create.mockResolvedValue({});
    await runTick(now);
    expect(mocks.raid.create).toHaveBeenCalled();
    for (const [{ data }] of mocks.raid.create.mock.calls) expect(data.signups.create.map((s: { userId: string }) => s.userId)).toEqual(['core']);
  });

  it('tops up a future raid with a row for each core member who has none, and for nobody else', async () => {
    setUp([future(['core', 'trial'], [])]);
    // Read again under the raid's slot lock.
    mocks.raidCore.findMany.mockResolvedValue([{ userId: 'core' }, { userId: 'trial' }]);
    mocks.signup.findMany.mockResolvedValue([]);
    const counts = await runTick(now);
    expect(mocks.lockSlots).toHaveBeenCalledExactlyOnceWith(mocks, 'future');
    expect(mocks.signup.createMany).toHaveBeenCalledExactlyOnceWith({ data: [expect.objectContaining({ raidId: 'future', userId: 'core' }), expect.objectContaining({ raidId: 'future', userId: 'trial' })], skipDuplicates: true });
    expect(counts.rosterAdded).toBe(2);
  });

  it('adds nothing for a raid with no core list', async () => {
    setUp([future([], [])]);
    await runTick(now);
    expect(mocks.signup.createMany).not.toHaveBeenCalled();
  });

  it('deletes the unanswered ROSTER rows of non-core members and keeps every other row', async () => {
    setUp([future(['core', 'released'], [
      existing('core'), existing('released'), existing('other'),
      existing('answered', { response: 'ACCEPT' }), existing('absent', { response: 'ABSENT' }), existing('moved', { movedOffAt: new Date() }), existing('bench', { standing: 'BENCH', response: 'TENTATIVE' }),
    ])]);
    const counts = await runTick(now);
    expect(mocks.signup.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { raidId: 'future', userId: { in: ['other'] }, response: null, movedOffAt: null } });
    expect(counts.rosterRemoved).toBe(1);
    expect(mocks.signup.createMany).not.toHaveBeenCalled();
  });

  it('only looks at future SCHEDULED raids, so past, cancelled and LOCKED raids keep their rows', async () => {
    setUp([]);
    await runTick(now);
    expect(mocks.raid.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'SCHEDULED', startsAt: { gt: now } } }));
  });

  it('changes nothing on a second run once the raid matches', async () => {
    setUp([future(['core'], [existing('core')])]);
    await runTick(now);
    await runTick(now);
    expect(mocks.signup.createMany).not.toHaveBeenCalled();
    expect(mocks.signup.deleteMany).not.toHaveBeenCalled();
  });
});

describe('tick interview digest', () => {
  const at = (iso: string) => new Date(iso);
  const booked = (id: string, start: string, bookedAt: string, over: object = {}) => ({
    id, applicationId: `app-${id}`, status: 'BOOKED', bookedStart: at(start), bookedAt: at(bookedAt), bookedById: 'u1',
    application: { character: `Char ${id}`, discordThreadId: id === 'a' ? 'thread-a' : null }, ...over,
  });
  const handled = new Set<string>();
  let rows: ReturnType<typeof booked>[];
  const run = async (iso: string) => {
    const counts = await runTick(at(iso));
    return counts.interviewDigests;
  };
  const digestJobs = () => mocks.enqueue.mock.calls.filter((c) => c[0] === 'interview.digest');
  beforeEach(() => {
    handled.clear();
    rows = [];
    mocks.raid.findMany.mockResolvedValue([]);
    mocks.botRequest.findUnique.mockImplementation(async ({ where }) => (where.key === 'tick:reconcile' ? { body: { at: '2099-01-01T00:00:00Z' } } : handled.has(where.key) ? { key: where.key } : null));
    mocks.botRequest.create.mockImplementation(async ({ data }) => {
      if (handled.has(data.key)) throw Object.assign(new Error('unique'), { code: 'P2002' });
      handled.add(data.key);
    });
    mocks.user.findMany.mockImplementation(async (args) => (args.where.id ? [{ id: 'u1', discordId: 'd1', discordName: 'Officer One' }] : []));
    mocks.interview.findMany.mockImplementation(async (args) => {
      if (args.where.activeKey) return [];
      const w = args.where;
      return rows.filter((r) => r.status === w.status && r.bookedStart > w.bookedStart.gt && r.bookedStart < w.bookedStart.lt && r.bookedAt < w.bookedAt.lt)
        .sort((x, y) => x.bookedStart.getTime() - y.bookedStart.getTime());
    });
  });

  it('enqueues nothing before 08:00 Pacific', async () => {
    rows = [booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z')];
    expect(await run('2026-10-16T14:59:00Z')).toBe(0);
    expect(mocks.botRequest.create).not.toHaveBeenCalled();
  });
  it('enqueues one digest in start order on the first tick at 08:00, and none on later ticks', async () => {
    rows = [booked('b', '2026-10-17T05:00:00Z', '2026-10-10T00:00:00Z'), booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z')];
    expect(await run('2026-10-16T15:00:00Z')).toBe(1);
    expect(await run('2026-10-16T15:01:00Z')).toBe(0);
    expect(digestJobs()).toEqual([['interview.digest', {
      date: '2026-10-16',
      interviews: [
        { interviewId: 'a', applicationId: 'app-a', startsAt: '2026-10-16T20:00:00.000Z', characterName: 'Char a', bookedBy: { discordId: 'd1', name: 'Officer One' }, threadId: 'thread-a' },
        { interviewId: 'b', applicationId: 'app-b', startsAt: '2026-10-17T05:00:00.000Z', characterName: 'Char b', bookedBy: { discordId: 'd1', name: 'Officer One' }, threadId: null },
      ],
    }, mocks]]);
    expect(mocks.botRequest.create).toHaveBeenCalledWith({ data: expect.objectContaining({ key: 'tick:interview-digest:2026-10-16' }) });
  });
  it('leaves out interviews booked after 08:00, on another Pacific date, or already started', async () => {
    rows = [
      booked('late', '2026-10-16T20:00:00Z', '2026-10-16T15:00:01Z'),
      booked('tomorrow', '2026-10-17T07:00:00Z', '2026-10-10T00:00:00Z'),
      booked('started', '2026-10-16T16:00:00Z', '2026-10-10T00:00:00Z'),
      booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z'),
    ];
    expect(await run('2026-10-16T17:00:00Z')).toBe(1);
    expect(digestJobs()[0][1].interviews.map((i: { interviewId: string }) => i.interviewId)).toEqual(['a']);
  });
  it('lists a missing or absent booker as null', async () => {
    rows = [booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z', { bookedById: null })];
    await run('2026-10-16T15:00:00Z');
    expect(digestJobs()[0][1].interviews[0].bookedBy).toBeNull();
  });
  it('records the date and enqueues nothing when no interview qualifies', async () => {
    expect(await run('2026-10-16T15:00:00Z')).toBe(0);
    expect(handled.has('tick:interview-digest:2026-10-16')).toBe(true);
    rows = [booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z')];
    expect(await run('2026-10-16T16:00:00Z')).toBe(0);
    expect(digestJobs()).toHaveLength(0);
  });
  it('lists only the interviews still ahead when the bot returns at 11:00', async () => {
    rows = [booked('early', '2026-10-16T17:00:00Z', '2026-10-10T00:00:00Z'), booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z')];
    expect(await run('2026-10-16T18:00:00Z')).toBe(1);
    expect(digestJobs()[0][1].interviews.map((i: { interviewId: string }) => i.interviewId)).toEqual(['a']);
  });
  it('enqueues nothing when a concurrent tick already recorded the date', async () => {
    mocks.botRequest.findUnique.mockImplementation(async ({ where }) => (where.key === 'tick:reconcile' ? { body: { at: '2099-01-01T00:00:00Z' } } : null));
    handled.add('tick:interview-digest:2026-10-16');
    rows = [booked('a', '2026-10-16T20:00:00Z', '2026-10-10T00:00:00Z')];
    expect(await run('2026-10-16T15:00:00Z')).toBe(0);
    expect(digestJobs()).toHaveLength(0);
  });
  it('rethrows other errors from the transaction', async () => {
    mocks.botRequest.create.mockRejectedValue(new Error('boom'));
    await expect(run('2026-10-16T15:00:00Z')).rejects.toThrow('boom');
  });
  it('handles the spring-forward day (23 hours long)', async () => {
    rows = [booked('in', '2026-03-09T06:59:00Z', '2026-03-01T00:00:00Z'), booked('out', '2026-03-09T07:00:00Z', '2026-03-01T00:00:00Z')];
    expect(await run('2026-03-08T14:59:00Z')).toBe(0);
    expect(await run('2026-03-08T15:00:00Z')).toBe(1);
    expect(digestJobs()[0][1].interviews.map((i: { interviewId: string }) => i.interviewId)).toEqual(['in']);
  });
  it('handles the fall-back day (25 hours long)', async () => {
    rows = [booked('in', '2026-11-02T07:59:00Z', '2026-10-25T00:00:00Z'), booked('out', '2026-11-02T08:00:00Z', '2026-10-25T00:00:00Z')];
    expect(await run('2026-11-01T15:59:00Z')).toBe(0);
    expect(await run('2026-11-01T16:00:00Z')).toBe(1);
    expect(digestJobs()[0][1].interviews.map((i: { interviewId: string }) => i.interviewId)).toEqual(['in']);
  });
});

describe('tick posting step (step 2): who the first post pings (#808)', () => {
  // Five days out, so posted late inside the 14-day window; Hyjal's 20 slots.
  const due = { id: 'r', status: 'SCHEDULED', startsAt: new Date('2026-10-21T17:00:00Z'), durationMin: 180, locksAt: new Date('2026-10-21T16:00:00Z'), postedAt: null, lockInHours: 24, lockedInAt: null, coreRemind48At: null, coreRemind24At: null, discordThreadId: null, series: null };
  const hyjal = { tank: 2, healer: 4, dps: 14 };
  const posts = () => mocks.enqueue.mock.calls.filter(([type]) => type === 'raid.post');
  const recorded = () => mocks.raid.updateMany.mock.calls.filter(([args]) => 'postPing' in args.data).map(([args]) => args);
  // The row as read again under the slot lock.
  const fresh = (over: Record<string, unknown> = {}) => mocks.raid.findUnique.mockResolvedValue({ status: 'SCHEDULED', startsAt: due.startsAt, postedAt: null, requirements: hyjal, ...over });
  beforeEach(() => {
    mocks.enabled.mockReturnValue(false);
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...due }] : []));
    mocks.raid.updateMany.mockResolvedValue({ count: 1 });
    fresh();
  });

  it.each([
    [20, 'CORE', 'the core list fills every slot'],
    [23, 'CORE', 'there are more core characters than slots'],
    [19, 'RAIDER', 'the core list is one short'],
    [0, 'RAIDER', 'the core list is empty'],
  ])('with %i active core entries records %s (%s), with postedAt, then queues raid.post', async (active, postPing) => {
    mocks.raidCore.count.mockResolvedValue(active);
    expect((await runTick(now)).posted).toBe(1);
    expect(mocks.raidCore.count).toHaveBeenCalledWith({ where: { raidId: 'r', releasedAt: null } });
    expect(recorded()).toEqual([{ where: { id: 'r', postedAt: null }, data: { postedAt: now, postPing, postPingAlone: false } }]);
    expect(posts()).toEqual([['raid.post', { raidId: 'r', late: true }, mocks]]);
  });

  it.each([
    ['cancelled', { cancelledAt: now, postedAt: null, postPingAlone: false }, 'CORE', true],
    ['posted alone', { cancelledAt: null, postedAt: now, postPingAlone: true }, 'CORE', true],
    ['posted for pair', { cancelledAt: null, postedAt: now, postPingAlone: false }, 'NONE', false],
  ])('partner %s records %s with the correct alone flag', async (_label, other, postPing, postPingAlone) => {
    mocks.raid.findUnique.mockImplementation(async (args) => args.where.id === 'partner'
      ? { id: 'partner', requirements: hyjal, ...other }
      : { status: 'SCHEDULED', startsAt: due.startsAt, postedAt: null, requirements: hyjal, followUp: { id: 'partner' } });
    mocks.raidCore.count.mockResolvedValue(20);
    expect((await runTick(now)).posted).toBe(1);
    expect(recorded()).toEqual([{ where: { id: 'r', postedAt: null }, data: { postedAt: now, postPing, postPingAlone } }]);
    expect(mocks.raidCore.count).toHaveBeenCalledTimes(postPing === 'NONE' ? 0 : 1);
  });

  it('takes the slot lock an officer\'s edit takes, then decides from the slots as they are now', async () => {
    // Read with 20 slots; an officer raised it to 40 before the lock was granted.
    fresh({ requirements: { tank: 4, healer: 8, dps: 28 } });
    mocks.raidCore.count.mockResolvedValue(20);
    expect((await runTick(now)).posted).toBe(1);
    expect(mocks.lockSlots).toHaveBeenCalledWith(mocks, 'r');
    // The discovery read precedes locks; the decision read must follow them.
    expect(mocks.lockSlots.mock.invocationCallOrder[0]).toBeLessThan(mocks.raid.findUnique.mock.invocationCallOrder[1]);
    expect(recorded()).toEqual([{ where: { id: 'r', postedAt: null }, data: { postedAt: now, postPing: 'RAIDER', postPingAlone: false } }]);
  });

  it.each([
    ['posted by an overlapping tick', { postedAt: new Date('2026-10-16T16:59:00Z') }],
    ['cancelled', { status: 'CANCELLED' }],
    ['moved out of the window', { startsAt: new Date('2026-12-01T17:00:00Z') }],
  ])('posts and decides nothing for a raid %s since it was read', async (_why, over) => {
    fresh(over);
    mocks.raidCore.count.mockResolvedValue(20);
    expect((await runTick(now)).posted).toBe(0);
    expect(recorded()).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it('decides a weekly series raid the same way, from the core list copied onto it', async () => {
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...due, series: { postAheadDays: 7 } }] : []));
    mocks.raidCore.count.mockResolvedValue(20);
    expect((await runTick(now)).posted).toBe(1);
    expect(recorded()).toEqual([{ where: { id: 'r', postedAt: null }, data: { postedAt: now, postPing: 'CORE', postPingAlone: false } }]);
  });

  it('records the decision once: a tick that loses the conditional update queues nothing', async () => {
    mocks.raidCore.count.mockResolvedValue(20);
    mocks.raid.updateMany.mockResolvedValue({ count: 0 });
    expect((await runTick(now)).posted).toBe(0);
    expect(posts()).toEqual([]);
  });

  it('never decides again for a raid already posted, whatever its core list now', async () => {
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...due, postedAt: new Date('2026-10-10') }] : []));
    mocks.raidCore.count.mockResolvedValue(20);
    expect((await runTick(now)).posted).toBe(0);
    expect(mocks.raidCore.count).not.toHaveBeenCalled();
    expect(recorded()).toEqual([]);
    expect(posts()).toEqual([]);
  });
});

describe('tick lock step', () => {
  const due = { id: 'r', status: 'SCHEDULED', startsAt: new Date('2026-10-16T18:00:00Z'), durationMin: 180, locksAt: new Date('2026-10-16T16:00:00Z'), postedAt: new Date('2026-10-01'), lockInHours: 24, lockedInAt: new Date(), coreRemind48At: new Date(), coreRemind24At: new Date(), discordThreadId: 'th', series: null };
  beforeEach(() => {
    mocks.enabled.mockReturnValue(false);
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...due }] : []));
  });
  it('locks a due raid with a condition and queues raid.lock', async () => {
    mocks.raid.updateMany.mockResolvedValue({ count: 1 });
    expect((await runTick(now)).locked).toBe(1);
    expect(mocks.raid.updateMany).toHaveBeenCalledWith({ where: { id: 'r', status: 'SCHEDULED', locksAt: { lte: now } }, data: { status: 'LOCKED', lockedAt: now } });
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('raid.lock', { raidId: 'r' }, mocks);
  });
  it('does not lock or queue raid.lock when the raid was reopened after it was read', async () => {
    mocks.raid.updateMany.mockResolvedValue({ count: 0 });
    expect((await runTick(now)).locked).toBe(0);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});

describe('tick step 1b, members who left the guild', () => {
  // #646: a member found by a slot and an active core hold alike is one user row, so settled once.
  it('settles each member still holding a slot or an active core hold in a raid not yet started, changing nothing else', async () => {
    mocks.user.findMany.mockImplementation(async (args) => args.where.inGuild === false ? [{ id: 'gone' }] : []);
    await runTick(now);
    const notStarted = { startsAt: { gt: now }, cancelledAt: null, status: { in: ['SCHEDULED', 'LOCKED'] } };
    expect(mocks.user.findMany).toHaveBeenCalledWith({
      where: { inGuild: false, OR: [
        { signups: { some: { standing: 'ROSTER', response: { in: ['ACCEPT', 'TENTATIVE'] }, raid: notStarted } } },
        { raidCore: { some: { releasedAt: null, raid: notStarted } } },
      ] },
      select: { id: true },
    });
    expect(mocks.settle).toHaveBeenCalledExactlyOnceWith(mocks, ['gone'], expect.any(Function), { now });
    expect(await mocks.settle.mock.calls[0][2]()).toBeUndefined();
  });
});

describe('tick core reminders (step 3a)', () => {
  // Lock-in 24 hours before the start, 20 hours after now: both reminders are due.
  const startsAt = new Date('2026-10-18T13:00:00Z');
  const due = { id: 'r', status: 'SCHEDULED', startsAt, durationMin: 180, locksAt: new Date('2026-10-18T11:00:00Z'), postedAt: new Date('2026-10-01'), lockInHours: 24, lockedInAt: null, coreRemind48At: null, coreRemind24At: null, discordThreadId: 'th', series: null };
  const hold = (discordId: string, name: string, response: string | null) => ({ character: { name }, user: { discordId, signups: [{ response }] } });
  beforeEach(() => {
    mocks.enabled.mockReturnValue(false);
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...due }] : []));
    mocks.raid.updateMany.mockResolvedValue({ count: 1 });
    mocks.raidCore.findMany.mockResolvedValue([hold('d1', 'Red Tape', null), hold('d2', 'Ink Well', 'ACCEPT')]);
  });

  it('sends only the later reminder when both are due, marking both, to unanswered core members with their character', async () => {
    expect((await runTick(now)).coreReminded).toBe(1);
    expect(mocks.raid.updateMany).toHaveBeenCalledWith({
      where: { id: 'r', status: 'SCHEDULED', lockedInAt: null, startsAt, lockInHours: 24, coreRemind24At: null },
      data: { coreRemind24At: now, coreRemind48At: now },
    });
    expect(mocks.raidCore.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { raidId: 'r', releasedAt: null } }));
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith('raid.core.remind', { raidId: 'r', members: [{ discordId: 'd1', characterName: 'Red Tape' }], hours: 24, lockInAt: '2026-10-17T13:00:00.000Z' }, mocks);
    expect(mocks.enqueue.mock.calls.some(([type]) => type === 'raid.remind')).toBe(false);
  });

  it('marks the reminder with no job when no core member is owed one', async () => {
    mocks.raidCore.findMany.mockResolvedValue([]);
    expect((await runTick(now)).coreReminded).toBe(0);
    expect(mocks.raid.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('queues nothing when the raid changed since it was read', async () => {
    mocks.raid.updateMany.mockResolvedValue({ count: 0 });
    expect((await runTick(now)).coreReminded).toBe(0);
    expect(mocks.raidCore.findMany).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});

describe('tick close (step 5): the officers\' closing line', () => {
  // Finished an hour ago: started 4 hours before now, 3 hours long.
  const done = { id: 'r', status: 'LOCKED', startsAt: new Date('2026-10-16T12:00:00Z'), durationMin: 120, locksAt: new Date('2026-10-16T10:00:00Z'), postedAt: new Date('2026-10-01'), lockInHours: 24, lockedInAt: new Date('2026-10-15T12:00:00Z'), coreRemind48At: null, coreRemind24At: null, discordThreadId: 'th', series: null };
  const closing = () => mocks.enqueue.mock.calls.filter(([type]) => type === 'raid.officers.post');
  beforeEach(() => {
    mocks.enabled.mockReturnValue(false);
    mocks.outboxJob.count.mockResolvedValue(0);
  });

  it('queues the closing line, in the close\'s transaction, for a raid with a thread', async () => {
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...done, officerThreadId: 'officers-th' }] : []));
    expect((await runTick(now)).closed).toBe(1);
    expect(closing()).toEqual([['raid.officers.post', { raidId: 'r', kind: 'closed', mentionOfficers: false, outcome: 'finished' }, mocks]]);
  });

  it('queues it while an earlier post that opens the thread awaits its ack', async () => {
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...done, officerThreadId: null }] : []));
    mocks.outboxJob.count.mockResolvedValue(1);
    await runTick(now);
    expect(mocks.outboxJob.count).toHaveBeenCalledWith({ where: { type: 'raid.officers.post', payload: { path: ['raidId'], equals: 'r' } } });
    expect(closing()).toHaveLength(1);
  });

  it('queues none for a raid that never had an officers\' post', async () => {
    mocks.raid.findMany.mockImplementation(async (args) => (args.select?.lockInHours ? [{ ...done, officerThreadId: null }] : []));
    expect((await runTick(now)).closed).toBe(1);
    expect(closing()).toEqual([]);
  });
});
