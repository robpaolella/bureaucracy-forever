// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CoreOption } from '@/lib/core-options';
import { CorePicker } from './CorePicker';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const opt = (id: string, name: string, member: string, over: Partial<CoreOption> = {}): CoreOption => ({
  id, name, member, userId: member, wowClass: 'priest', spec: 'Holy', role: 'healer', rank: 'raider', core: false, eligible: true, removalMovesToStandby: false, notes: [], ...over,
});
const options: CoreOption[] = [
  opt('mira', 'Mira Sollen', 'mira', { notes: [{ tone: 'warn', text: 'Also core in Hyjal Summit, Thu, Dec 3 · 9:00 PM. The times overlap.' }] }),
  opt('fern', 'Docka Fern', 'docka'),
  opt('wren', 'Docka Wren', 'docka', { wowClass: 'shaman', spec: 'Restoration' }),
  opt('lumen', 'Lumen Ashby', 'lumen', { notes: [{ tone: 'warn', text: 'Signed up with Lumi Ashby, a Shadow Priest. Holds no core slot unless they switch to Lumen Ashby before lock-in.' }] }),
  opt('rece', 'Rece Thorn', 'rece', { notes: [{ tone: 'stop', text: 'Declined this raid. Stays declined unless they accept.' }] }),
  opt('kael', 'Kael Morrow', 'kaelm', { notes: [{ tone: 'muted', text: 'Accepted and on stand-by. Adding them gives them a slot.' }] }),
  opt('oakley', 'Oakley Brin', 'addendum', { core: true, removalMovesToStandby: true, rank: 'trial' }),
  opt('tonk', 'Ironhide Vale', 'tonk', { role: 'tank', wowClass: 'warrior', spec: 'Protection' }),
  opt('soc', 'Social Sam', 'sam', { rank: 'social' }),
];
const slots = { tank: 1, healer: 2, dps: 5 };

