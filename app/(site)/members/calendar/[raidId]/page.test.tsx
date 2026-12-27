import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ session: null as null | { discordId: string; role: string }, raid: vi.fn(), user: vi.fn(), characters: vi.fn(), reserves: vi.fn(), roster: vi.fn(), logReserves: vi.fn() }));
class NotFound extends Error {}
vi.mock('next/navigation', () => ({ notFound: () => { throw new NotFound(); }, useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));
vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/db', () => ({ db: { raid: { findUnique: mocks.raid }, user: { findUnique: mocks.user, findMany: async () => [] }, character: { findMany: mocks.characters }, reserve: { groupBy: mocks.reserves } } }));
vi.mock('@/lib/raid-cards', () => ({ loadActiveTemplates: async () => [] }));
vi.mock('@/components/raid/RosterByRole', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/components/raid/RosterByRole')>();
  return { ...original, RosterByRole: (props: Parameters<typeof original.RosterByRole>[0]) => {
    mocks.roster(props);
    return <original.RosterByRole {...props} />;
  } };
});
vi.mock('@/lib/loot-data', () => ({ loadLootTable: async () => ({ items: {}, bosses: [], winLimits: {} }), loadActiveReserves: async (_id: string, opts?: { stored?: boolean }) => (opts?.stored ? [{ userId: 'other-night' }, { userId: 'tonight' }] : [{ userId: 'tonight' }]), loadReserveTargets: async () => null, loadAwards: async () => [], loadLootLogContext: async () => ({ candidates: [], raidAwards: [], hrAwards: [] }) }));
vi.mock('@/components/loot/LootLog', () => ({ LootLog: (props: { reserves: unknown }) => { mocks.logReserves(props.reserves); return <div>Loot log access</div>; } }));
import RaidDetailPage, { generateMetadata } from './page';

afterEach(() => vi.unstubAllEnvs());

const params = () => Promise.resolve({ raidId: 'raid-1' });
beforeEach(() => { vi.clearAllMocks(); mocks.raid.mockResolvedValue(null); mocks.user.mockResolvedValue(null); mocks.characters.mockResolvedValue([]); mocks.reserves.mockResolvedValue([]); });

it.each([null, 'social'])('gives %s the not-found page and title before reading the raid', async (role) => {
  mocks.session = role ? { discordId: 'viewer', role } : null;
  await expect(RaidDetailPage({ params: params(), searchParams: Promise.resolve({}) })).rejects.toBeInstanceOf(NotFound);
  await expect(generateMetadata({ params: params() })).rejects.toBeInstanceOf(NotFound);
  expect(mocks.raid).not.toHaveBeenCalled();
  expect(mocks.user).not.toHaveBeenCalled();
});

it.each(['member', 'officer'])('reads the raid for a %s', async (role) => {
  mocks.session = { discordId: 'viewer', role };
  mocks.raid.mockResolvedValue({ name: 'Molten Core' });
  expect(await generateMetadata({ params: params() })).toMatchObject({ title: 'Molten Core' });
  // No such raid: the page reads it, then gives the 404 a missing raid gets.
  mocks.raid.mockResolvedValue(null);
  await expect(RaidDetailPage({ params: params(), searchParams: Promise.resolve({}) })).rejects.toBeInstanceOf(NotFound);
  expect(mocks.raid).toHaveBeenCalledTimes(2);
});

const char = (id: string, name: string, raidRole: string) => ({ id, name, class: 'PRIEST', spec: 'Holy', raidRole, level: 60, levelCheckedAt: new Date() });
const signup = (n: number, over: Record<string, unknown> = {}, raidRole = 'HEALER') => ({
  userId: `u${n}`, response: 'ACCEPT', standing: 'ROSTER', attended: null, queuedAt: new Date(`2030-01-01T0${n}:00:00Z`), movedOffAt: null, source: 'WEB', reason: null, updatedAt: new Date('2030-01-01T00:00:00Z'),
  character: char(`c${n}`, `Healer ${n}`, raidRole), user: { discordId: `d${n}`, discordName: `member${n}`, rank: 'RAIDER', characters: [] }, setBy: null, ...over,
});
const pageRaid = (over: Record<string, unknown> = {}) => ({
  id: 'raid-1', name: 'Onyxia', startsAt: new Date('2099-01-02T02:00:00Z'), durationMin: 180, notes: null, cancelledAt: null, cancelReason: null, requirements: { tank: 0, healer: 2, dps: 0 },
  status: 'SCHEDULED', locksAt: new Date('2099-01-02T00:00:00Z'), discordThreadId: null, seriesId: null, templateId: null, reservesAllowed: true, titleAddition: null, lockInHours: 24, lockedInAt: null,
  template: null, core: [], signups: [], ...over,
});
const render = async () => renderToStaticMarkup(await RaidDetailPage({ params: params(), searchParams: Promise.resolve({}) }));
const viewer = (n: number, role = 'member') => { mocks.session = { discordId: `d${n}`, role }; };

