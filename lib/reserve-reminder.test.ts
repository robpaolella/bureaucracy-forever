import { describe, expect, it } from 'vitest';
import { reserveReminderDue, reserveReminderRecipients, type ReminderSignup } from './reserve-reminder';
import { entityKey } from './outbox-rules';

const raid = { status: 'SCHEDULED', startsAt: new Date('2026-10-16T20:00:00Z'), postedAt: new Date('2026-10-01'), remindReservesAt: null };
const now = new Date('2026-10-16T17:00:00Z');
describe('reserve reminder due', () => {
  it.each([['15:59:59.999', false], ['16:00:00', true], ['17:59:59.999', true], ['18:00:00', false], ['20:00:00', false]])('%s → %s', (time, due) => {
    expect(reserveReminderDue(raid, new Date(`2026-10-16T${time}Z`), true, true)).toBe(due);
  });
  it('allows a signup-locked raid', () => expect(reserveReminderDue({ ...raid, status: 'LOCKED' }, now, true, true)).toBe(true));
  it.each([{ status: 'CANCELLED' }, { status: 'DONE' }, { postedAt: null }, { remindReservesAt: now }])('rejects %o', (patch) => {
    expect(reserveReminderDue({ ...raid, ...patch }, now, true, true)).toBe(false);
  });
  it('requires the flag and a nonempty table', () => {
    expect(reserveReminderDue(raid, now, false, true)).toBe(false);
    expect(reserveReminderDue(raid, now, true, false)).toBe(false);
  });
});
function signup(userId: string, response: ReminderSignup['response'] = 'ACCEPT', character = true, standing: ReminderSignup['standing'] = 'ROSTER') {
  return { userId, response, standing, user: { discordId: `discord-${userId}`, characters: character ? [{ id: `char-${userId}` }] : [] } };
}
describe('reserve reminder recipients', () => {
  it('includes accepted/tentative roster members, not absent, unanswered or characterless members', () => {
    expect(reserveReminderRecipients([signup('a'), signup('b', 'TENTATIVE'), signup('c', 'ABSENT'), signup('d', null), signup('e', 'ACCEPT', false)], [], 2)).toEqual(['discord-a', 'discord-b']);
  });
  // Decision 23 (SYNC-SPEC §6 step 6): only the roster is reminded.
  it('skips stand-by, whatever the answer', () => {
    expect(reserveReminderRecipients([signup('a', 'ACCEPT', true, 'BENCH'), signup('b', 'TENTATIVE', true, 'BENCH'), signup('c')], [], 2)).toEqual(['discord-c']);
  });
  it('reminds a core Tentative holding a slot, not an unanswered core member', () => {
    // A core hold's slot is the sign-up row once answered; unanswered, the row has no answer.
    expect(reserveReminderRecipients([signup('core-t', 'TENTATIVE'), signup('core-unanswered', null)], [], 2)).toEqual(['discord-core-t']);
  });
  it('counts officer picks for their holder and reminds anyone under the raid\'s count', () => {
    const reserves = [{ userId: 'a' }, { userId: 'a' }, { userId: 'a' }, { userId: 'b' }, { userId: 'b' }, { userId: 'c' }];
    expect(reserveReminderRecipients([signup('a'), signup('b'), signup('c')], reserves, 3)).toEqual(['discord-b', 'discord-c']);
    expect(reserveReminderRecipients([signup('a'), signup('b'), signup('c')], reserves, 1)).toEqual([]);
  });
  it('sends a member on both nights of a pair one reminder', () => {
    expect(reserveReminderRecipients([signup('a'), signup('a'), signup('b')], [{ userId: 'b' }], 2)).toEqual(['discord-a', 'discord-b']);
  });
  it('skips trials, who cannot reserve', () => {
    const trial = { ...signup('t'), user: { ...signup('t').user, rank: 'TRIAL' } };
    const raider = { ...signup('r'), user: { ...signup('r').user, rank: 'RAIDER' } };
    expect(reserveReminderRecipients([trial, raider], [], 2)).toEqual(['discord-r']);
  });
  it('handles no signups', () => expect(reserveReminderRecipients([], [], 2)).toEqual([]));
  it('shares raid ordering', () => expect(entityKey('raid.reserves.remind', { raidId: 'r' })).toBe(entityKey('raid.update', { raidId: 'r' })));
});
