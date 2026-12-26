// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReserveWindowData } from '@/lib/loot-data';
import { ReserveWindow } from './ReserveWindow';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
// Keep the real window, form, select and buttons; replace only the unrelated picker surface.
vi.mock('./ReservePicker', () => ({ ReservePicker: ({ onChange }: { onChange: (slot: number, item: number | null) => void }) => <>
  <button type="button" onClick={() => onChange(0, 1)}>Pick blade</button>
  <button type="button" onClick={() => onChange(1, 1)}>Pick blade second</button>
  <button type="button" onClick={() => onChange(0, null)}>Clear first</button>
  <button type="button" onClick={() => onChange(1, null)}>Clear second</button>
</> }));
const raid = { id: 'raid', name: 'Molten Core', startsAt: '2030-01-01T20:00:00Z' };
const fixture = (): ReserveWindowData => ({
  table: { bosses: [], blocked: [], items: {} }, reserves: [], lockAt: raid.startsAt, locked: false, cancelled: false, reservesAllowed: true, pair: { count: 2, nights: null, followUp: false, firstNight: null, firstCancelled: false, activeNight: null, lockGap: 120, older: null },
  targets: [{ userId: 'member', name: 'Redtape', self: true, blockedHr: {},
    characters: [{ id: 'main', name: 'Redtape', wowClass: 'warrior', isMain: true }, { id: 'alt', name: 'Triplicate', wowClass: 'mage', isMain: false }],
    current: { characterId: 'main', savedCharacterId: 'main', picks: [1, 2], slots: [1, 2] } }],
});
let root: Root, host: HTMLDivElement;
const notify = vi.fn(), onClose = vi.fn(), fetcher = vi.fn();
const response = (status = 200, body = {}) => ({ ok: status < 400, status, json: async () => body });
beforeEach(() => {
  vi.clearAllMocks(); fetcher.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('fetch', fetcher);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const render = async (data = fixture(), open = true) => act(async () => root.render(<ReserveWindow open={open} onClose={onClose} raid={raid} data={data} notify={notify} />));
const select = () => host.querySelectorAll('select')[host.querySelectorAll('select').length - 1];
const choose = async (value: string) => act(async () => { select().value = value; select().dispatchEvent(new Event('change', { bubbles: true })); });
const click = async (text: string) => act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === text)!.click(); });
const save = async () => act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
const body = (index: number) => JSON.parse(fetcher.mock.calls[index][1].body);