let root: Root, host: HTMLDivElement;
let latest: string[] = [];
// The list as last changed; a test that never changes it reads the starting list.
function Harness({ start = [] as string[], rows = options }: { start?: string[]; rows?: CoreOption[] | null }) {
  const [picked, setPicked] = useState(start);
  const change = (ids: string[]) => {
    latest = ids;
    setPicked(ids);
  };
  return <CorePicker options={rows} picked={picked} onChange={change} requirements={slots} />;
}
const render = (props: Parameters<typeof Harness>[0] = {}) => act(async () => root.render(<Harness {...props} />));
const roleButton = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(name))!;
const dialog = () => host.querySelector('dialog')!;
const box = (name: string) => [...dialog().querySelectorAll('label')].find((l) => l.textContent?.includes(name))!.querySelector('input')!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const type = (el: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

beforeEach(() => {
  latest = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('CorePicker', () => {
  it('shows one button per role with N of M picked and the picked names', async () => {
    await render({ start: ['mira', 'tonk'] });
    expect(host.textContent).toContain('2 picked');
    expect(roleButton('Healers').textContent).toContain('1 of 2 picked');
    expect(roleButton('Tanks').textContent).toContain('1 of 1 picked');
    expect(roleButton('DPS').textContent).toContain('0 of 5 picked');
    expect(host.textContent).toContain('None picked.');
    expect(host.textContent).toContain('Mira Sollen');
  });

  it('lists the picked characters’ notes under their role', async () => {
    await render({ start: ['mira', 'rece'] });
    expect(host.textContent).toContain('Also core in Hyjal Summit, Thu, Dec 3 · 9:00 PM. The times overlap.');
    expect(host.textContent).toContain('Declined this raid. Stays declined unless they accept.');
  });

  it('says so while the roster loads or when it could not', async () => {
    await render({ rows: null });
    expect(host.textContent).toContain('Loading the roster…');
    await act(async () => root.render(<CorePicker options={null} failed picked={[]} onChange={() => {}} requirements={slots} />));
    expect(host.querySelector('[role=alert]')?.textContent).toContain("Couldn't load the roster");
  });

  it('opens a role’s window, picks and unpicks, and updates the counts at once', async () => {
    await render();
    await click(roleButton('Healers'));
    expect(dialog().querySelector('h2')?.textContent).toBe('Core Healers');
    expect(dialog().textContent).toContain('Raiders, Raid Leads, Trials and Officers. One character per member.');
    await click(box('Mira Sollen'));
    expect(latest).toEqual(['mira']);
    expect(dialog().textContent).toContain('1 of 2 picked');
    expect(roleButton('Healers').textContent).toContain('1 of 2 picked');
    await click(box('Mira Sollen'));
    expect(latest).toEqual([]);
  });

  it('lists only that role’s characters, alphabetically, and never a Social', async () => {
    await render();
    await click(roleButton('Healers'));
    const names = [...dialog().querySelectorAll('li label input')].map((i) => i.closest('label')!.textContent);
    expect(names.some((n) => n?.includes('Ironhide Vale'))).toBe(false);
    expect(names.some((n) => n?.includes('Social Sam'))).toBe(false);
    const order = [...dialog().querySelectorAll('li label > span > span:first-child')].map((s) => s.textContent);
    expect(order).toEqual([...order].sort((a, b) => a!.localeCompare(b!)));
    expect(order).toContain('Docka Fern');
  });

  it('shows Trial and Officer ranks on the row', async () => {
    await render();
    await click(roleButton('Healers'));
    expect(box('Oakley Brin').closest('label')!.textContent).toContain('Trial');
  });

  it('prevents a second character for the same member, and says why', async () => {
    await render({ start: ['fern'] });
    await click(roleButton('Healers'));
    expect(box('Docka Wren').disabled).toBe(true);
    expect(box('Docka Wren').closest('label')!.textContent).toContain('Docka Fern is picked as Healer');
    await click(box('Docka Fern'));
    expect(box('Docka Wren').disabled).toBe(false);
  });

  it('filters by character or member', async () => {
    await render();
    await click(roleButton('Healers'));
    await type(dialog().querySelector('input[type=search]')!, 'lumen');
    expect(dialog().querySelectorAll('li')).toHaveLength(1);
    await type(dialog().querySelector('input[type=search]')!, 'nobody');
    expect(dialog().textContent).toContain('No Healer matches “nobody”.');
  });

  it('shows the over-by warning on the button, the form and the window', async () => {
    await render({ start: ['mira', 'fern', 'lumen'] });
    expect(roleButton('Healers').textContent).toContain('Over by 1');
    expect(host.textContent).toContain('3 core Healers for 2 slots. Core members always get in, so Healers will be over by 1.');
    await click(roleButton('Healers'));
    expect(dialog().textContent).toContain('Over by 1');
    expect(dialog().textContent).toContain('3 core Healers for 2 slots.');
  });

  it('shows each warning note on a picked row in the window', async () => {
    await render({ start: ['mira', 'lumen', 'rece', 'kael'] });
    await click(roleButton('Healers'));
    for (const text of ['The times overlap.', 'Signed up with Lumi Ashby, a Shadow Priest.', 'Declined this raid.', 'Accepted and on stand-by.']) expect(dialog().textContent).toContain(text);
  });

  it('asks inline before removing a Tentative core member; Keep restores them', async () => {
    await render({ start: ['oakley'] });
    await click(roleButton('Healers'));
    await click(box('Oakley Brin'));
    const confirm = dialog().querySelector('[role=group]')!;
    expect(confirm.textContent).toContain('addendum is Tentative. Removing Oakley Brin moves them to stand-by.');
    expect(box('Oakley Brin').checked).toBe(false);
    await click([...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Keep')!);
    expect(dialog().querySelector('[role=group]')).toBeNull();
    expect(box('Oakley Brin').checked).toBe(true);
    await click(box('Oakley Brin'));
    expect(box('Oakley Brin').checked).toBe(false);
    await click([...dialog().querySelectorAll('[role=group] button')].find((b) => b.textContent === 'Remove')!);
    expect(latest).toEqual([]);
    expect(box('Oakley Brin').checked).toBe(false);
    expect(dialog().querySelector('[role=group]')).toBeNull();
  });

  it('ticking the box again while confirming acts like Keep, with no duplicate id', async () => {
    await render({ start: ['oakley'] });
    await click(roleButton('Healers'));
    await click(box('Oakley Brin'));
    await click(box('Oakley Brin'));
    expect(dialog().querySelector('[role=group]')).toBeNull();
    expect(box('Oakley Brin').checked).toBe(true);
  });

  describe('focus returns to the role button', () => {
    const opened = async () => {
      await render();
      await click(roleButton('Healers'));
      expect(host.querySelector('dialog')).not.toBeNull();
    };
    it('on Done', async () => {
      await opened();
      await click([...dialog().querySelectorAll('button')].find((b) => b.textContent === 'Done')!);
      expect(host.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(roleButton('Healers'));
    });
    it('on Escape', async () => {
      await opened();
      await act(async () => dialog().dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
      expect(host.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(roleButton('Healers'));
    });
    it('on the backdrop', async () => {
      await opened();
      await click(dialog());
      expect(host.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(roleButton('Healers'));
    });
  });
});

describe('CorePicker with a saved character that can no longer sign up', () => {
  const gone = opt('gone', 'Gone Healer', 'goner', { eligible: false, notes: [{ tone: 'warn', text: 'Can no longer sign up for raids. Untick to remove them.' }] });
  const rows = [...options, gone];

  it('shows it ticked with its note, lets it be unticked, and never offers it again', async () => {
    await render({ start: ['gone'], rows });
    expect(host.textContent).toContain('Can no longer sign up for raids. Untick to remove them.');
    await click(roleButton('Healers'));
    expect(box('Gone Healer').checked).toBe(true);
    await click(box('Gone Healer'));
    expect(latest).toEqual([]);
    expect([...dialog().querySelectorAll('label')].some((l) => l.textContent?.includes('Gone Healer'))).toBe(false);
  });

  it('does not offer it when it was never picked', async () => {
    await render({ rows });
    await click(roleButton('Healers'));
    expect([...dialog().querySelectorAll('label')].some((l) => l.textContent?.includes('Gone Healer'))).toBe(false);
  });
});