it('gives a Raid Lead the planner controls, and removes them when the setting is absent', async () => {
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'lead-role');
  viewer(9);
  mocks.user.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true, characters: [] });
  mocks.raid.mockResolvedValue(pageRaid());
  expect(await render()).toContain('Officer actions');
  expect(await render()).toContain('Manage sign-ups');
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
  expect(await render()).not.toContain('Officer actions');
});

it('gives the loot log only this night\'s holders, not the officer\'s full stored list', async () => {
  vi.stubEnv('LOOT_ENABLED', '1');
  viewer(9, 'officer');
  mocks.raid.mockResolvedValue(pageRaid({ templateId: 'tier' }));
  await render();
  expect(mocks.logReserves).toHaveBeenLastCalledWith([{ userId: 'tonight' }]);
});

it('shows the existing loot log for Raid Leads and officers, never for ordinary raiders', async () => {
  vi.stubEnv('LOOT_ENABLED', '1');
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'lead-role');
  viewer(9);
  mocks.user.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true, characters: [] });
  mocks.raid.mockResolvedValue(pageRaid({ templateId: 'tier' }));
  expect(await render()).toContain('Loot log access');
  mocks.user.mockResolvedValue({ rank: 'RAIDER', inGuild: true, characters: [] });
  expect(await render()).not.toContain('Loot log access');
  viewer(9, 'officer');
  expect(await render()).toContain('Loot log access');
});

it('shows a member on stand-by their place, the stand-by card without its order, and no Bench', async () => {
  viewer(3);
  mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1), signup(2), signup(3, { standing: 'BENCH' }), signup(4, { standing: 'BENCH', queuedAt: new Date('2030-01-01T01:00:00Z') })] }));
  const html = await render();
  expect(html).toContain('Healers are full. You&#x27;re on stand-by; we&#x27;ll message you if a slot opens.');
  expect(html).toContain('2 of 2 accepted');
  expect(html).toContain('2 on stand-by');
  expect(html).not.toContain('Place 1');
  expect(html).not.toMatch(/bench/i);
  expect(html).not.toContain('Roster lock-in');
});

it('shows officers the stand-by order, and Nudge core members only while core members have not answered', async () => {
  viewer(9, 'officer');
  const base = { discordThreadId: 'thread', core: [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: char('c1', 'Healer 1', 'HEALER'), user: { discordId: 'd1', discordName: 'member1' } }], signups: [signup(2), signup(3, { standing: 'BENCH' })] };
  mocks.raid.mockResolvedValue(pageRaid(base));
  let html = await render();
  expect(html).toContain('Place 1');
  expect(html).toContain('Nudge core members');
  expect(html).toContain('1 core not answered');
  expect(html).toContain('Not answered');
  expect(html).toContain('Roster lock-in');
  // The held core slot and its answer are not Accepts: the box and the heading both read one of two.
  expect(html).toContain('1 of 2 accepted');
  expect(html).toContain('</span> accepted</span>');
  expect(html).toContain('1 core not answered</p>');
  mocks.raid.mockResolvedValue(pageRaid({ ...base, lockedInAt: new Date() }));
  html = await render();
  expect(html).not.toContain('Nudge core members');
  expect(html).toContain('Core slots nobody answered for have opened up.');
});

it.each([
  ['the lock-in time has passed but the tick has not run yet', { startsAt: new Date(Date.now() + 10 * 3_600_000), locksAt: new Date(Date.now() + 8 * 3_600_000) }],
  ['sign-ups closed by the clock before the tick flips the status', { startsAt: new Date(Date.now() + 1 * 3_600_000), locksAt: new Date(Date.now() - 3_600_000), lockInHours: 0 }],
])('hides Nudge core members when %s', async (_, over) => {
  viewer(9, 'officer');
  const core = [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: char('c1', 'Healer 1', 'HEALER'), user: { discordId: 'd1', discordName: 'member1' } }];
  mocks.raid.mockResolvedValue(pageRaid({ discordThreadId: 'thread', core, signups: [signup(2)], ...over }));
  expect(await render()).not.toContain('Nudge core members');
  mocks.raid.mockResolvedValue(pageRaid({ discordThreadId: 'thread', core, signups: [signup(2)] }));
  expect(await render()).toContain('Nudge core members');
});

