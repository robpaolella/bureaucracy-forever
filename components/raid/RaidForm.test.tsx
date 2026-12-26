// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyRaidInput, type RaidTemplateOption } from '@/lib/raids';
import { setViewerTimeZone } from '@/components/time/useViewerTimeZone';
import { RaidForm } from './RaidForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mc: RaidTemplateOption = { id: 'mc', name: 'Molten Core', durationMin: 240, requirements: { tank: 3, healer: 9, dps: 23 } };
const short: RaidTemplateOption = { id: 'zg', name: 'Zul’Gurub', durationMin: 75, requirements: { tank: 2, healer: 4, dps: 14 } };
const initial = emptyRaidInput({}, new Date('2099-01-01T12:00:00Z'));

let root: Root, host: HTMLDivElement;
const onSubmit = vi.fn(async () => null);
/** The officers-only character lookup the picker reads (app/api/roster GET), with sample characters. */
const coreChar = (id: string, name: string, member: string, over: Record<string, unknown> = {}) => ({ id, name, member, userId: member, wowClass: 'priest', spec: 'Holy', role: 'healer', rank: 'raider', core: false, eligible: true, removalMovesToStandby: false, notes: [], ...over });
const roster = { characters: [coreChar('mira', 'Mira Sollen', 'mira'), coreChar('oakley', 'Oakley Brin', 'addendum', { core: true })], lockInHours: 36 };
const fetchMock = vi.fn();
const answer = (body: unknown, ok = true) => fetchMock.mockResolvedValue({ ok, json: async () => body });
const render = (templates: RaidTemplateOption[], props: Partial<Parameters<typeof RaidForm>[0]> = {}) =>
  act(async () => root.render(<RaidForm initial={initial} templates={templates} submitLabel="Schedule" onSubmit={onSubmit} onCancel={() => {}} {...props} />));
const field = (label: string) => [...host.querySelectorAll('label')].find((l) => l.textContent?.startsWith(label))!.parentElement!.querySelector('select, input') as HTMLSelectElement | HTMLInputElement;
const change = (el: HTMLSelectElement | HTMLInputElement, value: string) =>
  act(async () => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
const needed = (role: string) => Number((host.querySelector(`input[type=number][id$="-${role}"]`) as HTMLInputElement).value);
const submit = () => act(async () => host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  onSubmit.mockClear();
  fetchMock.mockReset();
  answer(roster);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => root.unmount());
  host.remove();
});

