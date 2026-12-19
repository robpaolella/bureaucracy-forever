import { describe, expect, it } from 'vitest';
import { lootSourceFor } from './loot-sources';

// Source: BUF-6's tier table (#883): the fixed list of foreverchanges.pro pages for the 15 live tiers.
describe('lootSourceFor', () => {
  it.each([
    ['Barrow Deeps', 'barrow-deeps', 'raids'],
    ['Hyjal Summit', 'hyjal-summit', 'raids'],
    ['Onyxia\'s Lair', 'onyxias-lair', 'raids'],
    ['The Shaper\'s Terrace', 'shapers-terrace', 'dungeons'],
    ['Stratholme Service Gate', 'stratholme-service-gate', 'dungeons'],
    ['Lower Blackrock Spire', 'lower-blackrock-spire', 'dungeons'],
  ])('reads %s from %s', (tier, slug, section) => {
    expect(lootSourceFor(tier)).toEqual({ slug, section });
  });
  it('knows no page for a tier outside the list', () => {
    expect(lootSourceFor('Molten Core')).toBeUndefined();
  });
});
