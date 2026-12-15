// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { responseToast, type RaidCard } from '@/lib/raids';
import { ScheduleRaidModal } from '@/components/raid/ScheduleRaidModal';
import { CalendarList } from './CalendarList';
import { scheduledToast } from '@/content/calendar';
import { instanceTitle } from '@/lib/series';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/components/raid/ScheduleRaidModal', () => ({ ScheduleRaidModal: vi.fn(() => null) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, replace: vi.fn() }) }));
vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));
vi.mock('@/components/loot/ReserveWindow', () => ({ useReservePrompt: () => ({ afterAnswer: async () => false, window: null }) }));

const characters = [
  { id: 'main', name: 'Redtape', wowClass: 'warrior' as const, spec: 'Protection', role: 'tank' as const, isMain: true, level: 60 },
  { id: 'alt', name: 'Triplicate', wowClass: 'mage' as const, spec: 'Frost', role: 'ranged' as const, isMain: false, level: 60 },
];
const raid: RaidCard = {
  id: 'raid', name: 'Molten Core', startsAt: '2099-01-01T20:00:00Z', durationMin: 180, notes: null, cancelled: false,
  requirements: { tank: 2, healer: 8, dps: 20 }, counts: { tank: 0, healer: 0, melee: 0, ranged: 0 }, mine: null, onRoster: true, status: 'SCHEDULED', locksAt: '2099-01-01T19:00:00Z',
};
const fetcher = vi.fn();
let root: Root, host: HTMLDivElement;
const render = (over: Partial<ComponentProps<typeof CalendarList>> = {}) => act(async () => root.render(
  <CalendarList raids={[raid]} viewer={{ role: 'member', raidRole: 'tank', availabilitySubmitted: true }} characters={characters} defaultCharacterId={null} {...over} />,
));
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent === label)!;
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

beforeEach(() => {
  fetcher.mockReset(); refresh.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('CalendarList character question', () => {
  it('opens from a row, writes nothing on Cancel, and sends the character on confirm', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'tentative', characterId: 'alt', counts: raid.counts }) });
    await render();
    await click(button('Tentative'));
    const dialog = host.querySelector('dialog')!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Molten Core');
    await click(button('Cancel', dialog));
    expect(dialog.open).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    await click(button('Tentative'));
    await click(dialog.querySelector('input[value=alt]')!);
    await click(button('Tentative', dialog));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'tentative', characterId: 'alt' });
  });

  it('does not ask a member with a default, and shows the route message on a refusal', async () => {
    fetcher.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'Sign-ups are locked.' }) });
    await render({ defaultCharacterId: 'alt' });
    await click(button('Accept'));
    expect(host.querySelector('dialog')!.open).toBe(false);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept' });
    expect(host.textContent).toContain('Sign-ups are locked.');
  });
});

