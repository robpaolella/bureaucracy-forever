import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: mocks.findUnique } } }));
import { canAccessOfficerArea, canScheduleRaids, canStoredUserAccessOfficerArea } from '@/lib/raid-lead';

const RAID_LEAD_ROLE = '200000000000000006';
beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', RAID_LEAD_ROLE);
  mocks.findUnique.mockReset();
});

describe('canAccessOfficerArea (a session)', () => {
  const as = (role: 'social' | 'member' | 'officer') => ({ role, discordId: '1' });

  it('denies a missing session without reading the roster', async () => {
    expect(await canAccessOfficerArea(null)).toBe(false);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('lets an officer in on the session role alone, even without the Raid Lead setting', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    expect(await canAccessOfficerArea(as('officer'))).toBe(true);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('lets a member in when the stored user is a Raid Lead still in the guild, reading rank and guild fresh', async () => {
    mocks.findUnique.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect(await canAccessOfficerArea(as('member'))).toBe(true);
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { discordId: '1' }, select: { rank: true, inGuild: true } });
  });

  it.each(['RAIDER', 'TRIAL', 'SOCIAL', 'OFFICER'])('denies a member whose stored rank is %s', async (rank) => {
    mocks.findUnique.mockResolvedValue({ rank, inGuild: true });
    expect(await canAccessOfficerArea(as('member'))).toBe(false);
  });

  it('denies a Raid Lead who left the guild, and an unknown member', async () => {
    mocks.findUnique.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: false });
    expect(await canAccessOfficerArea(as('member'))).toBe(false);
    mocks.findUnique.mockResolvedValue(null);
    expect(await canAccessOfficerArea(as('member'))).toBe(false);
  });

  it('denies a Raid Lead when the Raid Lead role is not configured, without a lookup', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    mocks.findUnique.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect(await canAccessOfficerArea(as('member'))).toBe(false);
    vi.unstubAllEnvs();
    delete process.env.DISCORD_ROLE_RAID_LEAD;
    expect(await canAccessOfficerArea(as('member'))).toBe(false);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('denies a social session even when the stored row says Raid Lead', async () => {
    mocks.findUnique.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
    expect(await canAccessOfficerArea(as('social'))).toBe(false);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it('follows the stored row each call: a rank taken away loses access on the next check', async () => {
    mocks.findUnique.mockResolvedValueOnce({ rank: 'RAID_LEAD', inGuild: true }).mockResolvedValueOnce({ rank: 'RAIDER', inGuild: true });
    expect(await canAccessOfficerArea(as('member'))).toBe(true);
    expect(await canAccessOfficerArea(as('member'))).toBe(false);
  });

  it('surfaces a database failure instead of granting access', async () => {
    mocks.findUnique.mockRejectedValue(new Error('down'));
    await expect(canAccessOfficerArea(as('member'))).rejects.toThrow('down');
  });

  it('is what canScheduleRaids means', () => {
    expect(canScheduleRaids).toBe(canAccessOfficerArea);
  });
});

describe('canStoredUserAccessOfficerArea (a Discord id)', () => {
  const stored = (row: Record<string, unknown> | null) => mocks.findUnique.mockResolvedValue(row);

  it('rereads role, rank and guild membership', async () => {
    stored({ role: 'MEMBER', rank: 'RAID_LEAD', inGuild: true });
    expect(await canStoredUserAccessOfficerArea('7')).toBe(true);
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { discordId: '7' }, select: { role: true, rank: true, inGuild: true } });
  });

  it('lets a stored officer in without the Raid Lead setting', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    stored({ role: 'OFFICER', rank: 'OFFICER', inGuild: true });
    expect(await canStoredUserAccessOfficerArea('7')).toBe(true);
  });

  it.each([
    ['a Raider', { role: 'MEMBER', rank: 'RAIDER', inGuild: true }],
    ['a Raid Lead who left the guild', { role: 'MEMBER', rank: 'RAID_LEAD', inGuild: false }],
    ['a social with a stale Raid Lead rank', { role: 'SOCIAL', rank: 'RAID_LEAD', inGuild: true }],
    ['an unknown user', null],
  ])('denies %s', async (_name, row) => {
    stored(row);
    expect(await canStoredUserAccessOfficerArea('7')).toBe(false);
  });

  it('denies a Raid Lead when the Raid Lead role is not configured', async () => {
    delete process.env.DISCORD_ROLE_RAID_LEAD;
    stored({ role: 'MEMBER', rank: 'RAID_LEAD', inGuild: true });
    expect(await canStoredUserAccessOfficerArea('7')).toBe(false);
  });
});
