// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import { AnswerFor } from './AnswerFor';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

let root: Root, host: HTMLDivElement;
const fetcher = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  fetcher.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

// An officer answering for someone is never asked about the member's character level (#567).
it('writes an officer’s answer for a member straight away, with no question', async () => {
  await act(async () => root.render(<ToastHost><AnswerFor raidId="r" userId="u1" name="Grimbo" current={null} /></ToastHost>));
  const select = host.querySelector('select')!;
  await act(async () => { select.value = 'accept'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(host.querySelector('dialog')).toBeNull();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'accept', forUserId: 'u1' });
});

it('asks which linked nights to answer for, but clears this night immediately', async () => {
  const linked = { id: 'r2', name: 'Raid', startsAt: '2030-01-03T04:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up' as const };
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ results: [
    { startsAt: '2030-01-01T04:00:00Z', outcome: 'unchanged', message: null, place: 'roster', role: 'healer' },
    { startsAt: '2030-01-03T04:00:00Z', outcome: 'saved', message: null, place: 'standby', role: 'dps' },
  ] }) });
  await act(async () => root.render(<ToastHost><AnswerFor raidId="r" userId="u1" name="A very long Discord name that wraps" current="accept" linked={linked} startsAt="2030-01-01T04:00:00Z" /></ToastHost>));
  const select = host.querySelector('select')!;
  await act(async () => { select.value = 'tentative'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(fetcher).not.toHaveBeenCalled();
  expect(host.querySelector('dialog')?.textContent).toContain('Mark A very long Discord name that wraps Tentative?');
  expect(host.querySelector('dialog')?.textContent).toContain('Both nights');
  const save = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Save')!;
  await act(async () => save.click());
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ response: 'tentative', forUserId: 'u1', bothNights: true });
  expect(host.textContent).toContain('A very long Discord name that wraps marked tentative on both nights');
  expect(host.textContent).toContain('Monday: already marked.');

  await act(async () => { select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ response: null, forUserId: 'u1' });
  expect(host.querySelector('dialog')).toBeNull();
});
