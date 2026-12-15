import { afterEach, describe, expect, it, vi } from 'vitest';
import { toComposition, applyResponse, lockInError, countAccepted, countTone, DEFAULT_REQUIREMENTS, durationLabel, durationOptions, emptyRaidInput, locksAtFor, lockMinutesFor, lockOffsetMinutes, groupSignups, mergeLocal, parseRaidInput, raidToInput, isRaidResponse, isTonight, isUpcoming, linkOpensReserves, neededError, parseRequirements, parseRequirementsInput, promptsReserves, raidDate, raidWeekday, reservesUrl, responseToast, sourceSplit, totalCounts, viewerReserves, type RaidCard, type SignupRow } from './raids';

describe('requirements and counts', () => {
  it('parses a JSON requirements column defensively', () => {
    expect(parseRequirements({ tank: 2, healer: 8, dps: 25 })).toEqual({ tank: 2, healer: 8, dps: 25 });
    expect(parseRequirements({ tank: 2, healer: 8, melee: 11, ranged: 14 })).toEqual({ tank: 2, healer: 8, dps: 25 });
    expect(parseRequirements({ tank: '2', healer: -1, melee: 2.7 })).toEqual({ tank: 0, healer: 0, dps: 2 });
    expect(parseRequirements(null)).toEqual({ tank: 0, healer: 0, dps: 0 });
  });

  it('validates sent requirements strictly and converts the older shape', () => {
    expect(parseRequirementsInput({ tank: 2, healer: 8, dps: 20 })).toEqual({ ok: true, value: { tank: 2, healer: 8, dps: 20 } });
    expect(parseRequirementsInput({ tank: 2, healer: 8, melee: 9, ranged: 11 })).toEqual({ ok: true, value: { tank: 2, healer: 8, dps: 20 } });
    // With dps, melee and ranged are ignored, even when they would not pass.
    expect(parseRequirementsInput({ tank: 2, healer: 8, dps: 20, melee: -3, ranged: 'x' })).toEqual({ ok: true, value: { tank: 2, healer: 8, dps: 20 } });
    for (const bad of [{ tank: -1, healer: 8, dps: 20 }, { tank: 2, healer: 8.5, dps: 20 }, { tank: 2, healer: 8, dps: '20' }, { tank: 2, healer: 8, dps: 41 }, { tank: 2, healer: 8, dps: null }, { tank: 2, healer: 8 }, { tank: 2, healer: 8, melee: 30, ranged: 11 }, null]) {
      expect(parseRequirementsInput(bad)).toEqual({ ok: false, error: 'Requirements are whole numbers from 0 to 40.' });
    }
  });

  it('counts only accepted sign-ups with a known role', () => {
    expect(
      countAccepted([
        { response: 'accept', role: 'tank' },
        { response: 'accept', role: 'tank' },
        { response: 'tentative', role: 'healer' },
        { response: 'accept', role: null },
        { response: 'absent', role: 'melee' },
      ]),
    ).toEqual({ tank: 2, healer: 0, melee: 0, ranged: 0 });
  });

  it('counts a chosen DPS with melee (#716)', () => {
    expect(countAccepted([{ response: 'accept', role: 'dps' }, { response: 'accept', role: 'ranged' }])).toEqual({ tank: 0, healer: 0, melee: 1, ranged: 1 });
  });

  it('moves the viewer’s own count when their answer changes', () => {
    const c = { tank: 2, healer: 8, melee: 11, ranged: 14 };
    expect(applyResponse(c, 'healer', null, 'accept')).toEqual({ ...c, healer: 9 });
    expect(applyResponse(c, 'healer', 'accept', 'absent')).toEqual({ ...c, healer: 7 });
    expect(applyResponse(c, 'healer', 'tentative', 'absent')).toEqual(c);
    expect(applyResponse(c, null, null, 'accept')).toEqual(c);
    expect(applyResponse({ ...c, healer: 0 }, 'healer', 'accept', null)).toEqual({ ...c, healer: 0 });
    // A chosen DPS (#716) counts with melee, which the cards read with ranged as one.
    expect(applyResponse(c, 'dps', null, 'accept')).toEqual({ ...c, melee: c.melee + 1 });
  });

  it('reads stored requirements as tank, healer and DPS', () => {
    expect(toComposition({ tank: 2, healer: 8, melee: 11, ranged: 14 })).toEqual({ tank: 2, healer: 8, dps: 25 });
    expect(toComposition({ tank: 2, healer: 8, dps: 20 })).toEqual({ tank: 2, healer: 8, dps: 20 });
    expect(toComposition({ tank: 2, healer: 8, dps: 20, melee: 9, ranged: 11 }).dps).toBe(20);
    expect(toComposition(null)).toEqual({ tank: 0, healer: 0, dps: 0 });
    expect(toComposition('{bad')).toEqual({ tank: 0, healer: 0, dps: 0 });
    expect(toComposition({ tank: -1, healer: 'x', melee: 3 })).toEqual({ tank: 0, healer: 0, dps: 3 });
  });

  it.each(['melee', 'ranged'] as const)('moves a %s member through DPS as they accept, withdraw and switch', (role) => {
    const c = { tank: 2, healer: 8, melee: 11, ranged: 14 };
    const accepted = applyResponse(c, role, null, 'accept');
    expect(toComposition(accepted).dps).toBe(26);
    expect(toComposition(applyResponse(accepted, role, 'accept', 'absent')).dps).toBe(25);
    const moved = applyResponse(applyResponse(accepted, role, 'accept', null), 'healer', null, 'accept');
    expect(toComposition(moved)).toEqual({ tank: 2, healer: 9, dps: 25 });
  });

  it('tones a count against its requirement', () => {
    expect(countTone(2, 2)).toBe('ok');
    expect(countTone(3, 2)).toBe('ok');
    expect(countTone(1, 2)).toBe('warn');
    expect(countTone(0, 2)).toBe('stop');
    expect(countTone(0, 0)).toBe('ok');
  });

  it('validates responses', () => {
    expect(isRaidResponse('accept')).toBe(true);
    expect(isRaidResponse('maybe')).toBe(false);
    expect(isRaidResponse(null)).toBe(false);
  });
});

