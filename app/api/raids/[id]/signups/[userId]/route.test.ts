import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: { role: 'officer', discordId: 'd9' } as { role: string; discordId: string } | null,
  raid: vi.fn(),
  user: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/outbox', () => ({ enqueue: vi.fn() }));
vi.mock('@/lib/character-switch', () => ({ moveSignup: vi.fn(), removeSignup: mocks.remove }));
vi.mock('@/lib/db', () => ({
  db: { raid: { findUnique: mocks.raid }, user: { findUnique: mocks.user }, $transaction: (run: (tx: unknown) => unknown) => run('tx') },
}));

import { DELETE } from './route';

const remove = () => DELETE(new Request('https://example.test', { method: 'DELETE' }), { params: Promise.resolve({ id: 'r1', userId: 'u1' }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session = { role: 'officer', discordId: 'd9' };
  mocks.raid.mockResolvedValue({ id: 'r1' });
  mocks.user.mockResolvedValue({ id: 'u1' });
  mocks.remove.mockResolvedValue({ ok: true, removed: true });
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
});
