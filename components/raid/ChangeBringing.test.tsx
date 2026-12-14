// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow, RowCharacter } from '@/lib/raid-detail';
import { ChangeBringing } from './ChangeBringing';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const druid: RowCharacter = { id: 'c1', name: 'Docket Seal', wowClass: 'druid', level: 60, ownRole: 'healer', roles: ['tank', 'healer', 'dps'] };
const warlock: RowCharacter = { id: 'c2', name: 'Docket Hex', wowClass: 'warlock', level: 60, ownRole: 'dps', roles: ['dps'] };
const young: RowCharacter = { id: 'c3', name: 'Wax Seal', wowClass: 'warrior', level: 54, ownRole: 'tank', roles: ['tank', 'dps'] };
const row = (over: Partial<DetailRow> = {}): DetailRow => ({
  userId: 'u1', name: 'docket', discordName: 'docket_dc', character: 'Docket Seal', wowClass: 'druid', spec: 'Restoration', role: 'healer', ownRole: 'healer', level: 60, standing: 'ROSTER',
  response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', characterId: 'c1', characters: [druid, warlock, young], ...over,
});
const load = { taken: { tank: 1, healer: 1, dps: 2 }, slots: { tank: 2, healer: 1, dps: 2 } };

let root: Root, host: HTMLDivElement;
const fetcher = vi.fn();
const render = (props: Partial<React.ComponentProps<typeof ChangeBringing>> = {}) => act(async () => root.render(
  <ToastHost><ChangeBringing raidId="r" row={row()} load={load} {...props} /></ToastHost>,
));
const open = () => act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Change what docket brings"]')!.click());
const dialog = () => host.querySelector('dialog')!;
const radio = (name: string) => [...dialog().querySelectorAll<HTMLInputElement>('input[type="radio"]')].find((i) => i.closest('label')?.textContent?.startsWith(name))!;
const roleButtons = () => [...dialog().querySelectorAll<HTMLButtonElement>('button[role="radio"]')];
const roleButton = (label: string) => roleButtons().find((b) => b.textContent === label)!;
const click = (el: HTMLElement) => act(async () => el.click());
const button = (label: string) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === label)!;
const note = () => dialog().querySelector('[role="status"]')!.textContent;
const reply = (ok: boolean, body: unknown, status = ok ? 200 : 400) => fetcher.mockResolvedValue({ ok, status, json: async () => body });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  refresh.mockReset();
  fetcher.mockReset();
  reply(true, { character: { name: 'Docket Hex' }, removed: [], role: 'dps' });
  vi.stubGlobal('fetch', fetcher);
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('ChangeBringing window', () => {
  it('asks "What is <name> bringing?" with one line per character, the brought one selected, and its roles', async () => {
    await render();
    await open();
    expect(dialog().textContent).toContain('What is docket bringing?');
    expect([...dialog().querySelectorAll('label')].map((l) => l.textContent)).toEqual(['Docket SealDruid', 'Docket HexWarlock', 'Wax SealWarrior · Level 54']);
    expect(radio('Docket Seal').checked).toBe(true);
    expect(roleButtons().map((b) => b.textContent)).toEqual(['Tank', 'Healer', 'DPS']);
    expect(roleButton('Healer').getAttribute('aria-checked')).toBe('true');
    expect(dialog().textContent).toContain("docket gets a Discord message saying what they're bringing.");
  });

  it('opens on the role the sign-up counts in, not the character\'s own', async () => {
    await render({ row: row({ role: 'dps' }) });
    await open();
    expect(roleButton('DPS').getAttribute('aria-checked')).toBe('true');
  });

  it('picking a character selects its own role and shows only the roles it can play', async () => {
    await render({ row: row({ role: 'dps' }) });
    await open();
    await click(radio('Wax Seal'));
    expect(roleButtons().map((b) => b.textContent)).toEqual(['Tank', 'DPS']);
    expect(roleButton('Tank').getAttribute('aria-checked')).toBe('true');
    await click(radio('Docket Hex'));
    expect(roleButtons()).toHaveLength(0);
    expect(dialog().textContent).toContain('Docket Hex plays DPS.');
  });

  it('Save sends the character, the role and who it is for', async () => {
    await render();
    await open();
    await click(radio('Docket Hex'));
    await click(button('Save'));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][0]).toBe('/api/raids/r/signup/character');
    expect(fetcher.mock.calls[0][1].method).toBe('PUT');
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ characterId: 'c2', role: 'dps', forUserId: 'u1' });
    expect(refresh).toHaveBeenCalled();
  });

  it('Cancel and Escape write nothing', async () => {
    await render();
    await open();
    await click(radio('Docket Hex'));
    await click(button('Cancel'));
    await open();
    await act(async () => { dialog().dispatchEvent(new Event('cancel', { cancelable: true })); });
    expect(fetcher).not.toHaveBeenCalled();
    // Reopening starts from what the row brings, not the abandoned pick.
    expect(radio('Docket Seal').checked).toBe(true);
  });

  it('Save with nothing changed closes without writing', async () => {
    await render();
    await open();
    await click(button('Save'));
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('warns when the role is full: the slot is kept and the role goes over', async () => {
    await render();
    await open();
    await click(roleButton('DPS'));
    expect(note()).toBe('DPS are full. docket keeps a slot, so DPS will be over by 1.');
  });

  it('on the officer\'s own row does not promise to keep the slot in a full role', async () => {
    await render({ mine: true });
    await open();
    await click(roleButton('DPS'));
    expect(note()).toBe('');
  });

  it('says nothing about a role with room, or the role it is already in', async () => {
    await render();
    await open();
    await click(roleButton('Tank'));
    expect(note()).toBe('');
    await click(roleButton('Healer'));
    expect(note()).toBe('');
  });

  it('for someone on stand-by says they go to the end of the new role\'s line', async () => {
    await render({ row: row({ standing: 'BENCH' }), load: undefined });
    await open();
    await click(roleButton('DPS'));
    expect(note()).toBe('docket moves to the end of the DPS stand-by line.');
  });

  it('a character under level 60 gets the level note and "Bring <name>" on Save', async () => {
    await render();
    await open();
    await click(radio('Wax Seal'));
    expect(note()).toBe('Wax Seal is level 54, not yet 60.');
    expect(button('Bring Wax Seal')).toBeDefined();
    expect(button('Save')).toBeUndefined();
  });

  it('shows the toast with the removed reserves, and refreshes', async () => {
    reply(true, { character: { name: 'Docket Hex' }, role: 'dps', removed: [{ kind: 'SR', itemName: 'Ring of Binding', reason: 'This character already won that item.' }] });
    await render();
    await open();
    await click(radio('Docket Hex'));
    await click(button('Save'));
    expect(host.textContent).toContain('docket now brings Docket Hex as DPS');
    expect(host.textContent).toContain("They'll get a Discord message. Removed soft reserve on Ring of Binding: This character already won that item.");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('shows the route\'s message, or the generic one, and leaves the row as it was', async () => {
    reply(false, { error: 'Sign-ups are closed.' }, 409);
    await render();
    await open();
    await click(radio('Docket Hex'));
    await click(button('Save'));
    expect(host.textContent).toContain('Sign-ups are closed.');
    expect(refresh).not.toHaveBeenCalled();
    reply(false, null, 500);
    await open();
    await click(radio('Docket Hex'));
    await click(button('Save'));
    expect(host.textContent).toContain('Couldn’t save that — try again.'.replace('’', "'"));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('on the officer\'s own row asks "Give up your slot?" and Confirm sends the change again with confirm', async () => {
    fetcher.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'DPS are full. Switching to DPS gives up your Healer slot, and you\'ll go on stand-by for DPS.', needsConfirm: true }) });
    await render({ mine: true });
    await open();
    expect(dialog().textContent).not.toContain('Discord message');
    await click(roleButton('DPS'));
    await click(button('Save'));
    const warning = [...host.querySelectorAll('dialog')].find((d) => d.textContent?.includes('Give up your slot?'))!;
    expect(warning.textContent).toContain('DPS are full. Switching to DPS gives up your Healer slot');
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => [...warning.querySelectorAll('button')].find((b) => b.textContent === 'Confirm')!.click());
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ characterId: 'c1', role: 'dps', forUserId: 'u1', confirm: true });
    expect(host.textContent).toContain('docket now brings Docket Hex as DPS');
    expect(host.textContent).not.toContain("They'll get a Discord message.");
  });

  it('Keep my slot writes nothing more', async () => {
    fetcher.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'DPS are full.', needsConfirm: true }) });
    await render({ mine: true });
    await open();
    await click(roleButton('DPS'));
    await click(button('Save'));
    const warning = [...host.querySelectorAll('dialog')].find((d) => d.textContent?.includes('Give up your slot?'))!;
    await act(async () => [...warning.querySelectorAll('button')].find((b) => b.textContent === 'Keep my slot')!.click());
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