describe('timing', () => {
  const raid = { startsAt: '2026-11-05T04:00:00.000Z', durationMin: 180 }; // Wed 4 Nov 20:00 PST

  it('keeps a raid upcoming until it ends', () => {
    expect(isUpcoming(raid, new Date('2026-11-04T12:00:00Z'))).toBe(true);
    expect(isUpcoming(raid, new Date('2026-11-05T06:00:00Z'))).toBe(true); // in progress
    expect(isUpcoming(raid, new Date('2026-11-05T07:00:01Z'))).toBe(false);
  });

  it('knows tonight in the viewer’s zone, not the server’s', () => {
    // 04:00Z on 5 Nov is the evening of 4 Nov in Los Angeles but already 5 Nov in Berlin.
    expect(isTonight(raid.startsAt, new Date('2026-11-04T18:00:00Z'), 'America/Los_Angeles')).toBe(true);
    expect(isTonight(raid.startsAt, new Date('2026-11-04T18:00:00Z'), 'Europe/Berlin')).toBe(false);
    expect(isTonight(raid.startsAt, new Date('2026-11-05T10:00:00Z'), 'Europe/Berlin')).toBe(true);
  });

  it('names the weekday in guild time', () => {
    expect(raidWeekday(raid.startsAt)).toBe('Wednesday');
    expect(raidDate(raid.startsAt)).toBe('Wednesday, Nov 4');
  });
});

