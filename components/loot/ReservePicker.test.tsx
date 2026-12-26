import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
  it('says choosing a new item replaces the selected reserve only when every number is filled', () => {
    expect(render([100, 101])).toContain('This raid allows 2 reserves. Choosing this item replaces Reserve 1, or remove one first.');
    expect(render([100, null])).not.toContain('This raid allows');
  });
});
