import { describe, expect, it } from 'vitest';
import { addableMembers, attendanceCandidates, canChangeBringing, chosenRole, classCounts, groupByRole, overByRole, replacementChoices, rowCharacters, signupsClosed, splitStanding, standbyByRole, acceptedSlots, takenSlots, tentativeSlots, viewerPlace, type DetailRow } from './raid-detail';
import { signupRole } from './signup-slots';

const row = (over: Partial<DetailRow>): DetailRow => ({
  userId: over.name ?? 'u',
  name: 'Redtape',
  discordName: 'redtape_dc',
  character: 'Redtape',
  wowClass: 'warrior',
  spec: 'Protection',
  role: 'tank',
  level: 60,
  standing: 'ROSTER',
  response: 'accept',
  attended: null,
  source: 'web',
  reason: null,
  setBy: null,
  updatedAt: '2026-11-19T00:00:00.000Z',
  ...over,
});

// A melee and a ranged character's sign-up on the default role: both count as DPS (signupRole).
const melee = signupRole(null, { class: 'ROGUE', raidRole: 'MELEE' });
const ranged = signupRole(null, { class: 'MAGE', raidRole: 'RANGED' });

describe('groupByRole', () => {
  it('orders tank, healer, DPS (melee and ranged together), then answered members without a main', () => {
    const groups = groupByRole([row({ name: 'Rangy', role: ranged }), row({ name: 'Stabby', role: melee }), row({ name: 'Nomain', role: null, wowClass: null }), row({ name: 'Tanky', role: 'tank' }), row({ name: 'Healy', role: 'healer' })]);
    expect(groups.map((g) => g.role)).toEqual(['tank', 'healer', 'dps', 'none']);
    expect(groups[2].rows.map((r) => r.name).sort()).toEqual(['Rangy', 'Stabby']);
  });

  it('keeps the three role groups even when empty, and drops "none" when nobody is in it', () => {
    expect(groupByRole([]).map((g) => [g.role, g.rows.length])).toEqual([['tank', 0], ['healer', 0], ['dps', 0]]);
  });

  it('holds only Accept and Tentative, accepted first then by name', () => {
    const [group] = groupByRole([row({ name: 'Zed', response: 'absent' }), row({ name: 'Bob', response: null }), row({ name: 'Cat', response: 'tentative' }), row({ name: 'Bea' }), row({ name: 'Al' })]);
    expect(group.rows.map((r) => r.name)).toEqual(['Al', 'Bea', 'Cat']);
  });

  it('leaves stand-by out of the role groups, even when given every row', () => {
    const [group] = groupByRole([row({ name: 'Slot' }), row({ name: 'Waiting', standing: 'BENCH' })]);
    expect(group.rows.map((r) => r.name)).toEqual(['Slot']);
  });

  it('keeps an answered member without a character visible', () => {
    const none = groupByRole([row({ name: 'Nomain', role: null, wowClass: null, character: null, response: 'tentative' })]).find((g) => g.role === 'none');
    expect(none?.rows.map((r) => r.name)).toEqual(['Nomain']);
  });
});

describe('splitStanding', () => {
  it('puts slot holders and the unanswered and declined rows on the roster, with no No response list, and Accept or Tentative bench rows on stand-by', () => {
    const split = splitStanding([
      row({ name: 'Quiet', response: null }),
      row({ name: 'Away', response: 'absent', reason: 'Family' }),
      row({ name: 'Waiting', standing: 'BENCH' }),
      row({ name: 'Maybe', standing: 'BENCH', response: 'tentative' }),
      row({ name: 'Aaa', response: null }),
      row({ name: 'In' }),
    ]);
    expect(split.roster.map((r) => r.name)).toEqual(['Quiet', 'Away', 'Aaa', 'In']);
    expect(split.standby.map((r) => r.name)).toEqual(['Waiting', 'Maybe']);
    expect(split).not.toHaveProperty('noResponse');
    expect(split.absent.map((r) => r.name)).toEqual(['Away']);
    expect(groupByRole(split.roster)[0].rows.map((r) => r.name)).toEqual(['In']);
  });

  it('drops nobody who answered: a bench row with a Decline lands in the Absent list', () => {
    const rows = [row({ name: 'BenchAway', standing: 'BENCH', response: 'absent' }), row({ name: 'Slot' }), row({ name: 'Wait', standing: 'BENCH' })];
    const split = splitStanding(rows);
    expect(split.absent.map((r) => r.name)).toEqual(['BenchAway']);
    const shown = [...groupByRole(split.roster).flatMap((g) => g.rows), ...split.standby, ...split.absent];
    expect(shown.map((r) => r.name).sort()).toEqual(rows.map((r) => r.name).sort());
  });
});

