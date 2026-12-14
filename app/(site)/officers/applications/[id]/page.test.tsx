import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: null as { role: string; discordId?: string } | null, load: vi.fn(), user: vi.fn() }));
class NotFound extends Error {}
vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ notFound: () => { throw new NotFound(); } }));
vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('next/link', () => ({ default: () => null }));
vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/db', () => ({ db: { user: { findUnique: mocks.user } } }));
vi.mock('@/lib/applications-data', () => ({ loadApplication: mocks.load, markRead: vi.fn() }));
vi.mock('@/components/applications/ApplicationView', () => ({ ApplicationView: () => null }));
import ApplicationPage, { generateMetadata } from './page';

const params = { params: Promise.resolve({ id: 'app' }) };
const application = { id: 'app', unread: false, discordName: 'Sample Applicant', discordThreadId: null, interview: { status: 'BOOKED' } };
const raidLead = { role: 'member', discordId: '1' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
  mocks.user.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
  mocks.load.mockResolvedValue(application);
});

describe('officer application page', () => {
  it.each([null, { role: 'social', discordId: '3' }, { role: 'guest' }])('gives %j the not-found page and reads no application or interview', async (session) => {
    mocks.session = session;
    await expect(ApplicationPage(params)).rejects.toBeInstanceOf(NotFound);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(await generateMetadata(params)).toMatchObject({ title: 'Application' });
  });

  it.each([
    ['a Raider', { rank: 'RAIDER', inGuild: true }],
    ['a Raid Lead who left the guild', { rank: 'RAID_LEAD', inGuild: false }],
    ['an unknown member', null],
  ])('gives %s the not-found page and no applicant name', async (_who, stored) => {
    mocks.session = raidLead;
    mocks.user.mockResolvedValue(stored);
    await expect(ApplicationPage(params)).rejects.toBeInstanceOf(NotFound);
    expect(mocks.load).not.toHaveBeenCalled();
    expect((await generateMetadata(params)).title).toBe('Application');
  });

  it('gives a Raid Lead the not-found page when the Raid Lead role is not configured', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    mocks.session = raidLead;
    await expect(ApplicationPage(params)).rejects.toBeInstanceOf(NotFound);
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it('shows an officer the application with its interview and the decision bar', async () => {
    mocks.session = { role: 'officer', discordId: '9' };
    const page = JSON.stringify(await ApplicationPage(params));
    expect(page).toContain('BOOKED');
    expect(page).toContain('"canDecide":true');
    expect(mocks.user).not.toHaveBeenCalled();
    expect((await generateMetadata(params)).title).toBe('Sample Applicant');
  });

  it('shows a Raid Lead the application and interview read-only', async () => {
    mocks.session = raidLead;
    const page = JSON.stringify(await ApplicationPage(params));
    expect(page).toContain('BOOKED');
    expect(page).toContain('"canDecide":false');
    expect((await generateMetadata(params)).title).toBe('Sample Applicant');
  });
});
