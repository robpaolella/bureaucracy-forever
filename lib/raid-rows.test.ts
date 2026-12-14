import { describe, expect, it } from 'vitest';
import { buildRaidRows, rosterLists, type RowCore, type RowSignup } from '@/lib/raid-rows';

const now = new Date('2026-12-01T12:00:00Z');
const char = (id: string, name: string, raidRole: string, cls = 'WARRIOR') => ({ id, name, class: cls, spec: 'Spec', raidRole, level: 60, levelCheckedAt: now });
const signup = (id: string, userId: string, o: Partial<RowSignup> & { main?: ReturnType<typeof char> | null } = {}): RowSignup => {
  const { main = null, ...rest } = o;
  return {
    id, userId, response: 'ACCEPT', standing: 'ROSTER', attended: null, queuedAt: null, movedOffAt: null, chosenRole: null, source: 'WEB', reason: null, updatedAt: now,
    character: null, user: { discordName: userId, rank: 'RAIDER', characters: main ? [main] : [] }, setBy: null, ...rest,
  };
};
const core = (userId: string, character: ReturnType<typeof char>): RowCore => ({ userId, characterId: character.id, releasedAt: null, character, user: { discordName: userId } });

const raid = {
  signups: [
    signup('s1', 'ana', { main: char('c1', 'Ana Vale', 'MELEE') }),
    signup('s2', 'bo', { main: char('c2', 'Bo Marsh', 'TANK') }),
    // Tentative an officer moved in.
    signup('s3', 'cy', { response: 'TENTATIVE', main: char('c3', 'Cy Orchard', 'HEALER', 'PRIEST') }),
    // Held core member who signed up but hasn't answered.
    signup('s4', 'eve', { response: null, main: char('c4', 'Eve Hart', 'RANGED', 'MAGE') }),
    // Stand-by in two roles, with places in line.
    signup('s5', 'fay', { standing: 'BENCH', queuedAt: new Date('2026-12-01T10:00:02Z'), main: char('c5', 'Fay Dunn', 'MELEE') }),
    signup('s6', 'gus', { standing: 'BENCH', queuedAt: new Date('2026-12-01T10:00:01Z'), main: char('c6', 'Gus Pike', 'RANGED', 'MAGE') }),
    signup('s7', 'hal', { standing: 'BENCH', response: 'TENTATIVE', queuedAt: new Date('2026-12-01T10:00:03Z'), main: char('c7', 'Hal Moss', 'HEALER', 'PRIEST') }),
    // A slot holder with no character.
    signup('s8', 'ivy'),
    // No response (not core) and Absent.
    signup('s9', 'jo', { response: null, main: char('c9', 'Jo Reed', 'TANK') }),
    signup('s10', 'kim', { response: 'ABSENT', main: char('c10', 'Kim Lowe', 'TANK') }),
  ],
  core: [
    // Held core member with no sign-up row at all.
    core('dee', char('c11', 'Dee Holt', 'HEALER', 'PRIEST')),
    core('eve', char('c4', 'Eve Hart', 'RANGED', 'MAGE')),
  ],
};

describe('buildRaidRows', () => {
  const rows = buildRaidRows(raid, false, [], now);

  it('gives a row to every sign-up and to each core member without one', () => {
    expect(rows.map((r) => r.userId)).toEqual(['ana', 'bo', 'cy', 'eve', 'fay', 'gus', 'hal', 'ivy', 'jo', 'kim', 'dee']);
  });

  it('holds a core slot in the core character’s role until the member answers', () => {
    const eve = rows.find((r) => r.userId === 'eve')!;
    expect(eve).toMatchObject({ held: true, standing: 'ROSTER', role: 'dps', character: 'Eve Hart', core: true });
    expect(rows.find((r) => r.userId === 'dee')).toMatchObject({ held: true, role: 'healer', character: 'Dee Holt', updatedAt: now.toISOString() });
  });

  it('counts a role-less row with no character as none', () => {
    expect(rows.find((r) => r.userId === 'ivy')).toMatchObject({ character: null, role: null });
  });
});

describe('rosterLists', () => {
  it('lists exactly the roster and stand-by people, in the page’s order', () => {
    const { roster, standby } = rosterLists(buildRaidRows(raid, false, [], now));
    expect(roster).toEqual([
      { user: 'bo', char: 'Bo Marsh', role: 'tank', class: 'warrior' },
      { user: 'cy', char: 'Cy Orchard', role: 'healer', class: 'priest' },
      { user: 'dee', char: 'Dee Holt', role: 'healer', class: 'priest' },
      { user: 'ana', char: 'Ana Vale', role: 'dps', class: 'warrior' },
      { user: 'eve', char: 'Eve Hart', role: 'dps', class: 'mage' },
    ]);
    expect(standby).toEqual([
      { user: 'hal', char: 'Hal Moss', role: 'healer', class: 'priest' },
      { user: 'gus', char: 'Gus Pike', role: 'dps', class: 'mage' },
      { user: 'fay', char: 'Fay Dunn', role: 'dps', class: 'warrior' },
    ]);
  });

  it('leaves out the slot holder with no character, No response and Absent rows', () => {
    const { roster, standby } = rosterLists(buildRaidRows(raid, false, [], now));
    const users = [...roster, ...standby].map((p) => p.user);
    for (const left of ['ivy', 'jo', 'kim']) expect(users).not.toContain(left);
    expect(new Set(users).size).toBe(users.length);
  });

  it('gives empty lists for a raid with no sign-ups', () => {
    expect(rosterLists(buildRaidRows({ signups: [], core: [] }, false, [], now))).toEqual({ roster: [], standby: [] });
  });
});