describe('overByRole', () => {
  it('reports a lowered number as over by 1 without moving anyone', () => {
    const rows = [row({ userId: 'a', role: 'tank', response: 'accept' }), row({ userId: 'b', role: 'tank', response: 'accept' }), row({ userId: 'c', role: 'tank', standing: 'BENCH', response: 'accept' })];
    expect(overByRole({ tank: 1, healer: 0, dps: 0 }, { tank: 0, healer: 0, dps: 0 }, rows)).toEqual({ tank: 1, healer: 0, dps: 0 });
  });

  it('counts held core slots as taken', () => {
    const rows = [row({ userId: 'a', role: 'tank', response: 'accept' })];
    expect(overByRole({ tank: 1, healer: 0, dps: 0 }, { tank: 1, healer: 0, dps: 0 }, rows)).toEqual({ tank: 1, healer: 0, dps: 0 });
  });
});

describe('attendanceCandidates', () => {
  it('lists accepted and tentative from both standings, ticking accepted unless already recorded', () => {
    const c = attendanceCandidates([row({ name: 'A' }), row({ name: 'T', response: 'tentative' }), row({ name: 'B', standing: 'BENCH' }), row({ name: 'X', response: 'absent' }), row({ name: 'N', response: null }), row({ name: 'Skipped', attended: false })]);
    expect(c.map((x) => [x.row.name, x.checked])).toEqual([
      ['A', true],
      ['B', true],
      ['Skipped', false],
      ['T', false],
    ]);
  });
});

describe('signupsClosed', () => {
  const now = new Date('2026-11-20T02:30:00.000Z');
  it('closes on lock time, LOCKED status, cancellation or a finished raid', () => {
    expect(signupsClosed({ status: 'SCHEDULED', locksAt: '2026-11-20T03:00:00.000Z', cancelled: false }, false, now)).toBe(false);
    expect(signupsClosed({ status: 'SCHEDULED', locksAt: '2026-11-20T02:00:00.000Z', cancelled: false }, false, now)).toBe(true);
    expect(signupsClosed({ status: 'LOCKED', cancelled: false }, false, now)).toBe(true);
    expect(signupsClosed({ status: 'SCHEDULED', cancelled: true }, false, now)).toBe(true);
    expect(signupsClosed({ cancelled: false }, true, now)).toBe(true);
  });
});

describe('held core slots', () => {
  const held = (name: string, over: Partial<DetailRow> = {}) => row({ name, response: null, core: true, held: true, ...over });

  it('sit in their role among the slots, after the answered, with core ahead of the rest of a tie', () => {
    const [tank] = groupByRole([held('Held'), row({ name: 'Zed', core: true }), row({ name: 'Al' }), row({ name: 'Maybe', response: 'tentative' })]);
    expect(tank.rows.map((r) => r.name)).toEqual(['Zed', 'Al', 'Maybe', 'Held']);
  });

  it('are the only unanswered members the roster shows, as held slots', () => {
    const { roster } = splitStanding([held('Held'), row({ name: 'Quiet', response: null })]);
    expect(groupByRole(roster).flatMap((g) => g.rows).map((r) => r.name)).toEqual(['Held']);
  });
});

