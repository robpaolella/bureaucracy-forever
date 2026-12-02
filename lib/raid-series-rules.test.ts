import { describe, expect, it } from 'vitest';
import { INSTANCE_ERROR, parseSeriesInput, parseTemplateInput } from './raid-series-rules';

describe('template and series input', () => {
  it('stores exactly three requirement keys, converting the older four-number shape', () => {
    const base = { name: 'Molten Core', short: 'MC', size: 40, durationMin: 180 };
    const parsed = parseTemplateInput({ ...base, requirements: { tank: 4, healer: 12, dps: 24 } });
    expect(parsed.ok && parsed.value.requirements).toStrictEqual({ tank: 4, healer: 12, dps: 24 });
    const old = parseTemplateInput({ ...base, requirements: { tank: 4, healer: 12, melee: 10, ranged: 14 } });
    expect(old.ok && old.value.requirements).toStrictEqual({ tank: 4, healer: 12, dps: 24 });
    const mixed = parseTemplateInput({ ...base, requirements: { tank: 4, healer: 12, dps: 24, melee: 1, ranged: 1 } });
    expect(mixed.ok && mixed.value.requirements).toStrictEqual({ tank: 4, healer: 12, dps: 24 });
  });

  it('refuses negative, fractional and non-number requirements', () => {
    const base = { name: 'Molten Core', short: 'MC', size: 40, durationMin: 180 };
    for (const requirements of [{ tank: -4, healer: 20, dps: 24 }, { tank: 4, healer: 11.5, dps: 24.5 }, { tank: 4, healer: 12, dps: '24' }, { tank: 4, healer: 12 }]) {
      expect(parseTemplateInput({ ...base, requirements })).toEqual({ ok: false, error: 'Requirements are whole numbers from 0 to 40.' });
    }
  });

  it('requires the requirements to add up to the size', () => {
    const good = { name: 'Molten Core', short: 'MC', size: 40, durationMin: 180, requirements: { tank: 4, healer: 12, dps: 24 } };
    expect(parseTemplateInput(good)).toMatchObject({ ok: true, value: { active: true } });
    expect(parseTemplateInput({ ...good, requirements: { tank: 4, healer: 12, dps: 23 } })).toEqual({ ok: false, error: 'Tank, healer and DPS must add up to 40.' });
    expect(parseTemplateInput({ ...good, short: 'TOOLONGNAME' })).toMatchObject({ ok: false, error: /short/ });
    expect(parseTemplateInput({ ...good, durationMin: 100 })).toMatchObject({ ok: false, error: /quarter/ });
  });

  it('reads the instance number: blank is not set, whole numbers above 0 save', () => {
    const good = { name: 'Onyxia', short: 'Ony', size: 40, durationMin: 60, requirements: { tank: 3, healer: 12, melee: 11, ranged: 14 } };
    const instance = (v: unknown) => parseTemplateInput({ ...good, instance: v });
    expect(instance(undefined)).toMatchObject({ ok: true, value: { instance: null } });
    for (const blank of [null, '', '  ']) expect(instance(blank)).toMatchObject({ ok: true, value: { instance: null } });
    expect(instance(249)).toMatchObject({ ok: true, value: { instance: 249 } });
    expect(instance(' 249 ')).toMatchObject({ ok: true, value: { instance: 249 } });
    for (const bad of ['24.9', 24.9, 0, '0', -5, '-5', 'abc', '0x10', '1e3', 2_147_483_648, true, {}]) {
      expect(instance(bad)).toEqual({ ok: false, error: INSTANCE_ERROR });
    }
  });

  it('validates a series and fills the spec defaults', () => {
    const r = parseSeriesInput({ templateId: 't1', weekday: 4, startTime: '20:00', durationMin: 180 });
    expect(r).toMatchObject({ ok: true, value: { postAheadDays: 14, lockMinutesBefore: 120, horizonWeeks: 4, notes: '', active: true } });
    expect(parseSeriesInput({ templateId: 't1', weekday: 7, startTime: '20:00', durationMin: 180 })).toMatchObject({ ok: false, error: /weekday/ });
    expect(parseSeriesInput({ templateId: 't1', weekday: 4, startTime: '8pm', durationMin: 180 })).toMatchObject({ ok: false, error: /HH:MM/ });
    expect(parseSeriesInput({ templateId: '', weekday: 4, startTime: '20:00', durationMin: 180 })).toMatchObject({ ok: false, error: /template/ });
  });

  it('reads a series title addition, with a stored null or a missing one as none', () => {
    const base = { templateId: 't1', weekday: 4, startTime: '20:00', durationMin: 180 };
    expect(parseSeriesInput({ ...base, titleAddition: ' Key  Run ' })).toMatchObject({ ok: true, value: { titleAddition: 'Key Run' } });
    expect(parseSeriesInput({ ...base, titleAddition: null })).toMatchObject({ ok: true, value: { titleAddition: null } });
    expect(parseSeriesInput(base)).toMatchObject({ ok: true, value: { titleAddition: null } });
    expect(parseSeriesInput({ ...base, titleAddition: '   ' })).toMatchObject({ ok: true, value: { titleAddition: null } });
    expect(parseSeriesInput({ ...base, titleAddition: 'x'.repeat(41) })).toEqual({ ok: false, error: 'Keep the title addition to 40 characters.' });
  });
});

describe('series core list and lock-in hours', () => {
  const base = { templateId: 't1', weekday: 4, startTime: '20:00', durationMin: 180 };
  it('defaults lock-in to 24 hours and leaves the core list out', () => {
    const r = parseSeriesInput(base);
    expect(r.ok && r.value.lockInHours).toBe(24);
    expect(r.ok && 'core' in r.value).toBe(false);
  });
  it('reads a core list without repeats, and an empty one as clearing it', () => {
    expect(parseSeriesInput({ ...base, lockInHours: 36, core: ['a', 'b', 'a'] })).toMatchObject({ ok: true, value: { lockInHours: 36, core: ['a', 'b'] } });
    expect(parseSeriesInput({ ...base, core: [] })).toMatchObject({ ok: true, value: { core: [] } });
  });
  it('refuses a bad core list or lock-in', () => {
    expect(parseSeriesInput({ ...base, core: 'a' })).toMatchObject({ ok: false, error: /core members/ });
    expect(parseSeriesInput({ ...base, core: Array.from({ length: 41 }, (_, i) => `c${i}`) })).toMatchObject({ ok: false, error: /at most 40/ });
    expect(parseSeriesInput({ ...base, lockInHours: 169 })).toMatchObject({ ok: false, error: /0 to 168/ });
    expect(parseSeriesInput({ ...base, lockInHours: 1.5 })).toMatchObject({ ok: false });
  });
  it('refuses a lock-in later than "Sign-ups close"', () => {
    expect(parseSeriesInput({ ...base, lockMinutesBefore: 120, lockInHours: 1 })).toMatchObject({ ok: false, error: /Lock-in can't be later than sign-ups close, 2 hours before the start/ });
    expect(parseSeriesInput({ ...base, lockMinutesBefore: 120, lockInHours: 2 })).toMatchObject({ ok: true });
  });
});
