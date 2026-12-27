// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import { LOOT_LOG, METHOD_LABEL } from '@/content/loot-log';
import type { LootTableView } from '@/lib/loot-data';
import { LOOKUP_DELAY_MS } from './UnlistedDrop';
import { LootLog } from './LootLog';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('next/link', () => ({ default: ({ href, children, ...p }: { href: string; children: React.ReactNode }) => <a href={href} {...p}>{children}</a> }));

const view = (id: number, name: string) => ({ id, name, quality: 4, icon: 'inv', tooltipHtml: '' });
const table = (): LootTableView => ({
  bosses: [{ id: 'onyxia', name: 'Onyxia', isTrash: false, itemIds: [1] }, { id: 'trash', name: 'Trash', isTrash: true, itemIds: [2] }],
  items: { 1: view(1, 'Blade'), 2: view(2, 'Collar') }, blocked: [],
});
const candidates = [{ userId: 'u1', name: 'notary', characters: [{ id: 'c1', name: 'Notary', wowClass: 'shaman' as const, isMain: true }] }];
const bracers = view(231044, 'Whelp-Scale Bracers');
const copy = LOOT_LOG.unlisted;

const fetcher = vi.fn();
const answer = (status: number, body: object) => ({ ok: status < 400, status, json: async () => body });
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks(); fetcher.mockReset();
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); vi.stubGlobal('fetch', fetcher);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const render = async (t = table(), awards: Parameters<typeof LootLog>[0]['awards'] = [], reserves: Parameters<typeof LootLog>[0]['reserves'] = [], raidAwards: Parameters<typeof LootLog>[0]['raidAwards'] = [], people: Parameters<typeof LootLog>[0]['candidates'] = candidates) =>
  act(async () => root.render(<ToastHost><LootLog raidId="raid" templateId="tpl" templateName="Onyxia’s Lair" table={t} reserves={reserves} candidates={people} raidAwards={raidAwards} hrAwards={[]} awards={awards} /></ToastHost>));
