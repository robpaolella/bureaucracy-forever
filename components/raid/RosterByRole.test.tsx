// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow } from '@/lib/raid-detail';
import { ManageSignupsProvider } from './ManageSignups';
import { RosterByRole } from './RosterByRole';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('./AnswerFor', () => ({ AnswerFor: () => null }));

const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({
  userId: name, name, character: 'Quill Case', wowClass: 'druid', spec: 'Balance', role: 'dps', ownRole: 'dps', level: null, standing: 'ROSTER',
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
    expect(meta().textContent).toBe('Quill Case · Druid · Healer (chosen for this raid; usually DPS)');
    expect(meta().querySelector('.font-semibold')?.textContent).toBe('Healer');
    expect(meta().querySelector('.sr-only')?.textContent).toBe(' (chosen for this raid; usually DPS)');
    expect(meta().textContent).not.toContain('Balance');
  });

  it('keeps the level after a chosen role', async () => {
    await render([row('Amy', { role: 'healer', level: 54 })]);
    expect(meta().textContent).toBe('Quill Case · Druid · Healer (chosen for this raid; usually DPS) · Level 54');
  });

  it('looks as it does today on the character\'s own role', async () => {
    await render([row('Amy')]);
    expect(meta().textContent).toBe('Quill Case · Druid · Balance');
    expect(meta().querySelector('.sr-only')).toBeNull();
  });

  it('shows a held core row on its own role', async () => {
    await render([row('Amy', { response: null, held: true, core: true, role: 'dps', ownRole: null })]);
    expect(meta().textContent).toBe('Quill Case · Druid · Balance');
  });
});