describe('standbyByRole', () => {
  const wait = (name: string, over: Partial<DetailRow>) => row({ name, standing: 'BENCH', ...over });
  const rows = [
    wait('Zoe', { role: 'healer', rank: 'RAIDER', queuedAt: '2026-11-19T01:00:00.000Z' }),
    wait('Amy', { role: 'healer', rank: 'RAIDER', response: 'tentative', queuedAt: '2026-11-19T00:00:00.000Z' }),
    wait('Bob', { role: 'healer', rank: 'RAIDER', queuedAt: '2026-11-19T02:00:00.000Z' }),
    wait('Cy', { role: melee, rank: 'SOCIAL', queuedAt: '2026-11-19T00:30:00.000Z' }),
    wait('Nomain', { role: null, wowClass: null, rank: 'RAIDER', queuedAt: '2026-11-19T00:30:00.000Z' }),
  ];

  it('gives officers each role in line order: raiders accepts, then tentatives, then socials', () => {
    const groups = standbyByRole(rows, true);
    expect(groups.map((g) => g.role)).toEqual(['healer', 'dps', 'none']);
    expect(groups[0].rows.map((r) => r.name)).toEqual(['Zoe', 'Bob', 'Amy']);
  });

  it('gives members the same people by name, so the order is never shown', () => {
    expect(standbyByRole(rows, false)[0].rows.map((r) => r.name)).toEqual(['Amy', 'Bob', 'Zoe']);
  });

  it('breaks a tied place by the sign-up id, as the server does, not the member id', () => {
    const at = '2026-11-19T00:00:00.000Z';
    const tied = [
      wait('First by member', { userId: 'a', signupId: 'sz', role: 'tank', rank: 'RAIDER', queuedAt: at }),
      wait('Second by member', { userId: 'z', signupId: 'sa', role: 'tank', rank: 'RAIDER', queuedAt: at }),
    ];
    expect(standbyByRole(tied, true)[0].rows.map((r) => r.name)).toEqual(['Second by member', 'First by member']);
  });

  it('is empty with nobody waiting', () => {
    expect(standbyByRole([], true)).toEqual([]);
  });
});

describe('replacementChoices', () => {
  const wait = (name: string, over: Partial<DetailRow>) => row({ name, standing: 'BENCH', role: 'healer', rank: 'RAIDER', ...over });

  it('lists the role\'s stand-by in line order and names the first raider Accept as next', () => {
    const { rows, next } = replacementChoices([
      wait('Amy', { response: 'tentative', queuedAt: '2026-11-19T00:00:00.000Z' }),
      wait('Bob', { queuedAt: '2026-11-19T02:00:00.000Z' }),
      wait('Zoe', { queuedAt: '2026-11-19T01:00:00.000Z' }),
      wait('Tanky', { role: 'tank' }),
    ], 'healer');
    expect(rows.map((r) => r.name)).toEqual(['Zoe', 'Bob', 'Amy']);
    expect(next).toBe('Zoe');
  });

  it('skips a member an officer moved off, as the server does', () => {
    const { next } = replacementChoices([wait('Zoe', { movedOff: true, queuedAt: '2026-11-19T01:00:00.000Z' }), wait('Bob', { queuedAt: '2026-11-19T02:00:00.000Z' })], 'healer');
    expect(next).toBe('Bob');
  });

  it('has no next when only Tentatives and socials wait', () => {
    const { rows, next } = replacementChoices([wait('Amy', { response: 'tentative' }), wait('Cy', { rank: 'SOCIAL' })], 'healer');
    expect(rows).toHaveLength(2);
    expect(next).toBeNull();
  });

  it('is empty with nobody waiting in the role', () => {
    expect(replacementChoices([wait('Tanky', { role: 'tank' })], 'healer')).toEqual({ rows: [], next: null });
  });
});

