// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastHost } from '@/components/ui';
import type { DetailRow } from '@/lib/raid-detail';
import { ManageSignupsProvider, useManageSignups } from './ManageSignups';
import { RemoveSignup, removeLines, type RemoveInfo } from './RemoveSignup';
import { RosterByRole } from './RosterByRole';
import { StandbyCard } from './StandbyCard';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('./AnswerFor', () => ({ AnswerFor: () => <select /> }));

const row = (name: string, over: Partial<DetailRow> = {}): DetailRow => ({
  userId: `u-${name}`, name, discordName: `${name}_dc`, character: `${name} Quill`, wowClass: 'priest', spec: 'Holy', role: 'healer', level: null, standing: 'ROSTER',
  response: 'accept', attended: null, source: 'web', reason: null, setBy: null, updatedAt: '2030-01-01T00:00:00Z', rank: 'RAIDER', ...over,
});
const ahead: RemoveInfo = { started: false, reserves: {} };
const linked = { id: 'other', name: 'Other', startsAt: '2030-01-03T04:00:00Z', durationMin: 180, cancelled: false, night: 'follow_up' as const };
const bothResults = [
  { name: 'First', startsAt: '2030-01-01T04:00:00Z', outcome: 'saved' as const, message: null, place: null, role: null },
  { name: 'Second', startsAt: '2030-01-03T04:00:00Z', outcome: 'saved' as const, message: null, place: null, role: null },
];
const QUIET = "They aren't told. They can answer again, or you can add them back with Add someone.";
// Conditional: removing someone from an over-full role may free no slot.
const MOVES_UP = 'If that frees a Healer slot, it stays open. Nobody moves in from stand-by.';

describe('removeLines', () => {
  it('for a roster Accept: a freed slot stays open', () => {
    expect(removeLines(row('notary'), ahead)).toEqual(['notary comes off the roster and gives up their Healer slot.', MOVES_UP, QUIET]);
  });

  it('for a Tentative with no main: off the roster, no role named', () => {
    expect(removeLines(row('ink', { response: 'tentative', role: null }), ahead)).toEqual(['ink comes off the roster.', QUIET]);
  });

  it("for a core member who hasn't answered: the held slot opens and the core slot ends for this raid only", () => {
    expect(removeLines(row('lumen', { response: null, core: true, held: true }), ahead)).toEqual([
      "lumen hasn't answered yet. They come off the roster and give up the Healer slot held for them.",
      MOVES_UP,
      "Their core slot with lumen Quill ends for this raid only. They stay core for later raids.",
      QUIET,
    ]);
  });

  it('for stand-by and Absent, with reserves', () => {
    expect(removeLines(row('kaelm', { standing: 'BENCH' }), { started: false, reserves: { 'u-kaelm': 2 } })).toEqual(['kaelm comes off stand-by.', 'Their 2 loot reserves for this raid are deleted.', QUIET]);
    expect(removeLines(row('away', { response: 'absent' }), { started: false, reserves: { 'u-away': 1 } })).toEqual(["away comes off the Absent list.", 'Their loot reserve for this raid is deleted.', QUIET]);
  });

  it('on a shared two-night raid: reserves stay when they are on the other night, else cover both nights and go', () => {
    const base = { started: false, reserves: { 'u-ink': 2 }, sharedReserves: true };
    expect(removeLines(row('ink'), { ...base, otherNightSignups: { 'u-ink': true } })).toContain('Their 2 loot reserves stay: they are still signed up for the other night.');
    expect(removeLines(row('ink'), { ...base, otherNightSignups: {} })).toContain('Their 2 loot reserves cover both nights and are deleted.');
    expect(removeLines(row('ink'), { ...base, otherNightSignups: { 'u-ink': true } }, true)).toContain('Their 2 loot reserves cover both nights and are deleted.');
  });

  it('after the start: nobody moves up and nobody can answer again', () => {
    expect(removeLines(row('notary'), { started: true, reserves: {} })).toEqual(['notary comes off the roster and gives up their Healer slot.', "They aren't told."]);
  });
});

