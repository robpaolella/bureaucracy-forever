// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RaidCard } from '@/lib/raids';
import { RaidResponseControl } from './RaidResponse';
import { GiveUpSlotModal } from './GiveUpSlotModal';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));
vi.mock('@/components/loot/ReserveWindow', () => ({
  useReservePrompt: () => ({ afterAnswer: async () => false, window: null }),
}));

const characters = [
  { id: 'main', name: 'Redtape', wowClass: 'warrior' as const, spec: 'Protection', role: 'tank' as const, isMain: true, level: 60 },
  { id: 'alt', name: 'Triplicate', wowClass: 'mage' as const, spec: 'Frost', role: 'ranged' as const, isMain: false, level: 60 },
];
const card = (over: Partial<RaidCard> = {}): RaidCard => ({
  id: 'raid', name: 'Molten Core', startsAt: '2030-01-01T20:00:00Z', durationMin: 180,
  notes: null, cancelled: false, requirements: { tank: 2, healer: 8, dps: 20 },
  counts: { tank: 1, healer: 8, melee: 9, ranged: 10 }, mine: 'accept', signupRole: 'tank', onRoster: true, ...over,
});
const response = (status = 200, body: unknown = { character: { id: 'alt', name: 'Triplicate', class: 'MAGE', spec: 'Frost', raidRole: 'RANGED' }, removed: [] }) => ({ ok: status < 400, status, json: async () => body });
const fetcher = vi.fn();
let root: Root, host: HTMLDivElement;

function render(over: Partial<ComponentProps<typeof RaidResponseControl>> = {}) {
  return act(async () => root.render(
    <RaidResponseControl
      raid={card()}
      viewer={{ role: 'member', raidRole: 'tank' }}
      characters={characters}
      defaultCharacterId={null}
      broughtId="main"
      past={false}
      now="2029-01-01T00:00:00Z"
      {...over}
    />,
  ));
}
function select() { return host.querySelector('select')!; }
async function choose(value: string) {
  await act(async () => { select().value = value; select().dispatchEvent(new Event('change', { bubbles: true })); });
}

