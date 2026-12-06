import { describe, expect, it } from 'vitest';
import { entityKey, lockExpired, LOCK_TIMEOUT_MS, MAX_ATTEMPTS, nextAttempt, oneJobPerEntity, parseAck, waitsForEarlierPost } from './outbox-rules';

describe('outbox rules', () => {
  const now = new Date('2026-10-01T00:00:00.000Z');

  it('backs off 2^attempts minutes and fails on the fifth try', () => {
    expect(nextAttempt(0, now)).toEqual({ status: 'PENDING', attempts: 1, runAfter: new Date('2026-10-01T00:02:00.000Z') });
    expect(nextAttempt(1, now)).toEqual({ status: 'PENDING', attempts: 2, runAfter: new Date('2026-10-01T00:04:00.000Z') });
    expect(nextAttempt(3, now)).toEqual({ status: 'PENDING', attempts: 4, runAfter: new Date('2026-10-01T00:16:00.000Z') });
    expect(nextAttempt(MAX_ATTEMPTS - 1, now)).toMatchObject({ status: 'FAILED', attempts: MAX_ATTEMPTS });
  });

  it('treats a lock older than five minutes as abandoned', () => {
    expect(lockExpired(null, now)).toBe(false);
    expect(lockExpired(new Date(now.getTime() - LOCK_TIMEOUT_MS + 1), now)).toBe(false);
    expect(lockExpired(new Date(now.getTime() - LOCK_TIMEOUT_MS - 1), now)).toBe(true);
  });

  it('parses ack bodies strictly', () => {
    expect(parseAck({ ok: true, result: { threadId: 't' } })).toEqual({ ok: true, result: { threadId: 't' } });
    expect(parseAck({ ok: true })).toEqual({ ok: true, result: undefined });
    expect(parseAck({ ok: false, error: 'boom' })).toEqual({ ok: false, error: 'boom' });
    expect(parseAck({ ok: false })).toEqual({ ok: false, error: 'unknown error' });
    expect(parseAck({})).toBeNull();
    expect(parseAck('yes')).toBeNull();
  });

  it('hands out one job per entity and skips entities already in flight', () => {
    const jobs = [{ id: 'a', entity: 'raid:1' }, { id: 'b', entity: 'raid:1' }, { id: 'c', entity: 'raid:2' }, { id: 'd', entity: 'application:9' }];
    expect(oneJobPerEntity(jobs, new Set(['raid:2'])).map((j) => j.id)).toEqual(['a', 'd']);
    expect(oneJobPerEntity(jobs, new Set()).map((j) => j.id)).toEqual(['a', 'c', 'd']);
  });

  it('keys jobs by entity', () => {
    expect(entityKey('raid.update', { raidId: 'r1' })).toBe('raid:r1');
    expect(entityKey('raid.slot.given', { raidId: 'r1', discordId: '1', characterName: 'Red Tape', role: 'healer', byOfficer: false })).toBe('raid:r1');
    expect(entityKey('raid.signup.changed', { raidId: 'r1', discordId: '1', characterId: 'c1', characterName: 'Ink Well', role: 'dps', place: 'roster', slotGiven: false, removedReserves: [] })).toBe('raid:r1');
    expect(entityKey('application.note.post', { applicationId: 'a1', noteId: 'n1' })).toBe('application:a1');
    expect(entityKey('application.message.copy', { applicationId: 'a1', messageId: 'm1' })).toBe('application:a1');
    expect(entityKey('application.message.send', { applicationId: 'a1', messageId: 'm1' })).toBe('application:a1');
    expect(entityKey('member.roles.sync', { discordId: '1' })).toBe('member:1');
    expect(entityKey('member.classes.sync', { discordId: '1', classes: ['druid', 'warrior'], main: true })).toBe('member:1');
    expect(entityKey('trial.checkin', { userId: 'u1', discordId: '1', name: 'Konvett', startedAt: '2026-10-01T00:00:00.000Z', extended: false })).toBe('member:1');
    expect(entityKey('officers.notify', {})).toBe('officers');
  });

  it.each(['interview.request', 'interview.times', 'interview.booked', 'interview.moved', 'interview.proposed', 'interview.ended', 'interview.headsup', 'interview.remind', 'interview.joined'] as const)(
    'keys %s to its application, so it runs in order with that application\'s jobs',
    (type) => {
      expect(entityKey(type, { applicationId: 'a1', interviewId: 'i1', startsAt: '2026-10-20T16:00:00.000Z' })).toBe('application:a1');
    },
  );

  it('keys interview.clash to officers, not an application', () => {
    expect(entityKey('interview.clash', { applicationId: 'a1', interviewId: 'i1', startsAt: '2026-10-20T16:00:00.000Z' })).toBe('officers');
  });

  it('keys interview.digest to officers, not an application', () => {
    expect(entityKey('interview.digest', { date: '2026-10-16', interviews: [{ applicationId: 'a1', interviewId: 'i1' }] })).toBe('officers');
  });
});

describe('waitsForEarlierPost', () => {
  const t = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 20, minutes));
  const post = (id: string, raidId: string, minutes: number) => ({ id, type: 'raid.officers.post', payload: { raidId, kind: 'core_slot' }, createdAt: t(minutes) });
  const first = post('a', 'r1', 0);

  it('holds a later officers\' post while an older one for the raid is unfinished', () => {
    expect(waitsForEarlierPost(post('b', 'r1', 5), [first])).toBe(true);
  });
  it('lets the oldest go, and posts for another raid', () => {
    expect(waitsForEarlierPost(first, [first, post('b', 'r1', 5)])).toBe(false);
    expect(waitsForEarlierPost(post('c', 'r2', 5), [first])).toBe(false);
  });
  it('breaks a tie on the creation time by id', () => {
    expect(waitsForEarlierPost(post('b', 'r1', 0), [first])).toBe(true);
    expect(waitsForEarlierPost(first, [post('b', 'r1', 0)])).toBe(false);
  });
  it('never holds other job types', () => {
    expect(waitsForEarlierPost({ ...post('d', 'r1', 5), type: 'raid.update' }, [first])).toBe(false);
  });
});
