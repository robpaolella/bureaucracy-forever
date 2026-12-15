// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow } from '@/lib/raid-detail';
import { MoveToStandbyButton } from './MoveToStandbyModal';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({
  userId: `u-${name}`, name, discordName: `${name}_dc`, character: `${name} Quill`, wowClass: 'priest', spec: 'Holy', role: 'healer', level: null, standing: 'ROSTER',
  response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', rank: 'RAIDER', ...over,
});
const notary = row('notary');
const line = [row('kaelm', { standing: 'BENCH' }), row('torenv', { standing: 'BENCH', response: 'tentative' }), row('selab', { standing: 'BENCH', rank: 'SOCIAL' })];

let root: Root, host: HTMLDivElement;
const fetchMock = vi.fn();
const render = (props: Partial<React.ComponentProps<typeof MoveToStandbyButton>> = {}) =>
  act(async () => root.render(<ToastHost><MoveToStandbyButton raidId="r" row={notary} role="healer" choices={line} next="u-kaelm" {...props} /></ToastHost>));
const dialog = () => host.querySelector('dialog')!;
const button = (label: string) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === label)!;
const radios = () => [...dialog().querySelectorAll<HTMLInputElement>('input[type="radio"]')];
const open = () => act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
const sent = () => JSON.parse(fetchMock.mock.calls[0][1].body);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('MoveToStandbyButton', () => {
  it('opens a window that defaults to leaving the spot open and tags the next in line', async () => {
    await render();
    await open();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('h2')?.textContent).toBe('Move notary to stand-by?');
    expect(dialog().textContent).toContain('Who gets the Healer slot');
    expect(radios().map((r) => r.checked)).toEqual([true, false, false, false]);
    expect(dialog().textContent).toContain('Leave the spot open');
    expect(dialog().textContent).toContain('Next in line');
    expect(dialog().textContent).toContain('Discord name selab_dc · Accepted · Social');
    expect(dialog().textContent).toContain('notary gets a Discord message and stays on stand-by until an officer moves them back.');
    await act(async () => button('Move to stand-by').click());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/raids/r/signups/u-notary');
    expect(fetchMock.mock.calls[0][1].method).toBe('PATCH');
    expect(sent()).toEqual({ standing: 'BENCH' });
    expect(host.textContent).toContain('notary moved to stand-by; the Healer slot is open');
    expect(refresh).toHaveBeenCalled();
  });

  it('for an unanswered core holder: says the core slot ends, that they stay unanswered, and sends the move', async () => {
    await render({ row: row('lumen', { response: null, core: true, held: true }) });
    await open();
    expect(dialog().textContent).toContain("lumen's core slot ends.");
    expect(dialog().textContent).toContain("lumen hasn't answered, so they get no message and stay unanswered.");
    expect(dialog().textContent).not.toContain('gets a Discord message');
    expect(radios().map((r) => r.checked)).toEqual([true, false, false, false]);
    await act(async () => button('Move to stand-by').click());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/raids/r/signups/u-lumen');
    expect(sent()).toEqual({ standing: 'BENCH' });
    expect(host.textContent).toContain("lumen's core slot ended; the Healer slot is open");
    expect(host.textContent).not.toContain('stand-by;');
  });

  it('for an unanswered core holder with nobody waiting: the toast says the slot is open', async () => {
    await render({ row: row('lumen', { response: null, core: true, held: true }), choices: [], next: null });
    await open();
    await act(async () => button('Move to stand-by').click());
    expect(host.textContent).toContain("lumen's core slot ended; the Healer slot is open");
    expect(host.textContent).not.toContain('moved to stand-by');
  });

  it('sends the member the officer chose instead', async () => {
    await render();
    await open();
    await act(async () => radios()[2].click());
    expect(radios().map((r) => r.checked)).toEqual([false, false, true, false]);
    await act(async () => button('Move to stand-by').click());
    expect(sent().replacementUserId).toBe('u-torenv');
    expect(host.textContent).toContain('notary moved to stand-by; torenv took the Healer slot');
  });

  it('with only Tentatives and socials waiting, tags nobody and preselects the first', async () => {
    await render({ choices: line.slice(1), next: null });
    await open();
    expect(dialog().textContent).not.toContain('Next in line');
    expect(radios().map((r) => r.checked)).toEqual([true, false, false]);
  });

  it('with nobody waiting there is no choice and no replacement is sent', async () => {
    await render({ choices: [], next: null });
    await open();
    expect(radios()).toHaveLength(0);
    expect(dialog().textContent).toContain('Nobody is on stand-by for Healers, so the Healer slot opens. The next Healer who accepts takes it.');
    await act(async () => button('Move to stand-by').click());
    expect(sent()).toEqual({ standing: 'BENCH' });
    expect(host.textContent).toContain('notary moved to stand-by; the Healer slot is open');
  });

  it('says a core member\'s core slot ends', async () => {
    await render({ row: row('notary', { core: true }) });
    await open();
    expect(dialog().textContent).toContain("notary's core slot ends.");
  });

  it('leaves out the core line for a member who is not core', async () => {
    await render();
    await open();
    expect(dialog().textContent).not.toContain('core slot');
  });

  it('Cancel writes nothing and closes', async () => {
    await render();
    await open();
    await act(async () => button('Cancel').click());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(dialog().open).toBe(false);
  });

  it('shows the route\'s refusal and closes', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'That member is no longer on stand-by.' }) });
    await render();
    await open();
    await act(async () => button('Move to stand-by').click());
    expect(host.textContent).toContain('That member is no longer on stand-by.');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('starts with the spot open again after Cancel', async () => {
    await render();
    await open();
    await act(async () => radios()[3].click());
    await act(async () => button('Cancel').click());
    await open();
    expect(radios().map((r) => r.checked)).toEqual([true, false, false, false]);
  });

  it('keeps each row\'s choice separate when several windows are mounted', async () => {
    await act(async () => root.render(
      <ToastHost>
        <MoveToStandbyButton raidId="r" row={row('one')} role="healer" choices={line} next="u-kaelm" />
        <MoveToStandbyButton raidId="r" row={row('two')} role="healer" choices={line} next="u-kaelm" />
      </ToastHost>,
    ));
    const dialogs = [...host.querySelectorAll('dialog')];
    const checked = (d: Element) => [...d.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((r) => r.checked);
    await act(async () => host.querySelectorAll<HTMLButtonElement>(':scope > button, button')[0].click());
    await act(async () => dialogs[0].querySelectorAll<HTMLInputElement>('input[type="radio"]')[3].click());
    await act(async () => [...dialogs[1].querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click());
    const groupOf = (d: Element) => d.querySelector<HTMLInputElement>('input[type="radio"]')!.name;
    expect(groupOf(dialogs[0])).not.toBe(groupOf(dialogs[1]));
    expect(checked(dialogs[0])).toEqual([false, false, false, true]);
    expect(checked(dialogs[1])).toEqual([true, false, false, false]);
  });
});
