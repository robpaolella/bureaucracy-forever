'use client';

import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import { Button, ButtonLink, Field, Modal, Sheet, Textarea, Toggle, useToast } from '@/components/ui';
import { lockOffsetMinutes, raidToInput, type RaidCard, type RaidInput, type RaidTemplateOption } from '@/lib/raids';
import { cn } from '@/lib/cn';
import { GUILD_TIMEZONE } from '@/lib/config';
import { titleBase } from '@/lib/series';
import { WEEKDAY_NAMES, zonedParts } from '@/lib/time';
import { SAVE_FAILED } from '@/content/calendar';
import { OFFICER_ACTIONS, RAID_TOASTS } from '@/content/raid';
import { useManageSignups } from './ManageSignups';
import { RaidForm } from './RaidForm';

type LinkedEditResult = {
  raidId: string;
  startsAt: string;
  outcome: 'saved' | 'unchanged' | 'skipped';
  message: string | null;
};

const weekday = (startsAt: string) => new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: GUILD_TIMEZONE }).format(new Date(startsAt));

/** The PATCH reply is authoritative: without results no shared field changed. */
export function linkedEditToast(name: string, startsAt: string, results?: LinkedEditResult[]) {
  if (!results?.length) return { title: RAID_TOASTS.editedThisNight(name, weekday(startsAt)) };
  const skipped = results.find((result) => result.outcome === 'skipped');
  if (!skipped && results.length === 2) return { title: RAID_TOASTS.editedBothNights(name) };
  const saved = results.find((result) => result.outcome !== 'skipped');
  return { title: RAID_TOASTS.editedThisNight(name, weekday(saved?.startsAt ?? startsAt)), ...(skipped?.message ? { detail: skipped.message } : {}) };
}

type Props = {
  raid: RaidCard;
  /** A finished raid is history: nothing here changes it. */
  past: boolean;
  /** The #raid-signups thread, once the bot has posted the raid. */
  threadUrl: string | null;
  /** Generated from a weekly series: deleting it skips that week. */
  fromSeries: boolean;
  /** The raid's own template, once it has one; it cannot be changed. */
  template: { id: string; name: string } | null;
  /** Active templates, for an older raid that has none yet. */
  templates: RaidTemplateOption[];
  /** Loot is on, so Edit shows the Reserves allowed switch. */
  lootOn: boolean;
  openUntilStart?: boolean;
  /** Manage sign-ups is offered: until the raid is marked done, past its end, when only "Remove" is left. Defaults to the raid not having ended. */
  manageable?: boolean;
  /** Reserves each picking member holds, for the count field's "N hold 3" line. */
  reserveHolds?: readonly number[];
};

