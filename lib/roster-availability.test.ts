import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ users: [] as Record<string, unknown>[] }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ unstable_cache: (fn: unknown) => fn }));
// A tiny stand-in for Prisma that honours the filters the roster query sets.
vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findMany: async ({ where }: { where: { inGuild?: boolean; rank?: { in: string[] }; availability?: null } }) =>
        m.users.filter(
          (u) =>
            (where.inGuild === undefined || u.inGuild === where.inGuild) &&
            (!where.rank || where.rank.in.includes(u.rank as string)) &&
            (where.availability !== null || u.availability === null),
        ),
    },
  },
}));
import { getRosterAvailability, loadNotSubmitted } from './roster-availability';

const user = (discordName: string, over: Record<string, unknown> = {}) => ({
  discordId: `id-${discordName}`, discordName, role: 'MEMBER', rank: 'RAIDER', inGuild: true, timezone: null, availability: null, characters: [], ...over,
});
beforeEach(() => {
  m.users = [
    user('Here'),
    user('Left', { inGuild: false }),
    user('Social', { rank: 'SOCIAL' }),
    user('SocialSubmitted', { rank: 'SOCIAL', availability: { timezone: 'UTC', slots: {} } }),
    user('Trial', { rank: 'TRIAL' }),
    user('Officer', { rank: 'OFFICER', role: 'OFFICER' }),
    user('Lead', { rank: 'RAID_LEAD' }),
    user('HereSubmitted', { availability: { timezone: 'UTC', slots: {} } }),
    user('LeftSubmitted', { inGuild: false, availability: { timezone: 'UTC', slots: {} } }),
  ];
});

it('names only in-guild raiding-rank members who have not submitted', async () => {
  expect((await loadNotSubmitted()).map((u) => u.discordName)).toEqual(['Here', 'Trial', 'Officer', 'Lead']);
});
it('counts only in-guild raiding-rank members on the roster', async () => {
  expect((await getRosterAvailability()).map((u) => u.name)).toEqual(['Here', 'Trial', 'Officer', 'Lead', 'HereSubmitted']);
});
it('is empty when everyone left', async () => {
  m.users = [user('Left', { inGuild: false })];
  expect(await getRosterAvailability()).toEqual([]);
  expect(await loadNotSubmitted()).toEqual([]);
});
