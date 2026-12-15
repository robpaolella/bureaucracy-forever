import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ answer: vi.fn(), both: vi.fn(), raid: vi.fn(), user: { role: 'MEMBER' } }));
vi.mock('@/lib/db', () => ({ db: { raid: { findUnique: m.raid } } }));
vi.mock('@/lib/character-switch', () => ({ answerSignup: m.answer }));
vi.mock('@/lib/raid-view', () => ({ loadRaidView: async () => null }));
vi.mock('@/lib/signup-both-nights', () => ({ answerBothNights: m.both }));
vi.mock('@/lib/idempotency', () => ({
  withIdempotency: (_request: Request, run: (complete: (tx: unknown, reply: unknown) => Promise<unknown>) => unknown) => run(async (_tx, done) => done),
  reply: (status: number, body: unknown) => Response.json(body, { status }),
}));
vi.mock('../../../_lib', async (importActual) => ({ ...(await importActual<object>()), userByDiscordId: async () => ({ id: 'member', role: m.user.role }) }));
import { POST } from './route';

const OVERLAP = "You're also core in Sample raid, Mon, Jun 1 · 1:00 PM guild time. It overlaps this raid, so you may not make both.";
const call = (body: object) => POST(new Request('https://example.test/api/bot/raids/raid/respond', {
  method: 'POST', headers: { authorization: 'Bearer test-secret' }, body: JSON.stringify({ discordId: '100000000000000001', ...body }),
}), { params: Promise.resolve({ id: 'raid' }) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('BOT_SHARED_SECRET', 'test-secret');
  m.raid.mockResolvedValue({ id: 'raid', status: 'SCHEDULED', locksAt: new Date('2099-01-01T00:00:00Z'), discordThreadId: null, templateId: null });
  m.user.role = 'MEMBER';
});

const bothResult = async (result: object) => {
  m.both.mockImplementation(async (input: { complete: (tx: unknown, result: object) => Promise<void> }) => {
    await input.complete({}, result);
    return result;
  });
};

describe('POST /api/bot/raids/:id/respond overlap go-ahead', () => {
  it('replies 409 with the text, needsConfirm and overlap', async () => {
    m.answer.mockResolvedValue({ ok: false, status: 409, reason: OVERLAP, needsConfirm: true, overlap: true });
    const res = await call({ response: 'ACCEPT' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ reason: OVERLAP, needsConfirm: true, overlap: true });
    expect(m.answer.mock.calls[0][0].goAhead).toEqual({ confirmed: false });
  });

  it('leaves overlap out of a give-up warning', async () => {
    m.answer.mockResolvedValue({ ok: false, status: 409, reason: 'Declining gives up your Healer slot.', needsConfirm: true });
    expect(await (await call({ response: 'ABSENT' })).json()).toEqual({ reason: 'Declining gives up your Healer slot.', needsConfirm: true });
  });

  it('sends confirm through, and saves', async () => {
    m.answer.mockResolvedValue({ ok: true, outcome: {}, characterId: null, removed: [], place: null, placement: null });
    expect((await call({ response: 'ACCEPT', confirm: true })).status).toBe(200);
    expect(m.answer.mock.calls[0][0].goAhead).toEqual({ confirmed: true });
  });
});

