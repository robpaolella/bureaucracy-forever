import { describe, expect, it } from 'vitest';
import { linkedEditToast, seriesNameFor } from './OfficerActions';

describe('linkedEditToast', () => {
  const tuesday = '2026-12-16T04:00:00.000Z';
  const thursday = '2026-12-18T04:00:00.000Z';

  it('names both nights only when the route saved both', () => {
    expect(linkedEditToast('Onyxia’s Lair', tuesday, [
      { raidId: 'r1', startsAt: tuesday, outcome: 'saved', message: null },
      { raidId: 'r2', startsAt: thursday, outcome: 'unchanged', message: null },
    ])).toEqual({ title: 'Saved Onyxia’s Lair, both nights' });
  });

  it('names the saved night and explains a skipped partner', () => {
    expect(linkedEditToast('Onyxia’s Lair', tuesday, [
      { raidId: 'r1', startsAt: tuesday, outcome: 'saved', message: null },
      { raidId: 'r2', startsAt: thursday, outcome: 'skipped', message: "Thursday wasn't changed: it was cancelled while you were editing." },
    ])).toEqual({ title: 'Saved Onyxia’s Lair, Tuesday only', detail: "Thursday wasn't changed: it was cancelled while you were editing." });
  });

  it('names only the selected night without a skipped line for this-night scope', () => {
    expect(linkedEditToast('Onyxia’s Lair', thursday, [
      { raidId: 'r2', startsAt: thursday, outcome: 'saved', message: null },
    ])).toEqual({ title: 'Saved Onyxia’s Lair, Thursday only' });
  });

  it('names only this night when the route has no shared-field results', () => {
    expect(linkedEditToast('Onyxia’s Lair', tuesday)).toEqual({ title: 'Saved Onyxia’s Lair, Tuesday only' });
  });
});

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