const select = (label: string) => [...host.querySelectorAll('select')].find((s) => host.querySelector(`label[for="${s.id}"]`)?.textContent === label)!;
const choose = async (el: HTMLSelectElement, value: string) => act(async () => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); });
const type = async (value: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(`input[placeholder="${copy.refPlaceholder}"]`)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const settle = async () => act(async () => { await vi.advanceTimersByTimeAsync(LOOKUP_DELAY_MS); });
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!;
const submit = async () => act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
const body = (call: number) => JSON.parse(fetcher.mock.calls[call][1].body);
const postCalls = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');

/** Pick "Item not on the table…", look up the bracers and choose the winner. */
async function foundAndWinner() {
  fetcher.mockResolvedValueOnce(answer(200, { item: bracers, onTable: [] }));
  await render();
  await choose(select('Item'), 'unlisted');
  await type('231044'); await settle();
  await choose(select('Winner'), 'c1');
}

describe('Equal reserves', () => {
  const people = [
    { userId: 'u_ana', name: 'ana', characters: [{ id: 'c_ana', name: 'Ana Vale', wowClass: 'warrior' as const, isMain: true }] },
    { userId: 'u_bo', name: 'bo', characters: [{ id: 'c_bo', name: 'Bo Marsh', wowClass: 'mage' as const, isMain: true }] },
  ];
  const holders = [
    { userId: 'u_ana', name: 'ana', characterId: 'c_ana', characterName: 'Ana Vale', wowClass: 'warrior' as const, itemId: 1, kind: 'HR' as const, onTrial: false },
    { userId: 'u_bo', name: 'bo', characterId: 'c_bo', characterName: 'Bo Marsh', wowClass: 'mage' as const, itemId: 1, kind: 'SR' as const, onTrial: false },
  ];

  it.each(['HR', 'LOOT_COUNCIL'] as const)('shows both slots and spends the winner for method %s', async (method) => {
    await render(table(), [], holders, [], people);
    await choose(select('Item'), '1');
    expect(host.textContent).toContain('Reserved: these members roll.');
    expect(host.textContent).toContain('ana · Ana Vale (reserved)');
    expect(host.textContent).toContain('bo · Bo Marsh (reserved)');
    expect(select('Method').value).toBe('HR');
    await choose(select('Winner'), 'c_bo');
    await choose(select('Method'), method);
    if (method === 'HR') await act(async () => {
      const roll = host.querySelector<HTMLInputElement>('input[type="number"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(roll, '77');
      roll.dispatchEvent(new Event('input', { bubbles: true }));
    });
    else expect(host.querySelector('input[type="number"]')).toBeNull();
    fetcher.mockResolvedValueOnce(answer(201, { id: 'award-bo' }));
    await submit();
    expect(body(0)).toMatchObject({ itemId: 1, characterId: 'c_bo', method, roll: method === 'LOOT_COUNCIL' ? null : '77' });
    await choose(select('Item'), '1');
    expect(select('Winner').value).toBe('c_ana');
    expect(host.textContent).not.toContain('bo · Bo Marsh (reserved)');
    expect(host.textContent).toContain('Reserved: this member takes it without a roll.');
    expect(host.querySelector('legend')?.textContent).toBe('Reserve holder');
    expect(host.querySelector('input[type="number"]')).toBeNull();
    fetcher.mockResolvedValueOnce(answer(201, { id: 'award-ana' }));
    await submit();
    expect(body(1)).toMatchObject({ characterId: 'c_ana', method: 'HR', roll: null });
    await choose(select('Item'), '1');
    expect(host.textContent).toContain('Nobody reserved it: open roll.');
    expect(select('Method').value).toBe('OPEN_ROLL');
  });
});

describe('LootLog anchor', () => {
  it('keeps the loot-log-heading id the helper links to (ADDON-SPEC 7.7)', async () => {
    await render();
    const heading = host.querySelector('#loot-log-heading')!;
    expect(heading.tagName).toBe('H2');
    expect(heading.textContent).toBe(LOOT_LOG.heading);
    expect(host.querySelector('section')!.getAttribute('aria-labelledby')).toBe('loot-log-heading');
  });
});

describe('LootLog unlisted drop', () => {
  it('ends the Item list with a Not on the list? group and moves focus to the link box', async () => {
    await render();
    const group = select('Item').querySelector('optgroup')!;
    expect(group.label).toBe(copy.group); expect(group.textContent).toBe(copy.option);
    expect(host.textContent).not.toContain(copy.refLabel);
    await choose(select('Item'), 'unlisted');
    expect(host.textContent).toContain(copy.refLabel);
    expect(document.activeElement).toBe(host.querySelector(`input[placeholder="${copy.refPlaceholder}"]`));
  });

  it('shows a new item with the boss it joins, which follows the Boss choice', async () => {
    await foundAndWinner();
    expect(host.textContent).toContain(`${copy.newBefore}Onyxia${copy.newAfter}`);
    expect(button(LOOT_LOG.addAndRecord).disabled).toBe(false);
    await choose(select('Boss'), 'trash');
    expect(host.textContent).toContain(`${copy.newBefore}Trash${copy.newAfter}`);
    expect(host.textContent).toContain('Whelp-Scale Bracers');
  });

  it('keeps Add and record disabled until a winner is picked', async () => {
    fetcher.mockResolvedValueOnce(answer(200, { item: bracers, onTable: [] }));
    await render(); await choose(select('Item'), 'unlisted'); await type('231044'); await settle();
    expect(button(LOOT_LOG.addAndRecord).disabled).toBe(true);
  });

  it('switches the Item list to an item already on the table, and Boss when needed, then records it as usual', async () => {
    fetcher.mockResolvedValueOnce(answer(200, { item: view(2, 'Collar'), onTable: [{ bossId: 'trash', bossName: 'Trash' }] }));
    await render();
    await choose(select('Item'), 'unlisted'); await type('2'); await settle();
    expect(select('Boss').value).toBe('trash'); expect(select('Item').value).toBe('2');
    expect(host.textContent).toContain(copy.onTable('Collar', 'Trash'));
    expect(host.querySelector(`input[placeholder="${copy.refPlaceholder}"]`)).toBeNull();
    expect(button(LOOT_LOG.record)).toBeTruthy(); expect(host.textContent).not.toContain(LOOT_LOG.addAndRecord);
    await choose(select('Winner'), 'c1');
    fetcher.mockResolvedValueOnce(answer(201, { id: 'a1', addedToTable: false }));
    await submit();
    expect(body(1)).toMatchObject({ itemId: 2, bossId: 'trash' }); expect(body(1).itemRef).toBeUndefined();
    expect(host.textContent).toContain(LOOT_LOG.recorded('Collar', 'notary (Notary)'));
  });

  it('keeps the selected Boss when the item is on it', async () => {
    fetcher.mockResolvedValueOnce(answer(200, { item: view(1, 'Blade'), onTable: [{ bossId: 'trash', bossName: 'Trash' }, { bossId: 'onyxia', bossName: 'Onyxia' }] }));
    await render(); await choose(select('Item'), 'unlisted'); await type('1'); await settle();
    expect(select('Boss').value).toBe('onyxia'); expect(select('Item').value).toBe('1');
    expect(host.textContent).toContain(copy.onTable('Blade', 'Trash, Onyxia'));
  });

  it('adds and records: sends the link, boss and a request key, then resets and shows the new wording', async () => {
    await foundAndWinner();
    fetcher.mockResolvedValueOnce(answer(201, { id: 'a1', addedToTable: true }));
    await submit();
    expect(fetcher.mock.calls[1][0]).toBe('/api/raids/raid/loot');
    expect(body(1)).toMatchObject({ itemRef: '231044', bossId: 'onyxia', characterId: 'c1', method: 'OPEN_ROLL' });
    expect(body(1).itemId).toBeUndefined(); expect(body(1).requestKey).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(host.textContent).toContain(LOOT_LOG.addedRecorded('Whelp-Scale Bracers', 'Onyxia', 'notary (Notary)'));
    expect(select('Item').value).toBe(''); expect(host.textContent).not.toContain(copy.refLabel);
    expect(refresh).toHaveBeenCalled();
  });

  it('says Nothing was saved on a failed save, keeps the form and reuses the request key; replayed counts as success', async () => {
    await foundAndWinner();
    fetcher.mockResolvedValueOnce(answer(500, { error: 'Server wording' })).mockResolvedValueOnce(answer(200, { id: 'a1', replayed: true }));
    await submit();
    expect(host.textContent).toContain(LOOT_LOG.notSaved); expect(host.textContent).toContain(LOOT_LOG.notSavedDetail);
    expect(host.textContent).not.toContain('Server wording');
    expect(select('Item').value).toBe('unlisted'); expect(select('Winner').value).toBe('c1'); expect(button(LOOT_LOG.addAndRecord).disabled).toBe(false);
    await submit();
    expect(postCalls()).toHaveLength(2);
    expect(body(2).requestKey).toBe(body(1).requestKey);
    expect(select('Item').value).toBe('');
    expect(host.textContent).toContain(LOOT_LOG.addedRecorded('Whelp-Scale Bracers', 'Onyxia', 'notary (Notary)'));
  });

  it('disables the controls and shows the button loading while saving', async () => {
    await foundAndWinner();
    let finish!: (v: unknown) => void;
    fetcher.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    await submit();
    expect(button(LOOT_LOG.addAndRecord).getAttribute('aria-busy')).toBe('true');
    for (const el of host.querySelectorAll<HTMLInputElement | HTMLSelectElement>('form select, form input')) expect(el.disabled).toBe(true);
    await act(async () => finish(answer(201, { id: 'a1', addedToTable: true })));
    expect(select('Item').disabled).toBe(false);
  });

  it('treats a request that never answers as a failed save', async () => {
    await foundAndWinner();
    fetcher.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
    await submit();
    expect(host.textContent).toContain(LOOT_LOG.notSaved); expect(select('Item').value).toBe('unlisted');
  });

  it('uses a new request key after a save, and when the link changes', async () => {
    await foundAndWinner();
    fetcher.mockResolvedValueOnce(answer(201, { id: 'a1', addedToTable: true }));
    await submit();
    const first = body(1).requestKey;
    fetcher.mockResolvedValueOnce(answer(200, { item: bracers, onTable: [] }));
    await choose(select('Item'), 'unlisted'); await type('231044'); await settle(); await choose(select('Winner'), 'c1');
    fetcher.mockResolvedValueOnce(answer(500, {})).mockResolvedValueOnce(answer(200, { item: view(555, 'Other'), onTable: [] })).mockResolvedValueOnce(answer(500, {}));
    await submit();
    const second = body(3).requestKey;
    expect(second).not.toBe(first);
    await type('555'); await settle(); await choose(select('Winner'), 'c1'); await submit();
    expect(body(5).requestKey).not.toBe(second);
  });

  it('records a disenchant or bank with its own toast', async () => {
    fetcher.mockResolvedValueOnce(answer(200, { item: bracers, onTable: [] }));
    await render(); await choose(select('Item'), 'unlisted'); await type('231044'); await settle();
    fetcher.mockResolvedValueOnce(answer(201, { id: 'a1', addedToTable: true }));
    await act(async () => { button(LOOT_LOG.disenchant).click(); });
    expect(body(1)).toMatchObject({ itemRef: '231044', characterId: null, method: 'DISENCHANT_BANK' });
    expect(host.textContent).toContain(LOOT_LOG.addedBanked('Whelp-Scale Bracers', 'Onyxia'));
  });

  it('hides the Roll field for loot council and sends no roll', async () => {
    const roll = () => [...host.querySelectorAll('label')].find((l) => l.textContent === LOOT_LOG.roll);
    await render(); await choose(select('Item'), '1'); await choose(select('Winner'), 'c1');
    expect(roll()).toBeTruthy();
    await act(async () => { const input = host.querySelector<HTMLInputElement>('input[type="number"]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '64'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    await choose(select(LOOT_LOG.method), 'LOOT_COUNCIL');
    expect(roll()).toBeUndefined(); expect(select('Winner')).toBeTruthy();
    fetcher.mockResolvedValueOnce(answer(201, { id: 'a1' }));
    await submit();
    expect(body(0)).toMatchObject({ itemId: 1, characterId: 'c1', method: 'LOOT_COUNCIL', roll: null });
  });

  it('keeps the normal record path as it was', async () => {
    await render(); await choose(select('Item'), '1'); await choose(select('Winner'), 'c1');
    fetcher.mockResolvedValueOnce(answer(201, { id: 'a1' }));
    await submit();
    expect(body(0)).toMatchObject({ itemId: 1, bossId: 'onyxia' }); expect(body(0).requestKey).toBeUndefined();
    expect(host.textContent).toContain(LOOT_LOG.recorded('Blade', 'notary (Notary)'));
  });

  it('shows the no-bosses message with a link to the tier’s table, and an empty Recorded list', async () => {
    await render({ bosses: [], items: {}, blocked: [] });
    expect(host.textContent).toContain(copy.noBosses);
    expect(host.querySelector('a')!.getAttribute('href')).toBe('/officers/loot/tpl');
    expect(host.querySelector('a')!.textContent).toBe(copy.tableLink('Onyxia’s Lair'));
    expect(host.textContent).toContain(LOOT_LOG.listEmpty);
    expect(host.querySelector('select')).toBeNull();
  });
});

describe('LootLog add-on bar', () => {
  const holder = (n: number) => ({ userId: `u${n}`, name: `m${n}`, characterId: `c${n}`, characterName: `C${n}`, wowClass: 'shaman' as const, itemId: 1, kind: 'SR' as const, onTrial: n === 2 });

  it('counts every holder entry and only live awards', async () => {
    await render(table(), [], [holder(1), holder(2), holder(3)], [{ id: 'a1', itemId: 1, userId: 'u1' }, { id: 'a2', itemId: 2, userId: null }]);
    expect(host.textContent).toContain('Includes 3 reserves and 2 awards so far.');
  });

  it('sits above the record form', async () => {
    await render();
    const bar = [...host.querySelectorAll('h3')].find((h) => h.textContent === LOOT_LOG.addon.heading)!;
    expect(bar.compareDocumentPosition(host.querySelector('form')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens the Import awards window beside Copy reserves', async () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    await render();
    await act(async () => { button(LOOT_LOG.addon.import).click(); });
    expect(host.querySelector<HTMLDialogElement>('dialog[open]')!.textContent).toContain(LOOT_LOG.import.title);
  });

  it('has no add-on controls when the tier has no bosses', async () => {
    await render({ bosses: [], items: {}, blocked: [] });
    expect(host.textContent).not.toContain(LOOT_LOG.addon.heading);
    expect(host.textContent).toContain(LOOT_LOG.unlisted.noBosses);
  });
});

describe('LootLog add-on marks', () => {
  const base = { itemId: 1, bossName: 'Onyxia', winner: { name: 'notary', characterName: 'Notary', wowClass: 'shaman' as const }, method: 'OPEN_ROLL' as const, roll: 64, note: null, createdAt: '2026-10-14T21:41:00Z', recordedBy: 'ledgerline', voidedAt: null, voidReason: null, addon: null };
  const addon = { handedOutBy: 'Ledgerline', via: 'helper' as const, confirmed: true, practice: false };
  const row = async (over: Record<string, unknown>) => {
    const { addon: marks, ...rest } = over;
    await render(table(), [{ ...base, id: 'a1', ...rest, ...(marks ? { addon: { ...addon, ...(marks as object) } } : {}) } as never]);
    return host.querySelector('ul li')!.textContent ?? '';
  };

  it('marks a helper upload with who handed it out and whose helper sent it', async () => {
    const text = await row({ addon: {} });
    expect(text).toContain(LOOT_LOG.marks.tag);
    expect(text).toContain('Handed out by Ledgerline · sent by ledgerline’s helper');
    expect(text).not.toContain(LOOT_LOG.marks.notConfirmed);
    expect(text).not.toContain(LOOT_LOG.marks.practice);
  });

  it('marks a pasted import', async () => {
    expect(await row({ addon: { via: 'import' } })).toContain('Handed out by Ledgerline · imported by ledgerline');
  });

  it('reads "delivered by" for an add-on award stored before the delivery was kept', async () => {
    expect(await row({ addon: { via: null } })).toContain('Handed out by Ledgerline · delivered by ledgerline');
  });

  it('flags an award the game did not confirm, with what to do', async () => {
    const text = await row({ addon: { confirmed: false } });
    expect(text).toContain(LOOT_LOG.marks.notConfirmed);
    expect(text).toContain(LOOT_LOG.marks.notConfirmedHelp);
  });

  it('tags a practice award', async () => {
    expect(await row({ addon: { practice: true } })).toContain(LOOT_LOG.marks.practice);
  });

  it('keeps the marks on a voided add-on award', async () => {
    const text = await row({ addon: { confirmed: false }, voidedAt: '2026-10-14T21:50:00Z', voidReason: 'Undone in the add-on' });
    for (const kept of [LOOT_LOG.voidedLabel, LOOT_LOG.marks.tag, 'sent by ledgerline’s helper', LOOT_LOG.marks.notConfirmed, 'Undone in the add-on']) expect(text).toContain(kept);
  });

  it('reads Loot council with no roll after it', async () => {
    expect(await row({ method: 'LOOT_COUNCIL', roll: null })).toContain(METHOD_LABEL.LOOT_COUNCIL);
    // The method and its roll share one element, so the label alone means no roll follows it.
    const method = (text: string) => [...host.querySelectorAll('ul li span')].some((s) => s.textContent === text);
    expect(method(METHOD_LABEL.LOOT_COUNCIL)).toBe(true);
    await row({ roll: 64 });
    expect(method(`${METHOD_LABEL.OPEN_ROLL} · 64`)).toBe(true);
  });

  it('leaves a by-hand award as it was', async () => {
    const text = await row({});
    expect(text).toContain('by ledgerline');
    for (const mark of [LOOT_LOG.marks.tag, LOOT_LOG.marks.practice, LOOT_LOG.marks.notConfirmed, 'Handed out']) expect(text).not.toContain(mark);
  });
});

describe('LootLog off-table award', () => {
  it('names an award’s item that is not on the loot table, with the same name on the void button', async () => {
    const award = { id: 'a9', itemId: 248713, item: view(248713, 'Gnarled Branch'), bossName: null, winner: null, method: 'OPEN_ROLL', roll: null, note: null, createdAt: '2026-10-14T21:41:00Z', recordedBy: 'ledgerline', voidedAt: null, voidReason: null, addon: null };
    await render(table(), [award as never]);
    const li = host.querySelector('ul li')!;
    expect(li.textContent).toContain('Gnarled Branch');
    expect(li.textContent).not.toContain('#248713');
    expect(li.querySelector('button[aria-label$="Gnarled Branch"]')).not.toBeNull();
  });
});