it('says core not answered in neither the heading nor the summary once the lock-in time has passed, before the tick runs', async () => {
  viewer(9, 'officer');
  const core = [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: char('c1', 'Healer 1', 'HEALER'), user: { discordId: 'd1', discordName: 'member1' } }];
  mocks.raid.mockResolvedValue(pageRaid({ core, signups: [signup(2)] }));
  expect(await render()).toContain('1 core not answered');
  mocks.raid.mockResolvedValue(pageRaid({ core, signups: [signup(2)], startsAt: new Date(Date.now() + 10 * 3_600_000), locksAt: new Date(Date.now() + 8 * 3_600_000) }));
  expect(await render()).not.toContain('core not answered');
});

it('holds the core slot for a core member and says so', async () => {
  viewer(1);
  mocks.raid.mockResolvedValue(pageRaid({ core: [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: char('c1', 'Red Tape', 'HEALER'), user: { discordId: 'd1', discordName: 'member1' } }], signups: [signup(2)] }));
  const html = await render();
  expect(html).toContain('Your core slot with Red Tape is held for you until roster lock-in. Accept to keep it.');
  expect(html).toContain('1 of 2 accepted');
  expect(html).toContain('Core');
});

it('counts Accepts only: a Tentative is said apart, and a stand-by Tentative is in neither number', async () => {
  viewer(9);
  mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1), signup(2, { response: 'TENTATIVE' }), signup(3, { response: 'TENTATIVE', standing: 'BENCH' })] }));
  const html = await render();
  expect(html).toContain('1 of 2 accepted');
  expect(html).toContain('</span> accepted</span>');
  expect(html).toContain('1 tentative</p>');
  expect(html).toContain('1 tentative</span>');
  expect(html).not.toContain('2 tentative');
});

it('invites a member who has not answered to stand-by when every slot is taken', async () => {
  viewer(9);
  mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1), signup(2)] }));
  expect(await render()).toContain('Accept to join stand-by; we&#x27;ll message you if a slot opens.');
  mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1)] }));
  expect(await render()).not.toContain('Accept to join stand-by');
});

it('says nothing of place on a cancelled raid, and closed sign-ups read closed', async () => {
  viewer(3);
  mocks.raid.mockResolvedValue(pageRaid({ cancelledAt: new Date(), status: 'CANCELLED', signups: [signup(1), signup(2), signup(3, { standing: 'BENCH' })] }));
  expect(await render()).not.toContain('Healers are full');
  mocks.raid.mockResolvedValue(pageRaid({ status: 'LOCKED', signups: [signup(1), signup(2), signup(3, { standing: 'BENCH' })] }));
  const html = await render();
  expect(html).toContain('Sign-ups are closed');
  expect(html).toContain('Healers are full');
});

describe('linked night navigation', () => {
  it.each([
    [true, {}], [false, { status: 'LOCKED' }], [false, { status: 'DONE' }],
    [false, { locksAt: new Date(0) }], [false, { cancelledAt: new Date() }],
    [false, { startsAt: new Date(0) }],
  ])('shows Accept both nights only when the server says both are open (%s, %j)', async (open, over) => {
    viewer(1);
    const partner = pageRaid({ id: 'raid-2', ...over });
    mocks.raid.mockResolvedValueOnce(pageRaid({ followUp: partner })).mockResolvedValueOnce(partner);
    expect((await render()).includes('Accept both nights')).toBe(open);
  });

  it('shows both guild-date buttons, marks the current night, and labels a cancelled partner', async () => {
    viewer(1);
    mocks.raid.mockResolvedValue(pageRaid({ followUp: { id: 'raid-2', name: 'Onyxia — Sun Jan 3', startsAt: new Date('2099-01-04T04:00:00Z'), durationMin: 180, cancelledAt: new Date() } }));
    const html = await render();
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/members/calendar/raid-2"');
    expect(html).toContain('Cancelled');
  });

  it('marks an ended partner Finished and leaves a standalone raid unchanged', async () => {
    viewer(1);
    mocks.raid.mockResolvedValue(pageRaid({ followUp: { id: 'raid-2', name: 'Onyxia — Thu Jan 1', startsAt: new Date('2020-01-01T04:00:00Z'), durationMin: 180, cancelledAt: null } }));
    expect(await render()).toContain('Finished');
    mocks.raid.mockResolvedValue(pageRaid());
    const html = await render();
    expect(html).not.toContain('aria-label="Raid nights"');
  });
});

