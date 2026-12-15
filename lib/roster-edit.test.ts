import { describe, expect, it } from 'vitest';
import { editableRanks, fullName, rankChangeAllowed, normaliseName, parseCharacterInput, reconcileCharacter, rolesFor, specsFor, splitName } from './roster-edit';

describe('character input', () => {
  const good = { name: 'redtape tape', wowClass: 'priest', spec: 'Holy', role: 'healer', rank: 'raider' };

  it('normalises the name like the game does', () => {
    expect(normaliseName('rEDTAPE')).toBe('Redtape');
    const r = parseCharacterInput(good);
    expect(r).toMatchObject({ ok: true, value: { name: 'Redtape Tape', wowClass: 'priest', spec: 'Holy', role: 'healer', rank: 'raider' } });
  });

  it('names the field that failed', () => {
    expect(parseCharacterInput({ ...good, name: 'Redtape' })).toMatchObject({ ok: false, error: /first and a second name/ });
    expect(parseCharacterInput({ ...good, name: 'X' })).toMatchObject({ ok: false, error: /2 to 12 letters/ });
    expect(parseCharacterInput({ ...good, name: 'Red tape' })).toMatchObject({ ok: true, value: { name: 'Red Tape' } });
    expect(parseCharacterInput({ ...good, name: 'Red tape extra' })).toMatchObject({ ok: false, error: /letters/ });
    expect(parseCharacterInput({ ...good, name: 'Red t' })).toMatchObject({ ok: false, error: /letters/ });
    expect(parseCharacterInput({ ...good, name: 'A÷b' })).toMatchObject({ ok: false, error: /letters/ });
    expect(parseCharacterInput({ ...good, name: 'Ångström Ångström' })).toMatchObject({ ok: true });
    expect(parseCharacterInput({ ...good, wowClass: 'deathknight' })).toMatchObject({ ok: false, error: /class/ });
    expect(parseCharacterInput({ ...good, spec: 'Fire' })).toMatchObject({ ok: false, error: /spec/ });
    expect(parseCharacterInput({ ...good, role: 'tank' })).toMatchObject({ ok: false, error: /raid role/ });
    expect(parseCharacterInput({ ...good, rank: 'gm' })).toMatchObject({ ok: false, error: /rank/ });
  });

  it('knows which roles a spec fills', () => {
    expect(specsFor('druid')).toEqual(['Restoration', 'Feral', 'Balance']);
    expect(rolesFor('druid', 'Feral')).toEqual(['tank', 'melee']);
    expect(rolesFor('mage', 'Holy')).toEqual([]);
  });

  it('keeps spec and role valid when the class changes', () => {
    const r = reconcileCharacter({ name: 'A', wowClass: 'mage', spec: 'Holy', role: 'healer', rank: 'trial' });
    expect(r).toMatchObject({ spec: 'Frost', role: 'ranged' });
    const kept = reconcileCharacter({ name: 'A', wowClass: 'druid', spec: 'Feral', role: 'melee', rank: 'trial' });
    expect(kept.role).toBe('melee');
  });
});

describe('two-part names', () => {
  it('joins and normalises first and second names, and requires both parts', () => {
    expect(fullName('red', 'TAPE')).toBe('Red Tape');
    expect(fullName(' Red ', '')).toBeNull();
    expect(fullName('R', 'Tape')).toBeNull();
    expect(fullName('Red', '  ')).toBeNull();
    expect(fullName('ÿves', 'Tape')).toBeNull(); // capitalised Ÿ leaves the letter block
    expect(fullName('ßabcdefghijk', 'Tape')).toBeNull(); // SS makes it thirteen letters
    expect(fullName('A\u030angstrom', 'Tape')).toBe('Ångstrom Tape'); // decomposed input is composed first
    expect(splitName('')).toEqual({ first: '', second: '' });
    expect(fullName('Red', 'Tapeisfartoolong')).toBeNull();
    expect(splitName('Red Tape')).toEqual({ first: 'Red', second: 'Tape' });
    expect(splitName('Redtape')).toEqual({ first: 'Redtape', second: '' });
  });

  it('parses the two parts when the form sends them', () => {
    const good = { firstName: 'red', secondName: 'tape', wowClass: 'priest', spec: 'Holy', role: 'healer', rank: 'raider' };
    expect(parseCharacterInput(good)).toMatchObject({ ok: true, value: { name: 'Red Tape' } });
    expect(parseCharacterInput({ ...good, secondName: 'x' })).toMatchObject({ ok: false });
    expect(parseCharacterInput({ ...good, secondName: '' })).toMatchObject({ ok: false, error: /first and a second name/ });
    expect(parseCharacterInput({ ...good, secondName: undefined })).toMatchObject({ ok: false });
    expect(parseCharacterInput({ ...good, name: 'Other Name' })).toMatchObject({ ok: true, value: { name: 'Red Tape' } }); // the parts win
    expect(parseCharacterInput({ ...good, firstName: undefined, secondName: undefined, name: 'Red  Tape' })).toMatchObject({ ok: true, value: { name: 'Red Tape' } });
  });
});

describe('rank changes by editor', () => {
  const ranks = ['officer', 'raid_lead', 'raider', 'trial', 'social'] as const;

  it('lets an officer make any change, and a Raid Lead only a Trial to Raider or no change', () => {
    for (const from of ranks) for (const to of ranks) {
      expect(rankChangeAllowed('officer', from, to)).toBe(true);
      expect(rankChangeAllowed('raid_lead', from, to)).toBe(from === to || (from === 'trial' && to === 'raider'));
    }
  });

  it('offers a Raid Lead only the current rank, plus Raider for a Trial; never Officer', () => {
    expect(editableRanks(true, 'trial', 'raid_lead')).toEqual(['raider', 'trial']);
    for (const from of ['raider', 'social', 'raid_lead'] as const) expect(editableRanks(true, from, 'raid_lead')).toEqual([from]);
    expect(editableRanks(true, 'officer', 'raid_lead')).toEqual([]);
    expect(editableRanks(true, 'raider')).toEqual(['raid_lead', 'raider', 'trial', 'social']);
    expect(editableRanks(false, 'raider')).toEqual(['raider', 'trial', 'social']);
  });
});
