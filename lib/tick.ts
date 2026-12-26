import 'server-only';

import { db } from '@/lib/db';
import { Prisma } from '@/lib/generated/prisma/client';
import { coreCandidates } from '@/lib/core-list';
import { enqueue } from '@/lib/outbox';
import { lockRaidSlots } from '@/lib/character-switch';
import { settleSignups } from '@/lib/signup-fill';
import { locksAtFor, parseRequirements } from '@/lib/raids';
import { fitTitleAddition, instanceName, isRosterRank, missingOccurrences, occurrences } from '@/lib/series';
import { trialCheckInDue } from '@/lib/rank-rules';
import { applicationReminderDue, dueForClose, dueForLock, dueForPost, HOUR_MS, interviewDone, interviewExpired, interviewHeadsUpDue, interviewReminderDue, joinNoticeDue, pacificDay, proposalLapsed, reminderActivityTime, coreReminderDue, dueForLockIn, lockInAt, INTERVIEW_JOIN_EARLY_MS, INTERVIEW_JOIN_LATE_MS } from '@/lib/tick-rules';
import { lootEnabled } from '@/lib/flags';
import { reserveLockMinutes, reservesLockAt } from '@/lib/loot-rules';
import { DIGEST_ORDER, DIGEST_SELECT, digestKey, digestPayload, digestUsers, digestWindow } from '@/lib/interview-digest';
import { refreshCharacterLevels } from '@/lib/character-level-refresh';
import { lockInRaid, unansweredCore } from '@/lib/core-lockin';
import { reserveReminderDue, reserveReminderRecipients } from '@/lib/reserve-reminder';
import { queueClosingPost } from '@/lib/officer-thread';
import { postPingFor } from '@/lib/post-ping';
import { lockReserveTier } from '@/lib/loot-blocks';
import { loadPair, pairRaidIds } from '@/lib/reserve-pair';
import { queueLinkedPostUpdate } from '@/lib/raid-link-outbox';
import { WORKER_BUDGET_MS, runLootWorker } from '@/lib/loot-worker';

const RECONCILE_MARKER = 'tick:reconcile';
/** DONE and FAILED jobs and idempotency keys older than this are trimmed by the hourly reconcile. */
export const RETENTION_DAYS = 14;

export type TickCounts = {
  generated: number;
  rosterAdded: number;
  rosterRemoved: number;
  posted: number;
  coreReminded: number;
  lockedIn: number;
  reservesReminded: number;
  locked: number;
  closed: number;
  trialsRaised: number;
  interviewsReminded: number;
  interviewsExpired: number;
  interviewsHeadsUp: number;
  interviewsLapsed: number;
  interviewsDone: number;
  interviewDigests: number;
  remindersQueued: number;
  reconciled: number;
  levelsRefreshed: number;
  lootItemsAdded: number;
};

/** Users on the roster (SYNC-SPEC §3): in the guild with rank RAIDER, RAID_LEAD, TRIAL or OFFICER. Rank alone decides; a main is not required. */
export async function rosterUserIds(): Promise<string[]> {
  const users = await db.user.findMany({ where: { inGuild: true }, select: { id: true, rank: true } });
  return users.filter((u) => isRosterRank(u.rank)).map((u) => u.id);
}

/**
 * Capture the main when an unanswered roster sign-up is first created. Callers pass only core
 * members: a raid lists someone who hasn't answered only if they are core on it (SYNC-SPEC §14).
 */
export async function rosterSignups(userIds: string[]) {
  const mains = await db.character.findMany({ where: { userId: { in: userIds }, isMain: true }, select: { id: true, userId: true } });
  const byUser = new Map(mains.map((c) => [c.userId, c.id]));
  return userIds.map((userId) => ({ userId, characterId: byUser.get(userId) ?? null, standing: 'ROSTER' as const, source: 'WEB' as const }));
}

/**
 * §6 step 1: create the missing instances of every active series (or of one series) with
 * the roster on each. Dates that already have a raid for the series are skipped, so a moved
 * instance is not regenerated beside itself. The (seriesId, startsAt) unique index makes a
 * concurrent run (an officer saving a series while the bot's tick runs) lose quietly.
 */
