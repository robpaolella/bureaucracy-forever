import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseIdsFile } from '@/lib/loot-import';
import { parseTooltipJson, WOWHEAD_GAP_MS } from '@/lib/wowhead';
import { BlockedError, findAdditions, pacedFetcher, parseCandidates, parseSearchItems, placeDrop, rangeCandidates, safeOutPath, searchUrl, tooltipItemLevel, writeNewInventory, type BossMap } from './wowhead-additions';
import bossMaps from './loot-data/wowhead-boss-map.json';

const fixture = (name: string) => readFileSync(`lib/__fixtures__/foreverchanges/${name}`, 'utf8');
const dreampiercer = fixture('search-dreampiercer.html');
const moonscribe = fixture('search-moonscribe-trousers.html');
const tooltip = JSON.parse(fixture('tooltip-moonscribe-trousers.json'));
const map = (bossMaps as Record<string, BossMap>)['hyjal-summit'];
const page = { skipped: [], bosses: [{ name: 'Bandalar', isTrash: false, itemIds: [1] }, { name: 'Council of Thorns', isTrash: false, itemIds: [] }, { name: 'Trash', isTrash: true, itemIds: [] }] };
const bosses = new Set(['Bandalar', 'Council of Thorns']);

const ok = (body: string) => new Response(body, { status: 200 });
/** Serves the recorded pages; anything else is a 403 block. Records what was asked, in order. */
function fakeWowhead(tips: Record<number, object | null> = { 278202: { ...tooltip, name: 'Dreampiercer' }, 278520: tooltip }) {
  const calls: string[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const tip = /tooltip\/item\/(\d+)/.exec(url);
    if (tip) return tips[Number(tip[1])] ? ok(JSON.stringify(tips[Number(tip[1])])) : new Response('{"error":"Entity not found"}', { status: 404 });
    if (url === searchUrl('Dreampiercer')) return ok(dreampiercer);
    if (url === searchUrl('Moonscribe Trousers')) return ok(moonscribe);
    return new Response('blocked', { status: 403 });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe('parseSearchItems', () => {
  it('reads recorded Forever tooltip identity, quality and item level', () => {
    expect(parseTooltipJson(278520, tooltip)).toMatchObject({ ok: true, item: { id: 278520, name: 'Moonscribe Trousers', quality: 4 } });
    expect(tooltipItemLevel(tooltip.tooltip)).toBe(65);
    expect(tooltipItemLevel('no level')).toBeNull();
    expect(map.bosses).toEqual({ 'Bandalar, Summit Guardian': 'Bandalar', Kathris: 'Kathris the Haunted', Vaelorian: 'Time-Lost Battalion', 'Lady Starsong': 'Council of Thorns', 'Mave Whisperwind': 'Council of Thorns', 'Valdrus Blackthorne': 'The Wild King' });
  });
  it('reads recorded search JSON without evaluating anything', () => {
    expect(parseSearchItems(dreampiercer)).toMatchObject([{ id: 278202, name: 'Dreampiercer', quality: 4, sourcemore: [{ n: 'Bandalar, Summit Guardian', z: 16597 }] }]);
    expect(parseSearchItems(moonscribe)[0]).toMatchObject({ id: 278520, sourcemore: [{ z: 16597 }] });
  });
  it('ignores broken or unrelated script tags', () => {
    expect(parseSearchItems('<script type="application/json" id="data.wowhead-x">{oops</script><script type="application/json" id="data.wowhead-y">[]</script>')).toEqual([]);
  });
});

describe('placeDrop', () => {
  const item = (id: number, sourcemore: { n?: string; z?: number }[]) => ({ id, name: 'X', quality: 4, sourcemore });
  it('maps Wowhead names to site bosses, including bosses the zone omits', () => {
    expect(placeDrop(item(2, [{ n: 'Bandalar, Summit Guardian', z: 16597 }]), 16597, map, bosses)).toEqual({ boss: 'Bandalar' });
    expect(placeDrop(item(2, [{ n: 'Mave Whisperwind', z: 16597 }]), 16597, map, bosses)).toEqual({ boss: 'Council of Thorns' });
    expect(placeDrop(item(2, [{ n: 'Council of Thorns' }]), 16597, map, bosses)).toEqual({ boss: 'Council of Thorns' });
  });
  it('maps only the six listed zone-only ids to Trash; other zone-only drops are unplaced', () => {
    expect(map.trashIds).toEqual([278520, 279513, 279515, 279517, 279518, 279519]);
    expect(placeDrop(item(279519, [{ z: 16597 }]), 16597, map, bosses)).toEqual({ trash: true });
    expect(placeDrop(item(280000, [{ z: 16597 }]), 16597, map, bosses)).toEqual({ unplaced: 'Zone only, no boss named' });
    expect(placeDrop(item(280000, [{ n: 'Unknown Boss', z: 16597 }]), 16597, map, bosses)).toEqual({ unplaced: 'Unknown Boss' });
  });
  it('skips other zones, and never maps to a boss the page lacks', () => {
    expect(placeDrop(item(2, [{ n: 'Elsewhere', z: 1 }]), 16597, map, bosses)).toBeNull();
    expect(placeDrop(item(2, [{ n: 'Kathris', z: 16597 }]), 16597, map, bosses)).toEqual({ unplaced: 'Kathris' });
  });
});

describe('findAdditions', () => {
  const args = { page, zone: 16597, map };
  it('reads tooltips for unnamed ids, searches epic ones, and subtracts page ids first', async () => {
    const { fetcher, calls } = fakeWowhead({ 278202: { ...tooltip, name: 'Dreampiercer' }, 278203: { ...tooltip, name: 'Gray Thing', quality: 3 }, 278520: tooltip });
    const { file, checked } = await findAdditions({ ...args, candidates: [{ id: 1 }, ...rangeCandidates(278202, 278203), { id: 278520 }], fetcher });
    expect(file).toEqual({ bosses: [{ name: 'Bandalar', items: [278202] }, { name: 'Council of Thorns', items: [] }, { name: 'Trash', trash: true, items: [278520] }] });
    expect(checked).toBe(2);
    expect(calls.filter((u) => u.includes('tooltip')).map((u) => u.split('/').pop())).toEqual(['278202', '278203', '278520']);
    expect(calls.filter((u) => u.includes('search'))).toHaveLength(2); // the quality-3 item was never searched
  });
  it('skips the tooltip for named candidates but still verifies quality in search', async () => {
    const { fetcher, calls } = fakeWowhead();
    const { file } = await findAdditions({ ...args, candidates: [{ id: 278202, name: 'Dreampiercer' }, { id: 999, name: 'Dreampiercer' }], fetcher });
    expect(file.bosses).toEqual([{ name: 'Bandalar', items: [278202] }, { name: 'Council of Thorns', items: [] }, { name: 'Trash', trash: true, items: [] }]); // 999 isn't in the search results
    expect(calls.some((u) => u.includes('tooltip'))).toBe(false);
  });
  it('lists drops it cannot place as unplaced, without creating a boss', async () => {
    const { fetcher } = fakeWowhead();
    const { file } = await findAdditions({ ...args, map: { ...map, trashIds: [] }, candidates: [{ id: 278520, name: 'Moonscribe Trousers' }], fetcher });
    expect(file).toEqual({ bosses: [{ name: 'Bandalar', items: [] }, { name: 'Council of Thorns', items: [] }, { name: 'Trash', trash: true, items: [] }], unplaced: [{ id: 278520, name: 'Moonscribe Trousers', wowheadBoss: 'Zone only, no boss named' }] });
  });
  it('reports mapped Trash as unplaced if the page has no trash row', async () => {
    const { fetcher } = fakeWowhead();
    const result = await findAdditions({ ...args, page: { ...page, bosses: page.bosses.filter((boss) => !boss.isTrash) }, candidates: [{ id: 278520, name: 'Moonscribe Trousers' }], fetcher });
    expect(result.file.unplaced).toEqual([{ id: 278520, name: 'Moonscribe Trousers', wowheadBoss: 'Trash' }]);
  });
  it('paces a complete tooltip/search run without overlapping requests', async () => {
    const { fetcher } = fakeWowhead();
    let time = 0;
    let active = 0;
    const starts: number[] = [];
    const paced = pacedFetcher({ now: () => time, sleep: async (ms) => { time += ms; }, fetcher: async (url, init) => {
      expect(active++).toBe(0);
      starts.push(time);
      const result = await fetcher(url, init);
      active--;
      return result;
    } });
    await findAdditions({ ...args, candidates: [{ id: 278202 }, { id: 278520 }], fetcher: paced });
    expect(starts).toEqual([0, 1100, 2200, 3300]);
  });
  it('keeps empty results loadable, deduplicates candidates, and stops on a block page with HTTP 200', async () => {
    const { fetcher, calls } = fakeWowhead();
    const result = await findAdditions({ ...args, candidates: [{ id: 278202, name: 'Dreampiercer' }, { id: 278202, name: 'Dreampiercer' }], fetcher });
    expect(calls).toHaveLength(1);
    expect(parseIdsFile(result.file).bosses[0].itemIds).toEqual([278202]);
    const empty = await findAdditions({ ...args, candidates: [], fetcher });
    expect(() => parseIdsFile(empty.file)).not.toThrow();
    await expect(findAdditions({ ...args, candidates: [{ id: 2, name: 'X' }], fetcher: async () => ok('<h1>Blocked</h1>') })).rejects.toThrow(BlockedError);
  });
  it('stops on a 403 instead of returning partial results', async () => {
    const { fetcher } = fakeWowhead();
    await expect(findAdditions({ ...args, candidates: [{ id: 278520, name: 'Moonscribe Trousers' }, { id: 5, name: 'Blocked Item' }], fetcher })).rejects.toThrow(BlockedError);
    const network = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    await expect(findAdditions({ ...args, candidates: [{ id: 7 }], fetcher: network })).rejects.toThrow(/Stopped at item 7/);
  });
});

describe('pacedFetcher', () => {
  it('spaces every request, tooltip or search, WOWHEAD_GAP_MS apart', async () => {
    let clock = 0;
    const starts: number[] = [];
    const base = (async () => { starts.push(clock); return ok(''); }) as unknown as typeof fetch;
    const paced = pacedFetcher({ fetcher: base, now: () => clock, sleep: async (ms) => { clock += ms; } });
    await paced('https://nether.wowhead.com/forever/tooltip/item/1');
    await paced(searchUrl('A'));
    clock += 5000;
    await paced('https://nether.wowhead.com/forever/tooltip/item/2');
    await paced(searchUrl('B'));
    expect(starts).toEqual([0, 1100, 6100, 7200]);
    expect(WOWHEAD_GAP_MS).toBe(1100);
  });
});

describe('inputs', () => {
  it('never overwrites an inventory with a partial scan', () => {
    const dir = mkdtempSync(join(tmpdir(), '859-inventory-'));
    try {
      const path = join(dir, 'inventory.json');
      const file = { bosses: [{ name: 'Boss', items: [1, 2] }] };
      writeNewInventory(path, file);
      expect(() => writeNewInventory(path, { bosses: [{ name: 'Boss', items: [1] }] })).toThrow();
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(file);
    } finally { rmSync(dir, { recursive: true }); }
  });
  it('parses candidates and ranges, rejecting bad ones', () => {
    expect(parseCandidates([5, { id: 6, name: 'Six' }])).toEqual([{ id: 5 }, { id: 6, name: 'Six' }]);
    expect(() => parseCandidates([{ id: 'x' }])).toThrow(/Bad candidate/);
    expect(() => parseCandidates({})).toThrow();
    expect(rangeCandidates(3, 5).map((c) => c.id)).toEqual([3, 4, 5]);
    expect(() => rangeCandidates(5, 3)).toThrow();
  });
  it('only writes .json files inside prisma/loot-data', () => {
    expect(safeOutPath('prisma/loot-data/x.json', '/repo')).toBe('/repo/prisma/loot-data/x.json');
    for (const bad of ['prisma/seed.ts', '../x.json', '/etc/x.json', 'prisma/loot-data/x.md']) expect(() => safeOutPath(bad, '/repo')).toThrow();
  });
});
