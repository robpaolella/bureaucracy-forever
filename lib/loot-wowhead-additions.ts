import hyjal from '@/prisma/loot-data/hyjal-summit-wowhead-additions.json';
import { allItemIds, parseIdsFile, type ParsedTable } from './loot-import';

export type UnplacedDrop = { id: number; name: string; wowheadBoss: string };
// Static imports deliberately keep disk access and Wowhead out of the request path.
const FILES: Record<string, unknown> = { 'hyjal-summit': hyjal };

/** A checked-in additions file, validated: the bosses and items it names, and the drops it could not place. */
export function readAdditions(file: unknown): { table: ParsedTable; unplaced: UnplacedDrop[] } {
  const table = parseIdsFile(file);
  const raw = (file as { unplaced?: unknown }).unplaced;
  if (raw !== undefined && (!Array.isArray(raw) || !raw.every((entry) => entry && Number.isSafeInteger(entry.id) && entry.id > 0 && typeof entry.name === 'string' && typeof entry.wowheadBoss === 'string'))) {
    throw new Error('Invalid unplaced drops.');
  }
  return { table, unplaced: (raw as UnplacedDrop[] | undefined) ?? [] };
}

/** The checked-in additions file for a foreverchanges.pro slug, if there is one. */
export function additionsFor(slug: string, files: Record<string, unknown> = FILES): unknown {
  return Object.hasOwn(files, slug) ? files[slug] : undefined;
}

/** Add only: preserve every existing row, placement and item order. Validate before merging. */
export function mergeWowheadAdditions(table: ParsedTable, file: unknown): { table: ParsedTable; unplaced: UnplacedDrop[] } {
  const { table: additions, unplaced: listed } = readAdditions(file);
  const bosses = table.bosses.map((boss) => ({ ...boss, itemIds: [...boss.itemIds] }));
  const seen = new Set(allItemIds(table));
  const unplaced: UnplacedDrop[] = [];
  for (const addition of additions.bosses) {
    const target = bosses.find((boss) => addition.isTrash ? boss.isTrash : !boss.isTrash && boss.name === addition.name);
    for (const id of addition.itemIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (target) target.itemIds.push(id);
      else unplaced.push({ id, name: 'Name not on file', wowheadBoss: addition.name });
    }
  }
  for (const drop of listed) {
    if (seen.has(drop.id)) continue;
    seen.add(drop.id);
    unplaced.push(drop);
  }
  return { table: { ...table, bosses }, unplaced };
}

export function withWowheadAdditions(table: ParsedTable, slug: string, files: Record<string, unknown> = FILES): { table: ParsedTable; notes?: string[] } {
  if (!Object.hasOwn(files, slug)) return { table, notes: ['Wowhead’s extra drops aren’t on file for this dungeon or raid. This import includes only foreverchanges.pro’s items.'] };
  try {
    const merged = mergeWowheadAdditions(table, files[slug]);
    return { table: merged.table, ...(merged.unplaced.length > 0 && { notes: [`These drops couldn’t be placed: ${merged.unplaced.map((drop) => `${drop.id} — ${drop.name} (Wowhead: ${drop.wowheadBoss})`).join('; ')}. Add them to the right boss after loading this table.`] }) };
  } catch {
    return { table, notes: ['Wowhead’s extra drops couldn’t be read. This import includes only foreverchanges.pro’s items.'] };
  }
}
