/**
 * Where each live loot tier's drops are read from by the automatic update (lib/loot-worker.ts).
 * A fixed list, not a match on names: foreverchanges.pro calls Barrow Deeps "The Barrow Deeps" and
 * the Shaper's Terrace "Shaper's Terrace". A tier not on the list is never read from the web.
 */
export type LootSource = { slug: string; section: 'dungeons' | 'raids' };

const normalise = (name: string) => name.toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]/g, '');

const SOURCES: Record<string, LootSource> = Object.fromEntries(([
  ['Barrow Deeps', 'barrow-deeps', 'raids'],
  ['Hyjal Summit', 'hyjal-summit', 'raids'],
  ['Onyxia’s Lair', 'onyxias-lair', 'raids'],
  ['Sunken Temple', 'sunken-temple', 'dungeons'],
  ['Blackrock Depths', 'blackrock-depths', 'dungeons'],
  ['Lower Blackrock Spire', 'lower-blackrock-spire', 'dungeons'],
  ['Upper Blackrock Spire', 'upper-blackrock-spire', 'dungeons'],
  ['Dire Maul East', 'dire-maul-east', 'dungeons'],
  ['Dire Maul North', 'dire-maul-north', 'dungeons'],
  ['Dire Maul West', 'dire-maul-west', 'dungeons'],
  ['Scholomance', 'scholomance', 'dungeons'],
  ['Stratholme Main Gate', 'stratholme-main-gate', 'dungeons'],
  ['Stratholme Service Gate', 'stratholme-service-gate', 'dungeons'],
  ['Blackmaw Hold', 'blackmaw-hold', 'dungeons'],
  ['Shaper’s Terrace', 'shapers-terrace', 'dungeons'],
] as const).map(([name, slug, section]) => [normalise(name), { slug, section }]));

/** The page a tier is read from, or undefined for a tier the update only fills from the loot log. */
export function lootSourceFor(tierName: string): LootSource | undefined {
  return SOURCES[normalise(tierName)];
}