describe('ReserveWindow character choice', () => {
  // Design 891, picker-followup: the follow-up night's picker says the reserves are the first night's.
  it('says on the follow-up night that the reserves are the first night\'s, and not on the first night or once it is cancelled', async () => {
    const note = 'You are on the follow-up night. These are the same reserves you see on Tuesday, Dec 15.';
    const data = fixture(); data.pair = { ...data.pair, nights: 'Tuesday, Dec 15 and Thursday, Dec 17', followUp: true, firstNight: 'Tuesday, Dec 15' };
    await render(data); expect(host.textContent).toContain(note);
    data.pair = { ...data.pair, followUp: false, firstNight: null }; await render(data); expect(host.textContent).not.toContain('You are on the follow-up night');
    data.pair = { ...data.pair, followUp: true, firstNight: 'Tuesday, Dec 15', firstCancelled: true }; await render(data); expect(host.textContent).not.toContain('You are on the follow-up night');
  });
  it('labels alts Which character?, defaults to the brought character, and preserves main-only markup', async () => {
    const data = fixture(); data.targets[0].current.characterId = 'alt'; await render(data);
    expect(host.textContent).toContain('Which character?'); expect(select().value).toBe('alt');
    await render(data, false); data.targets[0].characters.pop(); data.targets[0].current.characterId = 'main'; await render(data);
    expect(host.textContent).not.toContain('Which character?'); expect(host.textContent).toContain('Character'); expect(select().value).toBe('main');
  });
  it('saves character and picks together and announces every removed reserve', async () => {
    await render(); await choose('alt'); fetcher.mockResolvedValue(response(200, { removed: [
      { kind: 'HR', itemId: 1, itemName: 'Blade', reason: 'This character already won that item.' },
      { kind: 'SR', itemId: 2, itemName: 'Ring', reason: 'Not open to reserves' },
    ] })); await save();
    expect(fetcher).toHaveBeenCalledTimes(1); expect(body(0)).toEqual({ characterId: 'alt', picks: [1, 2], slots: [0, 1] });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ detail: 'Removed reserve on Blade: This character already won that item. Removed reserve on Ring: Not open to reserves' }));
    expect(onClose).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalledOnce();
  });
  it('sends a pick chosen in Reserve 2 under slot 2 when Reserve 1 stays empty', async () => {
    const data = fixture(); data.targets[0].current = { characterId: 'main', savedCharacterId: 'main', picks: [], slots: [null, null] }; await render(data);
    await click('Pick blade second'); fetcher.mockResolvedValue(response()); await save();
    expect(body(0)).toMatchObject({ picks: [1], slots: [1] });
  });
  it('sends the character switch to the night the member is signed up for', async () => {
    const data = fixture(); data.targets[0].signupRaidId = 'night-two'; await render(data); await choose('alt'); await click('Clear first'); await click('Clear second');
    fetcher.mockResolvedValue(response()); await save();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/raids/raid/reserves', '/api/raids/night-two/signup/character']);
  });
  it('keeps a blocked pick saved with another character in the draft, so an unchanged save and an edit of another slot both send it', async () => {
    const data = fixture(); data.table.blocked = [7];
    data.targets[0].current = { characterId: 'alt', savedCharacterId: 'main', picks: [7], slots: [null, 7] };
    await render(data); fetcher.mockResolvedValue(response()); await save();
    expect(body(0)).toMatchObject({ characterId: 'alt', picks: [7], slots: [1] });
    await render(data, false); await render(data); await click('Pick blade'); await save();
    expect(body(1)).toMatchObject({ characterId: 'alt', picks: [1, 7], slots: [0, 1] });
  });
  describe('previewing a character with a blocked pick saved under another', () => {
    const blocked = () => {
      const data = fixture(); data.table.blocked = [7];
      data.targets[0].characters.push({ id: 'third', name: 'Duplicate', wowClass: 'rogue', isMain: false });
      data.targets[0].current = { characterId: 'alt', savedCharacterId: 'main', picks: [7], slots: [null, 7] };
      return data;
    };
    it('restores the pick when the member returns to the character brought tonight, so an unchanged save still sends it', async () => {
      await render(blocked()); await choose('third'); await choose('alt'); fetcher.mockResolvedValue(response()); await save();
      expect(body(0)).toMatchObject({ characterId: 'alt', picks: [7], slots: [1] });
    });
    it('keeps the pick for the brought character even when it also won the item', async () => {
      const data = blocked(); data.targets[0].blockedHr = { alt: [7] };
      await render(data); await choose('third'); await choose('alt'); fetcher.mockResolvedValue(response()); await save();
      expect(body(0)).toMatchObject({ characterId: 'alt', picks: [7], slots: [1] });
    });
    const urls = () => fetcher.mock.calls.map(([url]) => url);
    it('a switch with the blocked pick as the only pick is saved by the switch answer alone, with no clear after it', async () => {
      await render(blocked()); await choose('third'); fetcher.mockResolvedValue(response(200, { removed: [{ kind: 'SR', itemId: 7, itemName: 'Blade', reason: 'Blocked' }] })); await save();
      expect(urls()).toEqual(['/api/raids/raid/signup/character']);
      expect(body(0)).toEqual({ characterId: 'third' });
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining('Blade') })); expect(onClose).toHaveBeenCalledOnce();
      await render(blocked(), false); await render(blocked()); await choose('main'); await save();
      expect(urls().slice(1)).toEqual(['/api/raids/raid/signup/character']);
      expect(body(1)).toEqual({ characterId: 'main' });
    });
    it('a refused switch writes no clear, so the saved pick stays', async () => {
      await render(blocked()); await choose('third'); fetcher.mockResolvedValue(response(409, { error: 'Sign-ups are locked.' })); await save();
      expect(urls()).toEqual(['/api/raids/raid/signup/character']);
      expect(host.textContent).toContain('Sign-ups are locked.'); expect(onClose).not.toHaveBeenCalled();
    });
    it('Keep at the switch confirmation writes nothing; Confirm sends the switch again and that completes the save', async () => {
      await render(blocked()); await choose('third'); fetcher.mockResolvedValueOnce(response(409, { error: 'Switching gives up your core slot.', needsConfirm: true })); await save();
      await click('Keep my slot');
      expect(urls()).toEqual(['/api/raids/raid/signup/character']); expect(onClose).not.toHaveBeenCalled();
      fetcher.mockResolvedValueOnce(response(409, { error: 'Switching gives up your core slot.', needsConfirm: true })); await save();
      fetcher.mockResolvedValue(response()); await click('Confirm');
      expect(urls()).toEqual(['/api/raids/raid/signup/character', '/api/raids/raid/signup/character', '/api/raids/raid/signup/character']);
      expect(body(2)).toEqual({ characterId: 'third', confirm: true });
    });
    it('with an explicit removal too, only that slot is removed, by number, and the switch follows', async () => {
      const data = blocked(); data.targets[0].current = { characterId: 'alt', savedCharacterId: 'main', picks: [1, 7], slots: [1, 7] };
      await render(data); await click('Clear first'); await choose('third'); fetcher.mockResolvedValue(response()); await save();
      expect(urls()).toEqual(['/api/raids/raid/reserves', '/api/raids/raid/signup/character']);
      expect(body(0)).toEqual({ characterId: 'alt', remove: [{ slot: 0, itemId: 1 }] });
      expect(body(1)).toEqual({ characterId: 'third' });
    });
    it('a refused switch after the removal says the removal is saved, not that everything was cleared', async () => {
      const data = blocked(); data.targets[0].current = { characterId: 'alt', savedCharacterId: 'main', picks: [1, 7], slots: [1, 7] };
      await render(data); await click('Clear first'); await choose('third');
      fetcher.mockResolvedValueOnce(response()).mockResolvedValueOnce(response(409, { error: 'Sign-ups are locked.' })); await save();
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your removal is saved. Character not changed. Sign-ups are locked.');
      expect(host.textContent).not.toContain('Reserves cleared');
    });
    it('a pick the member emptied on purpose is cleared first, then the switch follows, as before', async () => {
      await render(blocked()); await click('Clear second'); await choose('third'); fetcher.mockResolvedValue(response()); await save();
      expect(urls()).toEqual(['/api/raids/raid/reserves', '/api/raids/raid/signup/character']);
      expect(body(0)).toMatchObject({ characterId: 'third', picks: [] });
    });
    it('does not bring back a pick the member emptied on purpose', async () => {
      await render(blocked()); await click('Clear second'); await choose('third'); await choose('alt'); fetcher.mockResolvedValue(response()); await save();
      expect(body(0)).toMatchObject({ characterId: 'alt', picks: [] });
    });
  });
  it('clears first, then switches, forwarding the officer target to both routes', async () => {
    const data = fixture(); data.targets[0].self = false; await render(data); await choose('alt'); await click('Clear first'); await click('Clear second');
    fetcher.mockResolvedValue(response()); await save();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/raids/raid/reserves', '/api/raids/raid/signup/character']);
    expect(body(0)).toEqual({ characterId: 'alt', picks: [], slots: [], forUserId: 'member' });
    expect(body(1)).toEqual({ characterId: 'alt', forUserId: 'member' }); expect(onClose).toHaveBeenCalledOnce();
  });
  it.each([409, 403])('keeps cleared picks but restores the brought character on a second-step %s', async (status) => {
    await render(); await choose('alt'); await click('Clear first'); await click('Clear second');
    const error = status === 409 ? 'Sign-ups are locked.' : "That character isn't yours.";
    fetcher.mockResolvedValueOnce(response()).mockResolvedValueOnce(response(status, { error })); await save();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(`Reserves cleared. Character not changed. ${error}`);
    expect(select().value).toBe('main'); expect(select().disabled).toBe(status === 409);
    expect(notify).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce();
    fetcher.mockResolvedValue(response()); await save(); expect(body(2)).toMatchObject({ characterId: 'main', picks: [] });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('restores the saved character and makes it read-only on a first-step lock refusal', async () => {
    await render(); await choose('alt'); fetcher.mockResolvedValue(response(409, { error: 'Sign-ups are locked.' })); await save();
    expect(select().value).toBe('main'); expect(select().disabled).toBe(true); expect(host.textContent).toContain('Sign-ups are locked.');
  });
  it('does not switch when clearing fails, and does not treat an unrelated 409 as locked', async () => {
    await render(); await choose('alt'); await click('Clear first'); await click('Clear second');
    fetcher.mockResolvedValue(response(409, { error: 'Not open to reserves' })); await save();
    expect(fetcher).toHaveBeenCalledOnce(); expect(select().disabled).toBe(false); expect(host.textContent).toContain('Not open to reserves');
  });
  it('does not call the character route when cleared picks keep the same character', async () => {
    await render(); await click('Clear first'); await click('Clear second'); fetcher.mockResolvedValue(response()); await save();
    expect(fetcher).toHaveBeenCalledOnce(); expect(onClose).toHaveBeenCalledOnce();
  });
  it('shows a first-step 403 verbatim and leaves the window open', async () => {
    await render(); fetcher.mockResolvedValue(response(403, { error: "That character isn't yours." })); await save();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("That character isn't yours."); expect(onClose).not.toHaveBeenCalled();
  });
  describe('a switch that gives up a slot', () => {
    const WARNING = 'Switching to Triplicate gives up your core slot with Redtape.';
    const needs = () => response(409, { error: WARNING, needsConfirm: true });
    const dialogText = () => host.querySelector('dialog[open]:last-of-type')?.textContent ?? '';
    it('picks kept: warns before saving, Keep changes nothing, Confirm sends the same save with the go-ahead', async () => {
      await render(); await choose('alt'); fetcher.mockResolvedValueOnce(needs()); await save();
      expect(body(0)).toEqual({ characterId: 'alt', picks: [1, 2], slots: [0, 1] });
      expect(host.textContent).toContain('Give up your core slot?'); expect(host.textContent).toContain(WARNING);
      expect(notify).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled(); expect(host.querySelector('[role="alert"]')).toBeNull();
      await click('Keep my slot');
      expect(fetcher).toHaveBeenCalledOnce(); expect(onClose).not.toHaveBeenCalled();
      fetcher.mockResolvedValueOnce(needs()); await save(); fetcher.mockResolvedValueOnce(response()); await click('Confirm');
      expect(fetcher).toHaveBeenCalledTimes(3); expect(body(2)).toEqual({ characterId: 'alt', picks: [1, 2], slots: [0, 1], confirm: true });
      expect(onClose).toHaveBeenCalledOnce(); expect(notify).toHaveBeenCalledOnce();
    });
    it('picks cleared: keeps the cleared picks, Keep leaves the character, Confirm sends only the switch', async () => {
      await render(); await choose('alt'); await click('Clear first'); await click('Clear second');
      fetcher.mockResolvedValueOnce(response()).mockResolvedValueOnce(needs()); await save();
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/raids/raid/reserves', '/api/raids/raid/signup/character']);
      expect(body(1)).toEqual({ characterId: 'alt' }); expect(dialogText()).toContain('Give up your core slot?'); expect(onClose).not.toHaveBeenCalled();
      await click('Keep my slot');
      expect(fetcher).toHaveBeenCalledTimes(2); expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Reserves cleared' }));
      expect(onClose).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalled(); expect(select().value).toBe('main');
    });
    it('picks cleared: Confirm sends the switch with the go-ahead and nothing else', async () => {
      await render(); await choose('alt'); await click('Clear first'); await click('Clear second');
      fetcher.mockResolvedValueOnce(response()).mockResolvedValueOnce(needs()); await save();
      fetcher.mockResolvedValueOnce(response()); await click('Confirm');
      expect(fetcher).toHaveBeenCalledTimes(3); expect(fetcher.mock.calls[2][0]).toBe('/api/raids/raid/signup/character');
      expect(body(2)).toEqual({ characterId: 'alt', confirm: true }); expect(onClose).toHaveBeenCalledOnce(); expect(notify).toHaveBeenCalledOnce();
    });
  });
  it('handles a failed second request without announcing success', async () => {
    await render(); await choose('alt'); await click('Clear first'); await click('Clear second');
    fetcher.mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error('offline')); await save();
    expect(host.textContent).toContain("Reserves cleared. Couldn't confirm the character change."); expect(onClose).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
  });
});