describe('CalendarList core hold', () => {
  it('brings the core character with no question, even with several characters and no default', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'accept', characterId: 'alt', counts: raid.counts }) });
    await render({ raids: [{ ...raid, coreHold: true }] });
    await click(button('Accept'));
    expect(host.querySelector('dialog')!.open).toBe(false);
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept' });
  });

  it('warns about the held core character under 60, not the default main', async () => {
    const under = [{ ...characters[0], level: 52 }, { ...characters[1], level: 60 }];
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'accept', characterId: 'alt', counts: raid.counts }) });
    await render({ characters: under, defaultCharacterId: 'main', raids: [{ ...raid, coreHold: true, coreCharacterId: 'alt' }] });
    await click(button('Accept'));
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept' });
  });

  it('asks "Sign up anyway?" naming a core alt under 60, and writes nothing on Cancel', async () => {
    const under = [{ ...characters[0], level: 60 }, { ...characters[1], level: 48 }];
    await render({ characters: under, defaultCharacterId: 'main', raids: [{ ...raid, coreHold: true, coreCharacterId: 'alt' }] });
    await click(button('Accept'));
    const dialog = host.querySelector('dialog[open]')!;
    expect(dialog.textContent).toContain('Triplicate');
    expect(dialog.textContent).toContain('48');
    expect(dialog.textContent).not.toContain('Redtape');
    await click(button('Cancel', dialog));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('asks nothing when the held core character is at an unknown level or not in the list', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'accept', characterId: 'alt', counts: raid.counts }) });
    await render({ characters: [{ ...characters[0], level: 50 }, { ...characters[1], level: null }], defaultCharacterId: 'main', raids: [{ ...raid, id: 'r1', coreHold: true, coreCharacterId: 'alt' }, { ...raid, id: 'r2', coreHold: true, coreCharacterId: 'gone' }] });
    for (const b of [...host.querySelectorAll('button')].filter((x) => x.textContent === 'Accept')) await click(b);
    expect(host.querySelector('dialog[open]')).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('still asks a member whose hold is not active', async () => {
    await render({ raids: [{ ...raid, coreHold: false }] });
    await click(button('Accept'));
    expect(host.querySelector('dialog')!.open).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('CalendarList place', () => {
  const place = { tone: 'closed' as const, pill: 'Stand-by', text: 'x', answer: 'accept' as const };
  const pills = () => [...host.querySelectorAll('ol li')].map((li) => li.querySelector('h2 + div')?.textContent ?? null);

  it('shows a pill beside the raid name and counts Accepts', async () => {
    await render({ raids: [{ ...raid, mine: 'accept', place }, { ...raid, id: 'other', place: null }] });
    expect(pills()).toEqual([null, 'Stand-by']); // the unanswered raid is listed first
    expect(host.querySelector('dl')?.getAttribute('aria-label')).toBe('Accepted by role');
  });

  it('hides the pill from a social, and once a newer answer is waiting on the refresh', async () => {
    await render({ raids: [{ ...raid, mine: 'accept', place }], viewer: { role: 'social', raidRole: null, availabilitySubmitted: true } });
    expect(pills()).toEqual([null]);
    await render({ raids: [{ ...raid, mine: 'tentative', place }] });
    expect(pills()).toEqual([null]);
  });

  it('refreshes the page after an answer, for the slots and the place', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'accept', counts: raid.counts }) });
    await render({ defaultCharacterId: 'main' });
    await click(button('Accept'));
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe('CalendarList scheduled toast', () => {
  it.each([false, true])('keeps the time only for a single night (pair: %s)', async (pair) => {
    await render({ schedule: {
      initial: { templateId: '', date: '2099-01-01', time: '20:00', durationMin: 180, requirements: raid.requirements, notes: '' },
      templates: [], lootOn: false, openOnLoad: true,
    } });
    const saved = { ...raid, followUp: pair ? { id: 'follow', name: raid.name, startsAt: '2099-01-03T19:00:00Z' } : null };
    const props = vi.mocked(ScheduleRaidModal).mock.calls.at(-1)![0];
    await act(async () => props.onScheduled(saved));
    const toast = [...host.querySelectorAll('[role="status"]')].find((node) => node.textContent?.startsWith('Scheduled'))!;
    expect(toast.textContent).toContain(pair ? 'Scheduled Thursday and Saturday — Molten Core' : 'Scheduled Thursday — Molten Core');
    const detail = responseToast(raid, null, null).detail!;
    if (pair) expect(toast.textContent).not.toContain(detail);
    else expect(toast.textContent).toContain(detail);
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe('CalendarList linked nights', () => {
  const first: RaidCard = { ...raid, id: 'first', name: 'Molten Core — Tue Jan 1', startsAt: '2099-01-01T20:00:00Z', linked: { id: 'follow', name: 'Molten Core — Thu Jan 3', startsAt: '2099-01-03T20:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up' } };
  const follow: RaidCard = { ...raid, id: 'follow', name: 'Molten Core — Thu Jan 3', startsAt: '2099-01-03T20:00:00Z', linked: { id: 'first', name: 'Molten Core — Tue Jan 1', startsAt: '2099-01-01T20:00:00Z', durationMin: 180, cancelled: false, night: 'first' } };

  it('groups both loaded nights under the base name and answers each night separately', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'accept', counts: raid.counts }) });
    await render({ raids: [first, follow], defaultCharacterId: 'main' });
    expect(host.textContent).toContain('Molten Core · 2 nights');
    expect(host.querySelector('ol')!.querySelectorAll('h2')).toHaveLength(1);
    expect(host.querySelector('ol')!.querySelectorAll('h3')).toHaveLength(2);
    expect([...host.querySelectorAll('a[href^="/members/calendar/"]')].map((link) => link.textContent)).toEqual(['Thursday', 'Saturday']);
    await click(button('Accept'));
    expect(String(fetcher.mock.calls[0][0])).toContain('/first/signup');
    const followRow = host.querySelector('a[href="/members/calendar/follow"]')!.closest('li')!;
    await click(button('Accept', followRow));
    expect(String(fetcher.mock.calls[1][0])).toContain('/follow/signup');
    expect(scheduledToast(instanceTitle(first.name), 'Tuesday', 'Thursday')).toBe('Scheduled Tuesday and Thursday — Molten Core');
  });

  it('shows Accept both nights while the pair is open, sends the paired request, and hides it once both accepted', async () => {
    const openFirst = { ...first, linked: { ...first.linked!, bothOpen: true } };
    const openFollow = { ...follow, linked: { ...follow.linked!, bothOpen: true } };
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ results: [
      { raidId: 'first', name: openFirst.name, startsAt: openFirst.startsAt, outcome: 'saved', reason: null, message: null, place: null, placement: 'on the roster', response: 'accept', previousResponse: null, characterId: 'main', role: 'tank' },
      { raidId: 'follow', name: openFollow.name, startsAt: openFollow.startsAt, outcome: 'saved', reason: null, message: null, place: null, placement: 'on stand-by for Healers', response: 'accept', previousResponse: null, characterId: 'main', role: 'tank' },
    ] }) });
    await render({ raids: [openFirst, openFollow] });
    await click(button('Accept both nights'));
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept', bothNights: true });
    expect(host.textContent).toContain("You're in for Thursday and Saturday — Molten Core");
    await render({ raids: [{ ...openFirst, mine: 'accept' }, { ...openFollow, mine: 'accept' }] });
    expect([...host.querySelectorAll('button')].some((node) => node.textContent === 'Accept both nights')).toBe(false);
  });

  it('hides Accept both nights when either night is not open', async () => {
    await render({ raids: [{ ...first, linked: { ...first.linked!, bothOpen: false } }, { ...follow, linked: { ...follow.linked!, bothOpen: false } }] });
    expect([...host.querySelectorAll('button')].some((node) => node.textContent === 'Accept both nights')).toBe(false);
  });

  it('keeps Past cards newest-first after grouping', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2100-01-01T00:00:00Z'));
      const older = { ...first, startsAt: '2099-01-01T20:00:00Z', linked: { ...first.linked!, id: 'older-follow', startsAt: '2099-01-03T20:00:00Z' } };
      const olderFollow = { ...follow, id: 'older-follow', startsAt: '2099-01-03T20:00:00Z', linked: { ...follow.linked!, id: older.id, startsAt: older.startsAt } };
      const newer = { ...raid, id: 'newer', name: 'Blackwing Lair', startsAt: '2099-02-01T20:00:00Z' };
      await render({ raids: [older, olderFollow, newer] });
      await click(button('Past'));
      expect([...host.querySelectorAll('a[href^="/members/calendar/"]')].map((link) => link.textContent)).toEqual(['Blackwing Lair', 'Thursday', 'Saturday']);
    } finally { vi.useRealTimers(); }
  });

  it('does not group partners on different tabs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2099-01-02T12:00:00Z'));
      await render({ raids: [first, follow] });
      expect(host.textContent).not.toContain('2 nights');
      expect(host.querySelector('a[href="/members/calendar/follow"]')?.textContent).toBe(follow.name);
      await click(button('Past'));
      expect(host.textContent).not.toContain('2 nights');
      expect(host.querySelector('a[href="/members/calendar/first"]')?.textContent).toBe(first.name);
    } finally { vi.useRealTimers(); }
  });

  it('keeps an unlisted partner as an ordinary card, and marks a cancelled loaded partner', async () => {
    await render({ raids: [first] });
    expect(host.textContent).not.toContain('2 nights');
    await render({ raids: [first, { ...follow, cancelled: true }] });
    expect(host.textContent).toContain('Cancelled');
    expect(host.textContent).toContain('2 nights');
  });
});