describe('promptsReserves', () => {
  const me = (hr: number | null, sr: number | null) => ({ self: true, current: { hr, sr } });
  const open = { locked: false, cancelled: false, targets: [me(null, null)] };

  it('opens after Accept or Tentative when the viewer can reserve and has no reserves', () => {
    expect(promptsReserves('accept', open)).toBe(true);
    expect(promptsReserves('tentative', open)).toBe(true);
  });

  it.each([
    ['Absent', 'absent', open],
    ['a withdrawn answer', null, open],
    ['loot off or no loot table', 'accept', null],
    ['locked reserves', 'accept', { ...open, locked: true }],
    ['a cancelled raid', 'accept', { ...open, cancelled: true }],
    ['no character to reserve with', 'accept', { ...open, targets: [] }],
    ['a saved hard reserve (Accept and Tentative switching)', 'tentative', { ...open, targets: [me(100, null)] }],
    ['a saved soft reserve', 'accept', { ...open, targets: [me(null, 200)] }],
  ] as const)('stays closed for %s', (_label, answer, window) => {
    expect(promptsReserves(answer, window)).toBe(false);
  });

  it('looks only at the viewer, not members an officer could reserve for', () => {
    expect(promptsReserves('accept', { ...open, targets: [{ self: false, current: { hr: null, sr: null } }] })).toBe(false);
    expect(promptsReserves('accept', { ...open, targets: [{ self: false, current: { hr: 1, sr: 2 } }, me(null, null)] })).toBe(true);
  });
});

describe('linkOpensReserves', () => {
  const me = (hr: number | null, sr: number | null) => ({ self: true, current: { hr, sr } });
  const other = { self: false, current: { hr: null, sr: null } };
  const open = { locked: false, cancelled: false, targets: [me(null, null)] };

  it("opens the viewer's own window from the link, with or without saved reserves", () => {
    expect(linkOpensReserves('1', open)).toBe(true);
    expect(linkOpensReserves('1', { ...open, targets: [me(100, 200)] })).toBe(true);
  });

  it.each([
    ['no link', undefined, open],
    ['another value', '0', open],
    ['a repeated query', ['1', '1'], open],
    ['loot off, no loot table or a social member (no window)', '1', null],
    ['locked reserves', '1', { ...open, locked: true }],
    ['a cancelled raid', '1', { ...open, cancelled: true }],
    ['Absent, unanswered or no character (no target of their own)', '1', { ...open, targets: [] }],
    ["an officer who isn't eligible, even with members to reserve for", '1', { ...open, targets: [other] }],
  ] as const)('shows the page without it for %s', (_label, param, window) => {
    expect(linkOpensReserves(param, window)).toBe(false);
  });

  it("opens for an officer who is eligible (on their own reserves, which Reserves picks first)", () => {
    expect(linkOpensReserves('1', { ...open, targets: [other, me(null, null)] })).toBe(true);
  });
});

describe('viewerReserves', () => {
  const now = new Date('2026-11-04T12:00:00Z');
  const raid = { id: 'r1', startsAt: new Date('2026-11-05T04:00:00Z'), hasLootTable: true };

  it('gives the link and the lock, table and completeness the bot needs', () => {
    expect(viewerReserves(raid, ['HR', 'SR'], now, true)).toEqual({
      lootTable: true,
      reservesLocked: false,
      reservesComplete: true,
      reservesUrl: 'https://www.bureauguild.com/members/calendar/r1?reserves=1',
    });
    expect(reservesUrl('r1')).toBe('https://www.bureauguild.com/members/calendar/r1?reserves=1');
  });

  it('has no loot table while loot is off or the tier has none', () => {
    expect(viewerReserves(raid, [], now, false).lootTable).toBe(false);
    expect(viewerReserves({ ...raid, hasLootTable: false }, [], now, true).lootTable).toBe(false);
  });

  it('locks at the reserve lock, two hours before the start, not the sign-up lock', () => {
    expect(viewerReserves(raid, [], new Date('2026-11-05T01:59:59Z'), true).reservesLocked).toBe(false);
    expect(viewerReserves(raid, [], new Date('2026-11-05T02:00:00Z'), true).reservesLocked).toBe(true);
  });

  it.each([
    ['none', [], false],
    ['a hard reserve only', ['HR'], false],
    ['a soft reserve only', ['SR'], false],
    ['both', ['SR', 'HR'], true],
  ] as const)('is complete only with both reserves: %s', (_label, kinds, complete) => {
    expect(viewerReserves(raid, kinds, now, true).reservesComplete).toBe(complete);
  });
});