beforeEach(() => {
  vi.clearAllMocks(); fetcher.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('RaidResponseControl both nights', () => {
  const button = (label: string) => [...host.querySelectorAll('button')].find((node) => node.textContent === label)!;
  const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

  it('shows the action for an open linked pair and sends the paired accept request', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ results: [
      { raidId: 'raid', name: 'Molten Core', startsAt: '2030-01-01T20:00:00Z', outcome: 'saved', reason: null, message: null, place: 'roster', placement: "You're on the roster as a Tank.", response: 'accept', previousResponse: null, characterId: 'main', role: 'tank' },
      { raidId: 'other', name: 'Molten Core', startsAt: '2030-01-03T20:00:00Z', outcome: 'saved', reason: null, message: null, place: 'standby', placement: 'Healers are full.', response: 'accept', previousResponse: null, characterId: 'main', role: 'healer' },
    ] }) });
    await render({ raid: card({ linked: { id: 'other', name: 'Molten Core', startsAt: '2030-01-03T20:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up', bothOpen: true, mine: null } }) });
    await click(button('Accept both nights'));
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept', bothNights: true });
    expect(host.textContent).toContain("You're in for Tuesday and Thursday — Molten Core");
    expect(host.textContent).toContain('Tuesday: on the roster. Thursday: on stand-by for Healers.');
    expect(button('Accept both nights')).toBeUndefined();
  });

  it('removes the generated date suffix from the paired overlap context', async () => {
    await act(async () => root.render(<GiveUpSlotModal warning={{ text: 'Another raid overlaps.', overlap: true, bothNights: true, raid: { name: 'Molten Core — Tue Jan 1', startsAt: '2030-01-01T20:00:00Z' } }} onKeep={() => {}} onConfirm={() => {}} />));
    const context = host.querySelector('dialog p')?.textContent;
    expect(context).toContain('Molten Core ·');
    expect(context).not.toContain('— Tue Jan 1');
    expect(host.textContent).toContain('Answer anyway accepts both nights. Go back changes nothing.');
  });

  it.each(['saved', 'unchanged', 'skipped'])('shows a per-night result and offers Undo only for saved nights (%s)', async (outcome) => {
    const linked = { id: 'other', name: 'Molten Core', startsAt: '2030-01-03T20:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up' as const, bothOpen: true, mine: null };
    const first = { raidId: 'raid', name: 'Molten Core', startsAt: '2030-01-01T20:00:00Z', outcome, reason: outcome === 'skipped' ? 'closed' : null, message: outcome === 'skipped' ? 'its sign-ups have closed.' : null, place: 'roster', placement: null, response: 'accept', previousResponse: null, characterId: 'main', role: 'tank' };
    fetcher.mockResolvedValue(response(200, { results: [first, { ...first, raidId: 'other', startsAt: linked.startsAt, outcome: 'skipped', message: 'its sign-ups have closed.' }] }));
    await render({ raid: card({ mine: null, linked }) });
    await click(button('Accept both nights'));
    expect(host.textContent).toContain("Thursday wasn't changed: its sign-ups have closed.");
    expect(Boolean(button('Undo'))).toBe(outcome === 'saved');
    expect(host.textContent?.includes("You're in for Tuesday")).toBe(outcome !== 'skipped');
  });

  it.each([400, 404, 500])('shows the %s route error without changing the answer', async (status) => {
    fetcher.mockResolvedValue(response(status, { error: 'This raid is no longer linked. Answer for this night only.' }));
    await render({ raid: card({ mine: null, linked: { id: 'other', name: 'MC', startsAt: '2030-01-03T20:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up', bothOpen: true } }) });
    await click(button('Accept both nights'));
    expect(host.textContent).toContain('This raid is no longer linked. Answer for this night only.');
    expect(host.querySelector('[role=radio][aria-checked=true]')).toBeNull();
  });

  it('hides the action when both nights are accepted or the partner is closed', async () => {
    await render({ raid: card({ linked: { id: 'other', name: 'Molten Core', startsAt: '2030-01-03T20:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up', bothOpen: true, mine: 'accept' } }) });
    expect([...host.querySelectorAll('button')].some((node) => node.textContent === 'Accept both nights')).toBe(false);
    await render({ raid: card({ mine: null, linked: { id: 'other', name: 'Molten Core', startsAt: '2030-01-03T20:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up', bothOpen: false, mine: null } }) });
    expect([...host.querySelectorAll('button')].some((node) => node.textContent === 'Accept both nights')).toBe(false);
  });
});

