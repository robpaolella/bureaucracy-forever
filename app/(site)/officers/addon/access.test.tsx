import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ session: { role: 'member', discordId: 'lead' } as { role: string; discordId: string } | null, user: vi.fn(), keys: vi.fn(), enabled: true }));
vi.mock('@/lib/session', () => ({ getSession: async () => m.session }));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: m.user } } }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => m.enabled }));
vi.mock('@/lib/helper-keys', () => ({ listHelperKeys: m.keys }));
vi.mock('@/lib/addon-release', () => ({ getAddonRelease: async () => ({ status: 'none' }), getHelperRelease: async () => ({ status: 'none' }) }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('404'); } }));
import AddonPage from './page';

beforeEach(() => {
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-lead-role');
  m.enabled = true;
  m.session = { role: 'member', discordId: 'lead' };
  m.user.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
  m.keys.mockClear().mockResolvedValue({ ok: true, keys: [] });
});

it('opens the existing page for a Raid Lead and an officer', async () => {
  expect(await AddonPage()).toBeTruthy();
  expect(m.keys).toHaveBeenCalledWith(m.session);
  m.session = { role: 'officer', discordId: 'officer' };
  expect(await AddonPage()).toBeTruthy();
});

it('returns 404 before listing keys for a raider, social, signed-out user or disabled feature', async () => {
  m.user.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
  await expect(AddonPage()).rejects.toThrow('404');
  m.session = { role: 'social', discordId: 'social' };
  await expect(AddonPage()).rejects.toThrow('404');
  m.session = null;
  await expect(AddonPage()).rejects.toThrow('404');
  m.session = { role: 'officer', discordId: 'officer' };
  m.enabled = false;
  await expect(AddonPage()).rejects.toThrow('404');
  expect(m.keys).not.toHaveBeenCalled();
});
