import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ series: vi.fn(), characters: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { raidSeries: { findUnique: mocks.series }, character: { findMany: mocks.characters } } }));
import { INELIGIBLE_NOTE, loadCoreOptions, signupNote } from './core-options';
import type { SlotRow } from './character-switch';

const row = (over: Partial<SlotRow>): SlotRow =>
  ({ id: 's', userId: 'u', standing: 'ROSTER', response: 'accept', role: 'healer', rank: 'RAIDER', queuedAt: null, movedOffAt: null, inGuild: true, discordId: 'd', characterId: 'c1', characterName: 'Lumi Ashby', ...over }) as SlotRow;
const lumen = { id: 'c2', name: 'Lumen Ashby' };

describe('signupNote', () => {
  it('says nothing without a sign-up or an answer', () => {
    expect(signupNote(lumen, null, false)).toBeNull();
    expect(signupNote(lumen, row({ response: null }), false)).toBeNull();
  });
  it('warns of a decline, in the stop tone', () => {
    expect(signupNote(lumen, row({ response: 'absent' }), false)).toEqual({ tone: 'stop', text: 'Declined this raid. Stays declined unless they accept.' });
  });
  it('warns when the member signed up with another character', () => {
    expect(signupNote(lumen, row({}), false)).toEqual({ tone: 'warn', text: 'Signed up with Lumi Ashby. Holds no core slot unless they switch to Lumen Ashby before lock-in.' });
  });
  it('names the other character\'s spec and class, as the design does, and falls back without them', () => {
    expect(signupNote(lumen, row({ characterClass: 'priest', characterSpec: 'Shadow' }), false)?.text).toBe('Signed up with Lumi Ashby, a Shadow Priest. Holds no core slot unless they switch to Lumen Ashby before lock-in.');
    expect(signupNote(lumen, row({ characterClass: 'warrior', characterSpec: 'Arms' }), false)?.text).toContain('Lumi Ashby, an Arms Warrior.');
    expect(signupNote(lumen, row({ characterClass: null, characterSpec: null }), false)?.text).toMatch(/^Signed up with Lumi Ashby\. Holds/);
  });
  it('notes an answered member on stand-by that adding would seat, but not once core', () => {
    const waiting = row({ characterId: 'c2', standing: 'BENCH' });
    expect(signupNote(lumen, waiting, false)).toEqual({ tone: 'muted', text: 'Accepted and on stand-by. Adding them gives them a slot.' });
    expect(signupNote(lumen, row({ characterId: 'c2', standing: 'BENCH', response: 'tentative' }), false)?.text).toMatch(/^Tentative and on stand-by/);
    expect(signupNote(lumen, waiting, true)).toBeNull();
  });
  it('says nothing for a member already in a slot with that character', () => {
    expect(signupNote(lumen, row({ characterId: 'c2' }), false)).toBeNull();
  });
});

describe('loadCoreOptions for a series', () => {
  const found = (id: string, name: string, user: Record<string, unknown>) => ({ id, name, userId: `u-${id}`, class: 'PRIEST', spec: 'Holy', raidRole: 'HEALER', user: { discordName: name, rank: 'RAIDER', role: 'MEMBER', inGuild: true, ...user } });

  it('adds the series’ own saved core, marks one whose owner left, and offers nobody else', async () => {
    mocks.series.mockResolvedValue({ core: [{ characterId: 'gone' }, { characterId: 'mira' }] });
    mocks.characters.mockResolvedValue([found('gone', 'Gone Member', { inGuild: false }), found('mira', 'Mira Sollen', {})]);
    const options = await loadCoreOptions(null, null, 's1');
    expect(mocks.series).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 's1' } }));
    expect(mocks.characters.mock.calls[0][0].where.OR[1]).toEqual({ id: { in: ['gone', 'mira'] } });
    const [gone, mira] = options!.characters;
    expect(gone).toMatchObject({ id: 'gone', eligible: false, notes: [INELIGIBLE_NOTE] });
    expect(INELIGIBLE_NOTE.text).toBe('Can no longer sign up for raids. Untick to remove them.');
    expect(mira).toMatchObject({ id: 'mira', eligible: true, notes: [] });
  });

  it('offers a Raid Lead\'s character as a raider\'s, labelled Raid Lead', async () => {
    mocks.series.mockResolvedValue({ core: [] });
    mocks.characters.mockResolvedValue([found('lead', 'Lead Member', { rank: 'RAID_LEAD' })]);
    const options = await loadCoreOptions(null, null, 's1');
    expect(mocks.characters.mock.calls[0][0].where.OR[0].user.rank.in).toContain('RAID_LEAD');
    expect(options!.characters[0]).toMatchObject({ id: 'lead', rank: 'raid_lead', eligible: true });
  });

  it('answers null for a series that does not exist', async () => {
    mocks.series.mockResolvedValue(null);
    expect(await loadCoreOptions(null, null, 'nope')).toBeNull();
  });
});
