import { beforeEach, describe, expect, it, vi } from 'vitest';

type Session = { role: 'social' | 'member' | 'officer'; discordId: string; templateAdmin?: boolean };
const mocks = vi.hoisted(() => ({
  session: null as unknown,
  loot: true,
  /** The stored-user lookup the helper makes; every other database call is recorded in `reads`. */
  storedUser: vi.fn(),
  reads: [] as string[],
  load: vi.fn(), loadInbox: vi.fn(), markRead: vi.fn(),
  availability: vi.fn(), needs: vi.fn(), helperKeys: vi.fn(),
}));
class NotFound extends Error {}
const model = (name: string) => new Proxy({}, { get: (_t, method: string) => (...args: unknown[]) => {
  if (name === 'user' && method === 'findUnique') return mocks.storedUser(...args);
  mocks.reads.push(`${name}.${method}`);
  return Promise.resolve([]);
} });

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ notFound: () => { throw new NotFound(); } }));
vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('next/link', () => ({ default: () => null }));
vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/db', () => ({ db: new Proxy({}, { get: (_t, name: string) => model(name) }) }));
vi.mock('@/lib/flags', () => ({ lootEnabled: () => mocks.loot }));
vi.mock('@/lib/applications-data', () => ({ loadApplication: mocks.load, loadInbox: mocks.loadInbox, markRead: mocks.markRead }));
vi.mock('@/lib/roster-availability', () => ({ getRosterAvailability: mocks.availability }));
vi.mock('@/lib/class-needs-data', () => ({ getAllNeedRows: mocks.needs }));
vi.mock('@/lib/helper-keys', () => ({ listHelperKeys: mocks.helperKeys }));
vi.mock('@/lib/addon-release', () => ({ getAddonRelease: vi.fn(), getHelperRelease: vi.fn() }));
vi.mock('@/lib/loot-load', () => ({ lootLoadHistory: vi.fn(async () => { mocks.reads.push('lootLoadHistory'); return []; }) }));
vi.mock('@/lib/loot-blocks', () => ({ blockedItemIds: vi.fn(async () => { mocks.reads.push('blockedItemIds'); return []; }), winLimits: vi.fn(async () => { mocks.reads.push('winLimits'); return []; }) }));
vi.mock('@/components/applications/ApplicationView', () => ({ ApplicationView: () => null }));
vi.mock('@/components/applications/Inbox', () => ({ Inbox: () => null }));
vi.mock('@/components/heatmap/OfficerAvailability', () => ({ OfficerAvailability: () => null }));
vi.mock('@/components/needs/NeedsEditor', () => ({ NeedsEditor: () => null }));
vi.mock('@/components/planner/RaidPlanner', () => ({ RaidPlanner: () => null }));
vi.mock('@/components/roster/RosterEditor', () => ({ RosterEditor: () => null }));
vi.mock('@/components/loot/LootTableEditor', () => ({ LootTableEditor: () => null }));
vi.mock('@/components/addon/GetAddon', () => ({ GetAddon: () => null }));
vi.mock('@/components/addon/GetHelper', () => ({ GetHelper: () => null }));
vi.mock('@/components/addon/HelperKeys', () => ({ HelperKeys: () => null }));
vi.mock('@/components/addon/copy', () => ({ ADDON_HEAD: { title: 'Add-on', eyebrow: '', lede: '' } }));
vi.mock('@/components/ui', () => ({ ToastHost: () => null, Button: () => null }));

import AvailabilityPage from '@/app/(site)/officers/availability/page';
import NeedsPage from '@/app/(site)/officers/needs/page';
import ApplicationsPage from '@/app/(site)/officers/applications/page';
import ApplicationPage, { generateMetadata as applicationMetadata } from '@/app/(site)/officers/applications/[id]/page';
import RaidsPage from '@/app/(site)/officers/raids/page';
import RosterPage from '@/app/(site)/officers/roster/page';
import LootPage from '@/app/(site)/officers/loot/page';
import LootTablePage from '@/app/(site)/officers/loot/[templateId]/page';
import AddonPage from '@/app/(site)/officers/addon/page';

const params = { params: Promise.resolve({ id: 'app', templateId: 't1' }) };
const search = { searchParams: Promise.resolve({}) };
const RAID_LEAD = { role: 'member', discordId: '1', templateAdmin: false } as Session;
const OFFICER = { role: 'officer', discordId: '9', templateAdmin: true } as Session;