describe('responseToast', () => {
  const raid = { name: 'Blackwing Lair', startsAt: '2026-11-05T04:00:00.000Z' };

  it("writes the docs copy with the viewer's time and zone", () => {
    expect(responseToast(raid, 'accept', 'America/Chicago', 'en-US')).toEqual({ title: "You're in for Wednesday — Blackwing Lair", detail: '10:00 PM CST' });
    expect(responseToast(raid, 'accept', 'Europe/London', 'en-GB').detail).toBe('Thu 4:00 AM GMT');
    expect(responseToast(raid, 'tentative', 'America/Los_Angeles', 'en-US')).toMatchObject({ title: 'Marked tentative for Wednesday — Blackwing Lair', detail: '8:00 PM PST' });
    expect(responseToast(raid, 'absent', null, 'en-US').detail).toBe('8:00 PM PST');
    expect(responseToast(raid, null, null).title).toBe('Answer withdrawn for Wednesday — Blackwing Lair');
  });
});

describe('raid detail', () => {
  const row = (over: Partial<SignupRow>): SignupRow => ({
    userId: 'u',
    name: 'Redtape',
    wowClass: 'priest',
    spec: 'Holy',
    role: 'healer',
    response: 'accept',
    source: 'web',
    reason: null,
    setBy: null,
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...over,
  });

  it('groups sign-ups by response, newest first', () => {
    const sections = groupSignups([
      row({ userId: 'a', updatedAt: '2026-10-01T00:00:00.000Z' }),
      row({ userId: 'b', response: 'absent', reason: 'work' }),
      row({ userId: 'c', updatedAt: '2026-10-02T00:00:00.000Z' }),
      row({ userId: 'd', response: 'tentative' }),
    ]);
    expect(sections.accept.map((r) => r.userId)).toEqual(['c', 'a']);
    expect(sections.tentative.map((r) => r.userId)).toEqual(['d']);
    expect(sections.absent[0].reason).toBe('work');
  });

  it('splits answers by surface and totals the role counts', () => {
    expect(sourceSplit([row({}), row({ source: 'discord' }), row({ source: 'discord', response: 'absent' })])).toEqual({ web: 1, discord: 2 });
    expect(totalCounts({ tank: 2, healer: 8, melee: 11, ranged: 14 })).toBe(35);
  });
});

