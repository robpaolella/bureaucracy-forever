/**
 * Offline: finds epic drops Wowhead Forever lists for a raid that foreverchanges.pro lacks, and
 * writes prisma/loot-data/<slug>-wowhead-additions.json (ids format plus optional "unplaced").
 *
 *   tsx prisma/wowhead-additions.ts --slug hyjal-summit --page lib/__fixtures__/foreverchanges/hyjal-summit.html \
 *     --zone 16597 (--from 278200 --to 278210 | --candidates ids.json) [--out prisma/loot-data/x.json]
 *
 * --candidates is a JSON list of ids or { id, name }; named candidates skip the tooltip request.
 * Output must be a new file; use --out for trial scans rather than replacing a checked inventory.
 * Every request is one at a time, WOWHEAD_GAP_MS apart across both endpoints. A 403, any other bad
 * answer or a network failure stops the run before anything is written.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { allItemIds, parseForeverDungeon, type ParsedTable } from '@/lib/loot-import';
import { fetchItem, WOWHEAD_GAP_MS } from '@/lib/wowhead';
import bossMaps from './loot-data/wowhead-boss-map.json';

export type Candidate = { id: number; name?: string };
export function tooltipItemLevel(tooltip: string): number | null {
  const level = /<!--ilvl-->(\d+)/.exec(tooltip)?.[1];
  return level ? Number(level) : null;
}
export type Unplaced = { id: number; name: string; wowheadBoss: string };
export type BossMap = { bosses: Record<string, string>; trashIds: number[] };
type SearchItem = { id: number; name: string; quality: number; sourcemore?: { n?: string; z?: number }[] };
export type Clock = { fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number; gapMs?: number };

export class BlockedError extends Error {}

export const searchUrl = (name: string) => `https://www.wowhead.com/forever/search?q=${encodeURIComponent(name)}`;
const EPIC = 4;

/** One shared pacing queue: any two requests, tooltip or search, start at least gapMs apart. */
export function pacedFetcher({ fetcher = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, gapMs = WOWHEAD_GAP_MS }: Clock = {}): typeof fetch {
  let last = -Infinity;
  return async (input, init) => {
    const wait = last + gapMs - now();
    if (wait > 0) await sleep(wait);
    last = now();
    return fetcher(input, init);
  };
}

/** Reads the saved search page's JSON script tags (parsed, never evaluated) for item rows. */
export function parseSearchItems(html: string): SearchItem[] {
  const items: SearchItem[] = [];
  for (const [, json] of html.matchAll(/<script type="application\/json" id="data\.wowhead-[^"]*">([\s\S]*?)<\/script>/g)) {
    let data: unknown;
    try { data = JSON.parse(json); } catch { continue; }
    if (!Array.isArray(data)) continue;
    for (const row of data) {
      if (row && Number.isSafeInteger(row.id) && typeof row.name === 'string' && Number.isInteger(row.quality) && row.classs !== undefined) items.push(row);
    }
  }
  return items;
}

export function parseCandidates(json: unknown): Candidate[] {
  if (!Array.isArray(json)) throw new Error('Candidates must be a list.');
  return json.map((c) => {
    const id = typeof c === 'object' && c ? c.id : c;
    const name = typeof c === 'object' && c ? c.name : undefined;
    if (!Number.isSafeInteger(id) || id <= 0 || (name !== undefined && (typeof name !== 'string' || !name))) throw new Error('Bad candidate: ' + JSON.stringify(c));
    return name ? { id, name } : { id };
  });
}

export function rangeCandidates(from: number, to: number): Candidate[] {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from <= 0 || to < from || to - from > 100000) throw new Error('--from and --to must be positive ids with from <= to.');
  return Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));
}

/** Where one verified drop goes: a site boss, Trash, or nowhere (unplaced). Never invents a boss. */
export function placeDrop(item: SearchItem, zone: number, map: BossMap, siteBosses: ReadonlySet<string>): { boss: string } | { trash: true } | { unplaced: string } | null {
  const sources = item.sourcemore ?? [];
  for (const s of sources) {
    const site = s.n === undefined ? undefined : map.bosses[s.n] ?? (siteBosses.has(s.n) ? s.n : undefined);
    if (site && siteBosses.has(site)) return { boss: site };
  }
  const mappedMissing = sources.find((s) => s.n && Object.hasOwn(map.bosses, s.n));
  if (mappedMissing?.n) return { unplaced: mappedMissing.n };
  if (!sources.some((s) => s.z === zone)) return null; // not this raid
  if (map.trashIds.includes(item.id)) return { trash: true };
  return { unplaced: sources.find((s) => s.z === zone && s.n)?.n ?? 'Zone only, no boss named' };
}

