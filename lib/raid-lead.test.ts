import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@/lib/db', () => ({ db: {} }));
import { storedUserHasOfficerAccess } from './raid-lead';

afterEach(() => vi.unstubAllEnvs());

it('applies the stored-user rule without a second database connection', () => {
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-lead-role');
  const lead = { role: 'MEMBER', rank: 'RAID_LEAD', inGuild: true };
  expect(storedUserHasOfficerAccess(lead)).toBe(true);
  for (const user of [null, { ...lead, role: 'SOCIAL' }, { ...lead, rank: 'RAIDER' }, { ...lead, inGuild: false }]) {
    expect(storedUserHasOfficerAccess(user)).toBe(false);
  }
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
  expect(storedUserHasOfficerAccess(lead)).toBe(false);
  expect(storedUserHasOfficerAccess({ role: 'OFFICER', rank: 'OFFICER', inGuild: false })).toBe(true);
});
