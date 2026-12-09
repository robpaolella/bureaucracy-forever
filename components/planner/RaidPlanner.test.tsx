// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RaidPlanner, type TemplateRow } from './RaidPlanner';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/time/useViewerTimeZone', () => ({
  useViewerTimeZone: () => 'UTC',
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const row = (
  id: string,
  instance: number | null,
  active = true,
): TemplateRow => ({
  id,
  name: `Raid ${id}`,
  short: id,
  size: 40,
  durationMin: 180,
  requirements: { tank: 4, healer: 10, dps: 26 },
  active,
  instance,
});

let root: Root, host: HTMLDivElement;
const render = (templates: TemplateRow[]) =>
  act(async () =>
    root.render(
      <RaidPlanner
        templates={templates}
        series={[]}
        canDeleteTemplates={false}
      />,
    ),
  );
const rowText = (id: string) =>
  [...host.querySelectorAll('li')].find((li) =>
    li.textContent?.includes(`Raid ${id}`),
  )!.textContent!;
const MISSING = 'Without an instance number';
const SHARED = 'Another active template uses this instance number';

beforeEach(() => {
  // The series form's own lookups never leave the test: they wait, unanswered.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('RaidPlanner template notes', () => {
  it('notes a missing instance number, only on the row without one', async () => {
    await render([row('A', null), row('B', 249)]);
    expect(rowText('A')).toContain('No instance number');
    expect(rowText('A')).toContain(MISSING);
    expect(rowText('B')).not.toContain(MISSING);
  });

  it('notes a number shared by two active templates on both rows', async () => {
    await render([row('A', 5), row('B', 5)]);
    expect(rowText('A')).toContain(SHARED);
    expect(rowText('B')).toContain(SHARED);
  });

  it('ignores an inactive template, different numbers and missing numbers', async () => {
    await render([
      row('A', 5),
      row('B', 5, false),
      row('C', 6),
      row('D', null),
      row('E', null),
    ]);
    for (const id of ['A', 'B', 'C', 'D', 'E'])
      expect(rowText(id)).not.toContain(SHARED);
  });
});