type OutBoss = { name: string; trash?: true; items: number[] };
export type Result = { file: { bosses: OutBoss[]; unplaced?: Unplaced[] }; checked: number; levels: Record<number, number | null> };

export async function findAdditions(
  { page, zone, candidates, map, fetcher }: { page: ParsedTable; zone: number; candidates: Candidate[]; map: BossMap; fetcher: typeof fetch },
): Promise<Result> {
  const have = new Set(allItemIds(page));
  const siteBosses = new Set(page.bosses.filter((b) => !b.isTrash).map((b) => b.name));
  const byBoss = new Map<string, number[]>();
  const trash: number[] = [];
  const unplaced: Unplaced[] = [];
  let checked = 0;
  const levels: Record<number, number | null> = {};
  for (const c of candidates) {
    if (have.has(c.id)) continue;
    have.add(c.id);
    let name = c.name;
    if (!name) {
      const tip = await fetchItem(c.id, 'FOREVER', fetcher);
      if (!tip.ok) {
        if (tip.notFound) continue;
        throw new BlockedError(`Stopped at item ${c.id}: ${tip.error}`);
      }
      levels[c.id] = tooltipItemLevel(tip.item.tooltip);
      if (tip.item.quality < EPIC) continue;
      name = tip.item.name;
    }
    const res = await fetcher(searchUrl(name), { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new BlockedError(`Stopped searching "${name}": Wowhead answered ${res.status}.`);
    const html = await res.text();
    if (!html.includes('type="application/json" id="data.wowhead-')) throw new BlockedError(`Unrecognized search page for "${name}"; stopped without writing.`);
    const item = parseSearchItems(html).find((i) => i.id === c.id);
    checked++;
    if (!item || item.quality < EPIC) continue; // search must confirm the item and its quality
    const place = placeDrop(item, zone, map, siteBosses);
    if (!place) continue;
    if ('boss' in place) byBoss.set(place.boss, [...(byBoss.get(place.boss) ?? []), c.id]);
    else if ('trash' in place) {
      if (page.bosses.some((boss) => boss.isTrash)) trash.push(c.id);
      else unplaced.push({ id: c.id, name: item.name, wowheadBoss: 'Trash' });
    }
    else unplaced.push({ id: c.id, name: item.name, wowheadBoss: place.unplaced });
  }
  const bosses: OutBoss[] = page.bosses.map((boss) => ({ name: boss.name, ...(boss.isTrash && { trash: true as const }), items: (boss.isTrash ? trash : byBoss.get(boss.name) ?? []).sort((a, b) => a - b) }));
  return { file: { bosses, ...(unplaced.length && { unplaced }) }, checked, levels };
}

/** Output stays inside prisma/loot-data and is always a .json file. */
export function safeOutPath(out: string, cwd = process.cwd()): string {
  const full = resolve(cwd, out);
  const rel = relative(resolve(cwd, 'prisma/loot-data'), full);
  if (rel.startsWith('..') || resolve(rel) === rel || !full.endsWith('.json')) throw new Error('--out must be a .json file inside prisma/loot-data.');
  return full;
}

/** Never replace a checked inventory with the results of a partial trial scan. */
export function writeNewInventory(out: string, file: Result['file']) {
  writeFileSync(out, JSON.stringify(file, null, 2) + '\n', { flag: 'wx' });
}

async function main() {
  const { values } = parseArgs({ options: { slug: { type: 'string' }, page: { type: 'string' }, zone: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, candidates: { type: 'string' }, out: { type: 'string' } } });
  const { slug, page, zone } = values;
  if (!slug || !page || !/^\d+$/.test(zone ?? '')) throw new Error('Pass --slug, --page <file> and a numeric --zone.');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || Number(zone) <= 0) throw new Error('Pass a valid slug and positive zone id.');
  const map = (bossMaps as Record<string, BossMap>)[slug] ?? { bosses: {}, trashIds: [] };
  if (!values.candidates === !(values.from && values.to)) throw new Error('Pass --candidates <file> or both --from and --to.');
  const candidates = values.candidates ? parseCandidates(JSON.parse(readFileSync(values.candidates, 'utf8'))) : rangeCandidates(Number(values.from), Number(values.to));
  const out = safeOutPath(values.out ?? `prisma/loot-data/${slug}-wowhead-additions.json`);
  if (existsSync(out)) throw new Error('Output already exists. Use --out with a new filename for this scan.');
  const { file, checked, levels } = await findAdditions({ page: parseForeverDungeon(readFileSync(page, 'utf8')), zone: Number(zone), candidates, map, fetcher: pacedFetcher() });
  writeNewInventory(out, file);
  console.log(`Searched ${checked} items; wrote ${out}. Tooltip item levels: ${JSON.stringify(levels)}`);
}

if (process.argv[1] && /wowhead-additions\.ts$/.test(process.argv[1])) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
