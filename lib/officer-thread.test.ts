import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/outbox', () => ({ enqueue: vi.fn() }));
import { coreSlotOutcomes, coreSlotPost, coreSlotReason, lockInPost, slotFreePost, slotFreeRoles, slotState, waitingForOfficer, type CoreEntry, type EndedHold, type ThreadRow } from './officer-thread';

// SYNC-SPEC §8, Officers' raid threads. Sample names only.
let n = 0;
const row = (over: Partial<ThreadRow> = {}): ThreadRow => ({
  id: `s${++n}`, userId: `u${n}`, name: `Member ${n}`, characterId: `c${n}`, characterName: `Char ${n}`,
  standing: 'ROSTER', response: 'accept', role: 'healer', rank: 'RAIDER', queuedAt: new Date(2026, 0, 1, 0, n), movedOffAt: null, inGuild: true, ...over,
});
const need = (healer: number) => ({ tank: 0, healer, dps: 0 });
const none = { tank: 0, healer: 0, dps: 0 };
const ended = (userId: string, over: Partial<EndedHold> = {}): EndedHold => ({ userId, characterName: 'Red Tape', role: 'healer', reason: 'declined', ...over });

describe('coreSlotReason', () => {
  it.each([['declined', 'declined'], ['switched', 'switched'], ['role_changed', 'role_changed'], ['withdrew', 'withdrew'], ['officer', 'moved_off'], ['removed', 'removed'], ['deleted', 'deleted'], ['left_guild', 'left_guild']] as const)('%s → %s', (event, reason) => {
    expect(coreSlotReason(event)).toBe(reason);
  });
  it('lock-in reports through its summary, not a post', () => expect(coreSlotReason('lock_in')).toBeNull());
});

describe('coreSlotOutcomes', () => {
  it('names who got the slot from the fill', () => {
    const got = row({ name: 'Ink', characterName: 'Ink Well' });
    const [out] = coreSlotOutcomes([ended('core')], [got], [{ row: got, role: 'healer', byOfficer: false }], none);
    expect(out).toMatchObject({ outcome: 'filled', filledBy: { row: got, byOfficer: false } });
    expect(coreSlotPost(out.hold, out.outcome, out.filledBy, true)).toEqual({
      kind: 'core_slot', mentionOfficers: false, character: 'Red Tape', role: 'healer', reason: 'declined', outcome: 'filled',
      filledBy: { character: 'Ink Well', name: 'Ink', byOfficer: false },
    });
  });

  it("adds the role chosen instead to a role_changed post, and nothing to the others (713)", () => {
    const [out] = coreSlotOutcomes([ended('core', { reason: 'role_changed', toRole: 'tank' })], [], [], none);
    expect(coreSlotPost(out.hold, out.outcome, null, false)).toEqual({ kind: 'core_slot', mentionOfficers: false, character: 'Red Tape', role: 'healer', reason: 'role_changed', toRole: 'tank', outcome: 'over', filledBy: null });
    expect(coreSlotPost(ended('core'), 'over', null, false)).not.toHaveProperty('toRole');
  });

  it('gives each slot once, in its own role', () => {
    const a = row(), b = row({ role: 'tank' });
    const outs = coreSlotOutcomes([ended('x'), ended('y')], [a, b], [{ row: b, role: 'tank', byOfficer: true }, { row: a, role: 'healer', byOfficer: false }], none);
    expect(outs.map((o) => [o.outcome, o.filledBy?.row.id ?? null])).toEqual([['filled', a.id], ['over', null]]);
  });

  it('says the slot is open when the role has a free slot, and pings only after lock-in', () => {
    const [out] = coreSlotOutcomes([ended('core')], [], [], need(1));
    expect(out.outcome).toBe('open');
    expect(coreSlotPost(out.hold, out.outcome, null, true).mentionOfficers).toBe(true);
    expect(coreSlotPost(out.hold, out.outcome, null, false).mentionOfficers).toBe(false);
  });

  it('says no slot opened when the role was over its number', () => {
    expect(coreSlotOutcomes([ended('core')], [], [], none)[0].outcome).toBe('over');
  });

  it('keeps the slot for a member still holding one in that role, an ordinary slot now', () => {
    const own = row({ userId: 'core' });
    expect(coreSlotOutcomes([ended('core', { reason: 'removed' })], [own], [], need(1))[0]).toMatchObject({ outcome: 'kept', filledBy: null });
  });

  it("never names the member's own new slot as filled", () => {
    const own = row({ userId: 'core', role: 'tank' });
    expect(coreSlotOutcomes([ended('core', { reason: 'switched' })], [own], [{ row: own, role: 'tank', byOfficer: false }], need(1))[0].outcome).toBe('open');
  });
});