describe('RaidForm template', () => {
  it('fills Length and Needed from the picked template, and replaces them on another pick', async () => {
    await render([mc, short]);
    await change(field('Raid'), 'mc');
    expect((field('Length') as HTMLSelectElement).value).toBe('240');
    expect(host.querySelectorAll('input[type=number][id$="-tank"], input[type=number][id$="-healer"], input[type=number][id$="-dps"]')).toHaveLength(3);
    expect([needed('tank'), needed('healer'), needed('dps')]).toEqual([3, 9, 23]);
    expect([...host.querySelectorAll('fieldset label')].map((l) => l.textContent)).toEqual(['Tank', 'Healer', 'DPS']);
    await change(field('Raid'), 'zg');
    expect((field('Length') as HTMLSelectElement).value).toBe('75');
    expect(needed('tank')).toBe(2);
  });

  it('shows a 75-minute template length with its label', async () => {
    await render([short]);
    await change(field('Raid'), 'zg');
    const option = [...(field('Length') as HTMLSelectElement).options].find((o) => o.value === '75');
    expect(option?.textContent).toBe('1 hour 15 minutes');
  });

  it('sends what the officer changed after picking', async () => {
    await render([mc]);
    await change(field('Raid'), 'mc');
    await change(field('Length'), '300');
    await change(host.querySelector('input[type=number][id$="-tank"]') as HTMLInputElement, '4');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ templateId: 'mc', durationMin: 300, requirements: { tank: 4, healer: 9, dps: 23 } }));
  });

  it('leaves the Needed total to the server and shows its message', async () => {
    onSubmit.mockResolvedValueOnce('Tank, healer and DPS must add up to 40.' as never);
    await render([mc]);
    await change(field('Raid'), 'mc');
    for (const role of ['tank', 'healer', 'dps']) await change(host.querySelector(`input[type=number][id$="-${role}"]`) as HTMLInputElement, '0');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ requirements: { tank: 0, healer: 0, dps: 0 } }));
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Tank, healer and DPS must add up to 40.');
  });

  it('will not submit without a template', async () => {
    await render([mc]);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Pick a raid template.');
  });

  it('shows the template but locks it on an event that has one', async () => {
    await render([mc], { initial: { ...initial, templateId: 'mc' }, templateLocked: true });
    expect(field('Raid').disabled).toBe(true);
    expect((field('Raid') as HTMLSelectElement).value).toBe('mc');
  });

  it('with no active templates, says one is needed, links to raid management and cannot submit', async () => {
    await render([]);
    expect(host.textContent).toContain('Set up a raid template before you schedule a raid.');
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/officers/raids');
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Schedule')!;
    expect(button.disabled).toBe(true);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('RaidForm Reserves allowed switch', () => {
  const sw = () => [...host.querySelectorAll<HTMLButtonElement>('button[role=switch]')].find((b) => host.querySelector(`label[for="${b.id}"]`)?.textContent === 'Reserves allowed') ?? null;
  const ready = { ...initial, templateId: 'mc' };

  it('shows while loot is on, on by default when scheduling', async () => {
    await render([mc], { lootOn: true });
    expect(sw()?.getAttribute('aria-checked')).toBe('true');
    expect(host.textContent).toContain('Reserves allowed');
  });

  it('shows the stored value on Edit', async () => {
    await render([mc], { lootOn: true, initial: { ...ready, reservesAllowed: false } });
    expect(sw()?.getAttribute('aria-checked')).toBe('false');
  });

  // Review of e5a67f5: the holder line counts one night, so only a shared pair (one set for both nights) may show it.
  it('says how many members hold the count on a shared pair, and not on an older pair that counts per night', async () => {
    const edit = { ...ready, reserveCount: 3 };
    await render([mc], { lootOn: true, initial: edit, raidId: 'r1', reservesPair: 'shared', reserveHolds: [3, 3, 1] });
    expect(host.textContent).toContain('3 members have picked, 2 hold 3.');
    await render([mc], { lootOn: true, initial: edit, raidId: 'r1', reservesPair: 'older', reserveHolds: [3, 3, 1] });
    expect(host.textContent).not.toContain('have picked');
  });

  it('sends what the officer chose', async () => {
    await render([mc], { lootOn: true, initial: ready });
    await act(async () => sw()!.click());
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ reservesAllowed: false }));
  });

  it('is hidden and not sent while loot is off', async () => {
    await render([mc], { initial: { ...ready, reservesAllowed: false } });
    expect(sw()).toBeNull();
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect((onSubmit.mock.calls as unknown[][])[0][0]).not.toHaveProperty('reservesAllowed');
  });
});

describe('RaidForm Allow stand-by switch (#868)', () => {
  const sw = () => [...host.querySelectorAll<HTMLButtonElement>('button[role=switch]')].find((b) => host.querySelector(`label[for="${b.id}"]`)?.textContent === 'Allow stand-by') ?? null;
  const ready = { ...initial, templateId: 'mc' };

  it('shows whether or not loot is on, on by default when scheduling', async () => {
    await render([mc]);
    expect(sw()?.getAttribute('aria-checked')).toBe('true');
    await render([mc], { lootOn: true });
    expect(sw()?.getAttribute('aria-checked')).toBe('true');
  });

  it('shows the stored value on Edit, and says what off means only while off', async () => {
    const hint = 'Core list only: only core members and people already signed up can Accept or be Tentative. Nobody moves in from stand-by; officers fill open slots.';
    await render([mc], { initial: { ...ready, standbyAllowed: false } });
    expect(sw()?.getAttribute('aria-checked')).toBe('false');
    expect(host.textContent).toContain(hint);
    await act(async () => sw()!.click());
    expect(host.textContent).not.toContain(hint);
  });

  it('sends what the officer chose', async () => {
    await render([mc], { initial: ready });
    await act(async () => sw()!.click());
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ standbyAllowed: false }));
  });
});

