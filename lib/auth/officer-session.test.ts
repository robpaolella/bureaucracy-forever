import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ auth: vi.fn(), cookie: vi.fn(), user: vi.fn(), count: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('react', () => ({ cache: (fn: unknown) => fn }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: m.cookie }) }));
vi.mock('@/auth', () => ({ auth: m.auth }));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: m.user }, availability: { count: async () => 1 }, application: { count: m.count } } }));
import { getSession } from '@/lib/session';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-role');
  m.auth.mockResolvedValue({ user: { id: '1', role: 'member', name: 'Sample Lead' } });
  m.cookie.mockReturnValue({ value: 'raid-lead' });
  m.user.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
  m.count.mockResolvedValue(3);
});
afterEach(() => vi.unstubAllEnvs());
it.each([false, true])('enriches the real/dev (%s) navigation from the stored rank, not session rank', async (dev) => {
  if (dev) m.auth.mockResolvedValue(null);
  expect(await getSession()).toMatchObject({ role: 'member', officerAccess: true, pendingApplications: 3 });
  m.user.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
  expect(await getSession()).toMatchObject({ officerAccess: false, pendingApplications: 0 });
});
it('hides the nav and count when the setting is missing or the roster is unavailable', async () => {
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
  expect(await getSession()).toMatchObject({ officerAccess: false, pendingApplications: 0 });
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-role');
  m.user.mockRejectedValue(new Error('Roster unavailable'));
  expect(await getSession()).toMatchObject({ officerAccess: false, pendingApplications: 0 });
  expect(m.count).not.toHaveBeenCalled();
});
it('preserves officer navigation and count without a roster read', async () => {
  m.auth.mockResolvedValue({ user: { id: '9', role: 'officer' } });
  expect(await getSession()).toMatchObject({ officerAccess: true, pendingApplications: 3 });
  expect(m.user).not.toHaveBeenCalled();
});