describe('the role a sign-up counts in (#716)', () => {
  // Sample Bark is a Druid healer whose sign-up chose Tank.
  const bark = (over: Record<string, unknown> = {}) => signup(1, { chosenRole: 'TANK', character: { ...char('c1', 'Sample Bark', 'HEALER'), class: 'DRUID', spec: 'Restoration' }, ...over });
  /** One role group of the roster, from its heading to the next heading. */
  const section = (html: string, heading: string) => {
    const start = html.indexOf(`>${heading}<span`);
    return html.slice(start, html.indexOf('<h3', start));
  };

  it('groups a chosen role under it and says so in the placement', async () => {
    viewer(1);
    mocks.raid.mockResolvedValue(pageRaid({ requirements: { tank: 1, healer: 1, dps: 0 }, signups: [bark()] }));
    const html = await render();
    expect(html).toContain('You&#x27;re on the roster as a Tank.');
    expect(section(html, 'Tank')).toContain('Sample Bark');
    expect(section(html, 'Healer')).not.toContain('Sample Bark');
  });

  it("an unanswered core hold counts in the core character's own role, whatever the sign-up chose", async () => {
    viewer(9, 'officer');
    const core = [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: { ...char('c1', 'Sample Bark', 'HEALER'), class: 'DRUID', spec: 'Restoration' }, user: { discordId: 'd1', discordName: 'member1' } }];
    mocks.raid.mockResolvedValue(pageRaid({ requirements: { tank: 1, healer: 1, dps: 0 }, core, signups: [bark({ response: null })] }));
    const html = await render();
    expect(section(html, 'Healer')).toContain('Sample Bark');
    expect(section(html, 'Tank')).not.toContain('Sample Bark');
  });

  it('shows officers Healers over by 1 when a core member who answered as Tank withdraws after their Healer slot was filled (#717)', async () => {
    viewer(9, 'officer');
    const core = [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: { ...char('c1', 'Sample Bark', 'HEALER'), class: 'DRUID', spec: 'Restoration' }, user: { discordId: 'd1', discordName: 'member1' } }];
    mocks.raid.mockResolvedValue(pageRaid({ requirements: { tank: 1, healer: 1, dps: 0 }, core, signups: [bark({ response: null }), signup(2)] }));
    const healers = section(await render(), 'Healer');
    expect(healers).toContain('Sample Bark');
    expect(healers).toContain('Healer 2');
    expect(healers).toContain('Over by 1');
  });
});

describe("officers' Change closes at the start time and on a raid marked done (#758)", () => {
  const MIN = 60_000;
  // The roster rows draw Change only for a row that has its member's characters (canChangeBringing), and the static page
  // renders it behind Manage sign-ups, so the gate is seen where the page loads and passes the characters.
  const druid = { userId: 'u1', id: 'd1', name: 'Quill Case', class: 'DRUID', raidRole: 'RANGED', level: 60, levelCheckedAt: new Date() };
  const setup = (over: Record<string, unknown>) => {
    viewer(9, 'officer');
    mocks.characters.mockResolvedValue([druid, { ...druid, id: 'd2', name: 'Ink Well', class: 'MAGE' }]);
    mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1)], ...over }));
  };

  it('loads the characters Change needs before the start', async () => {
    setup({ startsAt: new Date(Date.now() + 5 * MIN) });
    await render();
    expect(mocks.characters).toHaveBeenCalledOnce();
  });

  it.each([['by the clock', { status: 'SCHEDULED' }], ['by the tick', { status: 'LOCKED' }]])('keeps Change once sign-ups have closed %s, until the start (#762)', async (_, over) => {
    const startsAt = new Date(Date.now() + 90 * MIN);
    setup({ startsAt, locksAt: new Date(startsAt.getTime() - 120 * MIN), lockInHours: 2, ...over });
    await render();
    expect(mocks.characters).toHaveBeenCalledOnce();
  });

  it.each([['at the start time', 0], ['after the start, before the scheduled end', -30], ['after the end', -240]])('gives Change no characters %s', async (_, minutes) => {
    // Date alone is frozen so "now" is exactly the start in the first case.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const startsAt = new Date(Date.now() + minutes * MIN);
      setup({ startsAt, locksAt: new Date(startsAt.getTime() - 120 * MIN), status: 'LOCKED' });
      await render();
      expect(mocks.characters).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('gives Change no characters on a raid marked done before its scheduled end', async () => {
    setup({ startsAt: new Date(Date.now() + 5 * MIN), status: 'DONE' });
    await render();
    expect(mocks.characters).not.toHaveBeenCalled();
  });
});

