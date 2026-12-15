import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
vi.mock('./db', () => ({ db: {} }));
import { mergePreview } from './loot-load';
import { allItemIds, parseForeverDungeon, parseIdsFile } from './loot-import';
import { fetchForeverTable, previewLoadTable, toIdsFile } from './loot-load-client';
import { mergeWowheadAdditions, withWowheadAdditions } from './loot-wowhead-additions';

const page = parseIdsFile({ bosses: [{ name: 'Boss', items: [2, 1] }, { name: 'Rubbish', trash: true, items: [3] }] });
describe('Wowhead additions', () => {
  it('carries route notes into the LoadFile, but not back into preview requests', async () => {
    const notes = ['An import note'];
    const result = await fetchForeverTable('test', async () => Response.json({ source: 'FOREVER', name: 'test', file: toIdsFile(page), notes }));
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('Expected table');
    expect(result.value.notes).toEqual(notes);
    let sent: unknown;
    await previewLoadTable({ templateId: 'test', loadFile: result.value, fetcher: async (_url, init) => { sent = JSON.parse(init!.body as string); return Response.json({ error: 'test ended' }, { status: 400 }); } });
    expect(sent).not.toHaveProperty('notes');
  });
  it('appends once under matching bosses and the trash flag, preserving existing placements and order', () => {
    const original = structuredClone(page);
    const { table, unplaced } = mergeWowheadAdditions(page, { bosses: [{ name: 'Boss', items: [3, 4] }, { name: 'Trash', trash: true, items: [1, 5] }, { name: 'Absent', items: [6] }], unplaced: [{ id: 7, name: 'Seven', wowheadBoss: 'Unknown' }] });
    expect(table.bosses).toEqual([{ name: 'Boss', isTrash: false, itemIds: [2, 1, 4] }, { name: 'Rubbish', isTrash: true, itemIds: [3, 5] }]);
    expect(unplaced).toEqual([{ id: 6, name: 'Name not on file', wowheadBoss: 'Absent' }, { id: 7, name: 'Seven', wowheadBoss: 'Unknown' }]);
    expect(page).toEqual(original);
    expect(parseIdsFile(toIdsFile(table))).toEqual(table);
  });
  it('suppresses stale, duplicate and successfully placed unplaced entries', () => {
    const result = withWowheadAdditions(page, 'test', { test: { bosses: [{ name: 'Boss', items: [4] }], unplaced: [2, 4, 7, 7].map((id) => ({ id, name: 'Drop', wowheadBoss: 'Unknown' })) } });
    expect(result.notes?.[0].match(/7 — Drop/g)).toHaveLength(1);
    expect(result.notes?.[0]).not.toMatch(/[24] — Drop/);
  });
  it('returns an unchanged page and plain note when absent or malformed, without partial additions', () => {
    expect(withWowheadAdditions(page, 'unknown').table).toBe(page);
    expect(withWowheadAdditions(page, 'unknown').notes?.[0]).toContain('aren’t on file');
    for (const bad of [null, { bosses: [{ name: 'Boss', items: [4] }, { name: 'Bad', items: ['x'] }] }, { bosses: [{ name: 'Boss', items: [4] }], unplaced: [null] }]) {
      const result = withWowheadAdditions(page, 'bad', { bad });
      expect(result.table).toBe(page);
      expect(result.notes?.[0]).toContain('couldn’t be read');
    }
  });
  it('reports unplaced names, ids and sources without placing them', () => {
    const result = withWowheadAdditions(page, 'test', { test: { bosses: [{ name: 'Boss', items: [] }], unplaced: [{ id: 8, name: 'Eight', wowheadBoss: 'Elsewhere' }] } });
    expect(result.table).toEqual(page);
    expect(result.notes?.[0]).toContain('8 — Eight (Wowhead: Elsewhere)');
    expect(result.notes?.[0]).toContain('Add them to the right boss after loading this table.');
  });
  it('merges exactly Hyjal’s 106 + 85 ids, preserves every placement and is idempotent', () => {
    const fixture = parseForeverDungeon(readFileSync('lib/__fixtures__/foreverchanges/hyjal-summit.html', 'utf8'));
    const result = withWowheadAdditions(fixture, 'hyjal-summit');
    expect(allItemIds(fixture)).toHaveLength(106);
    expect(allItemIds(result.table)).toHaveLength(191);
    expect(result.notes).toBeUndefined();
    fixture.bosses.forEach((boss, i) => expect(result.table.bosses[i].itemIds.slice(0, boss.itemIds.length)).toEqual(boss.itemIds));
    expect(withWowheadAdditions(result.table, 'hyjal-summit').table).toEqual(result.table);
    const preview = mergePreview({ id: 'hyjal', reserveSettings: [], lootBosses: result.table.bosses.map((boss, position) => ({ id: String(position), name: boss.name, position, isTrash: boss.isTrash, entries: boss.itemIds.map((itemId, position) => ({ itemId, position })) })) }, result.table, new Set(allItemIds(result.table)));
    expect(preview).toMatchObject({ added: 0, newBosses: 0, removed: 0, removedBosses: 0 });
  });
});
