// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeriesInput } from '@/lib/raid-series-rules';
import { SeriesForm } from './SeriesForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const requirements = { tank: 1, healer: 1, dps: 3 };
const ubrs = { id: 'ubrs', name: 'Upper Blackrock Spire', durationMin: 180, requirements };
const long = { id: 'long', name: 'T'.repeat(60), durationMin: 180, requirements };
const initial: SeriesInput = { templateId: 'ubrs', weekday: 2, startTime: '20:00', durationMin: 180, notes: '', titleAddition: '', postAheadDays: 14, lockMinutesBefore: 120, horizonWeeks: 4, active: true };

const mira = { id: 'mira', name: 'Mira Sollen', member: 'mira', userId: 'mira', wowClass: 'priest', spec: 'Holy', role: 'healer', rank: 'raider', core: false, eligible: true, removalMovesToStandby: false, notes: [] };
const fetchMock = vi.fn();

let root: Root, host: HTMLDivElement;
const onSubmit = vi.fn(async () => null);
const render = (props: Partial<Parameters<typeof SeriesForm>[0]> = {}) =>
  act(async () => root.render(<SeriesForm templates={[ubrs, long]} initial={initial} submitLabel="Add series" onSubmit={onSubmit} {...props} />));
const box = () => [...host.querySelectorAll('label')].find((l) => l.textContent === 'Title addition')!.parentElement!.querySelector('input') as HTMLInputElement;
const change = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = () => act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  onSubmit.mockClear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ characters: [mira], lockInHours: null }) });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  host.remove();
});

describe('SeriesForm title addition', () => {
  it('starts with the stored addition on Edit and shows the title every raid gets', async () => {
    await render({ initial: { ...initial, titleAddition: 'Key Run' } });
    expect(box().value).toBe('Key Run');
    expect(host.textContent).toContain('Every raid\'s title reads “Upper Blackrock Spire: Key Run”.');
  });

  it('sends the tidied addition, and none when blank', async () => {
    await render();
    await change(box(), ' Key   Run ');
    await submit();
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ titleAddition: 'Key Run' }));
    await change(box(), '  ');
    await submit();
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ titleAddition: null }));
  });

  it('shows the too-long title under the box and does not submit', async () => {
    await render({ initial: { ...initial, templateId: 'long' } });
    await change(box(), 'x'.repeat(26));
    expect(box().getAttribute('aria-invalid')).toBe('true');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')?.textContent).toMatch(/100 characters or fewer/);
  });
});

describe('SeriesForm core members and roster lock-in', () => {
  const field = (label: string) => [...host.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label))!.parentElement!.querySelector('input') as HTMLInputElement;
  const click = (el: Element) => act(async () => (el as HTMLElement).click());

  it('calls the sign-ups field "Sign-ups close (minutes before)"', async () => {
    await render();
    expect(host.textContent).toContain('Sign-ups close (minutes before)');
    expect(host.textContent).not.toContain('Lock sign-ups');
  });

  it('sends the stored core list and lock-in on Edit, and says raids copy the list', async () => {
    await render({ initial: { ...initial, core: ['mira'], lockInHours: 36 } });
    expect(field('Roster lock-in').value).toBe('36');
    expect(host.textContent).toContain('1 picked');
    expect(host.textContent).toContain('Every raid the series makes copies this core list. Change it on one raid later with Edit raid.');
    expect(host.textContent).toContain('36 hours before: Monday 8:00 AM guild');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ core: ['mira'], lockInHours: 36 }));
  });

  it('asks for the saved series’ own core when editing, and loads the plain roster for a new series', async () => {
    await render({ seriesId: 's/1' });
    expect(fetchMock).toHaveBeenCalledWith('/api/roster?seriesId=s%2F1', expect.anything());
    await render({ seriesId: undefined });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/roster', expect.anything());
  });

  it('keeps a departed core member visible, lets it be unticked, and then saves without it', async () => {
    const gone = { ...mira, id: 'gone', name: 'Gone Healer', userId: 'gone', eligible: false, notes: [{ tone: 'warn', text: 'Can no longer sign up for raids. Untick to remove them.' }] };
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ characters: [mira, gone], lockInHours: null }) });
    await render({ seriesId: 's1', initial: { ...initial, core: ['gone'] } });
    expect(host.textContent).toContain('Can no longer sign up for raids. Untick to remove them.');
    await click([...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Healers'))!);
    await click([...host.querySelectorAll('dialog label')].find((l) => l.textContent?.includes('Gone Healer'))!.querySelector('input')!);
    expect([...host.querySelectorAll('dialog label')].some((l) => l.textContent?.includes('Gone Healer'))).toBe(false);
    await click([...host.querySelectorAll('dialog button')].find((b) => b.textContent === 'Done')!);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ core: [] }));
  });

  it('starts a new series with no core members and a 24-hour lock-in, and sends what is picked', async () => {
    await render();
    expect(field('Roster lock-in').value).toBe('24');
    await click([...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Healers'))!);
    await click([...host.querySelectorAll('dialog label')].find((l) => l.textContent?.includes('Mira Sollen'))!.querySelector('input')!);
    await click([...host.querySelectorAll('dialog button')].find((b) => b.textContent === 'Done')!);
    await change(field('Roster lock-in'), '36');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ core: ['mira'], lockInHours: 36 }));
  });

  it('refuses a lock-in later than sign-ups close before saving', async () => {
    await render();
    await change(field('Roster lock-in'), '1');
    expect(field('Roster lock-in').getAttribute('aria-invalid')).toBe('true');
    expect(host.textContent).toContain("Lock-in can't be later than sign-ups close");
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    await change(field('Roster lock-in'), '2');
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shows the range message for a huge or non-finite lock-in instead of throwing, and saves nothing', async () => {
    await render();
    for (const value of ['9999999999', '1e400', '-5', '1.5']) {
      await change(field('Roster lock-in'), value);
      expect(field('Roster lock-in').getAttribute('aria-invalid')).toBe('true');
      expect(host.textContent).toContain('Roster lock-in is a whole number of hours, up to');
    }
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    await change(field('Roster lock-in'), '36');
    expect(host.textContent).toContain('36 hours before: Monday 8:00 AM guild');
  });

  it('shows the route’s refusal in the form’s error line', async () => {
    onSubmit.mockResolvedValueOnce('Pick at most 40 core characters.' as never);
    await render();
    await submit();
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Pick at most 40 core characters.');
  });
});