describe('schedule form input', () => {
  const good = { templateId: 't1', date: '2026-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };

  it('derives the instant in guild time', () => {
    const r = parseRaidInput(good);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // 4 Nov 2026 is after the US fall-back: 19:00 PST is 03:00Z next day.
      expect(r.startsAt.toISOString()).toBe('2026-11-05T03:00:00.000Z');
      expect(r.value.templateId).toBe('t1');
      expect(r.value).not.toHaveProperty('name');
    }
    const summer = parseRaidInput({ ...good, date: '2026-10-07' });
    if (summer.ok) expect(summer.startsAt.toISOString()).toBe('2026-10-08T02:00:00.000Z');
  });

  it('names the field that failed', () => {
    expect(parseRaidInput({ ...good, templateId: '' })).toMatchObject({ ok: false, error: 'Pick a raid template.' });
    expect(parseRaidInput({ ...good, name: 'Typed', templateId: undefined })).toMatchObject({ ok: false, error: 'Pick a raid template.' });
    expect(parseRaidInput({ ...good, date: '2026-13-01' })).toMatchObject({ ok: false, error: /not real/ });
    expect(parseRaidInput({ ...good, date: '2026-02-30' })).toMatchObject({ ok: false, error: /not real/ });
    // 14 Mar 2027 the clocks jump 02:00 → 03:00 in Los Angeles: 02:30 never happens.
    expect(parseRaidInput({ ...good, date: '2027-03-14', time: '02:30' })).toMatchObject({ ok: false, error: /not real/ });
    expect(parseRaidInput({ ...good, date: '2027-03-14', time: '03:30' })).toMatchObject({ ok: true });
    expect(parseRaidInput({ ...good, time: '7pm' })).toMatchObject({ ok: false, error: /start time/ });
    expect(parseRaidInput({ ...good, durationMin: 100 })).toMatchObject({ ok: false, error: /length/ });
    expect(parseRaidInput({ ...good, requirements: { tank: 2, healer: 8, dps: 41 } })).toMatchObject({ ok: false, error: /0 to 40/ });
    // The total is the route's check, against the template.
    expect(parseRaidInput({ ...good, requirements: { tank: 0, healer: 0, dps: 0 } })).toMatchObject({ ok: true });
    expect(neededError({ tank: 0, healer: 0, dps: 0 }, 20)).toBe('Tank, healer and DPS must add up to 20.');
    expect(neededError({ tank: 2, healer: 3, dps: 15 }, 20)).toBeNull();
    expect(neededError({ tank: 0, healer: 0, dps: 0 }, null)).toBe('A raid needs at least one person.');
    expect(neededError({ tank: 0, healer: 0, dps: 3 }, null)).toBeNull();
    expect(parseRaidInput({ ...good, notes: 'x'.repeat(501) })).toMatchObject({ ok: false, error: /notes/ });
  });

  it('keeps exactly three requirement keys through parsing and the edit prefill', () => {
    expect(parseRaidInput(good)).toMatchObject({ ok: true, value: { requirements: { tank: 2, healer: 8, dps: 20 } } });
    const old = parseRaidInput({ ...good, requirements: { tank: 2, healer: 8, melee: 9, ranged: 11 } });
    expect(old.ok && old.value.requirements).toEqual({ tank: 2, healer: 8, dps: 20 });
    const stored = parseRequirements({ tank: 2, healer: 8, melee: 9, ranged: 11 });
    expect(raidToInput({ templateId: 't1', startsAt: '2026-10-08T02:00:00.000Z', durationMin: 180, requirements: stored, notes: null }).requirements).toEqual({ tank: 2, healer: 8, dps: 20 });
  });

  it('round-trips a stored raid through the form values', () => {
    const input = raidToInput({ templateId: 't1', startsAt: '2026-10-08T02:00:00.000Z', durationMin: 180, requirements: good.requirements, notes: null });
    expect(input).toMatchObject({ templateId: 't1', date: '2026-10-07', time: '19:00', notes: '' });
    expect(raidToInput({ templateId: null, startsAt: '2026-10-08T02:00:00.000Z', durationMin: 180, requirements: good.requirements, notes: null }).templateId).toBe('');
  });

  it('prefills the next matching guild-time weekday from a heatmap window', () => {
    // Saturday 26 Sep 2026, 10:00 PDT.
    const now = new Date('2026-09-26T17:00:00.000Z');
    expect(emptyRaidInput({ weekday: 3, time: '20:00', length: 240 }, now)).toMatchObject({ date: '2026-09-30', time: '20:00', durationMin: 240 });
    expect(emptyRaidInput({}, now)).toMatchObject({ date: '2026-09-26', time: '19:00', durationMin: 180, requirements: DEFAULT_REQUIREMENTS });
  });
});

