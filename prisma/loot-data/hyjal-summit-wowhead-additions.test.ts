import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allItemIds, parseForeverDungeon, parseIdsFile } from '@/lib/loot-import';

const root = process.cwd();
const additionsJson = JSON.parse(readFileSync(join(root, 'prisma/loot-data/hyjal-summit-wowhead-additions.json'), 'utf8'));
const additions = parseIdsFile(additionsJson);
const current = parseForeverDungeon(readFileSync(join(root, 'lib/__fixtures__/foreverchanges/hyjal-summit.html'), 'utf8'));

const SITE_BOSSES = new Set([
  'Bandalar',
  'Sylvestris Dusksong',
  'Anara Chillwind',
  'Ancient of Decay',
  'Kathris the Haunted',
  'Nythus the Dreambound',
  'Old Gloomlurker',
  'Time-Lost Battalion',
  'Elder Minderel',
  'Tracker Stillwind',
  'Gharalis the Abyssal',
  'Council of Thorns',
  'The Wild King',
  'Trash',
]);

describe('Hyjal Summit Wowhead additions', () => {
  it('is a merge-safe ids file for the existing Hyjal table', () => {
    const rawIds = additionsJson.bosses.flatMap((boss: { items: number[] }) => boss.items);
    const ids = allItemIds(additions);

    expect(rawIds).toHaveLength(ids.length);
    expect(new Set(rawIds)).toHaveLength(rawIds.length);
    expect(ids).toHaveLength(85);
    expect(additions.bosses.every((boss) => SITE_BOSSES.has(boss.name))).toBe(true);
    expect(ids.some((id) => allItemIds(current).includes(id))).toBe(false);
  });

  it('places Prism of Duality and Wild King drops under their existing bosses', () => {
    expect(additions.bosses.find((boss) => boss.name === 'Anara Chillwind')?.itemIds).toContain(278304);
    expect(additions.bosses.find((boss) => boss.name === 'The Wild King')?.itemIds).toContain(278427);
  });
});
