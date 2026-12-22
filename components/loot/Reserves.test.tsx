// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESERVES } from '@/content/reserves';
import type { LootTableView, ReserveView } from '@/lib/loot-data';
import { reserveHolders } from '@/lib/loot-rules';
import { ReserveList } from './Reserves';
import { ReserveLootButton, ReservesOpen, useReservesOpen } from './ReservesOpen';

const item = (id: number, name: string) => ({ id, name, quality: 4, icon: 'inv_misc_questionmark', tooltipHtml: '' });
const table = { bosses: [], blocked: [], items: { 1: item(1, 'Alpha Blade'), 2: item(2, 'Beta Ring') } } as LootTableView;
const reserve = (itemId: number, kind: 'HR' | 'SR', userId: string) => ({ itemId, kind, userId, name: userId, wowClass: 'warrior' }) as unknown as ReserveView;
const render = (reserves: ReserveView[]) => renderToStaticMarkup(<ReserveList table={table} holders={reserveHolders(reserves)} />);

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function WindowState() {
  const { open } = useReservesOpen();
  return <output>{open ? 'open' : 'closed'}</output>;
}

describe('ReserveList', () => {
  it('shows one combined count and sorts by total holders (approved equal-reserves plan)', async () => {
    const holders = reserveHolders([reserve(1, 'HR', 'a'), reserve(2, 'HR', 'b'), reserve(2, 'SR', 'c')]);
    await act(async () => root.render(<ReserveList table={table} holders={holders} />));
    const toggle = host.querySelector<HTMLButtonElement>('h3 button')!;
    await act(async () => toggle.click());
    const rows = [...host.querySelectorAll('ul > li')].filter((li) => li.querySelector('button'));
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('Beta Ring'),
      expect.stringContaining('Alpha Blade'),
    ]);
    expect(rows[0].textContent).toContain('2 reserved');
    expect(rows[1].textContent).toContain('1 reserved');
  });

  it('is collapsed by default, counting distinct items', () => {
    const html = render([reserve(1, 'HR', 'a'), reserve(1, 'SR', 'b'), reserve(2, 'SR', 'c')]);
    expect(html).toContain(RESERVES.showList(2));
    expect(RESERVES.showList(2)).toBe('Show who reserved what · 2 items');
    expect(html).toMatch(/<button[^>]*aria-expanded="false"/);
    expect(html).toMatch(/<ul[^>]*hidden=""/);
    expect(html).not.toContain(RESERVES.hideList);
  });

  it('says "1 item" for a single item', () => {
    expect(RESERVES.showList(1)).toBe('Show who reserved what · 1 item');
  });

  it('with nothing reserved, shows the empty line and no button', () => {
    const html = render([]);
    expect(html).toContain(RESERVES.listEmpty);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<ul');
  });

  it('has a label for the open state', () => {
    expect(RESERVES.hideList).toBe('Hide who reserved what');
  });
});

describe('ReserveLootButton', () => {
  it('opens the shared reserves window state and has a 44px target', async () => {
    await act(async () => root.render(
      <ReservesOpen>
        <ReserveLootButton />
        <WindowState />
      </ReservesOpen>,
    ));
    const button = host.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toBe(RESERVES.reserve);
    expect(button.classList.contains('h-11')).toBe(true);
    expect(host.querySelector('output')?.textContent).toBe('closed');

    await act(async () => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(host.querySelector('output')?.textContent).toBe('open');
  });
});
