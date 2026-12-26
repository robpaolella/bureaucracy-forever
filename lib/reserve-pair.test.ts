import { describe, expect, it } from 'vitest';
import { overCountMessage } from './reserve-pair';

// Wording approved in design 891 (edit-lower-refused): names up to four holders, then how many more.
describe('overCountMessage', () => {
  it('names four holders and counts the rest', () => {
    const over = ['Redtape', 'Subclause', 'Addendum', 'Ledgerline', 'Footnote', 'Margin'].map((name) => ({ name, picks: 3 }));
    expect(overCountMessage(over, 2)).toBe('Can’t lower to 2 yet. These members hold 3 reserves: Redtape, Subclause, Addendum, Ledgerline and 2 more. Ask them to remove one, or keep 3.');
  });

  it('says more than the new count when holders differ', () => {
    expect(overCountMessage([{ name: 'Redtape', picks: 4 }, { name: 'Margin', picks: 3 }], 2)).toBe('Can’t lower to 2 yet. These members hold more than 2: Redtape, Margin. Ask them to remove some, or keep 4.');
  });

  it('names the night and gives no count to keep for an older pair, where each night has its own picks', () => {
    expect(overCountMessage([{ name: 'Redtape', picks: 3 }], 2, 'Friday, Apr 9')).toBe('Can’t lower to 2 yet on Friday, Apr 9. These members hold more than 2 reserves that night: Redtape. Ask them to remove some first.');
  });
});
