import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RaidSummary } from './RaidSummary';

vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));

const nine = { warrior: 2, paladin: 0, hunter: 1, rogue: 0, priest: 0, shaman: 0, mage: 0, warlock: 0, druid: 0 };
const base: Parameters<typeof RaidSummary>[0] = { classes: nine, accepted: { tank: 3, healer: 12, dps: 23 }, tentative: 0, coreUnanswered: 0, requirements: { tank: 3, healer: 12, dps: 25 }, standby: 5, split: { web: 24, discord: 18 }, notes: null, cancelled: false, status: 'SCHEDULED', locksAt: '2030-01-02T02:00:00Z', core: false, lockedIn: false, lockInAt: '2030-01-01T04:00:00Z' };
const render = (over: Partial<typeof base> = {}) => renderToStaticMarkup(<RaidSummary {...base} {...over} />);

describe('RaidSummary', () => {
  it('shows the class counts between the role bars and the stand-by line, in class colours, with zeros dimmed', () => {
    const html = render();
    expect(html).toContain('Classes on the roster');
    expect(html.indexOf('Classes on the roster')).toBeGreaterThan(html.lastIndexOf('role="meter"'));
    expect(html.indexOf('Classes on the roster')).toBeLessThan(html.indexOf('on stand-by'));
    const order = ['Warrior', 'Paladin', 'Hunter', 'Rogue', 'Priest', 'Shaman', 'Mage', 'Warlock', 'Druid'].map((c) => html.indexOf(`>${c}</span>`));
    expect(order.every((n, i) => n > 0 && (i === 0 || n > order[i - 1]))).toBe(true);
    // A class with someone: name in its class colour, number bright and semibold.
    expect(html).toContain('<span style="color:#C79C6E">Warrior</span>');
    expect(html).toContain('tabular font-semibold text-fg">2<');
    // A class with nobody: name dimmed toward the card, number muted.
    expect(html).toContain('<span style="color:color-mix(in srgb, #F58CBA 85%, var(--ink-850))">Paladin</span>');
    expect(html.match(/tabular text-fg-muted">0</g)).toHaveLength(7);
    expect(html.match(/color-mix\(/g)).toHaveLength(7);
    expect(html.match(/<span class="tabular[^"]*" style/g)).toBeNull();
  });

  it('counts Accepts against the slots, with a meter and figures per role', () => {
    const html = render();
    expect(html).toContain('38');
    expect(html).toContain('accepted');
    expect(html).not.toContain('slots filled');
    expect(html).toContain('<span class="text-fg-3"> / 25</span>');
    expect(html.match(/role="meter"/g)).toHaveLength(3);
    expect(html).not.toContain('accepted of');
  });

  it('says tentative and core not answered under the number, each only when above zero, and nothing when both are zero', () => {
    expect(render({ tentative: 3, coreUnanswered: 2 })).toContain('3 tentative · 2 core not answered</p>');
    expect(render({ tentative: 3 })).toContain('3 tentative</p>');
    expect(render({ tentative: 3 })).not.toContain('core not answered');
    expect(render({ coreUnanswered: 2 })).toContain('2 core not answered</p>');
    expect(render({ coreUnanswered: 2 })).not.toContain('tentative');
    const none = render();
    expect(none).not.toContain('tentative');
    expect(none).not.toContain('core not answered');
  });

  it('colours the number by the Accepts', () => {
    expect(render({ accepted: { tank: 3, healer: 12, dps: 25 } })).toContain('text-ok');
    expect(render({ accepted: { tank: 0, healer: 0, dps: 0 } })).not.toMatch(/font-medium leading-none text-ok/);
  });

  it('shows the stand-by count with the web and Discord split', () => {
    expect(render()).toContain('5 on stand-by · 24 via web · 18 via Discord');
  });

  it('shows the Roster lock-in block only on a raid with core members', () => {
    expect(render()).not.toContain('Roster lock-in');
    const html = render({ core: true });
    expect(html).toContain('Roster lock-in');
    expect(html).toContain('Core members answer by then to keep their slot.');
  });

  it('says freed core slots have opened up after lock-in', () => {
    const html = render({ core: true, lockedIn: true });
    expect(html).toContain('Core slots nobody answered for have opened up.');
    expect(html).not.toContain('answer by then');
  });

  it('says Sign-ups close, and closed, never lock', () => {
    expect(render()).toContain('Sign-ups close');
    const locked = render({ status: 'LOCKED' });
    expect(locked).toContain('Sign-ups are closed');
    expect(locked).not.toContain('Sign-ups close<');
    expect(render() + locked).not.toMatch(/Sign-ups (lock|are locked)/);
  });

  it('shows officers an Over by pill and a warn meter on a role over its number', () => {
    const html = render({ accepted: { tank: 3, healer: 13, dps: 25 }, over: { tank: 0, healer: 1, dps: 0 } });
    expect(html).toContain('Over by 1');
    expect(html.match(/duration-\[120ms\] bg-warn/g)).toHaveLength(1);
  });

  it('keeps the warning colour for Accepts alone: an over role made by Tentatives or held slots shows the pill but a normal meter and figure', () => {
    const html = render({ accepted: { tank: 3, healer: 12, dps: 25 }, over: { tank: 0, healer: 1, dps: 0 } });
    expect(html).toContain('Over by 1');
    expect(html).not.toContain('duration-[120ms] bg-warn');
    expect(html).not.toContain('font-semibold text-warn');
  });

  it('shows members no Over by', () => {
    expect(render({ accepted: { tank: 3, healer: 13, dps: 23 }, over: null })).not.toContain('Over by');
  });
});