describe('takenSlots', () => {
  it('counts slot rows by role (melee and ranged as DPS) and adds the held slots; stand-by and no-character rows take none', () => {
    const rows = [row({ role: 'tank' }), row({ role: ranged, response: 'tentative' }), row({ role: melee }), row({ role: 'tank', standing: 'BENCH' }), row({ role: null }), row({ role: 'tank', response: 'absent' })];
    expect(takenSlots({ tank: 0, healer: 2, dps: 1 }, rows)).toEqual({ tank: 1, healer: 2, dps: 3 });
  });
});

describe('classCounts', () => {
  const nine = { warrior: 0, paladin: 0, hunter: 0, rogue: 0, priest: 0, shaman: 0, mage: 0, warlock: 0, druid: 0 };

  it('lists all nine classes with 0 where nobody is', () => {
    expect(classCounts([])).toEqual(nine);
  });

  it('counts roster Accepts by class; Tentative, held core, stand-by, Decline, Absent, No response and no class do not count', () => {
    const rows = [
      row({ wowClass: 'warrior' }),
      row({ wowClass: 'mage', response: 'tentative' }),
      row({ wowClass: 'mage', response: null, held: true }),
      row({ wowClass: 'priest', standing: 'BENCH' }),
      row({ wowClass: 'rogue', response: 'absent' }),
      row({ wowClass: 'druid', response: null }),
      row({ wowClass: null }),
    ];
    expect(classCounts(rows)).toEqual({ ...nine, warrior: 1 });
  });

  it("adds up to the role bars' total when every counted row has a class and a role", () => {
    const rows = [row({ role: 'tank' }), row({ role: 'healer', wowClass: 'priest', response: 'tentative' }), row({ role: melee, wowClass: 'rogue' }), row({ role: ranged, wowClass: 'mage', response: null, held: true }), row({ role: ranged, wowClass: 'mage', standing: 'BENCH' })];
    const total = Object.values(classCounts(rows)).reduce((a, b) => a + b, 0);
    expect(total).toBe(Object.values(acceptedSlots(rows)).reduce((a, b) => a + b, 0));
    expect(total).toBe(2);
  });
});

describe('acceptedSlots and tentativeSlots', () => {
  const rows = [row({ role: 'tank' }), row({ role: melee }), row({ role: ranged, response: 'tentative' }), row({ role: 'healer', response: null, held: true }), row({ role: 'tank', standing: 'BENCH' }), row({ role: 'healer', standing: 'BENCH', response: 'tentative' }), row({ role: null }), row({ role: 'tank', response: 'absent' })];

  it('counts roster Accepts by role, with melee and ranged as DPS; Tentatives, held core slots, stand-by, no-character and declined rows add nothing', () => {
    expect(acceptedSlots(rows)).toEqual({ tank: 1, healer: 0, dps: 1 });
  });

  it('counts only the Tentatives holding a roster slot, not a stand-by one', () => {
    expect(tentativeSlots(rows)).toBe(1);
    expect(tentativeSlots([])).toBe(0);
  });
});