/** Each page with the loaders it must not reach before it knows the viewer may see it. */
const pages: [string, () => Promise<unknown>, () => string[]][] = [
  ['availability', () => AvailabilityPage(), () => mocks.availability.mock.calls.length ? ['availability'] : []],
  ['needs', () => NeedsPage(), () => mocks.needs.mock.calls.length ? ['needs'] : []],
  ['applications', () => ApplicationsPage(search), () => mocks.loadInbox.mock.calls.length ? ['inbox'] : []],
  ['application', () => ApplicationPage(params), () => mocks.load.mock.calls.length ? ['application'] : []],
  ['raids', () => RaidsPage(), () => []],
  ['roster', () => RosterPage(), () => []],
  ['loot', () => LootPage(), () => []],
  ['loot table', () => LootTablePage(params), () => []],
  ['addon', () => AddonPage(), () => mocks.helperKeys.mock.calls.length ? ['helperKeys'] : []],
];

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
  vi.clearAllMocks();
  mocks.reads.length = 0;
  mocks.loot = true;
  mocks.session = null;
  mocks.storedUser.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
  mocks.availability.mockResolvedValue([{ name: 'Sample One', wowClass: 'priest', role: 'healer', slots: null }]);
  mocks.needs.mockResolvedValue([]);
  mocks.loadInbox.mockResolvedValue([]);
  mocks.load.mockResolvedValue({ id: 'app', unread: false, discordName: 'Sample Applicant', discordThreadId: null, interview: { status: 'BOOKED' } });
  mocks.helperKeys.mockResolvedValue({ ok: false });
});

describe('officer pages deny before they read anything', () => {
  const denied: [string, unknown, () => void][] = [
    ['a logged-out visitor', null, () => {}],
    ['a social', { role: 'social', discordId: '3' }, () => {}],
    ['a plain member (Raider)', RAID_LEAD, () => mocks.storedUser.mockResolvedValue({ rank: 'RAIDER', inGuild: true })],
    ['a Raid Lead who left the guild', RAID_LEAD, () => mocks.storedUser.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: false })],
    ['a member missing from the roster', RAID_LEAD, () => mocks.storedUser.mockResolvedValue(null)],
    ['a Raid Lead when the Raid Lead role is not configured', RAID_LEAD, () => { vi.stubEnv('DISCORD_ROLE_RAID_LEAD', ''); }],
  ];

  describe.each(denied)('for %s', (_who, session, setup) => {
    it.each(pages)('%s page answers not found with no data read', async (_name, render, loaded) => {
      setup();
      mocks.session = session;
      await expect(render()).rejects.toBeInstanceOf(NotFound);
      expect(loaded()).toEqual([]);
      expect(mocks.reads).toEqual([]);
    });

    it('gives the application title no applicant name', async () => {
      setup();
      mocks.session = session;
      expect(await applicationMetadata(params)).toEqual({ title: 'Application', robots: { index: false, follow: false } });
      expect(mocks.load).not.toHaveBeenCalled();
    });
  });

  it('opens the add-on page for a Raid Lead with loot on', async () => {
    mocks.session = RAID_LEAD;
    mocks.helperKeys.mockResolvedValue({ ok: true, keys: [] });
    await expect(AddonPage()).resolves.toBeTruthy();
    expect(mocks.helperKeys).toHaveBeenCalledWith(RAID_LEAD);
  });

  it.each([['loot', () => LootPage()], ['loot table', () => LootTablePage(params)]])('hides the %s page while loot is off, even from an officer', async (_n, render) => {
    mocks.loot = false;
    mocks.session = OFFICER;
    await expect(render()).rejects.toBeInstanceOf(NotFound);
    expect(mocks.reads).toEqual([]);
  });
});

describe('a Raid Lead on the officer pages', () => {
  beforeEach(() => { mocks.session = RAID_LEAD; });

  it('sees availability, with the roster counted from the loader', async () => {
    const page = (await AvailabilityPage()) as { props: Record<string, unknown> };
    expect(page.props).toMatchObject({ memberCount: 1, submitted: 0, notSubmitted: [{ name: 'Sample One' }] });
  });

  it('sees class needs', async () => {
    await NeedsPage();
    expect(mocks.needs).toHaveBeenCalledTimes(1);
  });

  it('sees an application and its interview, but cannot decide it', async () => {
    const page = (await ApplicationPage(params)) as { props: { children: unknown } };
    const html = JSON.stringify(page);
    expect(html).toContain('BOOKED');
    expect(html).toContain('"canDecide":false');
  });

  it('sees the application inbox, undecidable too', async () => {
    mocks.loadInbox.mockResolvedValue([{ id: 'app', unread: false }]);
    expect(JSON.stringify(await ApplicationsPage(search))).toContain('"canDecide":false');
    expect(mocks.load).toHaveBeenCalledWith('app');
  });

  it.each([['raids', () => RaidsPage()], ['roster', () => RosterPage()], ['loot', () => LootPage()]])('opens the %s page', async (_n, render) => {
    await expect(render()).resolves.toBeTruthy();
  });

  it('gets the applicant name in the title', async () => {
    expect((await applicationMetadata(params)).title).toBe('Sample Applicant');
  });
});

describe('an officer on the officer pages', () => {
  beforeEach(() => { mocks.session = OFFICER; });

  it('decides applications and is never checked against the roster', async () => {
    mocks.loadInbox.mockResolvedValue([{ id: 'app', unread: false }]);
    expect(JSON.stringify(await ApplicationPage(params))).toContain('"canDecide":true');
    expect(JSON.stringify(await ApplicationsPage({ searchParams: Promise.resolve({ id: 'app' }) }))).toContain('"canDecide":true');
    expect(mocks.storedUser).not.toHaveBeenCalled();
  });

  it('gets the applicant name in the title', async () => {
    expect((await applicationMetadata(params)).title).toBe('Sample Applicant');
  });
});