describe('waitingForOfficer', () => {
  const bench = (over: Partial<ThreadRow>) => row({ standing: 'BENCH', ...over });
  it('is the line when everyone waiting is a Tentative or a social', () => {
    const t = bench({ response: 'tentative' }), s = bench({ rank: 'SOCIAL' });
    expect(waitingForOfficer([t, s], 'healer')).toEqual([t, s]);
  });
  it('is null with nobody waiting, or a raider Accept waiting', () => {
    expect(waitingForOfficer([], 'healer')).toBeNull();
    expect(waitingForOfficer([bench({ response: 'tentative' }), bench({ movedOffAt: new Date() })], 'healer')).toBeNull();
  });
});

describe('slot_free: one post per change, never a repeat', () => {
  const tentative = row({ standing: 'BENCH', response: 'tentative', characterName: 'Ink Well' });
  const social = row({ standing: 'BENCH', rank: 'SOCIAL', characterName: 'Rubber Stamp' });
  const full = slotState(need(1), none, [row()]);

  it('posts when a slot frees with only Tentatives or socials waiting', () => {
    const after = slotState(need(1), none, [tentative, social]);
    expect(slotFreeRoles(slotState(need(1), none, [row(), tentative, social]), after)).toEqual(['healer']);
    expect(slotFreePost([tentative, social], 'healer')).toEqual({
      kind: 'slot_free', mentionOfficers: true, role: 'healer',
      waiting: [{ character: 'Ink Well', tentative: true, social: false }, { character: 'Rubber Stamp', tentative: false, social: true }],
    });
  });

  it('posts again for another freed slot or another person waiting, not for the same state', () => {
    const one = slotState(need(1), none, [tentative]);
    expect(slotFreeRoles(one, one)).toEqual([]);
    expect(slotFreeRoles(one, slotState(need(2), none, [tentative]))).toEqual(['healer']);
    expect(slotFreeRoles(one, slotState(need(1), none, [tentative, social]))).toEqual(['healer']);
    expect(slotFreeRoles(slotState(need(1), none, [tentative, social]), one)).toEqual([]);
  });

  it('posts nothing when the slot filled, nobody waits, or a raider Accept waits', () => {
    expect(slotFreeRoles(full, full)).toEqual([]);
    expect(slotFreeRoles(full, slotState(need(1), none, []))).toEqual([]);
    expect(slotFreeRoles(full, slotState(need(1), none, [tentative, row({ standing: 'BENCH', movedOffAt: new Date() })]))).toEqual([]);
  });

  it('counts a held core slot as taken', () => {
    expect(slotState(need(1), { tank: 0, healer: 1, dps: 0 }, [tentative]).healer).toMatchObject({ free: 0, stuck: false });
  });
});

describe('lockInPost', () => {
  const entry = (r: ThreadRow): CoreEntry => ({ userId: r.userId, characterId: r.characterId!, characterName: r.characterName!, role: 'healer' });

  it('lists counts and released slots, with no @Officer when nothing needs one', () => {
    const a = row({ characterName: 'Paper Trail' });
    const released = { userId: 'gone', characterId: 'cg', characterName: 'Red Tape', role: 'healer' as const };
    expect(lockInPost(need(1), none, [a], [entry(a)], [released])).toEqual({
      kind: 'lockin', mentionOfficers: false,
      roles: [{ role: 'tank', taken: 0, needed: 0 }, { role: 'healer', taken: 1, needed: 1 }, { role: 'dps', taken: 0, needed: 0 }],
      released: [{ character: 'Red Tape', role: 'healer' }], coreTentative: [], waiting: [],
    });
  });

  it('pings for a core member still Tentative', () => {
    const t = row({ response: 'tentative', characterName: 'Paper Trail' });
    const post = lockInPost(need(1), none, [t], [entry(t)], []);
    expect(post).toMatchObject({ mentionOfficers: true, coreTentative: [{ character: 'Paper Trail', role: 'healer' }] });
  });

  it('does not count a Tentative with another character as a core Tentative', () => {
    const t = row({ response: 'tentative' });
    expect(lockInPost(need(1), none, [t], [{ ...entry(t), characterId: 'other' }], []).coreTentative).toEqual([]);
  });

  it('pings for a free slot with only Tentatives or socials waiting, and lists them', () => {
    const w = row({ standing: 'BENCH', rank: 'SOCIAL', characterName: 'Rubber Stamp' });
    expect(lockInPost(need(1), none, [w], [], [])).toMatchObject({ mentionOfficers: true, waiting: [{ character: 'Rubber Stamp', role: 'healer', tentative: false, social: true }] });
  });

  it('does not ping for a free slot nobody waits for', () => {
    expect(lockInPost(need(1), none, [], [], []).mentionOfficers).toBe(false);
  });

  it('pings for a role over its number', () => {
    const post = lockInPost(need(1), none, [row(), row()], [], []);
    expect(post).toMatchObject({ mentionOfficers: true, roles: expect.arrayContaining([{ role: 'healer', taken: 2, needed: 1 }]) });
  });
});
