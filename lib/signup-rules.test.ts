import { describe, expect, it } from 'vitest';
import { characterToBring, countsForBars, decideRespond, isFirstAnswer, raidClosed, REASONS, standbyOffRefusal, type RaidState } from './signup-rules';
import { signupRole } from './signup-slots';

const now = new Date('2026-10-15T20:00:00.000Z');
const open: RaidState = { status: 'SCHEDULED', locksAt: new Date('2026-10-16T01:00:00.000Z') };
const member = { role: 'member' as const };

// A melee and a ranged character's sign-up on the default role: both count as DPS (signupRole).
const melee = signupRole(null, { class: 'ROGUE', raidRole: 'MELEE' });
const ranged = signupRole(null, { class: 'MAGE', raidRole: 'RANGED' });

describe('sign-up rules', () => {
  it('refuses socials and closed raids with the reason the bot shows', () => {
    expect(decideRespond({ role: 'social' }, open, 'accept', now)).toEqual({ ok: false, status: 403, reason: REASONS.social });
    expect(decideRespond(member, { ...open, status: 'CANCELLED' }, 'accept', now)).toMatchObject({ status: 409, reason: REASONS.cancelled });
    expect(decideRespond(member, { ...open, status: 'DONE' }, 'accept', now)).toMatchObject({ status: 409, reason: REASONS.done });
    expect(decideRespond(member, { ...open, status: 'LOCKED' }, 'accept', now)).toMatchObject({ status: 409, reason: REASONS.locked });
    expect(decideRespond(member, { ...open, locksAt: now }, 'accept', now)).toMatchObject({ status: 409, reason: REASONS.locked });
  });

  it('lets every member answer, a Decline with no row included; the slot rules place it', () => {
    expect(decideRespond(member, open, 'absent', now)).toEqual({ ok: true, response: 'absent' });
    expect(decideRespond(member, open, 'accept', now)).toEqual({ ok: true, response: 'accept' });
    expect(decideRespond(member, open, 'tentative', now)).toEqual({ ok: true, response: 'tentative' });
  });

  it('lets an officer override the lock on the web only', () => {
    const locked = { ...open, status: 'LOCKED' as const };
    expect(decideRespond({ role: 'officer' }, locked, 'accept', now, true)).toMatchObject({ ok: true });
    expect(decideRespond({ role: 'officer' }, locked, 'accept', now)).toMatchObject({ ok: false });
    expect(decideRespond({ role: 'officer' }, { ...open, status: 'DONE' }, 'accept', now, true)).toMatchObject({ ok: false, reason: REASONS.done });
  });

  it('closes withdrawals after the lock unless an officer acts on the web', () => {
    const locked = { ...open, status: 'LOCKED' as const };
    expect(raidClosed(open, now, false)).toBeNull();
    expect(raidClosed(locked, now, false)).toMatchObject({ ok: false, status: 409, reason: REASONS.locked });
    expect(raidClosed({ ...open, locksAt: now }, now, false)).toMatchObject({ ok: false, reason: REASONS.locked });
    expect(raidClosed(locked, now, true)).toBeNull();
    expect(raidClosed({ ...open, status: 'DONE' }, now, true)).toMatchObject({ ok: false, reason: REASONS.done });
  });

  it('bars count roster acceptances only', () => {
    expect(
      countsForBars([
        { standing: 'ROSTER', response: 'accept', role: 'tank' },
        { standing: 'ROSTER', response: 'tentative', role: 'tank' },
        { standing: 'BENCH', response: 'accept', role: 'healer' },
        { standing: 'ROSTER', response: 'accept', role: null },
      ]),
    ).toEqual({ tank: 1, healer: 0, dps: 0 });
  });

  it('bars count melee and ranged roster acceptances as DPS, and never a tentative one', () => {
    expect(
      countsForBars([
        { standing: 'ROSTER', response: 'accept', role: melee },
        { standing: 'ROSTER', response: 'accept', role: ranged },
        { standing: 'ROSTER', response: 'tentative', role: ranged },
        { standing: 'BENCH', response: 'accept', role: melee },
      ]),
    ).toEqual({ tank: 0, healer: 0, dps: 2 });
  });
});

describe('the character an answer brings (#560)', () => {
  it('counts no answer, a withdrawn answer or Absent, followed by Accept/Tentative, as a first answer', () => {
    for (const previous of [null, 'absent'] as const) for (const next of ['accept', 'tentative'] as const) expect(isFirstAnswer(previous, next)).toBe(true);
    for (const previous of ['accept', 'tentative'] as const) for (const next of ['accept', 'tentative', 'absent'] as const) expect(isFirstAnswer(previous, next)).toBe(false);
    expect(isFirstAnswer(null, 'absent')).toBe(false);
  });
  it.each([
    ['first answer, character chosen', null, 'accept', 'chosen', 'default', 'chosen'],
    ['first answer after Absent, character chosen', 'absent', 'tentative', 'chosen', null, 'chosen'],
    ['first answer, none chosen, default set', null, 'tentative', null, 'default', 'default'],
    ['first answer after Absent, none chosen, default set', 'absent', 'accept', null, 'default', 'default'],
    ['first answer, none chosen, no default: keep (row or main)', null, 'accept', null, null, null],
    ['Accept to Tentative: unchanged', 'accept', 'tentative', null, 'default', null],
    ['Tentative to Accept: unchanged', 'tentative', 'accept', null, 'default', null],
    ['Accept to Absent: unchanged', 'accept', 'absent', null, 'default', null],
    ['Tentative to Absent: unchanged', 'tentative', 'absent', null, 'default', null],
    ['Absent again: unchanged', 'absent', 'absent', null, 'default', null],
    ['a chosen character on a later answer still switches', 'accept', 'tentative', 'chosen', 'default', 'chosen'],
  ] as const)('%s', (_name, previous, next, chosen, fallback, expected) => {
    expect(characterToBring(previous, next, chosen, fallback)).toBe(expected);
  });
});

describe('stand-by off (SYNC-SPEC §7, #868)', () => {
  const refused = { ok: false, status: 409, reason: "This raid is core list only. Ask an officer if you'd like to join." };
  const member = { coreEntry: false, previous: null, officerOverride: false };

  it('refuses a new Accept or Tentative from someone with no core entry or answer', () => {
    for (const previous of [null, 'absent'] as const) for (const response of ['accept', 'tentative'] as const) {
      expect(standbyOffRefusal(false, response, { ...member, previous })).toEqual(refused);
    }
  });

  it('always lets a Decline through', () => {
    expect(standbyOffRefusal(false, 'absent', member)).toBeNull();
  });

  it('lets a core entry (even an ended one), an existing Accept or Tentative, or an officer through', () => {
    expect(standbyOffRefusal(false, 'accept', { ...member, coreEntry: true })).toBeNull();
    expect(standbyOffRefusal(false, 'accept', { ...member, previous: 'tentative' })).toBeNull();
    expect(standbyOffRefusal(false, 'tentative', { ...member, previous: 'accept' })).toBeNull();
    expect(standbyOffRefusal(false, 'accept', { ...member, officerOverride: true })).toBeNull();
  });

  it('refuses nothing while stand-by is on', () => {
    expect(standbyOffRefusal(true, 'accept', member)).toBeNull();
  });
});