describe('CalendarList give-up warning', () => {
  const TENTATIVE = 'Switching to Tentative gives up your Healer slot. It may go to someone on stand-by.';
  const bodies = () => fetcher.mock.calls.map((call) => JSON.parse(call[1].body));

  it('opens with the raid line, writes nothing on Keep my slot, and resends with confirm on Confirm', async () => {
    const refused = { ok: false, status: 409, json: async () => ({ error: TENTATIVE, needsConfirm: true }) };
    fetcher.mockResolvedValueOnce(refused).mockResolvedValueOnce(refused)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ response: 'tentative', counts: raid.counts }) });
    await render({ raids: [{ ...raid, mine: 'accept', signupRole: 'healer' }], defaultCharacterId: 'main' });
    await click(button('Tentative'));
    const dialog = [...host.querySelectorAll('dialog')].find((d) => d.querySelector('h2')?.textContent?.startsWith('Give up'))!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Give up your slot?');
    expect(dialog.textContent).toContain('Molten Core · ');
    expect(dialog.textContent).toContain(TENTATIVE);
    await click(button('Keep my slot', dialog));
    expect(dialog.open).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await click(button('Tentative'));
    await click(button('Confirm', dialog));
    expect(bodies()).toEqual([{ response: 'tentative' }, { response: 'tentative' }, { response: 'tentative', confirm: true }]);
  });
});