async function patchRaid(id: string, body: unknown): Promise<Response> {
  return fetch(`/api/raids/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin' });
}

/** The route's own message for a 400 or 409 (a finished raid, a cancelled one); the generic line otherwise. */
async function failureMessage(res: Response): Promise<string> {
  if (res.status !== 400 && res.status !== 409) return SAVE_FAILED;
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? SAVE_FAILED;
}

/**
 * The officer row at the top of the sign-up column (docs/04 § Raid detail): Edit raid,
 * the link to the Discord thread once the bot has posted it, Cancel raid with a reason
 * (SYNC-SPEC §9.5), and answering for someone who has no row yet, which the route records
 * as `setBy`. Edit opens the schedule form prefilled; Cancel asks first and can be undone
 * with Restore; Delete removes the raid for good, quietly. On phones the row collapses
 * into one button that opens a sheet.
 */
/** "Thursday Onyxia's Lair: Key Run": the weekday in guild time and the title as the planner names the series. */
export function seriesNameFor(startsAt: string, template: { name: string } | null, raid: { name: string; titleAddition?: string | null }): string {
  return `${WEEKDAY_NAMES[zonedParts(new Date(startsAt), GUILD_TIMEZONE).weekday]} ${template ? titleBase(template.name, raid.titleAddition ?? null) : raid.name}`;
}

export function OfficerActions({ raid, past, threadUrl, fromSeries, template, templates, lootOn, openUntilStart, manageable, reserveHolds }: Props) {
  const router = useRouter();
  const setToast = useToast();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const { on: managing, setOn: setManaging } = useManageSignups();
  const canManage = manageable ?? (!past && !raid.cancelled);
  const sheetId = useId();
  const reasonId = useId();

  async function saveEdit(input: RaidInput, coreScope?: 'this' | 'future', scope?: 'both' | 'this'): Promise<string | null> {
    try {
      const res = await patchRaid(raid.id, { ...input, ...(coreScope ? { coreScope } : {}), ...(scope ? { scope } : {}) });
      if (!res.ok) return failureMessage(res);
      const saved = (await res.json().catch(() => null)) as { name?: string; startsAt?: string; results?: LinkedEditResult[] } | null;
      setEditing(false);
      setToast({ tone: 'ok', ...(scope ? linkedEditToast(saved?.name ?? raid.name, saved?.startsAt ?? raid.startsAt, saved?.results) : { title: RAID_TOASTS.edited(saved?.name ?? raid.name) }) });
      router.refresh();
      return null;
    } catch {
      return SAVE_FAILED;
    }
  }

  async function setCancelled(cancelled: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      const res = await patchRaid(raid.id, cancelled ? { cancelled, reason: reason.trim() } : { cancelled });
      if (!res.ok) {
        setConfirming(false);
        setToast({ tone: 'stop', title: await failureMessage(res) });
        return;
      }
      setConfirming(false);
      setOpen(false);
      setReason('');
      setToast({ tone: 'ok', title: cancelled ? RAID_TOASTS.cancelled(raid.name) : RAID_TOASTS.restored(raid.name) });
      router.refresh();
    } catch {
      setToast({ tone: 'stop', title: SAVE_FAILED });
    } finally {
      setBusy(false);
    }
  }

  async function deleteRaid() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/raids/${raid.id}`, { method: 'DELETE', credentials: 'same-origin' });
      // 404: someone else deleted it first, which is the outcome asked for.
      if (!res.ok && res.status !== 404) {
        setDeleting(false);
        setToast({ tone: 'stop', title: await failureMessage(res) });
        return;
      }
      router.replace('/members/calendar');
      router.refresh();
    } catch {
      setToast({ tone: 'stop', title: SAVE_FAILED });
    } finally {
      setBusy(false);
    }
  }

  /** The row of buttons. In the phone sheet the switch leads, with its hint; inline it sits at the right end. */
  const renderContent = (inSheet: boolean) => (
    <div className="flex flex-col gap-4">
      {canManage && inSheet && (
        <Toggle
          label={
            <span className="flex flex-col">
              <span className="font-semibold text-fg">{OFFICER_ACTIONS.manage}</span>
              <span className="text-small text-fg-3">{past ? OFFICER_ACTIONS.manageHintEnded : OFFICER_ACTIONS.manageHint}</span>
            </span>
          }
          checked={managing}
          onChange={setManaging}
          className="border-b border-line-faint pb-3"
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={past || raid.cancelled}
            title={past ? OFFICER_ACTIONS.finished : raid.cancelled ? OFFICER_ACTIONS.restoreFirst : undefined}
            onClick={() => {
              setOpen(false);
              setEditing(true);
            }}
          >
            {OFFICER_ACTIONS.edit}
          </Button>
          {threadUrl ? (
            <ButtonLink href={threadUrl} variant="secondary" size="sm" target="_blank" rel="noreferrer">
              {OFFICER_ACTIONS.openThread}
            </ButtonLink>
          ) : (
            <Button variant="secondary" size="sm" disabled title={OFFICER_ACTIONS.notPostedHint}>
              {OFFICER_ACTIONS.notPosted}
            </Button>
          )}
          {raid.cancelled ? (
            <Button variant="secondary" size="sm" disabled={past} title={past ? OFFICER_ACTIONS.finished : undefined} loading={busy} onClick={() => setCancelled(false)}>
              {OFFICER_ACTIONS.restore}
            </Button>
          ) : (
            <Button
              variant="danger"
              size="sm"
              disabled={past}
              title={past ? OFFICER_ACTIONS.finished : undefined}
              onClick={() => {
                setOpen(false);
                setConfirming(true);
              }}
            >
              {OFFICER_ACTIONS.cancel}
            </Button>
          )}
          <Button
            variant="danger"
            size="sm"
            onClick={() => {
              setOpen(false);
              setDeleting(true);
            }}
          >
            {OFFICER_ACTIONS.delete}
          </Button>
        </div>
      {canManage && !inSheet && <Toggle label={<span className="whitespace-nowrap font-semibold text-fg">{OFFICER_ACTIONS.manage}</span>} checked={managing} onChange={setManaging} />}
      </div>
    </div>
  );

  return (
    <section aria-label={OFFICER_ACTIONS.heading} className="rounded-card border border-line bg-ink-850 p-4">
      <div className="hidden md:block">{renderContent(false)}</div>
      <div className="md:hidden">
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-controls={sheetId} aria-expanded={open} className={cn('w-full', canManage && managing && 'border-teal-dim')}>
          {canManage && managing ? OFFICER_ACTIONS.headingManaging : OFFICER_ACTIONS.heading}
        </Button>
        <Sheet id={sheetId} open={open} onClose={() => setOpen(false)} title={OFFICER_ACTIONS.heading}>
          {renderContent(true)}
        </Sheet>
      </div>

      <Modal open={editing} onClose={() => setEditing(false)} title={OFFICER_ACTIONS.editTitle}>
        {editing && <RaidForm raidId={raid.id} seriesName={fromSeries ? seriesNameFor(raid.startsAt, template, raid) : undefined} linked={raid.linked} reserveHolds={reserveHolds} reservesPair={raid.linked ? (raid.sharedReserves ? 'shared' : 'older') : null} initial={raidToInput({ ...raid, templateId: template?.id })} templates={template ? [{ ...template, durationMin: raid.durationMin, requirements: raid.requirements }] : templates} templateLocked={template !== null} lootOn={lootOn} openUntilStart={openUntilStart} lockMinutes={raid.locksAt ? lockOffsetMinutes(new Date(raid.startsAt), new Date(raid.locksAt)) : undefined} submitLabel={OFFICER_ACTIONS.save} onSubmit={saveEdit} onCancel={() => setEditing(false)} />}
      </Modal>

      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        title={OFFICER_ACTIONS.cancelTitle}
        actions={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {OFFICER_ACTIONS.keep}
            </Button>
            <Button variant="danger" loading={busy} onClick={() => setCancelled(true)}>
              {OFFICER_ACTIONS.cancelConfirm}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <p>{OFFICER_ACTIONS.cancelBody}</p>
          <Field label={OFFICER_ACTIONS.cancelReason} hint={OFFICER_ACTIONS.cancelReasonHint} id={reasonId}>
            <Textarea id={reasonId} rows={2} maxLength={500} value={reason} placeholder={OFFICER_ACTIONS.cancelReasonPlaceholder} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
      </Modal>

      <Modal
        open={deleting}
        onClose={() => setDeleting(false)}
        title={OFFICER_ACTIONS.deleteTitle}
        actions={
          <>
            <Button variant="ghost" onClick={() => setDeleting(false)}>
              {OFFICER_ACTIONS.keep}
            </Button>
            <Button variant="danger" loading={busy} onClick={deleteRaid}>
              {OFFICER_ACTIONS.deleteConfirm}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p>{OFFICER_ACTIONS.deleteBody}</p>
          {fromSeries && <p className="text-fg-3">{OFFICER_ACTIONS.deleteSeries}</p>}
        </div>
      </Modal>
    </section>
  );
}
