import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RaidSummary } from './RaidSummary';

vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));

const base: Parameters<typeof RaidSummary>[0] = { taken: { tank: 3, healer: 12, dps: 23 }, requirements: { tank: 3, healer: 12, dps: 25 }, standby: 5, split: { web: 24, discord: 18 }, notes: null, cancelled: false, status: 'SCHEDULED', locksAt: '2030-01-02T02:00:00Z', core: false, lockedIn: false, lockInAt: '2030-01-01T04:00:00Z' };
const render = (over: Partial<typeof base> = {}) => renderToStaticMarkup(<RaidSummary {...base} {...over} />);

describe('RaidSummary', () => {
  it('counts slots filled against the slots, with a meter and figures per role', () => {
    const html = render();
    expect(html).toContain('38');
    expect(html).toContain('slots filled');
    expect(html).toContain('<span class="text-fg-3"> / 25</span>');
    expect(html.match(/role="meter"/g)).toHaveLength(3);
    expect(html).not.toContain('accepted of');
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
    const html = render({ taken: { tank: 3, healer: 13, dps: 25 }, over: { tank: 0, healer: 1, dps: 0 } });
    expect(html).toContain('Over by 1');
    expect(html.match(/duration-\[120ms\] bg-warn/g)).toHaveLength(1);
  });

  it('shows members no Over by', () => {
    expect(render({ taken: { tank: 3, healer: 13, dps: 23 }, over: null })).not.toContain('Over by');
  });
});