describe('viewerPlace', () => {
  const placed = (over: Partial<Parameters<typeof viewerPlace>[0] & object> = {}) => ({ standing: 'ROSTER' as const, response: 'accept' as const, role: 'healer' as const, rank: 'RAIDER' as const, movedOffAt: null, ...over });

  it('says on the roster with the server sentence', () => {
    expect(viewerPlace(placed(), null, true, true)).toEqual({ tone: 'ok', pill: 'On the roster', text: "You're on the roster as a Healer." });
  });

  it('says stand-by with the role-full sentence, and the Tentative one', () => {
    expect(viewerPlace(placed({ standing: 'BENCH' }), null, true, false)).toEqual({ tone: 'closed', pill: 'Stand-by', text: "Healers are full. You're on stand-by; we'll message you if a slot opens." });
    expect(viewerPlace(placed({ standing: 'BENCH', response: 'tentative' }), null, true, true)?.text).toMatch(/^You're Tentative, so you're on stand-by/);
  });

  it('says a social is on stand-by until an officer gives them a slot', () => {
    expect(viewerPlace(placed({ standing: 'BENCH', rank: 'SOCIAL' }), null, true, true)?.text).toBe("You're on stand-by; we'll message you if an officer gives you a slot.");
  });

  it('names the core character: held, answered, tentative', () => {
    const none = placed({ response: null });
    expect(viewerPlace(none, { characterName: 'Red Tape', state: 'unanswered' }, true, true)).toEqual({ tone: 'warn', pill: 'Core slot held', text: 'Your core slot with Red Tape is held for you until roster lock-in. Accept to keep it.' });
    expect(viewerPlace(placed(), { characterName: 'Red Tape', state: 'answered' }, true, true)).toEqual({ tone: 'ok', pill: 'Core slot', text: "You're on the roster in your core slot with Red Tape." });
    expect(viewerPlace(placed({ response: 'tentative' }), { characterName: 'Red Tape', state: 'answered' }, true, true)).toMatchObject({ tone: 'warn', pill: 'Core · Tentative' });
  });

  it('holds a core slot even with no sign-up row', () => {
    expect(viewerPlace(null, { characterName: 'Red Tape', state: 'unanswered' }, true, true)?.pill).toBe('Core slot held');
  });

  it('invites an unanswered member to stand-by only when the raid is open and every slot is taken', () => {
    expect(viewerPlace(placed({ response: null }), null, true, false)).toEqual({ tone: 'closed', pill: 'No slots left', text: "Accept to join stand-by; we'll message you if a slot opens." });
    expect(viewerPlace(null, null, true, false)?.pill).toBe('No slots left');
    expect(viewerPlace(null, null, true, true)).toBeNull();
    expect(viewerPlace(null, null, false, false)).toBeNull();
  });

  it('says nothing after a decline, even with no slots left', () => {
    expect(viewerPlace(placed({ response: 'absent' }), null, true, false)).toBeNull();
  });

  it('with stand-by off, tells someone with no core entry or answer the raid is core list only, never inviting them to stand-by (#868)', () => {
    const coreOnly = { tone: 'closed', pill: 'Core list only', text: "This raid is core list only. Ask an officer if you'd like to join." };
    expect(viewerPlace(null, null, true, false, false)).toEqual(coreOnly);
    expect(viewerPlace(null, null, true, true, false)).toEqual(coreOnly);
    expect(viewerPlace(placed({ response: null }), null, true, false, false)).toEqual(coreOnly);
    expect(viewerPlace(placed({ response: 'absent' }), null, true, true, false)).toEqual(coreOnly);
    // Closed for answers: nothing to say.
    expect(viewerPlace(null, null, false, false, false)).toBeNull();
  });

  it('with stand-by off, still shows the place of someone answered or on the core list', () => {
    expect(viewerPlace(placed(), null, true, false, false)?.pill).toBe('On the roster');
    expect(viewerPlace(placed({ standing: 'BENCH', response: 'tentative' }), null, true, false, false)?.pill).toBe('Stand-by');
    expect(viewerPlace(null, { characterName: 'Red Tape', state: 'unanswered' }, true, false, false)?.pill).toBe('Core slot held');
    expect(viewerPlace(placed({ response: null }), { characterName: 'Red Tape', state: 'ended' }, true, false, false)?.pill).not.toBe('Core list only');
  });
});

describe('chosenRole', () => {
  it('is the counted role when it is not the brought character\'s own', () => {
    expect(chosenRole({ role: 'healer', ownRole: 'dps' })).toBe('healer');
  });
  it('is null on the character\'s own role, with no own role, with no role, and on a held core row', () => {
    expect(chosenRole({ role: 'dps', ownRole: 'dps' })).toBeNull();
    expect(chosenRole({ role: 'dps' })).toBeNull();
    expect(chosenRole({ role: null, ownRole: 'dps' })).toBeNull();
    expect(chosenRole({ role: 'healer', ownRole: 'dps', held: true })).toBeNull();
  });
});

