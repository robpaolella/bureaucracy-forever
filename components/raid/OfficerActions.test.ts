import { describe, expect, it } from 'vitest';
import { seriesNameFor } from './OfficerActions';

describe('seriesNameFor', () => {
  const template = { name: 'Onyxia’s Lair' };
  it('names the series by its weekday in guild time and the template', () => {
    expect(seriesNameFor('2026-12-04T04:00:00Z', template, { name: 'Onyxia’s Lair — Thu Dec 3' })).toBe('Thursday Onyxia’s Lair');
  });
  it('keeps the title addition', () => {
    expect(seriesNameFor('2026-12-04T04:00:00Z', template, { name: 'x', titleAddition: 'Key Run' })).toBe('Thursday Onyxia’s Lair: Key Run');
  });
  it('falls back to the raid name for a raid with no template', () => {
    expect(seriesNameFor('2026-12-04T04:00:00Z', null, { name: 'Old raid' })).toBe('Thursday Old raid');
  });
});