export async function generateInstances(now: Date, roster: string[], seriesId?: string): Promise<number> {
  let generated = 0;
  const seriesList = await db.raidSeries.findMany({ where: { id: seriesId, active: true, template: { active: true } }, include: { template: true, raids: { select: { startsAt: true } }, core: { select: { characterId: true } } } });
  for (const s of seriesList) {
    // A core member who can no longer sign up (left the guild, now view-only) is left off the new raid's list.
    const core = (await coreCandidates(db, s.core.map((c) => c.characterId))).filter((c) => c.canSignUp);
    const coreIds = new Set(core.map((c) => c.userId));
    const addition = fitTitleAddition(s.template.name, s.titleAddition);
    const wanted = occurrences({ weekday: s.weekday, startTime: s.startTime, horizonWeeks: s.horizonWeeks }, now);
    for (const startsAt of missingOccurrences(wanted, s.raids.map((r) => r.startsAt), s.skippedDates)) {
      try {
        await db.raid.create({
          data: {
            name: instanceName(s.template.name, startsAt, addition),
            titleAddition: addition,
            startsAt,
            locksAt: locksAtFor(startsAt, s.lockMinutesBefore),
            durationMin: s.durationMin,
            notes: s.notes,
            requirements: parseRequirements(s.template.requirements) as unknown as Prisma.InputJsonValue,
            templateId: s.templateId,
            lockInHours: s.lockInHours,
            reserveCount: s.reserveCount,
            seriesId: s.id,
            core: { create: core.map((c) => ({ characterId: c.id, userId: c.userId })) },
            signups: { create: await rosterSignups(roster.filter((id) => coreIds.has(id))) },
          },
        });
        generated += 1;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }
  return generated;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'P2002';
}

/**
 * SYNC-SPEC §6. Called by the bot every 60 s; every step is idempotent and bounded, so a
 * missed or doubled tick changes nothing but timing.
 */
export async function runTick(now = new Date()): Promise<TickCounts> {
  const counts: TickCounts = { generated: 0, rosterAdded: 0, rosterRemoved: 0, posted: 0, coreReminded: 0, lockedIn: 0, reservesReminded: 0, locked: 0, closed: 0, trialsRaised: 0, interviewsReminded: 0, interviewsExpired: 0, interviewsHeadsUp: 0, interviewsLapsed: 0, interviewsDone: 0, interviewDigests: 0, remindersQueued: 0, reconciled: 0, levelsRefreshed: 0, lootItemsAdded: 0 };
  const tickStartedAt = Date.now();
  const roster = await rosterUserIds();

  // 1. Generate instances for every active series.
  counts.generated = await generateInstances(now, roster);

  // 1b. Roster changes: give every core member on a future SCHEDULED raid an unanswered row, and
  // drop the unanswered rows of anyone who isn't core on it (or left the roster). Answered rows,
  // rows an officer moved and a released core member's row are kept.
  const future = await db.raid.findMany({ where: { status: 'SCHEDULED', startsAt: { gt: now } }, select: { id: true, core: { select: { userId: true } }, signups: { select: { userId: true, response: true, standing: true, movedOffAt: true } } } });
  const rosterSet = new Set(roster);
  for (const raid of future) {
    const coreIds = new Set(raid.core.map((c) => c.userId));
    const have = new Set(raid.signups.map((s) => s.userId));
    if (roster.some((u) => coreIds.has(u) && !have.has(u))) {
      // Read again under the slot lock an officer's Remove takes, so a member removed since the read gets no row (#757).
      counts.rosterAdded += await db.$transaction(async (tx) => {
        await lockRaidSlots(tx, raid.id);
        const core = new Set((await tx.raidCore.findMany({ where: { raidId: raid.id }, select: { userId: true } })).map((c) => c.userId));
        const signedUp = new Set((await tx.signup.findMany({ where: { raidId: raid.id }, select: { userId: true } })).map((s) => s.userId));
        const missing = roster.filter((u) => core.has(u) && !signedUp.has(u));
        if (missing.length > 0) await tx.signup.createMany({ data: (await rosterSignups(missing)).map((signup) => ({ raidId: raid.id, ...signup })), skipDuplicates: true });
        return missing.length;
      }, { isolationLevel: 'ReadCommitted' });
    }
    const gone = raid.signups.filter((s) => s.standing === 'ROSTER' && s.response === null && s.movedOffAt === null && (!rosterSet.has(s.userId) || !coreIds.has(s.userId))).map((s) => s.userId);
    if (gone.length > 0) {
      const removed = await db.signup.deleteMany({ where: { raidId: raid.id, userId: { in: gone }, response: null, movedOffAt: null } });
      counts.rosterRemoved += removed.count;
    }
  }
  // Members who left the guild still holding a slot or an active core hold in a raid not yet
  // started (a missed sync): the slot goes to stand-by with the answer kept, the hold ends
  // (LEFT_GUILD), and both fill (SYNC-SPEC §7). Each member is settled once.
  const notStarted = { startsAt: { gt: now }, cancelledAt: null, status: { in: ['SCHEDULED' as const, 'LOCKED' as const] } };
  const leftHolding = await db.user.findMany({
    where: { inGuild: false, OR: [
      { signups: { some: { standing: 'ROSTER', response: { in: ['ACCEPT', 'TENTATIVE'] }, raid: notStarted } } },
      { raidCore: { some: { releasedAt: null, raid: notStarted } } },
    ] },
    select: { id: true },
  });
  for (const { id: userId } of leftHolding) await db.$transaction((tx) => settleSignups(tx, [userId], async () => {}, { now }));

  // 2–5. Post, core reminders, lock-in, lock, close. One pass over the raids that are not finished.
  const live = await db.raid.findMany({
    where: { status: { in: ['SCHEDULED', 'LOCKED'] } },
    orderBy: { startsAt: 'asc' },
    select: { id: true, status: true, startsAt: true, durationMin: true, locksAt: true, postedAt: true, lockInHours: true, lockedInAt: true, coreRemind48At: true, coreRemind24At: true, discordThreadId: true, officerThreadId: true, series: { select: { postAheadDays: true } } },
  });
  for (const raid of live) {
    const postAheadDays = raid.series?.postAheadDays ?? 14;
    if (dueForPost(raid, now, postAheadDays)) {
      // Who the post pings is decided here, once, with postedAt (#808). Under the slot lock an officer's
      // edit and core list change take, read again, so the decision sees the slots and core list as
      // they are; an overlapping tick finds postedAt set and neither posts nor decides again.
      const posted = await db.$transaction(async (tx) => {
        const linkSelect = { firstNight: { select: { id: true } }, followUp: { select: { id: true } } } as const;
        const discovered = await tx.raid.findUnique({ where: { id: raid.id }, select: linkSelect });
        const partnerId = (discovered?.firstNight ?? discovered?.followUp)?.id;
        for (const id of [raid.id, ...(partnerId ? [partnerId] : [])].sort()) {
          try { await lockRaidSlots(tx, id); } catch (error) {
            // A deletion after discovery can remove either night; re-read below decides alone or skips.
            if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') throw error;
          }
        }
        const fresh = await tx.raid.findUnique({ where: { id: raid.id }, select: { status: true, startsAt: true, postedAt: true, requirements: true, ...linkSelect } });
        if (!fresh || !dueForPost({ ...raid, ...fresh }, now, postAheadDays)) return false;
        const currentPartner = (fresh.firstNight ?? fresh.followUp)?.id;
        const other = currentPartner && currentPartner === partnerId
          ? await tx.raid.findUnique({ where: { id: currentPartner }, select: { id: true, cancelledAt: true, postedAt: true, postPingAlone: true, requirements: true } })
          : null;
        let postPing: 'RAIDER' | 'CORE' | 'NONE';
        const postPingAlone = !!other && (!!other.cancelledAt || (!!other.postedAt && other.postPingAlone));
        if (other && !other.cancelledAt && other.postedAt && !other.postPingAlone) {
          postPing = 'NONE';
        } else {
          postPing = await postPingFor(tx, raid.id, fresh.requirements);
          if (other && !postPingAlone && await postPingFor(tx, other.id, other.requirements) !== 'CORE') postPing = 'RAIDER';
        }
        const { count } = await tx.raid.updateMany({ where: { id: raid.id, postedAt: null }, data: { postedAt: now, postPing, postPingAlone } });
        if (count === 0) return false;
        // A raid created inside the window is posted at the bottom and marked late (§8).
        const late = fresh.startsAt.getTime() - now.getTime() < (postAheadDays - 1) * 24 * HOUR_MS;
        await enqueue('raid.post', { raidId: raid.id, late }, tx);
        return true;
      }, { isolationLevel: 'ReadCommitted' });
      if (posted) counts.posted += 1;
    }
    // 3a. Core reminders, 48 and 24 hours before lock-in, conditional on the raid as read.
    const reminder = coreReminderDue(raid, now);
    if (reminder) {
      const sent = await db.$transaction(async (tx) => {
        const { count } = await tx.raid.updateMany({
          where: { id: raid.id, status: 'SCHEDULED', lockedInAt: null, startsAt: raid.startsAt, lockInHours: raid.lockInHours, coreRemind24At: null, ...(reminder === 48 ? { coreRemind48At: null } : {}) },
          // The 24-hour reminder also marks the 48, so a missed one is never sent late.
          data: reminder === 24 ? { coreRemind24At: now, coreRemind48At: raid.coreRemind48At ?? now } : { coreRemind48At: now },
        });
        if (count === 0) return false;
        const members = await unansweredCore(tx, raid.id);
        if (members.length === 0) return false;
        await enqueue('raid.core.remind', { raidId: raid.id, members, hours: reminder, lockInAt: lockInAt(raid).toISOString() }, tx);
        return true;
      });
      if (sent) counts.coreReminded += 1;
    }
    // 3b. Lock-in, before the lock.
    if (dueForLockIn(raid, now) && (await lockInRaid(raid, now))) {
      raid.lockedInAt = now;
      counts.lockedIn += 1;
    }
    if (dueForLock(raid, now)) {
      // Checked again as it writes: an edit may have reopened the raid since it was read.
      const locked = await db.$transaction(async (tx) => {
        const { count } = await tx.raid.updateMany({ where: { id: raid.id, status: 'SCHEDULED', locksAt: { lte: now } }, data: { status: 'LOCKED', lockedAt: now } });
        if (count > 0) {
          if (raid.discordThreadId) await enqueue('raid.lock', { raidId: raid.id }, tx);
          await queueLinkedPostUpdate(tx, raid.id);
        }
        return count > 0;
      });
      if (locked) {
        raid.status = 'LOCKED';
        counts.locked += 1;
      }
    }
    if (dueForClose(raid, now)) {
      // Conditional on the status read, so an overlapping tick closes it and queues its jobs once.
      const closed = await db.$transaction(async (tx) => {
        const { count } = await tx.raid.updateMany({ where: { id: raid.id, status: 'LOCKED' }, data: { status: 'DONE' } });
        if (count === 0) return false;
        if (raid.discordThreadId) await enqueue('raid.close', { raidId: raid.id }, tx);
        await queueLinkedPostUpdate(tx, raid.id);
        await queueClosingPost(tx, raid, 'finished');
        return true;
      });
      if (closed) counts.closed += 1;
    }
  }

  // Reserve reminders use their own lock, not the configurable sign-up lock, and skip raids with reserves off.
  if (lootEnabled()) {
    const lockGap = reserveLockMinutes();
    const candidates = await db.raid.findMany({
      where: {
        status: { in: ['SCHEDULED', 'LOCKED'] }, postedAt: { not: null }, remindReservesAt: null, reservesAllowed: true,
        startsAt: { gt: new Date(now.getTime() + lockGap * 60_000), lte: new Date(now.getTime() + (lockGap + 120) * 60_000) },
        template: { lootBosses: { some: { entries: { some: {} } } } },
      },
      select: { id: true, status: true, startsAt: true, postedAt: true, remindReservesAt: true },
    });
    for (const raid of candidates) {
      if (!reserveReminderDue(raid, now, true, true)) continue;
      const sent = await db.$transaction(async (tx) => {
        // The tier, then the pair's rows in id order, as linked edits take them; the pair, its count and its cancellations are read under them.
        const linked = await tx.raid.findUnique({ where: { id: raid.id }, select: { templateId: true, firstNightId: true, followUp: { select: { id: true } } } });
        if (linked?.templateId) await lockReserveTier(tx, linked.templateId);
        for (const id of [raid.id, linked?.firstNightId ?? linked?.followUp?.id].filter((v): v is string => !!v).sort()) await tx.$queryRaw`SELECT id FROM "Raid" WHERE id = ${id} FOR NO KEY UPDATE`;
        // One reminder per shared pair, from the night its lock counts from; older pairs and single raids remind per raid.
        const pair = await loadPair(raid.id, tx);
        if (!pair || !pair.reservesAllowed || (pair.shared && pair.lockNight.id !== raid.id)) return false;
        const marked = await tx.raid.updateMany({
          where: { id: raid.id, remindReservesAt: null, reservesAllowed: true, status: { in: ['SCHEDULED', 'LOCKED'] }, startsAt: raid.startsAt },
          data: { remindReservesAt: now },
        });
        if (marked.count === 0) return false;
        const ids = pairRaidIds(pair);
        if (ids.length > 1) await tx.raid.updateMany({ where: { id: { in: ids }, remindReservesAt: null }, data: { remindReservesAt: now } });
        // A cancelled night keeps its sign-ups, but its roster is not the one the reminder names.
        const signups = await tx.signup.findMany({ where: { raidId: { in: pair.nights.filter((n) => n.cancelledAt === null).map((n) => n.id) } }, select: { userId: true, response: true, standing: true, user: { select: { discordId: true, rank: true, characters: { select: { id: true } } } } } });
        const reserves = await tx.reserve.findMany({ where: { raidId: pair.homeId }, select: { userId: true, kind: true } });
        const discordIds = reserveReminderRecipients(signups, reserves, pair.reserveCount);
        if (discordIds.length === 0) return false;
        await enqueue('raid.reserves.remind', { raidId: raid.id, discordIds, reservesLockAt: reservesLockAt(raid.startsAt).toISOString() }, tx);
        return true;
      });
      if (sent) counts.reservesReminded += 1;
    }
  }

  // 7b. Trials: two weeks in (or when an extension runs out), the bot asks officers in
  // #officers to promote or extend, answered through POST /members/:discordId/trial (SYNC-SPEC §3).
  const trials = await db.user.findMany({ where: { rank: 'TRIAL', inGuild: true, trialStartedAt: { not: null }, trialNudgedAt: null }, select: { id: true, discordId: true, rank: true, discordName: true, trialStartedAt: true, trialNudgedAt: true, trialCheckInAt: true } });
  for (const t of trials) {
    const startedAt = t.trialStartedAt;
    if (!startedAt || !trialCheckInDue(t, now)) continue;
    // Conditional on the row as read: an Extend or a rank change that landed since then wins,
    // and an overlapping tick cannot queue the same check-in twice.
    const raised = await db.$transaction(async (tx) => {
      const marked = await tx.user.updateMany({ where: { id: t.id, rank: 'TRIAL', trialNudgedAt: null, trialCheckInAt: t.trialCheckInAt }, data: { trialNudgedAt: now } });
      if (marked.count === 0) return false;
      await enqueue('trial.checkin', { userId: t.id, discordId: t.discordId, name: t.discordName, startedAt: startedAt.toISOString(), extended: t.trialCheckInAt !== null }, tx);
      return true;
    });
    if (raised) counts.trialsRaised += 1;
  }

  // 9–13. Interview timers. Each is one conditional update on the status and the field that
  // makes it due, with its job in the same transaction, so overlapping ticks do it once.
  const interviews = await db.interview.findMany({
    where: { activeKey: { not: null } },
    select: { id: true, applicationId: true, status: true, requestedAt: true, proposedStart: true, bookedStart: true, bookedAt: true, remindedAt: true, headsUpAt: true, joinedNotifiedAt: true },
  });
  const ended = { activeKey: null, endedAt: now };
  for (const i of interviews) {
    const job = { applicationId: i.applicationId, interviewId: i.id };
    if (interviewReminderDue(i, now)) {
      const sent = await db.$transaction(async (tx) => {
        // The booking token too, so a booking changed since the read (even back to the same start) is not marked.
        const marked = await tx.interview.updateMany({ where: { id: i.id, status: 'BOOKED', remindedAt: null, bookedStart: i.bookedStart, bookedAt: i.bookedAt }, data: { remindedAt: now } });
        if (marked.count === 0) return false;
        await enqueue('interview.remind', { ...job, startsAt: i.bookedStart?.toISOString(), bookedAt: i.bookedAt?.toISOString() }, tx);
        return true;
      });
      if (sent) counts.interviewsReminded += 1;
    }
    if (interviewExpired(i, now)) {
      const won = await db.$transaction(async (tx) => {
        const marked = await tx.interview.updateMany({ where: { id: i.id, status: i.status }, data: { status: 'NO_TIME', endReason: 'EXPIRED', ...ended } });
        if (marked.count === 0) return false;
        await enqueue('interview.ended', { ...job, outcome: 'expired' }, tx);
        return true;
      });
      if (won) { counts.interviewsExpired += 1; i.status = 'NO_TIME'; }
    }
    if (interviewHeadsUpDue(i, now)) {
      const sent = await db.$transaction(async (tx) => {
        const marked = await tx.interview.updateMany({ where: { id: i.id, status: 'AWAITING_TIMES', headsUpAt: null }, data: { headsUpAt: now } });
        if (marked.count === 0) return false;
        await enqueue('interview.headsup', job, tx);
        return true;
      });
      if (sent) counts.interviewsHeadsUp += 1;
    }
    if (proposalLapsed(i, now)) {
      const won = await db.$transaction(async (tx) => {
        const marked = await tx.interview.updateMany({ where: { id: i.id, status: 'PROPOSED', proposedStart: i.proposedStart }, data: { status: 'NO_TIME', endReason: 'PROPOSAL_LAPSED', ...ended } });
        if (marked.count === 0) return false;
        await enqueue('interview.ended', { ...job, outcome: 'lapsed' }, tx);
        return true;
      });
      if (won) counts.interviewsLapsed += 1;
    }
    if (interviewDone(i, now)) {
      const marked = await db.interview.updateMany({ where: { id: i.id, status: 'BOOKED', bookedStart: i.bookedStart }, data: { status: 'DONE', ...ended } });
      if (marked.count > 0) counts.interviewsDone += 1;
    }
  }

  // 15. Morning interview digest: once per guild date, on the first tick at or after 08:00. The
  // BotRequest row for the date is created first in the transaction, so an overlapping tick
  // hits the primary key (P2002), rolls back and enqueues nothing. With nothing to list the
  // date is still recorded, so later ticks skip the query.
  const digest = digestWindow(now);
  if (digest && !(await db.botRequest.findUnique({ where: { key: digestKey(digest.date) }, select: { key: true } }))) {
    try {
      const sent = await db.$transaction(async (tx) => {
        await tx.botRequest.create({ data: { key: digestKey(digest.date), statusCode: 200, body: { at: now.toISOString() } } });
        const rows = await tx.interview.findMany({
          where: { status: 'BOOKED', bookedStart: { gt: now, lt: digest.dayEnd }, bookedAt: { lt: digest.cutoff } },
          orderBy: [...DIGEST_ORDER],
          select: DIGEST_SELECT,
        });
        if (rows.length === 0) return false;
        const users = await digestUsers(tx, rows);
        await enqueue('interview.digest', digestPayload(digest.date, rows, users), tx);
        return true;
      });
      if (sent) counts.interviewDigests += 1;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }

  // 14. Application reminders, after the interview steps so they see this tick's endings. One
  // try per application per Pacific day: the conditional update on reminderTriedOn and the job
  // share a transaction, so overlapping ticks enqueue once.
  const today = pacificDay(now);
  const pending = await db.application.findMany({
    where: { status: 'PENDING', OR: [{ reminderTriedOn: null }, { reminderTriedOn: { not: today } }] },
    select: {
      id: true, status: true, createdAt: true, reopenedAt: true, reminderTriedOn: true, reminderCount: true, reminderActivityAt: true, reminderLastOn: true,
      notes: { select: { createdAt: true } },
      messages: { where: { direction: 'TO_APPLICANT' }, select: { direction: true, createdAt: true } },
      interviews: { select: { attempt: true, status: true, requestedAt: true, timesUpdatedAt: true, proposedAt: true, bookedAt: true, bookedStart: true, endedAt: true } },
    },
  });
  for (const app of pending) {
    if (!applicationReminderDue(app, now)) continue;
    const key = `${reminderActivityTime(app).toISOString()}@${today}`;
    const queued = await db.$transaction(async (tx) => {
      const marked = await tx.application.updateMany({
        where: { id: app.id, status: 'PENDING', OR: [{ reminderTriedOn: null }, { reminderTriedOn: { not: today } }] },
        data: { reminderTriedOn: today, reminderKey: key },
      });
      if (marked.count === 0) return false;
      await enqueue('application.nudge', { applicationId: app.id, key }, tx);
      return true;
    });
    if (queued) counts.remindersQueued += 1;
  }

  // 8. Reconcile once an hour: re-render everything the bot has posted whose state implies
  // archived or locked, so drift in Discord is corrected. The marker is one well-known row
  // in BotRequest (a primary-key read), and the same hour also trims old jobs and keys.
  const marker = await db.botRequest.findUnique({ where: { key: RECONCILE_MARKER }, select: { createdAt: true, body: true } });
  const lastAt = marker ? Date.parse(String((marker.body as { at?: string }).at ?? '')) : NaN;
  if (Number.isNaN(lastAt) || now.getTime() - lastAt >= HOUR_MS) {
    await db.botRequest.upsert({ where: { key: RECONCILE_MARKER }, create: { key: RECONCILE_MARKER, statusCode: 200, body: { at: now.toISOString() } }, update: { body: { at: now.toISOString() } } });
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * HOUR_MS);
    await db.outboxJob.deleteMany({ where: { status: { in: ['DONE', 'FAILED'] }, createdAt: { lt: cutoff } } });
    await db.botRequest.deleteMany({ where: { createdAt: { lt: cutoff }, key: { not: RECONCILE_MARKER } } });
    const raids = await db.raid.findMany({ where: { discordThreadId: { not: null }, status: { in: ['LOCKED', 'DONE', 'CANCELLED'] }, startsAt: { gt: new Date(now.getTime() - 14 * 24 * HOUR_MS) } }, select: { id: true } });
    const apps = await db.application.findMany({ where: { discordThreadId: { not: null }, status: { in: ['ACCEPTED', 'DECLINED'] }, createdAt: { gt: new Date(now.getTime() - 30 * 24 * HOUR_MS) } }, select: { id: true } });
    for (const r of raids) await enqueue('raid.update', { raidId: r.id, reconcile: true });
    for (const a of apps) await enqueue('application.update', { applicationId: a.id, reconcile: true });
    counts.reconciled = raids.length + apps.length;
  }

  // 16. Character levels: clear expired ones, look up a few due ones. Last, because it calls
  // out to Blizzard and nothing above waits on it.
  counts.levelsRefreshed = await refreshCharacterLevels(now);

  // 17. Loot tables: add the items that tiers' tables are missing. Last of all, because it can wait
  // on foreverchanges.pro, but only until WORKER_BUDGET_MS after the tick began (the bot
  // gives up on the whole tick at 15 s). Behind the loot switch, so with loot off nothing is read or
  // written. A failure here changes nothing above, and the next tick tries again.
  if (lootEnabled()) {
    try { counts.lootItemsAdded = await runLootWorker(now, { deadline: tickStartedAt + WORKER_BUDGET_MS }); }
    catch (error) { console.error('tick: loot update failed', error); }
  }

  return counts;
}

/**
 * SYNC-SPEC §4 voice join: the member joined Public Lounge. Announces their booked interview
 * once, if it starts within 15 minutes ahead to 30 minutes ago. The conditional update on
 * `joinedNotifiedAt` makes a repeat, or two joins at once, notify nothing more; matching the
 * `bookedStart` and `bookedAt` it read means a booking changed since then is not announced.
 */
export async function notifyVoiceJoin(discordId: string, now = new Date()): Promise<{ notified: true; interviewId: string } | { notified: false }> {
  const candidates = await db.interview.findMany({
    where: {
      status: 'BOOKED', joinedNotifiedAt: null, application: { discordId },
      bookedStart: { gte: new Date(now.getTime() - INTERVIEW_JOIN_LATE_MS), lte: new Date(now.getTime() + INTERVIEW_JOIN_EARLY_MS) },
    },
    orderBy: { bookedStart: 'asc' },
    select: { id: true, applicationId: true, status: true, requestedAt: true, proposedStart: true, bookedStart: true, bookedAt: true, remindedAt: true, headsUpAt: true, joinedNotifiedAt: true },
  });
  for (const i of candidates) {
    if (!joinNoticeDue(i, now)) continue;
    const sent = await db.$transaction(async (tx) => {
      const marked = await tx.interview.updateMany({ where: { id: i.id, status: 'BOOKED', joinedNotifiedAt: null, bookedStart: i.bookedStart, bookedAt: i.bookedAt }, data: { joinedNotifiedAt: now } });
      if (marked.count === 0) return false;
      await enqueue('interview.joined', { applicationId: i.applicationId, interviewId: i.id, bookedStart: i.bookedStart?.toISOString(), bookedAt: i.bookedAt?.toISOString() }, tx);
      return true;
    });
    if (sent) return { notified: true, interviewId: i.id };
  }
  return { notified: false };
}
