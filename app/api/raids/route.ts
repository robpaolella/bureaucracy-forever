import { NextResponse } from 'next/server';
import { coreCandidates, coreListError, overlapWarnings, overWarnings } from '@/lib/core-list';
import { db } from '@/lib/db';
import { loadRaidCards } from '@/lib/raid-cards';
import { raidLinkError } from '@/lib/raid-link';
import { DEFAULT_RESERVE_COUNT } from '@/lib/loot-rules';
import { DEFAULT_LOCK_IN_HOURS, isUpcoming, lockInError, lockMinutesFor, locksAtFor, neededError, parseRaidInput, PICK_TEMPLATE } from '@/lib/raids';
import { instanceName, raidNameError } from '@/lib/series';
import { canScheduleRaids } from '@/lib/raid-lead';
import { getSession } from '@/lib/session';
import { rosterSignups, rosterUserIds } from '@/lib/tick';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** GET /api/raids — upcoming and in-progress raids as calendar cards (docs/06 § API routes). Guild Members and officers only. */
export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (session.role === 'social') return NextResponse.json({ error: 'The raid calendar is for guild members.' }, { status: 403, headers: NO_STORE });
  const now = new Date();
  const raids = await loadRaidCards(new Date(now.getTime() - 6 * 3600_000), session.discordId);
  return NextResponse.json({ raids: raids.filter((r) => isUpcoming(r, now)) }, { headers: NO_STORE });
}

/**
 * POST /api/raids — schedule a raid (officers and Raid Leads, lib/raid-lead.ts). Body is the form's guild-time wall clock:
 * `{ templateId, date, time, durationMin, requirements, notes, reservesAllowed?, standbyAllowed?, titleAddition?, closeBeforeStart?, core?, lockInHours? }`; the instant is
 * derived here and the name comes from the template and the title addition, like a weekly raid's. A typed `name` is ignored.
 * Optional `followUp: { date, time }` creates a second night atomically, sharing all other fields.
 * `core` is the core list as character ids and `lockInHours` the roster lock-in (24 when left out); the reply's
 * `warnings` (lib/core-list.ts) never stop the save.
 */
export async function POST(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (!(await canScheduleRaids(session))) return NextResponse.json({ error: 'Officers and Raid Leads schedule raids.' }, { status: 403, headers: NO_STORE });

  const body: unknown = await request.json().catch(() => null);
  const parsed = parseRaidInput(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  if (parsed.startsAt.getTime() < Date.now()) return NextResponse.json({ error: 'That start is already in the past.' }, { status: 400, headers: NO_STORE });

  const { value } = parsed;
  const followUpInput = (body as Record<string, unknown>).followUp;
  let followUpStart: Date | null = null;
  if (followUpInput !== undefined) {
    const follow = followUpInput && typeof followUpInput === 'object' ? followUpInput as Record<string, unknown> : {};
    const second = parseRaidInput({ ...value, date: follow.date, time: follow.time });
    if (!second.ok) return NextResponse.json({ error: second.error }, { status: 400, headers: NO_STORE });
    const error = raidLinkError({ startsAt: parsed.startsAt, durationMin: value.durationMin }, second);
    if (error) return NextResponse.json({ error }, { status: 400, headers: NO_STORE });
    followUpStart = second.startsAt;
  }
  const template = await db.raidTemplate.findFirst({ where: { id: value.templateId, active: true }, select: { id: true, name: true, size: true } });
  if (!template) return NextResponse.json({ error: PICK_TEMPLATE }, { status: 400, headers: NO_STORE });
  const needed = neededError(value.requirements, template.size);
  if (needed) return NextResponse.json({ error: needed }, { status: 400, headers: NO_STORE });
  const addition = value.titleAddition ?? null;
  const tooLong = raidNameError(template.name, addition, parsed.startsAt) || (followUpStart && raidNameError(template.name, addition, followUpStart));
  if (tooLong) return NextResponse.json({ error: tooLong }, { status: 400, headers: NO_STORE });
  const locksAt = locksAtFor(parsed.startsAt, lockMinutesFor(value.closeBeforeStart, null));
  const lockInHours = value.lockInHours ?? DEFAULT_LOCK_IN_HOURS;
  const lateLockIn = lockInError(parsed.startsAt, locksAt, lockInHours);
  if (lateLockIn) return NextResponse.json({ error: lateLockIn }, { status: 400, headers: NO_STORE });
  const ids = value.core ?? [];
  const core = await coreCandidates(db, ids);
  const refused = coreListError(ids, core);
  if (refused) return NextResponse.json({ error: refused }, { status: 400, headers: NO_STORE });
  // Rank-based roster (SYNC-SPEC §3): each core member who is on it gets an unanswered row up front; nobody else is listed until they answer (§14).
  const coreIds = new Set(core.map((c) => c.userId));
  const roster = (await rosterUserIds()).filter((id) => coreIds.has(id));
  const signups = await rosterSignups(roster);
  const dataFor = (startsAt: Date) => ({
    name: instanceName(template.name, startsAt, addition),
    titleAddition: addition,
    templateId: template.id,
    startsAt,
    locksAt: locksAtFor(startsAt, lockMinutesFor(value.closeBeforeStart, null)),
    lockInHours,
    durationMin: value.durationMin,
    requirements: value.requirements,
    notes: value.notes || null,
    reservesAllowed: value.reservesAllowed ?? true,
    reserveCount: value.reserveCount ?? DEFAULT_RESERVE_COUNT,
    standbyAllowed: value.standbyAllowed ?? true,
    signups: { create: signups },
    core: { create: core.map((c) => ({ characterId: c.id, userId: c.userId })) },
  });
  const select = { id: true, name: true, startsAt: true, durationMin: true, notes: true, cancelledAt: true, discordEventId: true } as const;
  const [raid, followUp] = followUpStart ? await db.$transaction(async (tx) => {
    // A pair made now shares its picks: they live on the first night (lib/reserve-pair.ts).
    const first = await tx.raid.create({ data: { ...dataFor(parsed.startsAt), sharedReserves: true }, select });
    const second = await tx.raid.create({ data: { ...dataFor(followUpStart), firstNightId: first.id, sharedReserves: true }, select });
    return [first, second] as const;
  }) : [await db.raid.create({ data: dataFor(parsed.startsAt), select }), null];
  const replyFor = async (night: typeof raid) => ({ id: night.id, name: night.name, startsAt: night.startsAt.toISOString(), warnings: [...await overlapWarnings(db, night, core), ...overWarnings(value.requirements, core)] });
  return NextResponse.json({ ...await replyFor(raid), ...(followUp ? { followUp: await replyFor(followUp) } : {}) }, { status: 201, headers: NO_STORE });
}
