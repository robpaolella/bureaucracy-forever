import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: {} }));
import type { CoreHold } from './core-hold';
import { lockInEnds } from './core-lockin';

const hold = (userId: string, over: Partial<CoreHold> = {}): CoreHold => ({ userId, characterId: `core-${userId}`, role: 'healer', releasedAt: null, ...over });
const row = (userId: string, response: 'accept' | 'tentative' | 'absent' | null, characterId = `core-${userId}`) => ({ userId, response, characterId });

describe('lockInEnds', () => {
  it('releases an unanswered hold with a message, with or without a sign-up row', () => {
    expect(lockInEnds([hold('a'), hold('b')], [row('a', null)])).toEqual([
      { hold: hold('a'), release: 'NO_ANSWER', notify: true },
      { hold: hold('b'), release: 'NO_ANSWER', notify: true },
    ]);
  });

  it('keeps an Accept or a Tentative with the core character', () => {
    expect(lockInEnds([hold('a'), hold('b')], [row('a', 'accept'), row('b', 'tentative')])).toEqual([]);
  });

  it('ends a pending hold quietly: declined, or signed up with another character', () => {
    expect(lockInEnds([hold('a'), hold('b')], [row('a', 'absent'), row('b', 'accept', 'alt')])).toEqual([
      { hold: hold('a'), release: 'DECLINED', notify: false },
      { hold: hold('b'), release: 'NOT_BROUGHT', notify: false },
    ]);
  });

  it('leaves an ended hold alone', () => {
    expect(lockInEnds([hold('a', { releasedAt: new Date() })], [row('a', null)])).toEqual([]);
  });

  it('does nothing on a raid with no core characters', () => {
    expect(lockInEnds([], [row('a', null)])).toEqual([]);
  });
});