describe('RaidResponseControl character choice', () => {
  it.each([
    ['a main-only member', { characters: [characters[0]] }],
    ['a social member', { viewer: { role: 'social' as const, raidRole: 'tank' as const } }],
    ['an Absent answer', { raid: card({ mine: 'absent' }) }],
    ['no sign-up', { raid: card({ mine: null }), broughtId: null }],
  ])('does not show Bringing for %s', async (_state, props) => {
    await render(props);
    expect(host.textContent).not.toContain('Bringing');
    expect(host.querySelector('select')).toBeNull();
  });

  it('shows the brought character and switches with that character role', async () => {
    fetcher.mockResolvedValue(response());
    await render({ broughtId: 'alt' });
    expect(host.textContent).toContain('Bringing');
    expect(select().value).toBe('alt');
    expect(select().textContent).toContain('Triplicate · Mage');
    await choose('main');
    expect(fetcher).toHaveBeenCalledWith('/api/raids/raid/signup/character', expect.objectContaining({
      method: 'PUT', body: JSON.stringify({ characterId: 'main' }), credentials: 'same-origin',
    }));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('re-syncs the selected character after a refreshed server choice', async () => {
    await render();
    expect(select().value).toBe('main');
    await render({ broughtId: 'alt' });
    expect(select().value).toBe('alt');
  });

  it('disables the character selector while a switch is pending', async () => {
    let resolve!: (value: ReturnType<typeof response>) => void;
    fetcher.mockReturnValue(new Promise<ReturnType<typeof response>>((done) => { resolve = done; }));
    await render(); await choose('alt');
    expect(select().disabled).toBe(true);
    await act(async () => { resolve(response()); });
  });

  it('announces reserves removed by a successful switch', async () => {
    fetcher.mockResolvedValue(response(200, { character: { id: 'alt', name: 'Triplicate', class: 'MAGE', spec: 'Frost', raidRole: 'RANGED' }, removed: [
      { kind: 'HR', itemId: 1, itemName: 'Blade', reason: 'Already won.' },
    ] }));
    await render(); await choose('alt');
    expect(host.textContent).toContain('Character changed');
    expect(host.textContent).toContain('Removed hard reserve on Blade: Already won.');
  });

  it('reverts and becomes read-only after a lock refusal', async () => {
    fetcher.mockResolvedValue(response(409, { error: 'Sign-ups are locked.' }));
    await render(); await choose('alt');
    expect(host.querySelector('select')).toBeNull();
    expect(host.textContent).toContain('You answered Accepted');
    expect(host.textContent).toContain('Bringing Redtape');
    expect(host.textContent).toContain('Sign-ups are locked.');
  });

  it('reads the closed wording as a lock refusal too', async () => {
    fetcher.mockResolvedValue(response(409, { error: 'Sign-ups are closed. Ask an officer if something changed.' }));
    await render(); await choose('alt');
    expect(host.querySelector('select')).toBeNull();
    expect(host.textContent).toContain('Sign-ups are closed. Ask an officer if something changed.');
  });

  it('reverts a forbidden switch and shows the server message', async () => {
    fetcher.mockResolvedValue(response(403, { error: 'That character is not yours.' }));
    await render(); await choose('alt');
    expect(select().value).toBe('main');
    expect(host.textContent).toContain('That character is not yours.');
  });

  it('shows the brought character as text when sign-ups are already closed', async () => {
    await render({ raid: card({ status: 'LOCKED' }), broughtId: 'alt' });
    expect(host.querySelector('select')).toBeNull();
    expect(host.textContent).toContain('Bringing Triplicate');
  });
});

describe('RaidResponseControl character question', () => {
  const dialog = () => host.querySelector('dialog')!;
  const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const unanswered = { raid: card({ mine: null, signupRole: undefined }), broughtId: null };
  const bodyOf = (call = 0) => JSON.parse(fetcher.mock.calls[call][1].body);

  it.each([['Accept'], ['Tentative']])('asks on a first %s and sends nothing until confirmed', async (label) => {
    await render(unanswered);
    await click(button(label));
    expect(dialog().open).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect((dialog().querySelector('input[type=radio]:checked') as HTMLInputElement).value).toBe('main');
    expect(dialog().textContent).toContain('Molten Core · Tue, Jan 1 · 12:00 PM PST');
    expect(dialog().textContent).toContain('Main');
    expect(dialog().textContent).toContain('Warrior · Protection · Tank');
  });

  it('brings the core character with no question when the member has an active core hold', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', characterId: 'alt', counts: card().counts }));
    await render({ raid: card({ mine: null, signupRole: undefined, coreHold: true }), broughtId: null });
    await click(button('Accept'));
    expect(dialog().open).toBe(false);
    expect(bodyOf()).toEqual({ response: 'accept' });
  });

  it('cancelling writes nothing and keeps the answer', async () => {
    await render(unanswered);
    await click(button('Accept'));
    await click(button('Cancel', dialog()));
    expect(dialog().open).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-checked=true]')).toBeNull();
  });

  it('confirms with the chosen character in one request and no makeDefault when unticked', async () => {
    fetcher.mockResolvedValue(response(200, { raidId: 'raid', userId: 'u', response: 'accept', characterId: 'alt', counts: { tank: 1, healer: 8, melee: 9, ranged: 11 } }));
    await render(unanswered);
    await click(button('Accept'));
    await click(dialog().querySelector('input[value=alt]')!);
    await click(button('Accept', dialog()));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('/api/raids/raid/signup');
    expect(bodyOf()).toEqual({ response: 'accept', characterId: 'alt' });
  });

  it('sends makeDefault when ticked, and does not ask again for the next raid answer', async () => {
    fetcher.mockResolvedValue(response(200, { raidId: 'raid', userId: 'u', response: 'tentative', characterId: 'alt', counts: { tank: 1, healer: 8, melee: 9, ranged: 10 } }));
    await render(unanswered);
    await click(button('Tentative'));
    await click(dialog().querySelector('input[type=checkbox]')!);
    await click(button('Tentative', dialog()));
    expect(bodyOf()).toEqual({ response: 'tentative', characterId: 'main', makeDefault: true });
    await click(button('Absent'));
    await click(button('Accept'));
    expect(dialog().open).toBe(false);
    expect(bodyOf(2)).toEqual({ response: 'accept' });
  });

  it('shows the route message and rolls back on a refused write', async () => {
    fetcher.mockResolvedValue(response(400, { error: 'That character is no longer available. Choose another and try again.' }));
    await render(unanswered);
    await click(button('Accept'));
    await click(button('Accept', dialog()));
    expect(host.textContent).toContain('That character is no longer available. Choose another and try again.');
    expect(host.textContent).not.toContain("Couldn't save that");
    expect(host.querySelector('[aria-checked=true]')).toBeNull();
  });

  it.each([
    ['a member with one character', { ...unanswered, characters: [characters[0]] }],
    ['a member with a default', { ...unanswered, defaultCharacterId: 'alt' }],
  ])('does not ask %s', async (_state, props) => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', counts: card().counts }));
    await render(props);
    await click(button('Accept'));
    expect(dialog().open).toBe(false);
    expect(bodyOf()).toEqual({ response: 'accept' });
  });

  it('does not ask for Absent, or when moving between Accept and Tentative', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'tentative', counts: card().counts }));
    await render({ raid: card({ mine: 'accept' }), broughtId: 'main' });
    await click(button('Tentative'));
    expect(dialog().open).toBe(false);
    expect(bodyOf()).toEqual({ response: 'tentative' });
    await render(unanswered);
    await click(button('Absent'));
    expect(dialog().open).toBe(false);
    expect(bodyOf(1)).toEqual({ response: 'absent' });
  });

  it('asks again on Accept after Absent', async () => {
    await render({ raid: card({ mine: 'absent' }) });
    await click(button('Accept'));
    expect(dialog().open).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('Undo restores the answer without a character and never opens the question', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', counts: card().counts }));
    await render({ raid: card({ mine: 'absent' }), broughtId: 'main' });
    await click(button('Accept'));
    await click(button('Accept', dialog()));
    expect(bodyOf()).toEqual({ response: 'accept', characterId: 'main' });
    await click(button('Undo'));
    expect(dialog().open).toBe(false);
    expect(bodyOf(1)).toEqual({ response: 'absent', keepCharacter: true, confirm: true });
  });
});

