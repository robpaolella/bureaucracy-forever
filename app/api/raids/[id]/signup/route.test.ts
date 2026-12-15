import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  signups: [] as unknown[],
  answer: vi.fn(),
  answerBoth: vi.fn(),
}));
vi.mock('@/lib/session', () => ({ getSession: async () => ({ discordId: 'member', name: 'Sample', role: 'member' }) }));
vi.mock('@/lib/outbox', () => ({ enqueue: vi.fn() }));
vi.mock('@/lib/character-switch', () => ({ answerSignup: state.answer, lockSignup: vi.fn() }));
vi.mock('@/lib/raid-lead', () => ({ canAccessOfficerArea: vi.fn(async () => true) }));
vi.mock('@/lib/signup-both-nights', () => ({ answerBothNights: state.answerBoth }));
vi.mock('@/lib/db', () => ({
  db: {
    raid: { findUnique: async () => ({ id: 'raid', cancelledAt: null, startsAt: new Date('2099-01-01T20:00:00Z'), durationMin: 180, discordThreadId: null, templateId: 't', status: 'SCHEDULED', locksAt: new Date('2099-01-01T20:00:00Z') }) },
    user: { upsert: async () => ({ id: 'member' }), findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, role: 'MEMBER' }) },
    signup: { findMany: async () => state.signups },
  },
}));
import { PUT } from './route';

const put = (body: unknown) => PUT(new Request('http://localhost', { method: 'PUT', body: JSON.stringify(body) }), { params: Promise.resolve({ id: 'raid' }) });
const main = { id: 'main', raidRole: 'HEALER' };
const alt = { id: 'alt', raidRole: 'RANGED' };

beforeEach(() => {
  state.answer.mockReset(); state.answer.mockResolvedValue({ ok: true });
  state.answerBoth.mockReset();
  state.answerBoth.mockResolvedValue({ kind: 'results', results: [] });
});

describe('PUT /api/raids/[id]/signup reply', () => {
  it('names the role of the character the first Accept brought (the default, none chosen)', async () => {
    state.signups = [{ userId: 'member', response: 'ACCEPT', standing: 'ROSTER', character: alt, user: { characters: [main] } }];
    const body = await (await put({ response: 'accept' })).json();
    expect(body).toMatchObject({ characterId: 'alt', role: 'ranged', counts: { ranged: 1, healer: 0 } });
  });

  it('falls back to the main when the row has no chosen character', async () => {
    state.signups = [{ userId: 'member', response: 'ACCEPT', standing: 'ROSTER', character: null, user: { characters: [main] } }];
    expect(await (await put({ response: 'accept' })).json()).toMatchObject({ characterId: 'main', role: 'healer' });
  });

  it('has a null role when no character is brought', async () => {
    state.signups = [{ userId: 'member', response: 'ACCEPT', standing: 'ROSTER', character: null, user: { characters: [] } }];
    expect(await (await put({ response: 'accept' })).json()).toMatchObject({ characterId: null, role: null });
  });
});

describe('PUT /api/raids/[id]/signup both nights', () => {
  it('uses the officer actor for a Raid Lead answering for a member after sign-ups lock', async () => {
    const res = await put({ response: 'accept', bothNights: true, forUserId: 'other-member' });

    expect(res.status).toBe(200);
    expect(state.answerBoth).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'other-member', actor: { role: 'officer' }, officerOverride: true, setByUserId: 'member',
    }));
  });
});

describe('PUT /api/raids/[id]/signup overlap go-ahead', () => {
  const refusal = { ok: false, status: 409, reason: 'You\'re also core in Sample raid, Mon, Jun 1 · 1:00 PM guild time. It overlaps this raid, so you may not make both.', needsConfirm: true, overlap: true };

  it('replies 409 with the text in error, needsConfirm and overlap, and asks the server for the go-ahead', async () => {
    state.answer.mockResolvedValue(refusal);
    const res = await put({ response: 'accept' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: refusal.reason, needsConfirm: true, overlap: true });
    expect(state.answer.mock.calls[0][0].goAhead).toEqual({ confirmed: false });
  });

  it('leaves overlap out of a give-up warning', async () => {
    state.answer.mockResolvedValue({ ok: false, status: 409, reason: 'Declining gives up your Healer slot.', needsConfirm: true });
    expect(await (await put({ response: 'absent' })).json()).toEqual({ error: 'Declining gives up your Healer slot.', needsConfirm: true });
  });

  it('sends confirm through', async () => {
    state.signups = [];
    await put({ response: 'accept', confirm: true });
    expect(state.answer.mock.calls[0][0].goAhead).toEqual({ confirmed: true });
  });
});