describe('POST /api/bot/raids/:id/respond both nights', () => {
  it.each([
    [{ bothNights: 'true', response: 'ACCEPT' }],
    [{ bothNights: true, response: 'TENTATIVE' }],
    [{ bothNights: true, response: 'ABSENT' }],
    [{ bothNights: true, response: 'ACCEPT', characterId: 'character' }],
  ])('rejects invalid both-night input %#', async (body) => {
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'invalid', error: expect.any(String) });
    expect(m.both).not.toHaveBeenCalled();
  });

  it('keeps omitted and false bothNights on the existing single-night path', async () => {
    m.answer.mockResolvedValue({ ok: true, outcome: {}, characterId: null, removed: [], place: null, placement: null });
    expect((await call({ response: 'ACCEPT' })).status).toBe(200);
    expect((await call({ response: 'ACCEPT', bothNights: false })).status).toBe(200);
    expect(m.answer).toHaveBeenCalledTimes(2);
    expect(m.both).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'not_found' }, 404, { error: 'No such raid.' }],
    [{ kind: 'not_linked' }, 409, { reason: 'These raids are no longer linked. Answer for this night on its raid post.' }],
    [{ kind: 'needs_confirm', reason: 'warning' }, 409, { reason: 'warning', needsConfirm: true }],
    [{ kind: 'needs_confirm', reason: 'warning', overlap: true }, 409, { reason: 'warning', needsConfirm: true, overlap: true }],
    [{ kind: 'refused', reason: 'HOLD_CHANGED' }, 409, { reason: 'HOLD_CHANGED' }],
  ])('maps %o through the transactional completion hook', async (result, status, body) => {
    await bothResult(result);
    const res = await call({ response: 'ACCEPT', bothNights: true, confirm: true });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(m.both.mock.calls[0][0]).toMatchObject({ raidId: 'raid', userId: 'member', response: 'accept', source: 'DISCORD', confirmed: true });
  });

  it('maps results without web-only fields', async () => {
    await bothResult({ kind: 'results', results: [{ raidId: 'one', name: 'First', startsAt: '2099-01-01T00:00:00.000Z', outcome: 'saved', reason: null, message: null, place: 'roster', placement: 'On roster', removedReserves: [], response: 'accept', previousResponse: null, characterId: 'character', role: 'healer' }] });
    const res = await call({ response: 'ACCEPT', bothNights: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [{ raidId: 'one', name: 'First', startsAt: '2099-01-01T00:00:00.000Z', outcome: 'saved', reason: null, message: null, place: 'roster', placement: 'On roster', removedReserves: [] }] });
  });

  it.each([
    ['both saved', [
      { raidId: 'first', name: 'First', startsAt: '2099-01-01T00:00:00.000Z', outcome: 'saved', reason: null, message: null, place: 'roster', placement: 'First roster', removedReserves: [] },
      { raidId: 'follow', name: 'Follow', startsAt: '2099-01-02T00:00:00.000Z', outcome: 'saved', reason: null, message: null, place: 'roster', placement: 'Follow roster', removedReserves: [] },
    ]],
    ['one skipped', [
      { raidId: 'first', name: 'First', startsAt: '2099-01-01T00:00:00.000Z', outcome: 'saved', reason: null, message: null, place: 'roster', placement: 'First roster', removedReserves: [] },
      { raidId: 'follow', name: 'Follow', startsAt: '2099-01-02T00:00:00.000Z', outcome: 'skipped', reason: 'closed', message: 'Sign-ups are locked.', place: null, placement: null, removedReserves: [] },
    ]],
    ['both skipped', [
      { raidId: 'first', name: 'First', startsAt: '2099-01-01T00:00:00.000Z', outcome: 'skipped', reason: 'closed', message: 'Sign-ups are locked.', place: null, placement: null, removedReserves: [] },
      { raidId: 'follow', name: 'Follow', startsAt: '2099-01-02T00:00:00.000Z', outcome: 'skipped', reason: 'closed', message: 'Sign-ups are locked.', place: null, placement: null, removedReserves: [] },
    ]],
  ])('maps two results when %s', async (_label, expected) => {
    const results = expected.map((night) => ({ ...night, response: night.outcome === 'saved' ? 'accept' : null, previousResponse: null, characterId: null, role: null }));
    await bothResult({ kind: 'results', results });
    const res = await call({ response: 'ACCEPT', bothNights: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: expected });
  });

  it('refuses a social member with the single-answer wording', async () => {
    m.user.role = 'SOCIAL';
    const res = await call({ response: 'ACCEPT', bothNights: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ reason: 'The calendar is view-only for social members.' });
    expect(m.both).not.toHaveBeenCalled();
  });

  it('keeps a missing raid ahead of a social member as the single-night route does', async () => {
    m.user.role = 'SOCIAL';
    m.raid.mockResolvedValue(null);
    const res = await call({ response: 'ACCEPT', bothNights: true });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No such raid.' });
  });
});
