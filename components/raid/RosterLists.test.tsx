// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow } from '@/lib/raid-detail';
import { RosterByRole } from './RosterByRole';
import { RosterLists } from './RosterLists';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('./AnswerFor', () => ({ AnswerFor: () => null }));

const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({
  userId: name, name, character: `${name} Quill`, wowClass: 'mage', spec: 'Fire', role: 'ranged', level: null, standing: 'ROSTER',
  response: null, attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', ...over,
});
const quiet = [row('Quiet'), row('Mum')];
const away = [row('Away', { response: 'absent', reason: 'Family dinner' })];
let root: Root, host: HTMLDivElement;

function render(over: Partial<React.ComponentProps<typeof RosterLists>> = {}) {
  return act(async () => root.render(
    <ToastHost>
      <RosterLists raidId="r" noResponse={quiet} absent={away} canAnswerFor={false} {...over} />
    </ToastHost>,
  ));
}
const toggle = (label: string) => [...host.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent?.includes(label)) as HTMLButtonElement;
const nudge = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Nudge core members');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => act(async () => root.unmount()).then(() => host.remove()));

describe('RosterLists', () => {
  it('starts both lists closed, with their counts', async () => {
    await render();
    expect(toggle('No response').getAttribute('aria-expanded')).toBe('false');
    expect(toggle('No response').textContent).toContain('2');
    expect(toggle('Absent').textContent).toContain('1');
    expect(toggle('Absent').getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('Quiet Quill');
  });

  it('opens a list on click and shows the reason under an absent name', async () => {
    await render();
    await act(async () => toggle('Absent').click());
    expect(toggle('Absent').getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('Away');
    expect(host.textContent).toContain('Away Quill · Mage');
    expect(host.textContent).toContain('“Family dinner”');
    expect(host.textContent).not.toContain('Quiet Quill');
    await act(async () => toggle('No response').click());
    expect(host.textContent).toContain('Quiet Quill · Mage');
    expect(host.textContent).toContain('Mum Quill · Mage');
    await act(async () => toggle('No response').click());
    expect(toggle('No response').getAttribute('aria-expanded')).toBe('false');
    expect(host.textContent).not.toContain('Quiet Quill');
  });

  it('says so when a list is empty', async () => {
    await render({ noResponse: [], absent: [] });
    expect(host.textContent).toContain('Everyone on the roster has answered.');
    expect(host.textContent).toContain('Nobody has declined.');
  });

})

describe('RosterLists level text', () => {
  it('shows a level only when it is known and under 60', async () => {
    await render({ noResponse: [row('Low', { level: 52 }), row('Full', { level: 60 }), row('Unknown', { level: null }), row('Edge', { level: 59 })], absent: [] });
    await act(async () => toggle('No response').click());
    expect(host.textContent).toContain('Low Quill · Mage · Level 52');
    expect(host.textContent).toContain('Edge Quill · Mage · Level 59');
    expect(host.textContent).not.toContain('Level 60');
    expect(host.textContent).not.toContain('Level unknown');
    expect(host.textContent).toContain('Full Quill · Mage');
  });
});

describe('Nudge core members', () => {
  const held = row('Held', { response: null, core: true, held: true });
  function roster(over: Partial<React.ComponentProps<typeof RosterByRole>> = {}) {
    return act(async () => root.render(
      <ToastHost>
        <RosterByRole raidId="r" rows={[held, row('Quiet')]} now="2030-01-02T00:00:00Z" canAnswerFor={false} showAttendance={false} officer posted open
          requirements={{ tank: 2, healer: 8, dps: 25 }} coreUnanswered={1} lockedIn={false} live {...over} />
      </ToastHost>,
    ));
  }

  it('shows to officers on an open, posted raid before lock-in with core members unanswered, on the roster heading', async () => {
    await roster();
    expect(nudge()?.disabled).toBe(false);
    expect(nudge()?.title).toBe("Sends a Discord DM to each of the 1 core member who haven't answered.");
    expect(host.querySelector('#roster-heading')?.textContent).toContain('1 core not answered');
    expect(host.textContent).not.toContain('Nudge in Discord');
  });

  it('disables when the raid is not posted', async () => {
    await roster({ posted: false });
    expect(nudge()?.disabled).toBe(true);
  });

  it.each([
    ['a member', { officer: false }],
    ['a raid that is not open', { open: false }],
    ['after lock-in', { lockedIn: true }],
    ['no core member unanswered', { coreUnanswered: 0 }],
  ])('is hidden for %s', async (_, over) => {
    await roster(over);
    expect(nudge()).toBeUndefined();
  });

  it('leaves "core not answered" out after lock-in', async () => {
    await roster({ lockedIn: true });
    expect(host.querySelector('#roster-heading')?.textContent).not.toContain('core not answered');
  });

  it('does not list a held core slot under No response', async () => {
    await roster();
    await act(async () => toggle('No response').click());
    expect(host.querySelector('#list-noresponse')?.textContent).not.toContain('Held');
  });
});

describe('Over by N', () => {
  const healers = ['a', 'b', 'c'].map((n) => row(n, { response: 'accept', role: 'healer' }));
  const roster = (props: Partial<React.ComponentProps<typeof RosterByRole>> = {}) => act(async () => root.render(
    <ToastHost>
      <RosterByRole raidId="r" rows={healers} now="2030-01-02T00:00:00Z" canAnswerFor={false} showAttendance={false} officer posted open
        requirements={{ tank: 2, healer: 2, dps: 25 }} coreUnanswered={0} lockedIn={false} live over={{ tank: 0, healer: 1, dps: 0 }} {...props} />
    </ToastHost>,
  ));

  it('shows officers the pill and the warning box on a role over its number', async () => {
    await roster();
    expect(host.textContent).toContain('3 of 2 slots');
    expect(host.textContent).toContain('Over by 1');
    expect(host.textContent).toContain('3 Healers hold 2 slots, so Healers are over by 1. Move someone to stand-by, or add a Healer slot in Edit raid.');
  });

  it('says "N Healer slots" when over by more than one', async () => {
    await roster({ over: { tank: 0, healer: 2, dps: 0 }, requirements: { tank: 2, healer: 1, dps: 25 } });
    expect(host.textContent).toContain('add 2 Healer slots in Edit raid');
  });

  it('shows members nothing', async () => {
    await roster({ officer: false, over: null });
    expect(host.textContent).not.toContain('Over by');
    expect(host.textContent).not.toContain('over by');
  });

  it('shows nothing for a role at or under its number', async () => {
    await roster({ over: { tank: 0, healer: 0, dps: 0 } });
    expect(host.textContent).not.toContain('Over by');
  });
});
