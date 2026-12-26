import { describe, expect, it } from 'vitest';
import type { ReserveTargetRow } from '../../../lib/loot-data';
import { checkDatabase, reserveSaves } from './run';

const local = 'postgresql://worker:worker@127.0.0.1:54321/bureau';
const env = { DATABASE_URL: local, DIRECT_URL: local, DB_TARGET: 'local', NODE_ENV: 'development' };
describe('verification Doctor database guard', () => {
  it('accepts the exact local development database', () => expect(() => checkDatabase(env, local)).not.toThrow());
  it.each(['postgresql://dummy:dummy@example.com/bureau', '', `${local}?host=example.com`])('refuses non-local or redirected databases without exposing the URL', (url) => {
    expect(() => checkDatabase({ ...env, DATABASE_URL: url }, local)).toThrow('Doctor refused: database is not local.');
  });
  it.each([{ DATABASE_URL: local.replace('54321', '54322') }, { DIRECT_URL: 'postgresql://dummy@example.com/bureau' }, { DB_TARGET: 'staging' }, { NODE_ENV: 'production' }])('refuses wrong identity or mode: %o', (change) => {
    expect(() => checkDatabase({ ...env, ...change }, local)).toThrow('not this folder’s development database');
  });
});

// The reserve recipes need many sample holders of one item without touching the picks the
// member and raid-lead stubs make through the window, and without breaking a reserve rule.
const NETHERWIND_CROWN = 16914, VISKAG = 17075;
const row = (name: string, wowClass: ReserveTargetRow['characters'][number]['wowClass'], current: Partial<ReserveTargetRow['current']> = {}, more: Partial<ReserveTargetRow> = {}): ReserveTargetRow => ({
  userId: `user-${name}`, name, self: false,
  // The route lists the main first, as it orders characters.
  characters: [{ id: `main-${name}`, name, wowClass, isMain: true }, { id: `alt-${name}`, name: `${name}alt`, wowClass, isMain: false }],
  current: { characterId: null, picks: [], slots: [null, null], ...current }, blockedHr: {}, ...more,
});
describe('verification reserve helper', () => {
  it('fills the empty slot on the character already chosen and keeps the other pick', () => {
    expect(reserveSaves([row('auditrix', 'rogue', { characterId: 'alt-auditrix', picks: [NETHERWIND_CROWN], slots: [null, NETHERWIND_CROWN] })], VISKAG, 'HR', [])).toEqual([
      { name: 'auditrix', body: { characterId: 'alt-auditrix', forUserId: 'user-auditrix', picks: [VISKAG, NETHERWIND_CROWN], slots: [0, 1] } },
    ]);
  });
  it('uses the main when nothing is picked yet', () => {
    expect(reserveSaves([row('ballot', 'rogue')], VISKAG, 'SR', [])).toEqual([
      { name: 'ballot', body: { characterId: 'main-ballot', forUserId: 'user-ballot', picks: [VISKAG], slots: [1] } },
    ]);
  });
  it('leaves out the officer, the stub members, a filled slot, the same item in the other slot and a win-limit block', () => {
    const targets = [
      row('ledgerline', 'warrior', {}, { self: true }),
      row('redtape', 'warrior'),
      row('paperclip', 'priest'),
      row('charter', 'warrior', { picks: [NETHERWIND_CROWN], slots: [NETHERWIND_CROWN, null] }),
      row('codicil', 'warrior', { picks: [VISKAG], slots: [null, VISKAG] }),
      row('decree', 'rogue', {}, { blockedHr: { 'main-decree': [VISKAG] } }),
      row('dossier', 'shaman', {}, { characters: [] }),
      row('gazette', 'mage'),
    ];
    expect(reserveSaves(targets, VISKAG, 'HR', ['Redtape', 'Paperclip']).map((save) => save.name)).toEqual(['gazette']);
  });
});