describe('RaidForm close sign-ups switch', () => {
  const sw = () => [...host.querySelectorAll<HTMLButtonElement>('button[role=switch]')].find((b) => host.querySelector(`label[for="${b.id}"]`)?.textContent === 'Close sign-ups before the start')!;
  const ready = { ...initial, templateId: 'mc' };

  it('is on by default and says when and how long before the start', async () => {
    await render([mc], { initial: ready });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    expect(host.textContent).toMatch(/Sign-ups close at .+ guild time.*, 2 hours before the start\./);
  });

  it('shows the raid’s own offset on Edit', async () => {
    await render([mc], { initial: ready, lockMinutes: 60 });
    expect(host.textContent).toMatch(/, 1 hour before the start\./);
  });

  it('starts off from the raid and says sign-ups stay open', async () => {
    await render([mc], { initial: { ...ready, closeBeforeStart: false } });
    expect(sw().getAttribute('aria-checked')).toBe('false');
    expect(host.textContent).toContain('Sign-ups stay open until the start.');
  });

  it('labels the officer’s own time with its zone when it differs from guild time', async () => {
    await act(async () => setViewerTimeZone('Asia/Tokyo'));
    await render([mc], { initial: ready });
    expect(host.textContent).toMatch(/guild time \(\d{1,2}:\d{2} [AP]M (GMT\+9|JST) yours\), 2 hours before/);
    await act(async () => setViewerTimeZone(null));
  });

  it('says sign-ups stay open until the start while the staging setting forces it', async () => {
    await render([mc], { initial: ready, openUntilStart: true });
    expect(host.textContent).toContain('Sign-ups stay open until the start.');
    expect(host.textContent).not.toMatch(/Sign-ups close at/);
  });

  it('sends what the officer chose', async () => {
    await render([mc], { initial: ready });
    await act(async () => sw().click());
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ closeBeforeStart: false }));
  });
});

describe('RaidForm title addition', () => {
  const ready = { ...initial, templateId: 'mc' };
  const box = () => field('Title addition') as HTMLInputElement;

  it('starts with the stored addition on Edit and shows the title it makes', async () => {
    await render([mc], { initial: { ...ready, titleAddition: 'Key Run' } });
    expect(box().value).toBe('Key Run');
    expect(host.textContent).toContain('The title reads “Molten Core: Key Run”.');
    expect(host.textContent).toMatch(/Molten Core: Key Run — /);
  });

  it('sends the tidied addition, and none when blank', async () => {
    await render([mc], { initial: ready });
    expect(host.textContent).toContain('Optional. Added after the raid name, such as Key Run.');
    await change(box(), '  Key   Run ');
    await submit();
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ titleAddition: 'Key Run' }));
    await change(box(), '   ');
    await submit();
    expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ titleAddition: null }));
  });

  it('shows an error line for a title too long for Discord and does not submit', async () => {
    const long: RaidTemplateOption = { ...mc, id: 'long', name: 'T'.repeat(60) };
    await render([long], { initial: { ...ready, templateId: 'long' } });
    await change(box(), 'x'.repeat(40));
    // Shown under the box as soon as it is typed, before any save.
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(host.textContent).toMatch(/100 characters or fewer/);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.querySelector('[role=alert]')?.textContent).toMatch(/100 characters or fewer/);
  });

  it('keeps the date and time preview while the addition is not valid', async () => {
    await render([mc], { initial: ready });
    await change(box(), 'x'.repeat(41));
    expect(host.textContent).toContain('Keep the title addition to 40 characters.');
    expect(host.textContent).toMatch(/Members will see Molten Core — /);
  });
});

