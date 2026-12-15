'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, ClassAvatar, useToast } from '@/components/ui';
import { cn } from '@/lib/cn';
import { CLASS_COLORS, COMPOSITION_LABELS } from '@/lib/design/class-colors';
import { canChangeBringing, standbyByRole, type DetailRow } from '@/lib/raid-detail';
import { SAVE_FAILED } from '@/content/calendar';
import { ANSWER_LABEL, ROSTER, STANDBY } from '@/content/raid';
import { AnswerFor } from './AnswerFor';
import { ChangeBringing } from './ChangeBringing';
import { useManageSignups } from './ManageSignups';
import { RemoveSignup, type RemoveInfo } from './RemoveSignup';
import { RowMeta } from './RosterByRole';
import type { LinkedNight } from '@/lib/raid-link';

type Props = {
  raidId: string;
  rows: DetailRow[];
  /** Officers see each role's line in order, numbered; members see names alphabetically and no order (SYNC-SPEC §7). */
  showOrder: boolean;
  /** Officers can move someone onto the roster or answer for them while the raid is open, once Manage sign-ups is on. */
  officer: boolean;
  /** The viewer's own row is tinted and marked "(you)". */
  me?: string;
  /** Officers get "Remove" on each row once Manage sign-ups is on, until the raid is marked done (also after it ends). */
  remove?: RemoveInfo | null;
  linked?: LinkedNight | null;
  startsAt?: string;
  /** False on a core-list-only raid, where nothing moves in from stand-by by itself (SYNC-SPEC §7, Stand-by off). */
  standbyAllowed?: boolean;
};

const ANSWER_TONE: Record<string, string> = { accept: 'text-ok', tentative: 'text-warn', absent: 'text-stop' };

/** Stand-by (SYNC-SPEC §3, §9.5): members signed up but not in a slot, by role, with "Move to roster" for officers. */
export function StandbyCard({ raidId, rows, showOrder, officer, me, remove = null, linked = null, startsAt, standbyAllowed = true }: Props) {
  const router = useRouter();
  const toast = useToast();
  const [moving, setMoving] = useState<string | null>(null);
  const { on } = useManageSignups();
  const manage = officer && on;
  const groups = standbyByRole(rows, showOrder);

  async function moveToRoster(row: DetailRow) {
    if (moving) return;
    setMoving(row.userId);
    try {
      const res = await fetch(`/api/raids/${raidId}/signups/${row.userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ standing: 'ROSTER' }),
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        toast({ tone: 'stop', title: body?.error ?? SAVE_FAILED });
        return;
      }
      toast({ tone: 'ok', title: STANDBY.moved(row.name) });
      router.refresh();
    } catch {
      toast({ tone: 'stop', title: SAVE_FAILED });
    } finally {
      setMoving(null);
    }
  }

  return (
    <section className="flex flex-col gap-2 rounded-card border border-line bg-ink-850 p-4" aria-labelledby="standby-heading">
      <h2 id="standby-heading" className="flex items-baseline gap-2 text-label font-semibold uppercase tracking-[0.12em] text-fg-3">
        {STANDBY.heading}
        <span className="tabular text-fg-2">{rows.length}</span>
      </h2>
      <p className="text-small text-fg-3">{standbyAllowed ? (showOrder ? STANDBY.ledeOfficer : STANDBY.ledeMember) : (showOrder ? STANDBY.ledeOffOfficer : STANDBY.ledeOffMember)}</p>
      {rows.length === 0 && <p className="pt-1 text-sm text-fg-3">{STANDBY.empty}</p>}
      {groups.map((group) => {
        const List = showOrder ? 'ol' : 'ul';
        return (
          <div key={group.role} className="flex flex-col pt-2">
            <h3 className="flex items-baseline gap-2 text-small font-semibold text-fg-2">
              {group.role === 'none' ? ROSTER.noRole : COMPOSITION_LABELS[group.role]}
              <span className="tabular text-fg-3">{group.rows.length}</span>
            </h3>
            <List className="divide-y divide-line-faint">
              {group.rows.map((row, index) => {
                const color = row.wowClass ? CLASS_COLORS[row.wowClass].onInk : undefined;
                // With Manage on the answer shows once, in its select below.
                const facts = [row.response && !manage ? ANSWER_LABEL[row.response] : '', row.rank === 'SOCIAL' ? STANDBY.social : ''].filter(Boolean).join(' · ');
                return (
                  <li key={row.userId} className={cn('flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1', manage ? 'py-5' : 'py-2', row.userId === me && 'bg-teal-wash')}>
                    {showOrder && (
                      <span className="tabular w-5 shrink-0 text-right text-sm font-semibold text-fg-3">
                        <span className="sr-only">{STANDBY.place(index + 1)}</span>
                        <span aria-hidden>{index + 1}</span>
                      </span>
                    )}
                    <ClassAvatar name={row.name} wowClass={row.wowClass} />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="flex flex-wrap items-center gap-x-2">
                        <span className="text-[15px] font-semibold [overflow-wrap:anywhere]" style={{ color }}>{row.name}</span>
                        {row.userId === me && <span className="text-small text-fg-3">{ROSTER.you}</span>}
                      </span>
                      <span className="text-small text-fg-3 [overflow-wrap:anywhere]"><RowMeta row={row} /></span>
                      {facts && <span className={cn('text-small font-semibold', row.response ? ANSWER_TONE[row.response] : '')}>{facts}</span>}
                    </div>
                    {/* The actions line below is full, so Remove sits at the end of the name line. */}
                    {remove && on && <RemoveSignup raidId={raidId} row={row} info={remove} linked={linked} startsAt={startsAt} />}
                    {manage && (
                      <div className="flex basis-full items-center gap-2">
                        <AnswerFor raidId={raidId} userId={row.userId} name={row.name} current={row.response} className="min-w-0 flex-1" linked={linked} startsAt={startsAt} />
                        {canChangeBringing(row) ? <ChangeBringing raidId={raidId} row={row} mine={row.userId === me} /> : <span aria-hidden className="w-[92px] shrink-0" />}
                        <Button variant="secondary" size="sm" className="shrink-0" loading={moving === row.userId} onClick={() => moveToRoster(row)}>
                          {STANDBY.moveToRoster}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </List>
          </div>
        );
      })}
    </section>
  );
}
