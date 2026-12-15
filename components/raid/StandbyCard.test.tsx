// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow } from '@/lib/raid-detail';
import { ManageSignupsProvider, useManageSignups } from './ManageSignups';
import { StandbyCard } from './StandbyCard';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('./AnswerFor', () => ({ AnswerFor: () => <select /> }));

const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({
  userId: name, name, discordName: `${name}_dc`, character: `${name} Quill`, wowClass: 'priest', spec: 'Holy', role: 'healer', level: null, standing: 'BENCH',
  response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', rank: 'RAIDER', queuedAt: '2030-01-01T00:00:00Z', ...over,
});
// Line order is Zoe, Bob, Amy (a Tentative), Cy (a social); by name it is Amy, Bob, Cy, Zoe.
const rows = [
  row('Zoe', { queuedAt: '2030-01-01T01:00:00Z' }),
  row('Amy', { response: 'tentative', queuedAt: '2030-01-01T00:00:00Z' }),
  row('Bob', { queuedAt: '2030-01-01T02:00:00Z' }),
  row('Cy', { rank: 'SOCIAL', queuedAt: '2030-01-01T00:30:00Z' }),
  row('Tanky', { role: 'tank', wowClass: 'warrior' }),
];
let root: Root, host: HTMLDivElement;
const render = (props: Partial<React.ComponentProps<typeof StandbyCard>> = {}) => act(async () => root.render(
  <ToastHost><ManageSignupsProvider><StandbyCard raidId="r" rows={rows} showOrder={false} officer={false} {...props} /></ManageSignupsProvider></ToastHost>,
));
const healerNames = () => [...host.querySelectorAll('h3')].find((h) => h.textContent?.startsWith('Healer'))!.parentElement!.querySelectorAll('li .font-semibold.text-\\[15px\\], li span.text-\\[15px\\]');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('StandbyCard', () => {
  it('shows members the names by role, alphabetically, with no numbers', async () => {
    await render();
    expect([...healerNames()].map((n) => n.textContent)).toEqual(['Amy', 'Bob', 'Cy', 'Zoe']);
    expect(host.querySelector('ol')).toBeNull();
    expect(host.textContent).not.toContain('Place');
    expect(host.textContent).toContain('Signed up but not in a slot. Members who accepted move onto the roster automatically when a slot opens, and get a message. Tentative members stay on stand-by until they accept.');
  });

  it('shows officers each role in line order with "Place N" numbers', async () => {
    await render({ showOrder: true });
    expect([...healerNames()].map((n) => n.textContent)).toEqual(['Zoe', 'Bob', 'Amy', 'Cy']);
    const places = [...host.querySelectorAll('.sr-only')].map((n) => n.textContent).filter((t) => !t?.startsWith('Discord name'));
    expect(places).toEqual(['Place 1', 'Place 1', 'Place 2', 'Place 3', 'Place 4']);
    expect(host.querySelectorAll('ol')).toHaveLength(2);
    expect(host.textContent).toContain('in line order for each role');
  });

  it('on a raid with stand-by off, promises no automatic move to members or officers (#868)', async () => {
    await render({ standbyAllowed: false });
    expect(host.textContent).toContain('This raid is core list only, so nobody moves onto the roster unless an officer gives them a slot.');
    expect(host.textContent).not.toContain('automatically');
    await render({ standbyAllowed: false, showOrder: true });
    expect(host.textContent).toContain('This raid is core list only, so nobody moves in when a slot opens; officers give out open slots.');
    expect(host.textContent).not.toContain('The first Accept moves in');
  });

  it('names each answer, and a social', async () => {
    await render();
    expect(host.textContent).toContain('Tentative');
    expect(host.textContent).toContain('Accepted · Social');
  });

  it('says so when nobody waits', async () => {
    await render({ rows: [] });
    expect(host.textContent).toContain('Nobody on stand-by.');
    expect(host.textContent).not.toContain('Bench');
  });

  it('marks the viewer', async () => {
    await render({ me: 'Bob' });
    expect(host.textContent).toContain('(you)');
    expect(host.querySelector('li.bg-teal-wash')?.textContent).toContain('Bob');
  });

  it('gives Move to roster only to officers who switched Manage sign-ups on', async () => {
    await render({ officer: true });
    expect([...host.querySelectorAll('button')].find((b) => b.textContent === 'Move to roster')).toBeUndefined();
  });

  it('names a chosen role in place of the spec, and leaves a row on its own role as it was', async () => {
    await render({ rows: [row('Amy', { role: 'healer', ownRole: 'dps', wowClass: 'druid', spec: 'Balance' }), row('Bob', { ownRole: 'healer' })] });
    const metas = [...host.querySelectorAll('li span.text-small')].map((n) => n.textContent);
    expect(metas).toContain('Discord name Amy_dc · Druid · Healer (chosen for this raid; usually DPS)');
    expect(metas).toContain('Discord name Bob_dc · Priest · Holy');
  });
});

describe('StandbyCard with Manage sign-ups on', () => {
  const druid = { id: 'c1', name: 'Quill Case', wowClass: 'druid' as const, level: 60, ownRole: 'healer' as const, roles: ['tank' as const, 'healer' as const, 'dps' as const] };
  function Switch() {
    const { setOn } = useManageSignups();
    useEffect(() => setOn(true), [setOn]);
    return null;
  }
  const renderManaging = (list: DetailRow[]) => act(async () => root.render(
    <ToastHost><ManageSignupsProvider><Switch /><StandbyCard raidId="r" rows={list} showOrder officer /></ManageSignupsProvider></ToastHost>,
  ));
  const line = (name: string) => [...host.querySelectorAll('li')].find((l) => l.textContent?.includes(name))!;

  it('shows the answer once, in its select, and not as a separate line', async () => {
    await renderManaging([row('Zoe', { response: 'tentative' })]);
    expect(line('Zoe').querySelector('span.text-small.font-semibold')).toBeNull();
    expect(line('Zoe').textContent).not.toContain('Tentative');
  });

  it('keeps Social in the facts line', async () => {
    await renderManaging([row('Cy', { rank: 'SOCIAL' })]);
    expect(line('Cy').textContent).toContain('Social');
  });

  it('puts the actions in one full-width line: Answer for them, Change, Move to roster', async () => {
    await renderManaging([row('Zoe', { characters: [druid], characterId: 'c1' })]);
    const actions = line('Zoe').querySelector('.basis-full')!;
    expect([...actions.children].filter((c) => c.tagName !== 'DIALOG').map((c) => (c.tagName === 'BUTTON' ? c.textContent : c.tagName))).toEqual(['SELECT', 'Change', 'Move to roster']);
    expect(line('Zoe').className).toContain('py-5');
  });

  it('keeps an invisible Change on a row without one so Move to roster lines up', async () => {
    await renderManaging([row('Zoe', { characters: [druid], characterId: 'c1' }), row('Mage', { wowClass: 'mage', characters: [{ ...druid, roles: ['dps'] }] })]);
    const actions = line('Mage').querySelector('.basis-full')!;
    expect([...actions.children].map((c) => c.tagName)).toEqual(['SELECT', 'SPAN', 'BUTTON']);
    expect(actions.children[1].getAttribute('aria-hidden')).toBe('true');
    expect(line('Mage').textContent).not.toContain('Change');
  });
});
