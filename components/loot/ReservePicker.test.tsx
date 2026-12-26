// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { LootTableView } from '@/lib/loot-data';
import { ReservePicker } from './ReservePicker';

// Approved design 891: live "N of N picked" progress, and a message when every number is filled and another item is open.
const item = (id: number, name: string) => ({ id, name, quality: 4, icon: '', tooltipHtml: '' });
const table: LootTableView = {
  bosses: [{ id: 'boss', name: 'Onyxia', isTrash: false, itemIds: [102, 100, 101] }],
  items: { 100: item(100, 'Deathbringer'), 101: item(101, 'Cloak'), 102: item(102, 'Aegis') },
  blocked: [],
};
const render = (picks: (number | null)[]) => renderToStaticMarkup(createElement(ReservePicker, {
  table, holders: new Map(), mark: { userId: 'u1', label: 'Yours' }, won: new Set<number>(), picks, forName: null, onChange: () => {},
}));

describe('ReservePicker progress', () => {
  it('counts the filled numbers out of the raid count', () => {
    expect(render([100, null, null])).toContain('1 of 3 picked');
    expect(render([100, 101, null])).toContain('2 of 3 picked');
  });
  // Approved design 891 (picker-3): the fourth add on a 3-count raid is refused with this sentence; a change of pick is Remove, then add.
  it('refuses a new item when every number is filled and says to remove one first', () => {
    const html = render([100, 101]);
    expect(html).toContain('This raid allows 2 reserves. Remove one to add another.');
    expect(html).not.toContain('replaces');
    expect(render([100, null])).not.toContain('This raid allows');
  });

  describe('with every number filled', () => {
    const mount = async (picks: (number | null)[]) => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
      // happy-dom has no popover API, which the holders list calls on unmount.
      HTMLElement.prototype.hidePopover = () => {}; HTMLElement.prototype.showPopover = () => {};
      const onChange = vi.fn();
      const host = document.createElement('div'); document.body.append(host);
      const root = createRoot(host);
      await act(async () => root.render(createElement(ReservePicker, { table, holders: new Map(), mark: { userId: 'u1', label: 'Yours' }, won: new Set<number>(), picks, forName: null, onChange })));
      return { host, onChange, done: async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); } };
    };
    it('does not replace a pick when a new item is added, and removes one pick from its own row', async () => {
      const { host, onChange, done } = await mount([100, 101]);
      await act(async () => { host.querySelector<HTMLElement>('[data-item-id="102"]')!.click(); });
      const add = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Add')!;
      expect(add.getAttribute('aria-disabled')).toBe('true');
      await act(async () => { add.click(); });
      expect(onChange).not.toHaveBeenCalled();
      await act(async () => { host.querySelector<HTMLElement>('[aria-label="Remove Reserve 2"]')!.click(); });
      expect(onChange).toHaveBeenCalledExactlyOnceWith(1, null);
      await done();
    });
    it('keeps Add open while a number is empty', async () => {
      const { host, onChange, done } = await mount([100, null]);
      await act(async () => { host.querySelector<HTMLElement>('[data-item-id="102"]')!.click(); });
      await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === 'Choose as reserve 2')!.click(); });
      expect(onChange).toHaveBeenCalledExactlyOnceWith(1, 102);
      await done();
    });
    // Design 891: Add fills the empty number; a selected filled row is never overwritten.
    it('adds into the empty number even when a filled row is selected, never over the saved pick', async () => {
      const { host, onChange, done } = await mount([100, null, 101]);
      await act(async () => { host.querySelector<HTMLElement>('[role="radio"]')!.click(); });
      await act(async () => { host.querySelector<HTMLElement>('[data-item-id="102"]')!.click(); });
      await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === 'Choose as reserve 2')!.click(); });
      expect(onChange).toHaveBeenCalledExactlyOnceWith(1, 102);
      await done();
    });
    it('labels and removes an existing pick by its own number while Add targets the empty one', async () => {
      const { host, onChange, done } = await mount([100, null, 101]);
      await act(async () => { host.querySelector<HTMLElement>('[role="radio"]')!.click(); });
      await act(async () => { host.querySelector<HTMLElement>('[data-item-id="100"]')!.click(); });
      const aside = host.querySelector('aside')!;
      expect(aside.textContent).toContain('Picked as your reserve 1');
      expect(aside.textContent).not.toContain('reserve 2');
      await act(async () => { [...aside.querySelectorAll('button')].find((b) => b.textContent === 'Remove')!.click(); });
      expect(onChange).toHaveBeenCalledExactlyOnceWith(0, null);
      await done();
    });
    it('puts keyboard focus on the emptied row when its Remove button goes away', async () => {
      const { host, done } = await mount([100, 101]);
      await act(async () => { host.querySelector<HTMLElement>('[aria-label="Remove Reserve 1"]')!.click(); });
      expect(document.activeElement).toBe(host.querySelectorAll('[role="radio"]')[0]);
      await done();
    });
  });
});
