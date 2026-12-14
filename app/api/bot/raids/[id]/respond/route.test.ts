import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ answer: vi.fn(), raid: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { raid: { findUnique: m.raid } } }));
vi.mock('@/lib/character-switch', () => ({ answerSignup: m.answer }));
vi.mock('@/lib/raid-view', () => ({ loadRaidView: async () => null }));
vi.mock('@/lib/idempotency', () => ({
  withIdempotency: (_request: Request, run: () => unknown) => run(),
  reply: (status: number, body: unknown) => Response.json(body, { status }),
}));
vi.mock('../../../_lib', async (importActual) => ({ ...(await importActual<object>()), userByDiscordId: async () => ({ id: 'member', role: 'MEMBER' }) }));
import { POST } from './route';

const OVERLAP = "You're also core in Sample raid, Mon, Jun 1 · 1:00 PM guild time. It overlaps this raid, so you may not make both.";
const call = (body: object) => POST(new Request('https://example.test/api/bot/raids/raid/respond', {
  method: 'POST', headers: { authorization: 'Bearer test-secret' }, body: JSON.stringify({ discordId: '100000000000000001', ...body }),
}), { params: Promise.resolve({ id: 'raid' }) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('BOT_SHARED_SECRET', 'test-secret');
  m.raid.mockResolvedValue({ id: 'raid', status: 'SCHEDULED', locksAt: new Date('2099-01-01T00:00:00Z'), discordThreadId: null, templateId: null });
});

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
