// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow } from '@/lib/raid-detail';
import { ManageSignupsProvider, useManageSignups } from './ManageSignups';
import { RosterByRole } from './RosterByRole';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('./AnswerFor', () => ({ AnswerFor: () => null }));

const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({
  userId: name, name, discordName: `${name}_dc`, character: 'Quill Case', wowClass: 'druid', spec: 'Balance', role: 'dps', ownRole: 'dps', level: null, standing: 'ROSTER',
  response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', rank: 'RAIDER', ...over,
});
let root: Root, host: HTMLDivElement;
const render = (rows: DetailRow[]) => act(async () => root.render(
  <ToastHost><ManageSignupsProvider>
    <RosterByRole raidId="r" rows={rows} now="2030-01-01T01:00:00Z" canAnswerFor={false} showAttendance={false} officer={false} posted={false} open requirements={{ tank: 1, healer: 1, dps: 1 }} coreUnanswered={0} lockedIn={false} live />
  </ManageSignupsProvider></ToastHost>,
));
const meta = () => host.querySelector('li span.text-small')!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('RosterByRole row naming', () => {
  it('names a chosen role in place of the spec, with the usual role for screen readers', async () => {
    await render([row('Amy', { role: 'healer' })]);
    expect(meta().textContent).toBe('Discord name Amy_dc · Druid · Healer (chosen for this raid; usually DPS)');
    expect(meta().querySelector('.font-semibold')?.textContent).toBe('Healer');
    expect([...meta().querySelectorAll('.sr-only')].map((n) => n.textContent)).toEqual(['Discord name ', ' (chosen for this raid; usually DPS)']);
    expect(meta().textContent).not.toContain('Balance');
  });

  it('keeps the level after a chosen role', async () => {
    await render([row('Amy', { role: 'healer', level: 54 })]);
    expect(meta().textContent).toBe('Discord name Amy_dc · Druid · Healer (chosen for this raid; usually DPS) · Level 54');
  });

  it('looks as it does today on the character\'s own role', async () => {
    await render([row('Amy')]);
    expect(meta().textContent).toBe('Discord name Amy_dc · Druid · Balance');
    expect(meta().textContent).not.toContain('chosen for this raid');
  });

  it('shows a held core row on its own role', async () => {
    await render([row('Amy', { response: null, held: true, core: true, role: 'dps', ownRole: null })]);
    expect(meta().textContent).toBe('Discord name Amy_dc · Druid · Balance');
  });
});

describe('RosterByRole Change button', () => {
  const druid = { id: 'c1', name: 'Quill Case', wowClass: 'druid' as const, level: 60, ownRole: 'dps' as const, roles: ['tank' as const, 'healer' as const, 'dps' as const] };
  const mage = { id: 'c2', name: 'Ink Well', wowClass: 'mage' as const, level: 60, ownRole: 'dps' as const, roles: ['dps' as const] };
  function Switch({ on }: { on: boolean }) {
    const { setOn } = useManageSignups();
    useEffect(() => setOn(on), [on, setOn]);
    return null;
  }
  const renderOfficer = (rows: DetailRow[], { on = true, canMove = true } = {}) => act(async () => root.render(
    <ToastHost><ManageSignupsProvider><Switch on={on} />
      <RosterByRole raidId="r" rows={rows} now="2030-01-01T01:00:00Z" canAnswerFor={canMove} showAttendance={false} officer posted={false} open requirements={{ tank: 1, healer: 1, dps: 5 }} coreUnanswered={0} lockedIn={false} live canMove={canMove} />
    </ManageSignupsProvider></ToastHost>,
  ));
  const changeButtons = () => [...host.querySelectorAll('button')].filter((b) => b.textContent === 'Change');
  const moveButtons = () => [...host.querySelectorAll('button')].filter((b) => b.textContent === 'Move to stand-by' && !b.closest('dialog'));

  it('shows before Move to stand-by on Accept and Tentative rows with more than one choice', async () => {
    await renderOfficer([row('Amy', { characters: [druid, mage], characterId: 'c1' }), row('Bob', { response: 'tentative', characters: [druid], characterId: 'c1' })]);
    expect(changeButtons().map((b) => b.closest('li')?.textContent)).toEqual([expect.stringContaining('Amy'), expect.stringContaining('Bob')]);
    const amy = changeButtons()[0].closest('li')!;
    expect(amy.querySelector('button[aria-label="Change what Amy brings"]')!.compareDocumentPosition([...amy.querySelectorAll('button')].find((b) => b.textContent === 'Move to stand-by')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('is absent for a lone Mage, keeping its space so Move to stand-by lines up', async () => {
    await renderOfficer([row('Amy', { characters: [druid], characterId: 'c1' }), row('Mage', { wowClass: 'mage', characters: [mage], characterId: 'c2' })]);
    expect(changeButtons()).toHaveLength(1);
    const li = moveButtons().find((b) => b.closest('li')?.textContent?.includes('Mage'))!.closest('li')!;
    expect(li.querySelector('span[aria-hidden="true"].w-\\[92px\\]')).not.toBeNull();
    expect(moveButtons()).toHaveLength(2);
  });

  it('is absent on a row that has not answered', async () => {
    await renderOfficer([row('Amy', { response: null, held: true, core: true, characters: [druid, mage] })]);
    expect(changeButtons()).toHaveLength(0);
  });

  it('is absent with Manage sign-ups off, and once the raid has started', async () => {
    const rows = [row('Amy', { characters: [druid, mage], characterId: 'c1' })];
    await renderOfficer(rows, { on: false });
    expect(changeButtons()).toHaveLength(0);
    await renderOfficer(rows, { on: true, canMove: false });
    expect(changeButtons()).toHaveLength(0);
  });

  it('is absent for members, whose rows carry no other characters', async () => {
    await render([row('Amy')]);
    expect(changeButtons()).toHaveLength(0);
  });
});

describe('RosterByRole Discord line', () => {
  it('shows the Discord name under the character name, led by the icon', async () => {
    await render([row('Amy')]);
    const li = host.querySelectorAll('li')[1]!;
    expect(li.textContent).toContain('Discord name Amy_dc');
    expect(li.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('shows no Discord line when the row has no character: the name is already the Discord name', async () => {
    await render([row('Amy', { character: null, wowClass: null, spec: null, role: null })]);
    expect(host.textContent).not.toContain('Discord name');
    expect(host.textContent).toContain('No main on the roster');
  });
});
