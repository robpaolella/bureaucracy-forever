'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, ClassAvatar, useToast } from '@/components/ui';
import { cn } from '@/lib/cn';
import { CLASS_COLORS, COMPOSITION_LABELS } from '@/lib/design/class-colors';
import { raidRowMeta } from '@/lib/roster-level';
import { standbyByRole, type DetailRow } from '@/lib/raid-detail';
import { SAVE_FAILED } from '@/content/calendar';
import { ANSWER_LABEL, ROSTER, STANDBY, UNKNOWN_MAIN } from '@/content/raid';
import { AnswerFor } from './AnswerFor';
import { useManageSignups } from './ManageSignups';

type Props = {
  raidId: string;
  rows: DetailRow[];
  /** Officers see each role's line in order, numbered; members see names alphabetically and no order (SYNC-SPEC §7). */
  showOrder: boolean;
  /** Officers can move someone onto the roster or answer for them while the raid is open, once Manage sign-ups is on. */
  officer: boolean;
  /** The viewer's own row is tinted and marked "(you)". */
  me?: string;
};

const ANSWER_TONE: Record<string, string> = { accept: 'text-ok', tentative: 'text-warn', absent: 'text-stop' };

/** Stand-by (SYNC-SPEC §3, §9.5): members signed up but not in a slot, by role, with "Move to roster" for officers. */
export function StandbyCard({ raidId, rows, showOrder, officer, me }: Props) {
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
      <p className="text-small text-fg-3">{showOrder ? STANDBY.ledeOfficer : STANDBY.ledeMember}</p>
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
                const meta = row.wowClass ? raidRowMeta([row.character, CLASS_COLORS[row.wowClass].label, row.spec], row.level) : UNKNOWN_MAIN;
                const facts = [row.response ? ANSWER_LABEL[row.response] : '', row.rank === 'SOCIAL' ? STANDBY.social : ''].filter(Boolean).join(' · ');
                return (
                  <li key={row.userId} className={cn('flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2', row.userId === me && 'bg-teal-wash')}>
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
                      <span className="text-small text-fg-3 [overflow-wrap:anywhere]">{meta}</span>
                      <span className={cn('text-small font-semibold', row.response ? ANSWER_TONE[row.response] : '')}>{facts}</span>
                    </div>
                    {manage && (
                      <>
                        <Button variant="secondary" size="sm" className="shrink-0" loading={moving === row.userId} onClick={() => moveToRoster(row)}>
                          {STANDBY.moveToRoster}
                        </Button>
                        <div className="basis-full pl-9">
                          <AnswerFor raidId={raidId} userId={row.userId} name={row.name} current={row.response} />
                        </div>
                      </>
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
