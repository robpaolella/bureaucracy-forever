import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: { role: 'member', discordId: 'd2' }, user: vi.fn(), switchCharacter: vi.fn() }));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: mocks.user } } }));
vi.mock('@/lib/character-switch', () => ({ switchCharacter: mocks.switchCharacter }));

import { PUT } from './route';

const put = (body: Record<string, unknown>) => PUT(new Request('https://example.test', { method: 'PUT', body: JSON.stringify({ characterId: 'c1', ...body }) }), { params: Promise.resolve({ id: 'r1' }) });
const sent = () => mocks.switchCharacter.mock.lastCall?.[0];

describe('PUT /api/raids/[id]/signup/character for a Raid Lead', () => {
  beforeEach(() => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    mocks.session = { role: 'member', discordId: 'd2' };
    mocks.user.mockReset().mockImplementation(async (args: { select: { rank?: boolean }; where: { id?: string } }) => (args.select.rank ? { rank: 'RAID_LEAD', inGuild: true } : { id: args.where.id ?? 'u2', discordId: args.where.id ? 'd9' : 'd2' }));
    mocks.switchCharacter.mockReset().mockResolvedValue({ ok: true, character: { id: 'c1' }, removed: [], role: 'healer', roleChosen: false, place: 'ROSTER', placement: null });
  });

  it('chooses another member\'s character as an officer, with the override and no go-ahead', async () => {
    expect((await put({ forUserId: 'u9' })).status).toBe(200);
    expect(sent()).toMatchObject({ userId: 'u9', actor: { role: 'officer' }, officerOverride: true, goAhead: undefined });
  });

  it('keeps their own switch a member\'s: no override, and their own go-ahead', async () => {
    expect((await put({ confirm: true })).status).toBe(200);
    expect(sent()).toMatchObject({ userId: 'u2', actor: { role: 'member' }, officerOverride: false, goAhead: { confirmed: true } });
  });

  it('refuses a raider choosing for someone else', async () => {
    mocks.user.mockImplementation(async () => ({ rank: 'RAIDER', inGuild: true }));
    expect((await put({ forUserId: 'u9' })).status).toBe(403);
    expect(mocks.switchCharacter).not.toHaveBeenCalled();
  });
});