describe('RaidForm follow-up night', () => {
  const ready = { ...initial, templateId: 'mc' };
  const add = () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Add a follow-up night')!;
  const followFields = () => [...host.querySelectorAll<HTMLInputElement>('fieldset input[type=date], fieldset input[type=time]')].slice(-2);

  it('defaults to two guild-calendar days later at the same time, sends it, and removes it again', async () => {
    await render([mc], { initial: ready });
    await act(async () => add().click());
    const [date, time] = followFields();
    expect([date.value, time.value]).toEqual(['2099-01-03', ready.time]);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ followUp: { date: '2099-01-03', time: ready.time } }));
    await act(async () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Remove')!.click());
    await submit();
    expect((onSubmit.mock.calls as unknown[][]).at(-1)?.[0]).not.toHaveProperty('followUp');
  });

  it('keeps the follow-up unchanged when the first night changes, and describes both fields with the shared note', async () => {
    await render([mc], { initial: ready });
    await act(async () => add().click());
    const [date, time] = followFields();
    await change(field('Date'), '2099-01-02');
    await change(field('Start'), '21:00');
    expect([date.value, time.value]).toEqual(['2099-01-03', ready.time]);
    expect(date.getAttribute('aria-describedby')).toBe(time.getAttribute('aria-describedby'));
    expect(document.getElementById(date.getAttribute('aria-describedby')!)?.textContent).toContain('Members answer each night.');
  });

  it('does not show while editing an existing raid', async () => {
    await render([mc], { initial: ready, raidId: 'r1' });
    expect(host.textContent).not.toContain('Add a follow-up night');
  });

  it('refuses an early or another-week follow-up before sending and marks both fields invalid', async () => {
    await render([mc], { initial: ready });
    await act(async () => add().click());
    const [date, time] = followFields();
    await change(date, '2099-01-01');
    await change(time, '19:00');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.textContent).toContain('The follow-up night has to start after the first night ends');
    expect([date.getAttribute('aria-invalid'), time.getAttribute('aria-invalid')]).toEqual(['true', 'true']);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(document.activeElement).toBe(date);
    await change(date, '2099-01-06');
    await change(time, '19:00');
    await submit();
    expect(host.textContent).toContain('The follow-up night has to be in the same raid week');
  });

  it('refuses a cleared follow-up date before sending', async () => {
    await render([mc], { initial: ready });
    await act(async () => add().click());
    const [date, time] = followFields();
    await change(date, '');
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Pick a date and a start time.');
    expect([date.getAttribute('aria-invalid'), time.getAttribute('aria-invalid')]).toEqual(['true', 'true']);
  });

  it('keeps follow-up route refusals in its box and other route refusals in the form error', async () => {
    onSubmit.mockResolvedValueOnce('The follow-up night has to be in the same raid week.' as never)
      .mockResolvedValueOnce('The follow-up night has to start after the first night ends.' as never)
      .mockResolvedValueOnce('Pick a raid template.' as never);
    await render([mc], { initial: ready });
    await act(async () => add().click());
    await submit();
    const [date] = followFields();
    expect(date.getAttribute('aria-invalid')).toBe('true');
    expect(host.querySelector('[role=alert]')).toBeNull();
    await submit();
    expect(host.querySelector('fieldset[aria-labelledby]')?.textContent).toContain('The follow-up night has to start after the first night ends.');
    expect(followFields().every((input) => input.getAttribute('aria-invalid') === 'true')).toBe(true);
    await submit();
    expect(host.querySelector('[role=alert]')?.textContent).toBe('Pick a raid template.');
  });
});