let root: Root, host: HTMLDivElement;
const fetchMock = vi.fn();
const dialog = () => host.querySelector('dialog')!;
const inDialog = (label: string) => [...dialog().querySelectorAll('button')].find((b) => b.textContent === label)!;
const removeButtons = () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove "]')];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ removed: true }) });
  vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe('RemoveSignup', () => {
  const render = (r = row('notary'), info = ahead, partner = null as typeof linked | null) => act(async () => root.render(<ToastHost><RemoveSignup raidId="r" row={r} info={info} linked={partner} startsAt={partner ? '2030-01-01T04:00:00Z' : undefined} /></ToastHost>));
  const open = () => act(async () => removeButtons()[0].click());

  it('opens a window naming the member, and Remove sends the DELETE and refreshes', async () => {
    await render();
    expect(removeButtons()[0].getAttribute('aria-label')).toBe('Remove notary from this raid');
    await open();
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('h2')?.textContent).toBe('Remove notary from this raid?');
    expect(dialog().textContent).toContain('notary comes off the roster and gives up their Healer slot.');
    // Long names wrap in the title.
    expect(dialog().firstElementChild?.className).toContain('[&_h2]:[overflow-wrap:anywhere]');
    await act(async () => inDialog('Remove').click());
    expect(fetchMock).toHaveBeenCalledWith('/api/raids/r/signups/u-notary', { method: 'DELETE', credentials: 'same-origin' });
    expect(host.textContent).toContain('notary removed from this raid');
    expect(dialog().open).toBe(false);
    expect(refresh).toHaveBeenCalled();
  });

  it('defaults to both nights, can remove this night only, and reports a skipped partner', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ results: [bothResults[0], { ...bothResults[1], outcome: 'skipped', message: 'it was cancelled while this window was open.' }] }) });
    await render(row('notary'), { ...ahead, otherNightMembers: { 'u-notary': true } }, linked);
    await open();
    expect(dialog().textContent).toContain('Remove them from');
    expect(dialog().textContent).toContain('Both nights');
    await act(async () => inDialog('Remove').click());
    expect(fetchMock).toHaveBeenCalledWith('/api/raids/r/signups/u-notary?bothNights=true', { method: 'DELETE', credentials: 'same-origin' });
    expect(host.textContent).toContain('notary removed from Monday');
    expect(host.textContent).toContain("Wednesday wasn't changed: it was cancelled while this window was open.");

    await render(row('notary'), { ...ahead, otherNightMembers: { 'u-notary': true } }, linked);
    await open();
    await act(async () => [...dialog().querySelectorAll<HTMLInputElement>('input')].find((input) => input.parentElement?.textContent?.includes('This night only'))!.click());
    await act(async () => inDialog('Remove').click());
    expect(fetchMock).toHaveBeenLastCalledWith('/api/raids/r/signups/u-notary', { method: 'DELETE', credentials: 'same-origin' });
  });

  it('does not offer a choice when the member is not on the partner, or when the raid is unlinked', async () => {
    await render(row('notary'), ahead, linked);
    await open();
    expect(dialog().textContent).toContain("They haven't signed up for Wednesday, Jan 2, so only this night changes.");
    expect(dialog().textContent).not.toContain('Both nights');
    await render();
    await open();
    expect(dialog().textContent).not.toContain('Remove them from');
  });

  it("shows the server's refusal inside the window and keeps it open, changing nothing on the page", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'This raid is over.' }) });
    await render();
    await open();
    await act(async () => inDialog('Remove').click());
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('This raid is over.');
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['saved', 'saved', 'notary removed from both nights', null, 'bg-ok'],
    ['saved', 'unchanged', 'notary removed from Monday', 'Wednesday: already off the list.', 'bg-ok'],
    ['unchanged', 'skipped', 'notary was already removed from Monday', "Wednesday wasn't changed: it was cancelled.", 'bg-ok'],
    ['skipped', 'unchanged', 'notary was already removed from Wednesday', "Monday wasn't changed: it was cancelled.", 'bg-ok'],
  ] as const)('reports %s + %s accurately', async (first, second, title, detail, tone) => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ results: bothResults.map((result, i) => ({ ...result, outcome: i === 0 ? first : second, message: 'it was cancelled.' })) }) });
    await render(row('notary'), { ...ahead, otherNightMembers: { 'u-notary': true } }, linked);
    await open();
    expect(dialog().querySelector<HTMLInputElement>('input')?.checked).toBe(true);
    await act(async () => inDialog('Remove').click());
    const status = host.querySelector('[role="status"]')!;
    expect(status.textContent).toBe(title + (detail ?? ''));
    expect(status.querySelector('span[aria-hidden]')?.className).toContain(tone);
  });

  it.each([400, 404])('keeps the linked window open with the %s reply’s message', async (status) => {
    const error = status === 400 ? 'This raid is no longer linked. Remove them from this night only.' : 'Member not found.';
    fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({ error }) });
    await render(row('notary'), { ...ahead, otherNightMembers: { 'u-notary': true } }, linked);
    await open();
    await act(async () => inDialog('Remove').click());
    expect(dialog().open).toBe(true);
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(error);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('calls unchanged a success and both skipped a stop', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ results: bothResults.map((result) => ({ ...result, outcome: 'unchanged' })) }) });
    await render(row('notary'), { ...ahead, otherNightMembers: { 'u-notary': true } }, linked);
    await open();
    await act(async () => inDialog('Remove').click());
    expect(host.textContent).toContain('notary was already removed');
    expect(host.textContent).toContain('Monday: already off the list.');
    expect(host.querySelector('[role="status"] span[aria-hidden]')?.className).toContain('bg-ok');

    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ results: bothResults.map((result) => ({ ...result, outcome: 'skipped', message: 'it was cancelled.' })) }) });
    await render(row('notary'), { ...ahead, otherNightMembers: { 'u-notary': true } }, linked);
    await open();
    await act(async () => inDialog('Remove').click());
    expect(host.textContent).toContain("Couldn't remove notary");
    expect(host.querySelector('[role="status"] span[aria-hidden]')?.className).toContain('bg-stop');
  });

  it('says "Couldn\'t save that" when the request fails, and Keep them closes without sending', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await render();
    await open();
    await act(async () => inDialog('Remove').click());
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Couldn't save that — try again.");
    await act(async () => inDialog('Keep them').click());
    expect(dialog().open).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Remove on each kind of row, with Manage sign-ups on', () => {
  function Switch({ on }: { on: boolean }) {
    const { setOn } = useManageSignups();
    useEffect(() => setOn(on), [on, setOn]);
    return null;
  }
  const page = (on: boolean, remove: RemoveInfo | null, canMove = true) => act(async () => root.render(
    <ToastHost><ManageSignupsProvider><Switch on={on} />
      <RosterByRole raidId="r" rows={[row('notary'), row('lumen', { response: null, core: true, held: true }), row('away', { response: 'absent' })]} now="2030-01-02T00:00:00Z" canAnswerFor={canMove} showAttendance={false} officer posted open
        requirements={{ tank: 0, healer: 2, dps: 0 }} coreUnanswered={1} lockedIn={false} live canMove={canMove} remove={remove} />
      <StandbyCard raidId="r" rows={[row('kaelm', { standing: 'BENCH' })]} showOrder officer={canMove} remove={remove} />
    </ManageSignupsProvider></ToastHost>,
  ));
  const openAbsent = () => act(async () => [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find((b) => b.textContent?.includes('Absent'))!.click());

  it('puts Remove on roster, Not answered, stand-by and Absent rows', async () => {
    await page(true, ahead);
    await openAbsent();
    expect(removeButtons().map((b) => b.getAttribute('aria-label'))).toEqual(['Remove notary from this raid', 'Remove lumen from this raid', 'Remove away from this raid', 'Remove kaelm from this raid']);
  });

  it('puts Remove on the name line of a roster row (phones), ordered last on the row (desktop)', async () => {
    await page(true, ahead);
    const remove = removeButtons()[0];
    const li = remove.closest('li')!;
    expect(remove.parentElement).toBe(li);
    expect(remove.className).toContain('md:order-last');
    const kids = [...li.children].filter((c) => c.tagName !== 'DIALOG');
    expect(kids.indexOf(remove)).toBe(2);
    expect(kids[1].textContent).toContain('notary');
    expect(kids[3].textContent).toContain('Move to stand-by');
  });

  it('keeps Remove after the start, when moves and answers are gone', async () => {
    await page(true, { started: true, reserves: {} }, false);
    await openAbsent();
    expect(removeButtons()).toHaveLength(4);
    expect(host.textContent).not.toContain('Move to stand-by');
    expect(host.textContent).not.toContain('Move to roster');
  });

  it('shows no Remove with the switch off, or to anyone without it', async () => {
    await page(false, ahead);
    await openAbsent();
    expect(removeButtons()).toHaveLength(0);
    await page(true, null);
    expect(removeButtons()).toHaveLength(0);
  });
});
