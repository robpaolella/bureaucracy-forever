import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: { role: 'officer', discordId: 'd9' } as { role: string; discordId: string } | null,
  raid: vi.fn(),
  user: vi.fn(),
  remove: vi.fn(),
  removeBoth: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/outbox', () => ({ enqueue: vi.fn() }));
vi.mock('@/lib/character-switch', () => ({ moveSignup: vi.fn(), removeSignup: mocks.remove }));
vi.mock('@/lib/remove-both-nights', () => ({ removeBothNights: mocks.removeBoth }));
vi.mock('@/lib/db', () => ({
  db: { raid: { findUnique: mocks.raid }, user: { findUnique: mocks.user }, $transaction: (run: (tx: unknown) => unknown) => run('tx') },
}));

import { DELETE } from './route';

const remove = (query = '') => DELETE(new Request(`https://example.test${query}`, { method: 'DELETE' }), { params: Promise.resolve({ id: 'r1', userId: 'u1' }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { role: 'officer', discordId: 'd9' };
  mocks.raid.mockResolvedValue({ id: 'r1' });
  mocks.user.mockResolvedValue({ id: 'u1' });
  mocks.remove.mockResolvedValue({ ok: true, removed: true });
  mocks.removeBoth.mockResolvedValue({ kind: 'results', results: [
    { raidId: 'r1', name: 'Tuesday', startsAt: '2099-06-01T20:00:00.000Z', outcome: 'saved', reason: null, message: null },
    { raidId: 'r2', name: 'Thursday', startsAt: '2099-06-03T20:00:00.000Z', outcome: 'unchanged', reason: null, message: null },
  ] });
});

describe('DELETE /api/raids/[id]/signups/[userId]', () => {
  it('removes the member for an officer', async () => {
    const res = await remove();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ raidId: 'r1', userId: 'u1', removed: true });
    expect(mocks.remove).toHaveBeenCalledWith('tx', { raidId: 'r1', userId: 'u1' });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('says nothing was removed when the member had nothing on the raid', async () => {
    mocks.remove.mockResolvedValue({ ok: true, removed: false });
    expect(await (await remove()).json()).toEqual({ raidId: 'r1', userId: 'u1', removed: false });
  });

  it.each([['member'], ['social']])('refuses a %s', async (role) => {
    mocks.session = { role, discordId: 'd1' };
    expect((await remove()).status).toBe(403);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('refuses a signed-out request', async () => {
    mocks.session = null;
    expect((await remove()).status).toBe(401);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown raid or member', async () => {
    mocks.raid.mockResolvedValueOnce(null);
    expect((await remove()).status).toBe(404);
    mocks.user.mockResolvedValueOnce(null);
    expect((await remove()).status).toBe(404);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("passes on the refusal for a raid that's over", async () => {
    mocks.remove.mockResolvedValue({ ok: false, status: 409, reason: 'This raid is over.' });
    const res = await remove();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This raid is over.' });
  });

  it('removes from both linked nights only when bothNights is true', async () => {
    const res = await remove('?bothNights=true');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [
      { raidId: 'r1', name: 'Tuesday', startsAt: '2099-06-01T20:00:00.000Z', outcome: 'saved', reason: null, message: null },
      { raidId: 'r2', name: 'Thursday', startsAt: '2099-06-03T20:00:00.000Z', outcome: 'unchanged', reason: null, message: null },
    ] });
    expect(mocks.removeBoth).toHaveBeenCalledWith({ raidId: 'r1', userId: 'u1' });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('keeps a non-true bothNights query as a single-night removal', async () => {
    await remove('?bothNights=false');
    await remove('?bothNights=yes');
    expect(mocks.removeBoth).not.toHaveBeenCalled();
    expect(mocks.remove).toHaveBeenCalledTimes(2);
  });

  it('maps a no-longer-linked raid to the specified error', async () => {
    mocks.removeBoth.mockResolvedValue({ kind: 'not_linked' });
    const res = await remove('?bothNights=true');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This raid is no longer linked. Remove them from this night only.' });
  });

  it('preserves 404s for a missing member or raid before pair removal', async () => {
    mocks.raid.mockResolvedValueOnce(null);
    expect((await remove('?bothNights=true')).status).toBe(404);
    mocks.user.mockResolvedValueOnce(null);
    expect((await remove('?bothNights=true')).status).toBe(404);
    expect(mocks.removeBoth).not.toHaveBeenCalled();
  });
});