describe('RaidForm core members and roster lock-in', () => {
  const ready = { ...initial, templateId: 'mc' };
  const lockIn = () => field('Roster lock-in') as HTMLInputElement;
  const click = (el: Element) => act(async () => (el as HTMLElement).click());
  const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label))!;
  const pickMira = async () => {
    await click(button('Healers'));
    await click([...host.querySelectorAll('dialog label')].find((l) => l.textContent?.includes('Mira Sollen'))!.querySelector('input')!);
    await click([...host.querySelectorAll('dialog button')].find((b) => b.textContent === 'Done')!);
  };

  it('schedules with no core members and a 24-hour lock-in by default', async () => {
    await render([mc], { initial: ready });
    expect(lockIn().value).toBe('24');
    expect(host.textContent).toMatch(/Lock-in at .+ guild time on \w{3}, \w{3} \d+( \(.+ yours\))?, 24 hours before the start\. Can't be later than sign-ups close\./);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ core: [], lockInHours: 24 }));
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('raidId');
  });

  it('sends the picked core characters and the lock-in the officer typed', async () => {
    await render([mc], { initial: ready });
    await pickMira();
    await change(lockIn(), '36');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ core: ['mira'], lockInHours: 36 }));
  });

  it('on Edit starts from the raid’s own core list and lock-in, and sends them back', async () => {
    await render([mc], { initial: ready, raidId: 'r1' });
    expect(String(fetchMock.mock.calls[0][0])).toContain('raidId=r1');
    expect(lockIn().value).toBe('36');
    expect(host.textContent).toContain('1 picked');
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ core: ['oakley'], lockInHours: 36 }));
  });

  it('on Edit, sends neither when the roster could not be read, so the raid keeps its own', async () => {
    answer({}, false);
    await render([mc], { initial: ready, raidId: 'r1' });
    expect(host.querySelector('[role=alert]')?.textContent).toContain("Couldn't load the roster");
    await submit();
    const sent = (onSubmit.mock.calls as unknown[][])[0][0] as Record<string, unknown>;
    expect(sent).not.toHaveProperty('core');
    expect(sent).not.toHaveProperty('lockInHours');
  });

  it('refuses a lock-in later than sign-ups close before saving', async () => {
    await render([mc], { initial: ready });
    await change(lockIn(), '1');
    expect(lockIn().getAttribute('aria-invalid')).toBe('true');
    expect(host.textContent).toContain("Lock-in can't be later than sign-ups close, 2 hours before the start. Use 2 hours or more.");
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
    await change(lockIn(), '2');
    expect(lockIn().getAttribute('aria-invalid')).toBeNull();
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('allows any lock-in while sign-ups stay open until the start', async () => {
    await render([mc], { initial: { ...ready, closeBeforeStart: false } });
    await change(lockIn(), '0');
    expect(lockIn().getAttribute('aria-invalid')).toBeNull();
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ lockInHours: 0 }));
  });

  it('refuses a lock-in that is not a whole number of hours, or is too big to be a time, without throwing', async () => {
    await render([mc], { initial: ready });
    for (const value of ['9999999999', '1e400', '']) {
      await change(lockIn(), value);
      expect(host.textContent).toContain('Roster lock-in is a whole number of hours, up to 168.');
      await submit();
      expect(onSubmit).not.toHaveBeenCalled();
    }
    await change(lockIn(), '24');
    expect(lockIn().getAttribute('aria-invalid')).toBeNull();
    expect(host.textContent).not.toContain('Roster lock-in is a whole number of hours');
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ lockInHours: 24 }));
  });

  it('shows "Couldn’t save that — try again." when the save is refused', async () => {
    onSubmit.mockResolvedValueOnce("Couldn't save that — try again." as never);
    await render([mc], { initial: ready });
    await submit();
    expect(host.querySelector('[role=alert]')?.textContent).toBe("Couldn't save that — try again.");
  });

  describe('Edit raid on linked nights', () => {
    const linked = { id: 'r2', name: 'Molten Core — Sat Jan 3', startsAt: '2099-01-04T04:00:00.000Z', durationMin: 180, cancelled: false, night: 'follow_up' as const };
    const edit = (props: Partial<Parameters<typeof RaidForm>[0]> = {}) => render([mc], { initial: ready, raidId: 'r1', linked, ...props });
    const linkedRadios = () => [...host.querySelectorAll<HTMLInputElement>('input[type=radio][name$="-linked-scope"]')];

    it('shows the both-nights choice first, defaults to both, and sends its scope on every linked save', async () => {
      await edit();
      expect(host.querySelector('form')?.firstElementChild?.tagName).toBe('FIELDSET');
      expect(host.textContent).toContain('Make these changes to both nights, or just this one?');
      expect(host.textContent).toContain('Date and start time still change on this night only.');
      expect(linkedRadios().map((radio) => [radio.value, radio.checked])).toEqual([['both', true], ['this', false]]);
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), undefined, 'both');
    });

    it('keeps the original dates readable while the officer clears or changes Date', async () => {
      await edit();
      const intro = host.querySelector('fieldset p.text-fg-2')?.textContent;
      await change(field('Date'), '');
      expect(host.querySelector('fieldset p.text-fg-2')?.textContent).toBe(intro);
      await change(field('Date'), '2099-01-07');
      expect(host.querySelector('fieldset p.text-fg-2')?.textContent).toBe(intro);
    });

    it('still offers both nights when the partner was already cancelled', async () => {
      await edit({ linked: { ...linked, startsAt: '2000-01-04T04:00:00.000Z', cancelled: true } });
      expect(linkedRadios()).toHaveLength(2);
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), undefined, 'both');
    });

    it('sends this when picked', async () => {
      await edit();
      await act(async () => linkedRadios()[1].click());
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), undefined, 'this');
    });

    it('hides the choice for an ended partner, explains why, and sends this', async () => {
      await edit({ linked: { ...linked, startsAt: '2000-01-04T04:00:00.000Z' } });
      expect(linkedRadios()).toHaveLength(0);
      expect(host.textContent).toContain('has ended, so changes apply to this night only.');
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), undefined, 'this');
    });

    it('keeps series and linked scopes independent', async () => {
      await edit({ seriesName: 'Friday Molten Core' });
      await pickMira();
      const future = host.querySelector<HTMLInputElement>('input[type=radio][value=future]')!;
      await click(future);
      expect(linkedRadios()[0].checked).toBe(true);
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), 'future', 'both');
      await click(linkedRadios()[1]);
      expect(future.checked).toBe(true);
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), 'future', 'this');
    });

    it('adds the officer clock to a guild-time refusal', async () => {
      await act(async () => setViewerTimeZone('America/New_York'));
      onSubmit.mockResolvedValueOnce('The follow-up night has to start after the first night ends (11:00 PM guild time).' as never);
      await edit();
      await submit();
      expect(host.querySelector('[role=alert]')?.textContent).toContain('yours');
      await act(async () => setViewerTimeZone(null));
    });

    it('keeps an order or raid-week refusal under Date and Start and retains the officer entries', async () => {
      onSubmit.mockResolvedValueOnce('This night has to end before the follow-up night starts (Saturday, 8:00 PM guild time).' as never)
        .mockResolvedValueOnce('Both nights have to be in the same raid week. Raids reset Tuesday, Jan 6 at 7:00 AM guild time.' as never);
      await edit();
      const date = field('Date') as HTMLInputElement;
      const time = field('Start') as HTMLInputElement;
      await change(date, '2099-01-02');
      await submit();
      expect(host.querySelector('[role=alert]')?.textContent).toContain('This night has to end before');
      expect([date.getAttribute('aria-invalid'), time.getAttribute('aria-invalid')]).toEqual(['true', 'true']);
      expect(date.value).toBe('2099-01-02');
      await change(date, '2099-01-07');
      await submit();
      expect(host.querySelector('[role=alert]')?.textContent).toContain('Both nights have to be in the same raid week');
    });
  });

  describe('Edit raid on a raid from a series', () => {
    const edit = (props: Partial<Parameters<typeof RaidForm>[0]> = {}) => render([mc], { initial: ready, raidId: 'r1', seriesName: 'Thursday Molten Core', ...props });
    const scopeRadios = () => [...host.querySelectorAll('input[type=radio]')] as HTMLInputElement[];

    it('asks which raids once the core list changed, with This raid only picked, and sends that scope', async () => {
      await edit();
      expect(scopeRadios()).toHaveLength(0);
      await pickMira();
      expect(host.textContent).toContain('You changed the core list. This raid is part of the Thursday Molten Core series.');
      expect(scopeRadios().map((r) => [r.value, r.checked])).toEqual([['this', true], ['future', false]]);
      expect(host.textContent).toContain("Also changes the series' list, so raids it makes later use it.");
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ core: ['oakley', 'mira'] }), 'this');
    });

    it('sends This and future raids when picked', async () => {
      await edit();
      await pickMira();
      await click(scopeRadios()[1]);
      await submit();
      expect(onSubmit).toHaveBeenLastCalledWith(expect.anything(), 'future');
    });

    it('hides the choice and sends no scope while the core list is unchanged, or if it changes back', async () => {
      await edit();
      await submit();
      expect(onSubmit.mock.calls.at(-1)).toHaveLength(1);
      await pickMira();
      await pickMira();
      expect(scopeRadios()).toHaveLength(0);
    });

    it('shows no choice and sends no scope for a raid that is not from a series', async () => {
      await edit({ seriesName: undefined });
      await pickMira();
      expect(scopeRadios()).toHaveLength(0);
      await submit();
      expect(onSubmit.mock.calls.at(-1)).toHaveLength(1);
    });
  });
});
