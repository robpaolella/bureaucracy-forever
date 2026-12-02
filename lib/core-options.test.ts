import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));
import { signupNote } from './core-options';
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
