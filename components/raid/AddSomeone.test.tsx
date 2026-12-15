// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import { AddSomeone, type Addable } from './AddSomeone';
import { ManageSignupsProvider, useManageSignups } from './ManageSignups';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const members: Addable[] = [{ id: 'u1', name: 'Amy', rank: 'Raider' }, { id: 'u2', name: 'Zed', rank: 'Trial' }];
const fetcher = vi.fn();
let root: Root, host: HTMLDivElement;

function Switch() {
  const { on, setOn } = useManageSignups();
  return <button type="button" onClick={() => setOn(!on)}>switch</button>;
}
const linked = { id: 'r2', name: 'Raid', startsAt: '2030-01-03T04:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up' as const };
const render = (list: Addable[] = members, withLinked = false) => act(async () => root.render(
  <ToastHost><ManageSignupsProvider><Switch /><AddSomeone raidId="r" members={list} {...(withLinked ? { linked, startsAt: '2030-01-01T04:00:00Z' } : {})} /></ManageSignupsProvider></ToastHost>,
));
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);
const manage = () => act(async () => button('switch')!.click());
const open = async () => { await manage(); await act(async () => button('Add someone')!.click()); };
const choose = (select: HTMLSelectElement, value: string) => act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
const selects = () => [...host.querySelectorAll('dialog select')] as HTMLSelectElement[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  refresh.mockReset();
  fetcher.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('Add someone', () => {
  it('shows only while Manage sign-ups is on', async () => {
    await render();
    expect(button('Add someone')).toBeUndefined();
    await manage();
    expect(button('Add someone')).toBeDefined();
    await manage();
    expect(button('Add someone')).toBeUndefined();
  });

  it('lists the members with their rank, and sets their answer through the sign-up route for them', async () => {
    await render();
    await open();
    const [member, answer] = selects();
    expect([...member.options].map((o) => o.textContent)).toEqual(['Choose a member…', 'Amy · Raider', 'Zed · Trial']);
    expect([...answer.options].map((o) => o.textContent)).toEqual(['Accepted', 'Tentative', 'Absent']);
    expect(host.querySelector('dialog')?.textContent).not.toContain('Both nights');
    expect(button('Add')!.disabled).toBe(true);
    await choose(member, 'u2');
    await act(async () => button('Add')!.click());
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][0]).toBe('/api/raids/r/signup');
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept', forUserId: 'u2' });
    expect(refresh).toHaveBeenCalled();
    expect(host.textContent).toContain('Zed marked accepted');
  });

  it('sends the answer the officer picked', async () => {
    await render();
    await open();
    const [member, answer] = selects();
    await choose(member, 'u1');
    await choose(answer, 'absent');
    await act(async () => button('Add')!.click());
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'absent', forUserId: 'u1' });
  });

  it('defaults to both linked nights, shows their result, and can send this night only', async () => {
    fetcher.mockResolvedValue({ ok: true, json: async () => ({ results: [
      { startsAt: '2030-01-01T04:00:00Z', outcome: 'saved', message: null, place: 'roster', role: 'healer' },
      { startsAt: '2030-01-03T04:00:00Z', outcome: 'skipped', message: 'This raid was cancelled.', place: null, role: null },
    ] }) });
    await render(members, true);
    await open();
    expect(host.querySelector('dialog')?.textContent).toContain('Add them to');
    expect(host.querySelector('dialog')?.textContent).toContain('Both nights');
    await choose(selects()[0], 'u1');
    await act(async () => button('Add')!.click());
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept', forUserId: 'u1', bothNights: true });
    expect(host.textContent).toContain('Amy marked accepted for Monday, Dec 31');
    expect(host.textContent).toContain("Wednesday wasn't changed: This raid was cancelled.");

    await act(async () => button('Add someone')!.click());
    await choose(selects()[0], 'u1');
    const thisNight = [...host.querySelectorAll('dialog input[type="radio"]')].find((input) => !(input as HTMLInputElement).checked)!;
    await act(async () => (thisNight as HTMLInputElement).click());
    await act(async () => button('Add')!.click());
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ response: 'accept', forUserId: 'u1' });
  });

  it("shows the route's refusal in the window, keeps it open and refreshes nothing", async () => {
    fetcher.mockResolvedValue({ ok: false, json: async () => ({ error: 'Social members do not sign up for raids.' }) });
    await render();
    await open();
    await choose(selects()[0], 'u1');
    await act(async () => button('Add')!.click());
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toBe('Social members do not sign up for raids.');
    expect(refresh).not.toHaveBeenCalled();
    expect(host.querySelector('dialog')?.hasAttribute('open')).toBe(true);
  });

  it('falls back to the save-failed line when the request itself fails', async () => {
    fetcher.mockRejectedValue(new Error('offline'));
    await render();
    await open();
    await choose(selects()[0], 'u1');
    await act(async () => button('Add')!.click());
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toMatch(/./);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('says so when nobody is left to add, with nothing to submit', async () => {
    await render([]);
    await open();
    expect(host.querySelector('dialog')?.textContent).toContain('Every raider, trial and officer is already on this raid.');
    expect(selects()).toHaveLength(0);
    expect(button('Add')).toBeUndefined();
  });
});