describe('RaidResponseControl under level 60', () => {
  const dialogs = () => [...host.querySelectorAll('dialog')];
  const openDialog = () => dialogs().find((d) => d.open)!;
  const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const unanswered = { raid: card({ mine: null, signupRole: undefined }), broughtId: null };
  const level = (id: string, value: number | null) => characters.map((c) => (c.id === id ? { ...c, level: value } : c));
  const sent = () => fetcher.mock.calls.map((c) => c[1].body);

  it.each([[59, true], [60, false], [null, false]])('a lone character at level %s asks: %s', async (value, asks) => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', counts: card().counts }));
    await render({ ...unanswered, characters: [{ ...characters[0], level: value }] });
    await click(button('Accept'));
    expect(openDialog() !== undefined).toBe(asks);
    expect(fetcher).toHaveBeenCalledTimes(asks ? 0 : 1);
  });

  it('names the character and level, writes nothing on Cancel, and signs up on Sign up anyway', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'tentative', counts: card().counts }));
    await render({ ...unanswered, characters: [{ ...characters[0], name: 'Grimbo Ash', level: 52 }] });
    await click(button('Tentative'));
    expect(openDialog().textContent).toContain('Grimbo Ash is level 52, not yet 60. Sign up anyway?');
    await click(button('Cancel', openDialog()));
    expect(openDialog()).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
    await click(button('Tentative'));
    await click(button('Sign up anyway', openDialog()));
    expect(sent()).toEqual([JSON.stringify({ response: 'tentative' })]);
  });

  it('asks about the default character, and not when the default is 60', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', counts: card().counts }));
    await render({ ...unanswered, defaultCharacterId: 'alt', characters: level('alt', 40) });
    await click(button('Accept'));
    expect(openDialog().textContent).toContain('Triplicate is level 40');
    await click(button('Cancel', openDialog()));
    await render({ ...unanswered, defaultCharacterId: 'main', characters: level('alt', 40) });
    await click(button('Accept'));
    expect(openDialog()).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not ask for an unknown level, Absent, or Accept to Tentative', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'tentative', counts: card().counts }));
    await render({ raid: card({ mine: 'accept' }), characters: [{ ...characters[0], level: 10 }] });
    await click(button('Tentative'));
    expect(openDialog()).toBeUndefined();
    await render({ ...unanswered, characters: [{ ...characters[0], level: 10 }] });
    await click(button('Absent'));
    expect(openDialog()).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('combines with the character question: levels on cards, a warning and Sign up anyway', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', counts: card().counts }));
    await render({ ...unanswered, characters: [{ ...characters[0], level: 60 }, { ...characters[1], name: 'Grimbo Ash', level: 52 }, { ...characters[1], id: 'third', name: 'Mystery Alt', level: null }] });
    await click(button('Accept'));
    const dialog = openDialog();
    expect(dialog.textContent).toContain('Warrior · Protection · Tank · Level 60');
    expect(dialog.textContent).toContain('Level unknown');
    expect(dialog.textContent).not.toContain('not yet 60');
    expect(button('Accept', dialog)).toBeDefined();
    await click(dialog.querySelector('input[value=alt]')!);
    expect(dialog.textContent).toContain('Grimbo Ash is level 52, not yet 60.');
    expect(button('Accept', dialog)).toBeUndefined();
    await click(button('Sign up anyway', dialog));
    expect(JSON.parse(sent()[0])).toEqual({ response: 'accept', characterId: 'alt' });
    expect(dialogs().filter((d) => d.open)).toHaveLength(0);
  });

  it('asks on a switch of Bringing to an under-60 character; Keep writes nothing, Bring switches', async () => {
    fetcher.mockResolvedValue(response());
    await render({ characters: level('alt', 52) });
    await choose('alt');
    expect(openDialog().textContent).toContain('Triplicate is level 52, not yet 60. Bring Triplicate anyway?');
    expect(select().value).toBe('main');
    await click(button('Keep Redtape', openDialog()));
    expect(fetcher).not.toHaveBeenCalled();
    expect(select().value).toBe('main');
    await choose('alt');
    await click(button('Bring Triplicate', openDialog()));
    expect(fetcher).toHaveBeenCalledWith('/api/raids/raid/signup/character', expect.objectContaining({ body: JSON.stringify({ characterId: 'alt' }) }));
  });

  it.each([[60], [null]])('does not ask on a switch to a level %s character', async (value) => {
    fetcher.mockResolvedValue(response());
    await render({ characters: level('alt', value) });
    await choose('alt');
    expect(openDialog()).toBeUndefined();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

describe('RaidResponseControl place', () => {
  const place = { tone: 'closed' as const, pill: 'Stand-by', text: "Healers are full. You're on stand-by; we'll message you if a slot opens.", answer: 'accept' as const };

  it('shows the pill and the server\'s sentence under the answer', async () => {
    await render({ place });
    expect(host.textContent).toContain('Stand-by');
    expect(host.querySelector('#my-place')?.textContent).toContain("Healers are full. You're on stand-by; we'll message you if a slot opens.");
  });

  it('shows the no-slots-left line to a member who has not answered', async () => {
    await render({ raid: card({ mine: null }), broughtId: null, place: { tone: 'closed', pill: 'No slots left', text: "Accept to join stand-by; we'll message you if a slot opens.", answer: null } });
    expect(host.querySelector('#my-place')?.textContent).toContain("Accept to join stand-by; we'll message you if a slot opens.");
  });

  it('hides it once the member changes their answer, until the page refreshes with the new one', async () => {
    fetcher.mockResolvedValue({ ok: true, status: 200, json: async () => ({ response: 'absent', counts: { tank: 0, healer: 0, melee: 0, ranged: 0 } }) });
    await render({ place });
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Absent')!.click());
    expect(host.querySelector('#my-place')).toBeNull();
  });

  it('says nothing without a place, and always offers Absent', async () => {
    await render({ place: null, raid: card({ onRoster: false }) });
    expect(host.querySelector('#my-place')).toBeNull();
    expect([...host.querySelectorAll('button')].map((b) => b.textContent)).toContain('Absent');
    expect(host.textContent).not.toContain('bench');
  });
});

describe('RaidResponseControl give-up warning', () => {
  const dialog = () => [...host.querySelectorAll('dialog')].find((d) => d.querySelector('h2')?.textContent?.startsWith('Give up'))!;
  const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const bodies = () => fetcher.mock.calls.map((call) => JSON.parse(call[1].body));
  const refusal = (error: string) => response(409, { error, needsConfirm: true });
  const TENTATIVE = 'Switching to Tentative gives up your Tank slot. It may go to someone on stand-by.';

  it('warns on Tentative, writes nothing on Keep my slot, Escape or the backdrop', async () => {
    fetcher.mockResolvedValue(refusal(TENTATIVE));
    await render();
    await click(button('Tentative'));
    expect(bodies()).toEqual([{ response: 'tentative' }]);
    expect(dialog().open).toBe(true);
    expect(dialog().textContent).toContain('Give up your slot?');
    expect(dialog().textContent).toContain(TENTATIVE);
    expect(host.textContent).not.toContain('Saved');
    expect(host.querySelector('[aria-checked=true]')?.textContent).toBe('Accept');
    for (const close of [
      () => click(button('Keep my slot', dialog())),
      () => act(async () => { dialog().dispatchEvent(new Event('cancel', { cancelable: true })); }),
      () => click(dialog()),
    ]) {
      await close();
      expect(dialog().open).toBe(false);
      await click(button('Tentative'));
      expect(dialog().open).toBe(true);
    }
    await click(button('Keep my slot', dialog()));
    expect(bodies().filter((b) => b.confirm)).toEqual([]);
  });

  it('resends the same answer with confirm on Confirm', async () => {
    fetcher.mockResolvedValueOnce(refusal(TENTATIVE)).mockResolvedValueOnce(response(200, { response: 'tentative', counts: card().counts }));
    await render();
    await click(button('Tentative'));
    await click(button('Confirm', dialog()));
    expect(dialog().open).toBe(false);
    expect(bodies()).toEqual([{ response: 'tentative' }, { response: 'tentative', confirm: true }]);
  });

  it('words a refused Absent answer as Absent and titles a core slot as one', async () => {
    fetcher.mockResolvedValue(refusal("Declining gives up your core slot with Red Tape. It may go to someone else, and it won't come back if you change your mind."));
    await render();
    await click(button('Absent'));
    expect(dialog().textContent).toContain('Give up your core slot?');
    expect(dialog().textContent).toContain("Answering Absent gives up your core slot with Red Tape.");
    expect(dialog().textContent).not.toContain('Declining');
    expect(dialog().textContent).not.toContain('Molten Core ·');
  });

  it('saves Accept at once with no window, and Undo never asks', async () => {
    fetcher.mockResolvedValue(response(200, { response: 'accept', counts: card().counts }));
    await render({ raid: card({ mine: 'tentative' }) });
    await click(button('Accept'));
    expect(dialog().open).toBe(false);
    expect(bodies()).toEqual([{ response: 'accept' }]);
    await click(button('Undo'));
    expect(bodies()[1]).toEqual({ response: 'tentative', keepCharacter: true, confirm: true });
    expect(dialog().open).toBe(false);
  });

  it('shows an error that is not a go-ahead refusal as a toast, with no window', async () => {
    fetcher.mockResolvedValue(response(409, { error: 'Sign-ups are locked.' }));
    await render();
    await click(button('Tentative'));
    expect(dialog().open).toBe(false);
    expect(host.textContent).toContain('Sign-ups are locked.');
  });

  it('warns before a character change into a full role, then sends it again with confirm', async () => {
    const text = "Healers are full. Bringing Triplicate gives up your Tank slot, and you'll go on stand-by for Healers.";
    fetcher.mockResolvedValueOnce(refusal(text)).mockResolvedValueOnce(refusal(text)).mockResolvedValueOnce(response());
    await render();
    await choose('alt');
    expect(dialog().open).toBe(true);
    expect(dialog().textContent).toContain(text);
    expect(select().value).toBe('main');
    await click(button('Keep my slot', dialog()));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await choose('alt');
    await click(button('Confirm', dialog()));
    expect(bodies()).toEqual([{ characterId: 'alt' }, { characterId: 'alt' }, { characterId: 'alt', confirm: true }]);
    expect(select().value).toBe('alt');
  });

  it('titles a core character switch as a core slot', async () => {
    fetcher.mockResolvedValue(refusal('Bringing Triplicate gives up your core slot with Red Tape. Triplicate signs up like anyone else, and the core slot won\'t come back if you change your mind.'));
    await render();
    await choose('alt');
    expect(dialog().textContent).toContain('Give up your core slot?');
  });
});

describe('RaidResponseControl Bringing and Role', () => {
  const druid = { id: 'druid', name: 'Quill Case', wowClass: 'druid' as const, spec: 'Balance', role: 'ranged' as const, isMain: false, level: 60 };
  const family = [characters[0], druid, characters[1]];
  const roleButtons = () => [...host.querySelectorAll('[role="radiogroup"][aria-label="Role"] button')] as HTMLButtonElement[];
  const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  const bodies = () => fetcher.mock.calls.map((call) => JSON.parse(call[1].body));
  const refusal = (error: string) => response(409, { error, needsConfirm: true });
  const reply = (id: string, wowClass: string, raidRole: string, role: string) => response(200, { character: { id, name: 'X', class: wowClass, spec: 's', raidRole }, removed: [], role });

  it('lists each character once, main first, with the level under 60', async () => {
    await render({ characters: [characters[0], { ...druid, level: 54 }, characters[1]] });
    expect([...select().options].map((o) => o.textContent)).toEqual(['Redtape · Warrior', 'Quill Case · Druid · Level 54', 'Triplicate · Mage']);
  });

  it('shows only the brought character\'s roles in Tank, Healer, DPS order, the current one selected', async () => {
    await render({ characters: family, broughtId: 'druid', raid: card({ signupRole: 'healer' }) });
    expect(roleButtons().map((b) => [b.textContent, b.getAttribute('aria-checked')])).toEqual([['Tank', 'false'], ['Healer', 'true'], ['DPS', 'false']]);
    await render({ characters: family, broughtId: 'main', raid: card({ signupRole: 'tank' }) });
    expect(roleButtons().map((b) => b.textContent)).toEqual(['Tank', 'DPS']);
  });

  it('shows the character\'s own role when no role is chosen', async () => {
    await render({ characters: family, broughtId: 'druid', raid: card({ signupRole: 'ranged' }) });
    expect(roleButtons().find((b) => b.getAttribute('aria-checked') === 'true')?.textContent).toBe('DPS');
  });

  it('shows only Role for a lone Druid, and neither for a lone Mage', async () => {
    await render({ characters: [druid], broughtId: 'druid', raid: card({ signupRole: 'ranged' }) });
    expect(host.querySelector('select')).toBeNull();
    expect(roleButtons()).toHaveLength(3);
    await render({ characters: [characters[1]], broughtId: 'alt', raid: card({ signupRole: 'ranged' }) });
    expect(host.querySelector('select')).toBeNull();
    expect(roleButtons()).toHaveLength(0);
  });

  it('shows neither before an answer or after Absent', async () => {
    await render({ characters: family, raid: card({ mine: 'absent' }) });
    expect(roleButtons()).toHaveLength(0);
  });

  it('sends no role when a character is picked, and shows the role the reply says', async () => {
    fetcher.mockResolvedValue(reply('druid', 'DRUID', 'RANGED', 'healer'));
    await render({ characters: family });
    await choose('druid');
    expect(bodies()).toEqual([{ characterId: 'druid' }]);
    expect(roleButtons().find((b) => b.getAttribute('aria-checked') === 'true')?.textContent).toBe('Healer');
  });

  it('sends the brought character with the role a button picks', async () => {
    fetcher.mockResolvedValue(reply('main', 'WARRIOR', 'TANK', 'dps'));
    await render({ characters: family });
    await click(roleButtons().find((b) => b.textContent === 'DPS')!);
    expect(bodies()).toEqual([{ characterId: 'main', role: 'dps' }]);
    expect(refresh).toHaveBeenCalledOnce();
    await click(roleButtons().find((b) => b.textContent === 'Tank')!);
    expect(bodies()[1]).toEqual({ characterId: 'main', role: 'tank' });
  });

  it('opens the server\'s warning for a role change, Keep restores the saved choice, Confirm resends with confirm', async () => {
    const text = "DPS are full. Switching to DPS gives up your Tank slot, and you'll go on stand-by for DPS.";
    fetcher.mockResolvedValueOnce(refusal(text)).mockResolvedValueOnce(refusal(text)).mockResolvedValueOnce(reply('main', 'WARRIOR', 'TANK', 'dps'));
    await render({ characters: family });
    const dps = () => roleButtons().find((b) => b.textContent === 'DPS')!;
    await click(dps());
    const dialog = [...host.querySelectorAll('dialog')].find((d) => d.textContent?.includes('Keep my slot'))!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('p:last-child')?.textContent).toBe(text);
    expect(roleButtons().find((b) => b.getAttribute('aria-checked') === 'true')?.textContent).toBe('Tank');
    await click([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Keep my slot')!);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await click(dps());
    await click([...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Confirm')!);
    expect(bodies()).toEqual([{ characterId: 'main', role: 'dps' }, { characterId: 'main', role: 'dps' }, { characterId: 'main', role: 'dps', confirm: true }]);
    expect(roleButtons().find((b) => b.getAttribute('aria-checked') === 'true')?.textContent).toBe('DPS');
  });

  it('shows the route\'s message in a toast and restores the saved choice on an error', async () => {
    fetcher.mockResolvedValue(response(400, { error: "Quill Case is a Druid and can't play Tank." }));
    await render({ characters: family });
    await choose('druid');
    expect(host.textContent).toContain("Quill Case is a Druid and can't play Tank.");
    expect(select().value).toBe('main');
    expect(roleButtons().find((b) => b.getAttribute('aria-checked') === 'true')?.textContent).toBe('Tank');
  });

  it('says "Couldn\'t save that" when an error has no message', async () => {
    fetcher.mockResolvedValue(response(500, null));
    await render({ characters: family });
    await click(roleButtons().find((b) => b.textContent === 'DPS')!);
    expect(host.textContent).toContain("Couldn't save that");
  });

  it('after close, names the role only when it is not the character\'s own', async () => {
    await render({ characters: family, broughtId: 'druid', raid: card({ status: 'LOCKED', signupRole: 'healer' }) });
    expect(host.querySelector('select')).toBeNull();
    expect(host.textContent).toContain('Bringing Quill Case as Healer');
    await render({ characters: family, broughtId: 'druid', raid: card({ status: 'LOCKED', signupRole: 'ranged' }) });
    expect(host.textContent).toContain('Bringing Quill Case');
    expect(host.textContent).not.toContain('as DPS');
    await render({ characters: [characters[1]], broughtId: 'alt', raid: card({ status: 'LOCKED', signupRole: 'ranged' }) });
    expect(host.textContent).not.toContain('Bringing');
  });
});
