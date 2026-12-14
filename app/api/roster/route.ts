import { NextResponse } from 'next/server';
import { queueLevelLookup } from '@/lib/armory-store';
import { loadCoreOptions } from '@/lib/core-options';
import { db } from '@/lib/db';
import { addAlt, queueClassSync } from '@/lib/characters';
import { Prisma } from '@/lib/generated/prisma/client';
import { setRankFromWeb } from '@/lib/roles-sync';
import { OFFICER_RANK_ERROR, RAID_LEAD_RANK_ERROR } from '@/content/roster-editor';
import { raidLeadConfigured } from '@/lib/rank-rules';
import { parseCharacterInput, rankChangeAllowed, type CharacterInput } from '@/lib/roster-edit';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { getSession } from '@/lib/session';
import { toPrismaCharacter } from './fields';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/**
 * GET /api/roster — the characters an officer can pick as a raid's core members, with their notes
 * (lib/core-options.ts). `?raidId=` reads that raid's core list, lock-in and sign-ups; `?startsAt=`
 * (ISO) and `?durationMin=` set the time the overlap check uses, for a raid not saved yet. `?seriesId=` adds that series' saved
 * core characters, even ones that can no longer sign up, so the form can untick them.
 * Officers and Raid Leads may read it for new and saved raids and series.
 */
export async function GET(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  const params = new URL(request.url).searchParams;
  if (!(await canAccessOfficerArea(session))) return NextResponse.json({ error: 'Officers pick core members.' }, { status: 403, headers: NO_STORE });

  const startsAt = new Date(params.get('startsAt') ?? '');
  const durationMin = Number(params.get('durationMin'));
  const when = !Number.isNaN(startsAt.getTime()) && Number.isInteger(durationMin) && durationMin > 0 ? { startsAt, durationMin } : null;
  const seriesId = params.get('seriesId') || null;
  const options = await loadCoreOptions(params.get('raidId') || null, when, seriesId);
  if (!options) return NextResponse.json({ error: seriesId ? 'No such series.' : 'No such raid.' }, { status: 404, headers: NO_STORE });
  return NextResponse.json(options, { headers: NO_STORE });
}

/**
 * POST /api/roster — give a member their main character, or an alt with `alt: true` (officers). Body
 * `{ userId, name, wowClass, spec, role, rank }`. A member has one main; a second
 * request for the same member is 409, as is a name already on the roster.
 */
export async function POST(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (!(await canAccessOfficerArea(session))) return NextResponse.json({ error: 'Officers and Raid Leads edit the roster.' }, { status: 403, headers: NO_STORE });

  const body: unknown = await request.json().catch(() => null);
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const userId = typeof b.userId === 'string' && b.userId ? b.userId : null;
  if (!userId) return NextResponse.json({ error: 'Pick a member.' }, { status: 400, headers: NO_STORE });
  if (b.alt === true) {
    const result = await addAlt(userId, b);
    return NextResponse.json('error' in result ? { error: result.error } : result.character, { status: result.status, headers: NO_STORE });
  }
  const parsed = parseCharacterInput(b);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers: NO_STORE });
  if (session.role === 'officer' && parsed.value.rank === 'officer') return NextResponse.json({ error: OFFICER_RANK_ERROR }, { status: 400, headers: NO_STORE });
  if (parsed.value.rank === 'raid_lead' && !raidLeadConfigured() && (await db.user.findUnique({ where: { id: userId }, select: { rank: true } }))?.rank !== 'RAID_LEAD') {
    return NextResponse.json({ error: RAID_LEAD_RANK_ERROR }, { status: 400, headers: NO_STORE });
  }

  try {
    // Check and create in one serializable transaction so two officers cannot both give
    // the same member a main.
    const outcome = await db.$transaction(
      async (tx) => {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, rank: true, characters: { where: { isMain: true }, select: { id: true } } } });
        if (!user) return { status: 404, error: 'No such member.' } as const;
        if (session.role !== 'officer' && !rankChangeAllowed('raid_lead', user.rank.toLowerCase() as CharacterInput['rank'], parsed.value.rank)) {
          return { status: 403, error: 'Raid Leads may only promote a Trial to Raider.' } as const;
        }
        if (user.characters.length > 0) return { status: 409, error: 'That member already has a main. Edit it instead.' } as const;
        const data = toPrismaCharacter(parsed.value);
        if (session.role !== 'officer') data.rank = user.rank;
        const created = await tx.character.create({ data: { userId: user.id, isMain: true, ...data }, select: { id: true, name: true } });
        await queueClassSync(tx, user.id, [data.class], true);
        return { status: 201, created, previousRank: user.rank } as const;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    if ('error' in outcome) return NextResponse.json({ error: outcome.error }, { status: outcome.status, headers: NO_STORE });
    // Queued as soon as the main exists, so a failure in the rank step below can't skip it.
    queueLevelLookup(outcome.created.id);
    // The character's rank field mirrors the user's; the user's is what the roster and the Discord
    // roles follow. An officer keeps OFFICER whatever the form said; the main mirrors that.
    const nextRank = parsed.value.rank.toUpperCase() as Uppercase<typeof parsed.value.rank>;
    const wrote = session.role === 'officer'
      ? await setRankFromWeb(userId, nextRank)
      : nextRank === outcome.previousRank ? 'unchanged' : await setRankFromWeb(userId, nextRank, outcome.previousRank);
    if (wrote === 'stale') return NextResponse.json({ error: "That member's rank changed. Reload the roster." }, { status: 409, headers: NO_STORE });
    if (wrote === 'officer') await db.character.updateMany({ where: { userId, isMain: true }, data: { rank: 'OFFICER' } });
    return NextResponse.json(outcome.created, { status: 201, headers: NO_STORE });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return NextResponse.json({ error: 'That character name is already on the roster.' }, { status: 409, headers: NO_STORE });
    }
    // Serialization failure: the other officer's write landed first.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2034') {
      return NextResponse.json({ error: 'That member already has a main. Edit it instead.' }, { status: 409, headers: NO_STORE });
    }
    throw e;
  }
}
