import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RaidCardRow } from '@/components/calendar/RaidCardRow';
import type { DetailRow } from '@/lib/raid-detail';
import { RaidSummary } from './RaidSummary';
import { RosterByRole } from './RosterByRole';

vi.mock('@/components/time/useViewerTimeZone', () => ({ useViewerTimeZone: () => null }));
vi.mock('./AnswerFor', () => ({ AnswerFor: () => null }));

const stored = { tank: 2, healer: 8, dps: 25 };
const counts = { tank: 1, healer: 8, melee: 3, ranged: 4 };
const accepted = { tank: 1, healer: 8, dps: 7 };
const roster = { requirements: stored, coreUnanswered: 0, lockedIn: false, live: true };

describe('composition displays', () => {
  it('the raid summary shows Tank, Healer and DPS', () => {
    const html = renderToStaticMarkup(<RaidSummary accepted={accepted} tentative={0} coreUnanswered={0} classes={{ warrior: 0, paladin: 0, hunter: 0, rogue: 0, priest: 0, shaman: 0, mage: 0, warlock: 0, druid: 0 }} requirements={stored} standby={0} split={{ web: 1, discord: 0 }} notes={null} cancelled={false} status="DONE" locksAt="2030-01-01T00:00:00Z" core={false} lockedIn={false} lockInAt="2029-12-31T00:00:00Z" />);
    expect(html).toContain('Tank');
    expect(html).toContain('Healer');
    expect(html).toContain('DPS');
    expect(html).not.toContain('Melee');
    expect(html).not.toContain('Ranged');
    expect(html).toContain('<span class="text-fg-3"> / 25</span>');
  });

  it('the calendar row shows three role counts', () => {
    const html = renderToStaticMarkup(
      <RaidCardRow raid={{ id: 'r', name: 'Onyxia', startsAt: '2030-01-01T20:00:00Z', durationMin: 180, notes: null, cancelled: false, requirements: stored, counts, mine: null }}
        tonight={false} canRespond={false} past={false} now="2029-12-01T00:00:00Z" onRespond={() => {}} />,
    );
    expect(html.match(/<dt /g)).toHaveLength(3);
    expect(html).toContain('<span class="sr-only">DPS</span>');
    expect(html).toContain('7<span class="sr-only"> of 25 slots</span>');
  });

  it('roster rows name a level only when it is known and under 60', () => {
    const row = (name: string, level: number | null): DetailRow => ({ userId: name, name, discordName: `${name}_dc`, character: `${name} Quill`, wowClass: 'mage', spec: 'Fire', role: 'dps', level, standing: 'ROSTER', response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z' });
    const html = renderToStaticMarkup(<RosterByRole raidId="r" rows={[row('Low', 52), row('Full', 60), row('Unknown', null)]} now="2030-01-02T00:00:00Z" canAnswerFor={false} showAttendance={false} officer={false} posted open {...roster} />);
    expect(html).toContain('</span>Low_dc</span> · Mage · Fire · Level 52');
    expect(html).toContain('</span>Full_dc</span> · Mage · Fire<');
    expect(html).toContain('</span>Unknown_dc</span> · Mage · Fire<');
    expect(html).not.toContain('Level 60');
    expect(html).not.toContain('Level unknown');
  });

  it('the sign-up list groups Tanks, Healers and DPS', () => {
    const row = (name: string, role: DetailRow['role']): DetailRow => ({ userId: name, name, discordName: `${name}_dc`, character: name, wowClass: 'mage', spec: 'Fire', role, level: null, standing: 'ROSTER', response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z' });
    const html = renderToStaticMarkup(<RosterByRole raidId="r" rows={[row('A', 'dps'), row('B', 'dps'), row('C', 'tank'), row('D', null)]} now="2030-01-02T00:00:00Z" canAnswerFor={false} showAttendance={false} officer={false} posted open {...roster} />);
    const heads = [...html.matchAll(/<h3[^>]*>(.*?)<span/g)].map((m) => m[1]);
    expect(heads).toEqual(['Tank', 'Healer', 'DPS', 'No main set', 'Absent']);
    expect(html).toContain('A</span>');
    expect(html).toContain('Mage');
  });

  it('role headings show filled and open slots, and Core, Not answered and (you) mark the rows', () => {
    const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({ userId: name, name, discordName: `${name}_dc`, character: `${name} Quill`, wowClass: 'priest', spec: 'Holy', role: 'healer', level: null, standing: 'ROSTER', response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', ...over });
    const props = { raidId: 'r', now: '2030-01-02T00:00:00Z', canAnswerFor: false, showAttendance: false, officer: false, posted: true, open: true, ...roster, requirements: { tank: 1, healer: 3, dps: 1 } };
    const html = renderToStaticMarkup(<RosterByRole {...props} rows={[row('Mine', { core: true }), row('Held', { response: null, core: true, held: true }), row('Other')]} me="Mine" />);
    expect(html).toContain('<span class="font-semibold text-fg-2">3</span> of 3 slots');
    expect(html).toContain('of 1 slot<');
    expect(html).toContain('· 1 open');
    expect(html).not.toContain('· 0 open');
    expect(html).toContain('2 of 5 accepted');
    expect(html).not.toContain('tentative');
    expect(html.match(/>Core</g)).toHaveLength(2);
    expect(html).toContain('Not answered');
    expect(html).toContain('(you)');
    expect(html).not.toContain('2 core not answered');
  });

  it('says slot, not slots, for a role of one', () => {
    const html = renderToStaticMarkup(<RosterByRole raidId="r" rows={[{ userId: 'a', name: 'A', discordName: 'a_dc', character: 'A', wowClass: 'mage', spec: 'Fire', role: 'tank', level: null, standing: 'ROSTER', response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z' }]} now="2030-01-02T00:00:00Z" canAnswerFor={false} showAttendance={false} officer={false} posted open requirements={{ tank: 1, healer: 2, dps: 0 }} coreUnanswered={0} lockedIn={false} live />);
    expect(html).toContain('of 1 slot<');
    expect(html).toContain('of 2 slots');
  });

  it('role headings show open slots only while the raid is live, and the roster heading names core members yet to answer', () => {
    const props = { raidId: 'r', rows: [], now: '2030-01-02T00:00:00Z', canAnswerFor: false, showAttendance: false, officer: false, posted: true, open: false, requirements: stored, coreUnanswered: 2, lockedIn: false };
    const html = renderToStaticMarkup(<RosterByRole {...props} live={false} rows={[{ userId: 'a', name: 'A', discordName: 'a_dc', character: 'A', wowClass: 'mage', spec: 'Fire', role: 'tank', level: null, standing: 'ROSTER', response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z' }]} />);
    expect(html).not.toContain('open');
    expect(html).toContain('1 of 35 accepted · 2 core not answered');
  });

  it('the roster heading adds the Tentatives holding a slot, before the core members yet to answer, and leaves out a stand-by Tentative', () => {
    const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({ userId: name, name, discordName: `${name}_dc`, character: name, wowClass: 'mage', spec: 'Fire', role: 'dps', level: null, standing: 'ROSTER', response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', ...over });
    const props = { raidId: 'r', now: '2030-01-02T00:00:00Z', canAnswerFor: false, showAttendance: false, officer: false, posted: true, open: true, requirements: stored, lockedIn: false, live: true };
    const rows = [row('A'), row('B', { response: 'tentative' }), row('C', { response: 'tentative', standing: 'BENCH' })];
    expect(renderToStaticMarkup(<RosterByRole {...props} rows={rows} coreUnanswered={2} />)).toContain('1 of 35 accepted · 1 tentative · 2 core not answered');
    expect(renderToStaticMarkup(<RosterByRole {...props} rows={rows} coreUnanswered={0} />)).toContain('1 of 35 accepted · 1 tentative<');
    expect(renderToStaticMarkup(<RosterByRole {...props} rows={[row('A')]} coreUnanswered={0} />)).not.toContain('tentative');
    expect(renderToStaticMarkup(<RosterByRole {...props} rows={rows} coreUnanswered={2} lockedIn />)).not.toContain('core not answered');
  });
});