describe('title addition in the raid input', () => {
  const good = { templateId: 't1', date: '2026-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };

  it('tidies it, reads blank as none, and leaves it out when not sent', () => {
    expect(parseRaidInput({ ...good, titleAddition: ' Key   Run ' })).toMatchObject({ ok: true, value: { titleAddition: 'Key Run' } });
    expect(parseRaidInput({ ...good, titleAddition: '' })).toMatchObject({ ok: true, value: { titleAddition: null } });
    expect(parseRaidInput({ ...good, titleAddition: null })).toMatchObject({ ok: true, value: { titleAddition: null } });
    const left = parseRaidInput(good);
    expect(left.ok && 'titleAddition' in left.value).toBe(false);
    expect(parseRaidInput({ ...good, titleAddition: 'x'.repeat(41) })).toEqual({ ok: false, error: 'Keep the title addition to 40 characters.' });
  });

  it('prefills the edit form with the stored addition', () => {
    const base = { templateId: 't1', startsAt: '2026-10-08T02:00:00.000Z', durationMin: 180, requirements: good.requirements, notes: null };
    expect(raidToInput({ ...base, titleAddition: 'Key Run' }).titleAddition).toBe('Key Run');
    expect(raidToInput({ ...base, titleAddition: null }).titleAddition).toBe('');
    expect(emptyRaidInput().titleAddition).toBe('');
  });
});

describe('stand-by allowed in the raid input (#868)', () => {
  const good = { templateId: 't1', date: '2026-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };

  it('passes the switch through, leaves it out when not sent, and refuses anything but a boolean', () => {
    expect(parseRaidInput({ ...good, standbyAllowed: false })).toMatchObject({ ok: true, value: { standbyAllowed: false } });
    expect(parseRaidInput({ ...good, standbyAllowed: true })).toMatchObject({ ok: true, value: { standbyAllowed: true } });
    const left = parseRaidInput(good);
    expect(left.ok && 'standbyAllowed' in left.value).toBe(false);
    for (const v of ['no', 0, null]) expect(parseRaidInput({ ...good, standbyAllowed: v })).toEqual({ ok: false, error: 'Allow stand-by must be on or off.' });
  });

  it('defaults to on when scheduling and shows the stored value on edit', () => {
    expect(emptyRaidInput({}, new Date('2026-09-26T17:00:00.000Z')).standbyAllowed).toBe(true);
    const raid = { templateId: 't1', startsAt: '2026-10-08T02:00:00.000Z', durationMin: 180, requirements: good.requirements, notes: null };
    expect(raidToInput(raid).standbyAllowed).toBe(true);
    expect(raidToInput({ ...raid, standbyAllowed: false }).standbyAllowed).toBe(false);
  });
});

describe('reserves allowed in the raid input', () => {
  const good = { templateId: 't1', date: '2026-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };

  it('passes the switch through, and leaves it out when not sent', () => {
    expect(parseRaidInput({ ...good, reservesAllowed: false })).toMatchObject({ ok: true, value: { reservesAllowed: false } });
    expect(parseRaidInput({ ...good, reservesAllowed: true })).toMatchObject({ ok: true, value: { reservesAllowed: true } });
    const left = parseRaidInput(good);
    expect(left.ok && 'reservesAllowed' in left.value).toBe(false);
  });

  it('refuses anything but a boolean', () => {
    for (const v of ['no', 0, null]) expect(parseRaidInput({ ...good, reservesAllowed: v }).ok).toBe(false);
  });

  it('defaults to on when scheduling and shows the stored value on edit', () => {
    expect(emptyRaidInput({}, new Date('2026-09-26T17:00:00.000Z')).reservesAllowed).toBe(true);
    const raid = { templateId: 't1', startsAt: '2026-10-08T02:00:00.000Z', durationMin: 180, requirements: good.requirements, notes: null };
    expect(raidToInput({ ...raid, reservesAllowed: false }).reservesAllowed).toBe(false);
    expect(raidToInput({ ...raid, reservesAllowed: true }).reservesAllowed).toBe(true);
  });

  it('does not prompt for reserves when they are off', () => {
    const window = (reservesAllowed: boolean) => ({ locked: false, cancelled: false, reservesAllowed, targets: [{ self: true, current: { hr: null, sr: null } }] });
    expect(promptsReserves('accept', window(true))).toBe(true);
    expect(promptsReserves('accept', window(false))).toBe(false);
  });
});

describe('raid lengths', () => {
  const good = { templateId: 't1', date: '2026-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };

  it('accepts template lengths: 30–480 minutes in quarter hours', () => {
    for (const m of [30, 45, 75, 180, 420, 480]) expect(parseRaidInput({ ...good, durationMin: m }).ok).toBe(true);
    for (const m of [20, 500, 100, 15, 495, 90.5]) expect(parseRaidInput({ ...good, durationMin: m })).toMatchObject({ ok: false, error: /length/ });
  });

  it('adds a template length to the dropdown choices, in order', () => {
    expect(durationOptions(180)).toEqual([90, 120, 150, 180, 210, 240, 270, 300, 330, 360]);
    expect(durationOptions(75)).toEqual([75, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360]);
    expect(durationOptions(420)[10]).toBe(420);
  });

  it('labels quarter hours', () => {
    expect([45, 60, 75, 90, 120, 135, 150].map(durationLabel)).toEqual(['45 minutes', '1 hour', '1 hour 15 minutes', '1½ hours', '2 hours', '2 hours 15 minutes', '2½ hours']);
  });
});

describe('mergeLocal', () => {
  const card = (over: Partial<RaidCard>): RaidCard => ({
    id: 'x',
    name: 'MC',
    startsAt: '2026-10-08T02:00:00.000Z',
    durationMin: 180,
    notes: null,
    cancelled: false,
    requirements: { tank: 2, healer: 8, dps: 20 },
    counts: { tank: 2, healer: 6, melee: 9, ranged: 11 },
    mine: null,
    ...over,
  });

  it('keeps a pending local answer over a server card that has not seen it', () => {
    const local = new Map([['x', { mine: 'accept' as const, counts: { tank: 2, healer: 7, melee: 9, ranged: 11 } }]]);
    expect(mergeLocal([card({})], local)[0]).toMatchObject({ mine: 'accept', counts: { healer: 7 } });
  });

  it('keeps a changed role with the same answer until the server carries both', () => {
    const changed = { mine: 'accept' as const, signupRole: 'ranged' as const, counts: { tank: 2, healer: 5, melee: 9, ranged: 12 } };
    const local = new Map([['x', changed]]);
    expect(mergeLocal([card({ mine: 'accept', signupRole: 'healer' })], local)[0]).toMatchObject(changed);
    const fresh = card({ mine: 'accept', signupRole: 'ranged', counts: { ...changed.counts, ranged: 13 } });
    expect(mergeLocal([fresh], local)[0]).toBe(fresh);
    expect(mergeLocal([card({ mine: 'tentative', signupRole: 'ranged' })], local)[0]).toMatchObject(changed);
  });

  it('drops the local answer once the server card carries it, so fresher counts win', () => {
    const local = new Map([['x', { mine: 'accept' as const, counts: { tank: 2, healer: 7, melee: 9, ranged: 11 } }]]);
    const fresh = card({ mine: 'accept', counts: { tank: 2, healer: 8, melee: 9, ranged: 11 } });
    expect(mergeLocal([fresh], local)[0]).toBe(fresh);
    expect(mergeLocal([card({ id: 'y' })], local)[0].mine).toBeNull();
  });
});

describe('locksAtFor', () => {
  const start = new Date('2026-11-05T04:00:00Z');
  afterEach(() => vi.unstubAllEnvs());

  it('is the gap before the start', () => {
    expect(locksAtFor(start).toISOString()).toBe('2026-11-05T02:00:00.000Z');
    expect(locksAtFor(start, 30).toISOString()).toBe('2026-11-05T03:30:00.000Z');
  });

  it('is the start with OPEN_UNTIL_START on, whatever gap is passed', () => {
    vi.stubEnv('OPEN_UNTIL_START', 'true');
    for (const gap of [undefined, 0, 30, 1440]) expect(locksAtFor(start, gap).toISOString()).toBe(start.toISOString());
  });
});

describe('lock offset helpers', () => {
  const start = new Date('2026-11-05T04:00:00Z');
  it('reads the offset from the lock time, never below zero', () => {
    expect(lockOffsetMinutes(start, new Date('2026-11-05T02:00:00Z'))).toBe(120);
    expect(lockOffsetMinutes(start, start)).toBe(0);
    expect(lockOffsetMinutes(start, new Date('2026-11-05T05:00:00Z'))).toBe(0);
  });
  it('picks the offset to store', () => {
    expect(lockMinutesFor(false, 60)).toBe(0);
    expect(lockMinutesFor(true, null)).toBe(120);
    expect(lockMinutesFor(true, 0)).toBe(120);
    expect(lockMinutesFor(true, 60)).toBe(60);
    expect(lockMinutesFor(undefined, null)).toBe(120);
    expect(lockMinutesFor(undefined, 0)).toBe(0);
    expect(lockMinutesFor(undefined, 45)).toBe(45);
  });
  it('starts the edit form with the switch off only when the lock is at the start', () => {
    const base = { startsAt: start.toISOString(), durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: null };
    expect(raidToInput({ ...base, locksAt: start.toISOString() }).closeBeforeStart).toBe(false);
    expect(raidToInput({ ...base, locksAt: '2026-11-05T02:00:00.000Z' }).closeBeforeStart).toBe(true);
    expect(raidToInput(base).closeBeforeStart).toBe(true);
  });
  it('parses the switch and refuses other values', () => {
    const form = { templateId: 't', date: '2099-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };
    expect(parseRaidInput({ ...form, closeBeforeStart: false })).toMatchObject({ ok: true, value: { closeBeforeStart: false } });
    expect(parseRaidInput(form)).not.toMatchObject({ value: { closeBeforeStart: expect.anything() } });
    expect(parseRaidInput({ ...form, closeBeforeStart: 'x' }).ok).toBe(false);
  });
});

describe('core list and roster lock-in', () => {
  const form = { templateId: 't', date: '2099-11-04', time: '19:00', durationMin: 180, requirements: { tank: 2, healer: 8, dps: 20 }, notes: '' };

  it('parses lock-in hours as whole hours up to a week, and leaves them out when not sent', () => {
    expect(parseRaidInput(form)).not.toMatchObject({ value: { lockInHours: expect.anything() } });
    for (const h of [0, 24, 36, 168]) expect(parseRaidInput({ ...form, lockInHours: h })).toMatchObject({ ok: true, value: { lockInHours: h } });
    for (const h of [-1, 169, 1.5, '24', null]) expect(parseRaidInput({ ...form, lockInHours: h })).toEqual({ ok: false, error: 'Roster lock-in is a whole number of hours, up to 168.' });
  });

  it('parses the core list as character ids without repeats, at most 40, and leaves it out when not sent', () => {
    expect(parseRaidInput(form)).not.toMatchObject({ value: { core: expect.anything() } });
    expect(parseRaidInput({ ...form, core: [] })).toMatchObject({ ok: true, value: { core: [] } });
    expect(parseRaidInput({ ...form, core: ['a', 'b', 'a'] })).toMatchObject({ ok: true, value: { core: ['a', 'b'] } });
    for (const core of ['a', [1], [''], null]) expect(parseRaidInput({ ...form, core })).toEqual({ ok: false, error: 'Pick core members from the list.' });
    expect(parseRaidInput({ ...form, core: Array.from({ length: 41 }, (_, i) => `c${i}`) })).toEqual({ ok: false, error: 'Pick at most 40 core characters.' });
  });

  it('refuses a lock-in later than sign-ups close, naming the least that works', () => {
    const start = new Date('2099-11-05T04:00:00Z');
    const closes = (min: number) => new Date(start.getTime() - min * 60_000);
    expect(lockInError(start, closes(120), 24)).toBeNull();
    expect(lockInError(start, closes(120), 2)).toBeNull();
    expect(lockInError(start, closes(120), 1)).toBe("Lock-in can't be later than sign-ups close, 2 hours before the start. Use 2 hours or more.");
    expect(lockInError(start, closes(90), 1)).toBe("Lock-in can't be later than sign-ups close, 1½ hours before the start. Use 2 hours or more.");
    expect(lockInError(start, closes(60), 0)).toBe("Lock-in can't be later than sign-ups close, 1 hour before the start. Use 1 hour or more.");
    // Sign-ups open until the start: any lock-in is earlier.
    expect(lockInError(start, start, 0)).toBeNull();
  });
});
