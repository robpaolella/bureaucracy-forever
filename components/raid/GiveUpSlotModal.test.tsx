// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GIVE_UP } from '@/content/raid';
import { GiveUpSlotModal, type GiveUp } from './GiveUpSlotModal';

vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));

let root: Root, host: HTMLDivElement;
const onKeep = vi.fn(), onConfirm = vi.fn();
const render = (warning: GiveUp | null) => act(async () => root.render(<GiveUpSlotModal warning={warning} onKeep={onKeep} onConfirm={onConfirm} />));
const dialog = () => host.querySelector('dialog')!;
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!;

beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('GiveUpSlotModal', () => {
  it('shows the server text with the site wording, and Keep my slot first', async () => {
    await render({ text: 'Declining gives up your Healer slot. It may go to someone on stand-by.' });
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('h2')?.textContent).toBe('Give up your slot?');
    expect(dialog().textContent).toContain('Answering Absent gives up your Healer slot. It may go to someone on stand-by.');
    expect(dialog().querySelector('button')?.textContent).toBe('Keep my slot');
    expect(button('Confirm').className).toContain('text-stop');
  });

  it('names a core slot in the title', async () => {
    await render({ text: 'Bringing Paper Trail gives up your core slot with Red Tape. Paper Trail signs up like anyone else.' });
    expect(dialog().querySelector('h2')?.textContent).toBe('Give up your core slot?');
  });

  it('adds the raid line from a list row', async () => {
    await render({ text: 'Switching to Tentative gives up your Healer slot.', raid: { name: "Onyxia's Lair", startsAt: '2030-12-01T04:00:00Z' } });
    expect(dialog().textContent).toContain("Onyxia's Lair · Sat, Nov 30");
  });

  it('calls Keep for the button, Escape and the backdrop, and Confirm for Confirm', async () => {
    await render({ text: 'Switching to Tentative gives up your Healer slot.' });
    await act(async () => { button(GIVE_UP.keep).click(); });
    await act(async () => { dialog().dispatchEvent(new Event('cancel', { cancelable: true })); });
    await act(async () => { dialog().click(); });
    expect(onKeep).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => { button(GIVE_UP.confirm).click(); });
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it('asks about an overlapping raid with its own title and buttons, Go back first', async () => {
    await render({ overlap: true, text: "You're also core in Onyxia's Lair, Sat, Nov 30 · 8:00 PM guild time. It overlaps this raid, so you may not make both." });
    expect(dialog().querySelector('h2')?.textContent).toBe('Answer for an overlapping raid?');
    expect(dialog().textContent).toContain("You're also core in Onyxia's Lair");
    expect(dialog().querySelector('button')?.textContent).toBe('Go back');
    expect(host.textContent).not.toContain('Keep my slot');
    await act(async () => { button('Go back').click(); });
    await act(async () => { dialog().dispatchEvent(new Event('cancel', { cancelable: true })); });
    await act(async () => { dialog().click(); });
    expect(onKeep).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => { button('Answer anyway').click(); });
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});