describe("officers' Change needs each row member's characters (#720)", () => {
  it("loads every row member's characters for an officer, and never for a member", async () => {
    mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1), signup(2)] }));
    viewer(9, 'officer');
    await render();
    expect(mocks.characters).toHaveBeenCalledOnce();
    expect(mocks.characters.mock.calls[0][0].where).toEqual({ userId: { in: ['u1', 'u2'] } });
    mocks.characters.mockClear();
    viewer(1);
    await render();
    expect(mocks.characters).not.toHaveBeenCalled();
  });
});

it('has no No response list: a member with no answer and no core slot is not listed, a core member who has not answered shows as Not answered', async () => {
  viewer(9, 'officer');
  const core = [{ userId: 'u1', characterId: 'c1', releasedAt: null, character: char('c1', 'Healer 1', 'HEALER'), user: { discordId: 'd1', discordName: 'member1' } }];
  mocks.raid.mockResolvedValue(pageRaid({ core, signups: [signup(2), signup(5, { response: null })] }));
  const html = await render();
  expect(html).not.toContain('No response');
  expect(html).not.toContain('member5');
  expect(html).toContain('member1');
  expect(html).toContain('Not answered');
  expect(html).toContain('Absent');
});

describe('officers\' Remove lasts until the raid is marked done (#734)', () => {
  it('loads a linked partner’s sign-ups and active core entries for Remove, but never for an unlinked raid', async () => {
    viewer(9, 'officer');
    const paired = pageRaid({ followUp: { id: 'raid-2', name: 'Onyxia — Wed Jan 2', startsAt: new Date('2099-01-03T04:00:00Z'), durationMin: 180, cancelledAt: null }, signups: [signup(1)] });
    mocks.raid.mockResolvedValueOnce(paired).mockResolvedValueOnce(pageRaid({ id: 'raid-2', signups: [{ userId: 'u1', response: 'ACCEPT', user: { discordId: 'd1' } }], core: [{ userId: 'u2' }] }));
    await render();
    expect(mocks.raid).toHaveBeenCalledWith({
      where: { id: 'raid-2' },
      select: {
        id: true, status: true, locksAt: true, startsAt: true, durationMin: true, cancelledAt: true,
        signups: { where: undefined, select: { response: true, userId: true, user: { select: { discordId: true } } } },
        core: { where: { releasedAt: null }, select: { userId: true } },
      },
    });

    expect(mocks.roster.mock.lastCall?.[0].remove.otherNightMembers).toEqual({ u1: true, u2: true });

    mocks.raid.mockClear();
    mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1)] }));
    await render();
    // The page read and the reserve pair read; an unlinked raid adds no partner read.
    expect(mocks.raid).toHaveBeenCalledTimes(2);
  });

  // Ended (start plus 180 minutes is past), not yet marked done by the tick.
  const started = { startsAt: new Date(Date.now() - 4 * 3_600_000), locksAt: new Date(Date.now() - 6 * 3_600_000), status: 'LOCKED' };
  it('offers Manage sign-ups after the raid ends and reads the reserve counts', async () => {
    viewer(9, 'officer');
    mocks.raid.mockResolvedValue(pageRaid({ ...started, signups: [signup(1)] }));
    const html = await render();
    expect(html).toContain('Manage sign-ups');
    expect(mocks.reserves).toHaveBeenCalledWith(expect.objectContaining({ by: ['userId'], where: { raidId: 'raid-1' } }));
  });

  it.each([['marked done', { status: 'DONE' }], ['cancelled', { cancelledAt: new Date(), status: 'CANCELLED' }]])('offers no Manage sign-ups on a raid %s', async (_, over) => {
    viewer(9, 'officer');
    mocks.raid.mockResolvedValue(pageRaid({ ...started, ...over, signups: [signup(1)] }));
    expect(await render()).not.toContain('Manage sign-ups');
    expect(mocks.reserves).not.toHaveBeenCalled();
  });

  it('never reads reserve counts for a member', async () => {
    viewer(1);
    mocks.raid.mockResolvedValue(pageRaid({ signups: [signup(1)] }));
    await render();
    expect(mocks.reserves).not.toHaveBeenCalled();
  });
});