describe('rowCharacters and canChangeBringing', () => {
  const chars = [
    { id: 'a', name: 'Quill Case', class: 'DRUID', raidRole: 'RANGED', level: 60, levelCheckedAt: new Date() },
    { id: 'b', name: 'Ink Well', class: 'MAGE', raidRole: 'RANGED', level: 60, levelCheckedAt: new Date() },
  ];

  it('gives officers every character, with its level and roles in Tank, Healer, DPS order', () => {
    const list = rowCharacters(true, chars)!;
    expect(list.map((c) => c.name)).toEqual(['Quill Case', 'Ink Well']);
    expect(list[0]).toMatchObject({ wowClass: 'druid', level: 60, ownRole: 'dps', roles: ['tank', 'healer', 'dps'] });
    expect(list[1].roles).toEqual(['dps']);
  });

  it("never gives a member's page anyone's characters", () => {
    expect(rowCharacters(false, chars)).toBeUndefined();
  });

  it('counts a choice as a character and a role it can play', () => {
    const [druid, mage] = rowCharacters(true, chars)!;
    expect(canChangeBringing({ response: 'accept', characters: [druid] })).toBe(true);
    expect(canChangeBringing({ response: 'tentative', characters: [mage, mage] })).toBe(true);
    expect(canChangeBringing({ response: 'accept', characters: [mage] })).toBe(false);
    expect(canChangeBringing({ response: 'accept' })).toBe(false);
  });

  it('only on an Accept or Tentative row', () => {
    const [druid] = rowCharacters(true, chars)!;
    for (const response of ['absent', null] as const) expect(canChangeBringing({ response, characters: [druid] })).toBe(false);
  });
});

describe('addableMembers', () => {
  const members = [{ id: 'z', discordName: 'Zed', rank: 'TRIAL' }, { id: 'a', discordName: 'Amy', rank: 'RAIDER' }, { id: 'h', discordName: 'Held', rank: 'RAIDER' }, { id: 'n', discordName: 'Nan', rank: 'OFFICER' }, { id: 'q', discordName: 'Quiet', rank: 'RAIDER' }];

  it('offers members on none of the lists by name with their rank, and leaves out anyone who answered or holds a core slot', () => {
    const rows = [{ userId: 'n', response: 'absent' as const, held: false }, { userId: 'h', response: null, held: true }];
    expect(addableMembers(members, rows)).toEqual([{ id: 'a', name: 'Amy', discordName: null, rank: 'Raider' }, { id: 'q', name: 'Quiet', discordName: null, rank: 'Raider' }, { id: 'z', name: 'Zed', discordName: null, rank: 'Trial' }]);
  });

  it('names a member by their main, keeps the Discord name beside it, and sorts by the shown name', () => {
    const withMains = [{ id: 'z', discordName: 'Aaron', rank: 'RAIDER', characters: [{ name: 'Zug Zug' }] }, { id: 'b', discordName: 'Beth', rank: 'RAIDER', characters: [] }, { id: 'm', discordName: 'Zed', rank: 'RAIDER', characters: [{ name: 'Mira Vale' }] }];
    expect(addableMembers(withMains, [])).toEqual([
      { id: 'b', name: 'Beth', discordName: null, rank: 'Raider' },
      { id: 'm', name: 'Mira Vale', discordName: 'Zed', rank: 'Raider' },
      { id: 'z', name: 'Zug Zug', discordName: 'Aaron', rank: 'Raider' },
    ]);
  });

  it('still offers a member whose only row is unanswered and not held (a released core member)', () => {
    expect(addableMembers(members, [{ userId: 'q', response: null, held: false }]).map((m) => m.id)).toContain('q');
  });

  it('is empty when everybody is listed', () => {
    expect(addableMembers(members, members.map((m) => ({ userId: m.id, response: 'accept' as const, held: false })))).toEqual([]);
  });
});
