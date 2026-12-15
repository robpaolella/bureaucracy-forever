import { NextResponse } from 'next/server';
import { enqueue } from '@/lib/outbox';
import { decideRespond, raidClosed } from '@/lib/signup-rules';
import { answerSignup, lockSignup, withdrawSignup } from '@/lib/character-switch';
import { db } from '@/lib/db';
import { characterBrought, MAIN_CHARACTER } from '@/lib/signup-character';
import { countAccepted, isRaidResponse, type RaidResponse } from '@/lib/raids';
import { canAccessOfficerArea } from '@/lib/raid-lead';
import { getSession } from '@/lib/session';
import { signupCountRole } from '@/lib/signup-slots';
import type { Place } from '@/lib/signup-placement';
import { webReason } from '@/lib/signup-web-reason';
import { answerBothNights } from '@/lib/signup-both-nights';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const RESPONSE_ENUM = { accept: 'ACCEPT', tentative: 'TENTATIVE', absent: 'ABSENT' } as const;

/**
 * PUT /api/raids/[id]/signup — the viewer's own answer to a raid (docs/06 § API routes).
 * Body `{ response: "accept" | "tentative" | "absent" | null, reason?, characterId?, makeDefault?, keepCharacter?, confirm? }`;
 * null withdraws the answer, which is what Undo sends when there was none before (Undo
 * restores the answer only, never the character or default). `characterId` (Accept or
 * Tentative only) is the character brought; without it a first Accept/Tentative brings
 * the member's default (lib/signup-rules.ts). `makeDefault: true` also saves it as the
 * member's default, never with `forUserId`. `keepCharacter: true` (what Undo sends with a
 * restored answer) changes the answer only and brings no character, so the default rule
 * never applies; it is refused with `characterId` or `makeDefault`. Writes carry
 * `source: WEB`; the last write wins on updatedAt (docs/06 § Discord bot sync). Members
 * only: socials do not sign up (docs/03 § Roles). Officers may pass `forUserId` to answer
 * on a member's behalf (docs/04 § Raid detail); that write records `setBy`. Returns the
 * The member's own change that gives up their slot, or a first answer to a raid that overlaps one they are core in, needs `confirm: true` (SYNC-SPEC §7,
 * Go-ahead); without it the reply is 409 `{ error: <warning>, needsConfirm: true }` (with `overlap: true` for the overlap) and nothing
 * changes. An officer answering for someone needs none. Returns the
 * answered user's id, response, brought character's id and the role the sign-up counts in with the raid's accepted counts,
 * and `place` and `placement` (SYNC-SPEC §8; both null when unanswered or declined).
 */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Log in first.' }, { status: 401, headers: NO_STORE });
  if (session.role === 'social') return NextResponse.json({ error: 'Social members do not sign up for raids.' }, { status: 403, headers: NO_STORE });

  const { id } = await params;
  const body: unknown = await request.json().catch(() => null);
  const b = body && typeof body === 'object' ? (body as { response?: unknown; reason?: unknown; forUserId?: unknown; characterId?: unknown; makeDefault?: unknown; keepCharacter?: unknown; confirm?: unknown; bothNights?: unknown }) : {};
  if (b.bothNights !== undefined && typeof b.bothNights !== 'boolean') return NextResponse.json({ error: 'bothNights must be true or false.' }, { status: 400, headers: NO_STORE });
  const bothNights = b.bothNights === true;
  if (bothNights && (b.response === null || (b.forUserId == null && b.response !== 'accept') || b.characterId !== undefined || b.makeDefault !== undefined || b.keepCharacter !== undefined)) return NextResponse.json({ error: 'Answer both nights without a character choice; members can only Accept both nights.' }, { status: 400, headers: NO_STORE });
  if (b.confirm !== undefined && typeof b.confirm !== 'boolean') return NextResponse.json({ error: 'confirm must be true or false.' }, { status: 400, headers: NO_STORE });
  if (b.response !== null && !isRaidResponse(b.response)) {
    return NextResponse.json({ error: 'response must be "accept", "tentative", "absent" or null.' }, { status: 400, headers: NO_STORE });
  }
  if (b.characterId != null && (typeof b.characterId !== 'string' || !b.characterId.trim())) return NextResponse.json({ error: 'Pick a character.' }, { status: 400, headers: NO_STORE });
  const characterId = typeof b.characterId === 'string' ? b.characterId : null;
  if (characterId && (b.response === null || b.response === 'absent')) return NextResponse.json({ error: 'A character comes with Accept or Tentative only.' }, { status: 400, headers: NO_STORE });
  if (b.makeDefault !== undefined && typeof b.makeDefault !== 'boolean') return NextResponse.json({ error: 'makeDefault must be true or false.' }, { status: 400, headers: NO_STORE });
  const makeDefault = b.makeDefault === true;
  if (makeDefault && !characterId) return NextResponse.json({ error: 'Pick the character to sign up with every time.' }, { status: 400, headers: NO_STORE });
  if (makeDefault && b.forUserId != null) return NextResponse.json({ error: 'Only the member can set their own default character.' }, { status: 400, headers: NO_STORE });
  if (b.keepCharacter !== undefined && typeof b.keepCharacter !== 'boolean') return NextResponse.json({ error: 'keepCharacter must be true or false.' }, { status: 400, headers: NO_STORE });
  const keepCharacter = b.keepCharacter === true;
  if (b.keepCharacter !== undefined && (b.characterId != null || b.makeDefault !== undefined)) return NextResponse.json({ error: 'Keeping the character cannot come with choosing one.' }, { status: 400, headers: NO_STORE });
  const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 200) : null;
  const forUserId = typeof b.forUserId === 'string' && b.forUserId ? b.forUserId : null;
  if (forUserId && !(await canAccessOfficerArea(session))) {
    return NextResponse.json({ error: 'Only officers and Raid Leads answer on someone else’s behalf.' }, { status: 403, headers: NO_STORE });
  }

  const raid = await db.raid.findUnique({ where: { id }, select: { id: true, cancelledAt: true, startsAt: true, durationMin: true, discordThreadId: true, templateId: true, status: true, locksAt: true } });
  if (!raid) return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
  if (!bothNights && raid.cancelledAt) return NextResponse.json({ error: 'This raid was cancelled.' }, { status: 409, headers: NO_STORE });
  if (!bothNights && raid.startsAt.getTime() + raid.durationMin * 60_000 < Date.now()) {
    return NextResponse.json({ error: 'This raid has already happened.' }, { status: 409, headers: NO_STORE });
  }

  // JWT sessions do not create a User row; the first write does (same as availability).
  const user = await db.user.upsert({
    where: { discordId: session.discordId },
    create: { discordId: session.discordId, discordName: session.name, role: session.role.toUpperCase() as 'MEMBER' | 'OFFICER' },
    // The name only on create: the bot's member snapshot keeps it current (lib/users.ts).
    update: { role: session.role.toUpperCase() as 'MEMBER' | 'OFFICER' },
    select: { id: true },
  });

  // An officer answering for someone else: the target must exist, and the row records who set it.
  let targetId = user.id;
  let setByUserId: string | null = null;
  if (forUserId && forUserId !== user.id) {
    const target = await db.user.findUnique({ where: { id: forUserId }, select: { id: true, role: true } });
    if (!target) return NextResponse.json({ error: 'No such member.' }, { status: 404, headers: NO_STORE });
    if (target.role === 'SOCIAL') return NextResponse.json({ error: 'Social members do not sign up for raids.' }, { status: 403, headers: NO_STORE });
    targetId = target.id;
    setByUserId = user.id;
  }

  const response = b.response as RaidResponse | null;
  if (bothNights) {
    // A forUserId pointing to oneself is still the member's own answer, not an override.
    if (!setByUserId && response !== 'accept') return NextResponse.json({ error: 'Members can only Accept both nights.' }, { status: 400, headers: NO_STORE });
    const result = await answerBothNights({ raidId: id, userId: targetId, actor: { role: setByUserId ? 'officer' : session.role }, response: response!, source: 'WEB', reason, setByUserId, officerOverride: setByUserId !== null, confirmed: b.confirm === true });
    if (result.kind === 'not_found') return NextResponse.json({ error: 'No such raid.' }, { status: 404, headers: NO_STORE });
    if (result.kind === 'not_linked') return NextResponse.json({ error: 'This raid is no longer linked. Answer for this night only.' }, { status: 400, headers: NO_STORE });
    if (result.kind === 'needs_confirm') return NextResponse.json({ error: webReason(result.reason), needsConfirm: true, ...(result.overlap && { overlap: true }) }, { status: 409, headers: NO_STORE });
    if (result.kind === 'refused') return NextResponse.json({ error: webReason(result.reason) }, { status: 409, headers: NO_STORE });
    return NextResponse.json({ results: result.results.map((night) => ({ ...night, message: night.message === null ? null : webReason(night.message) })) }, { headers: NO_STORE });
  }
  let placed: { place: Place | null; placement: string | null } = { place: null, placement: null };
  if (response === null) {
    // Withdrawing obeys the lock like any other answer (SYNC-SPEC §7); an officer acting
    // for someone is the exception. A raider's row, or one an officer moved off, goes back
    // to unanswered; anyone else's goes away; a slot it held fills.
    const stop = raidClosed(raid, new Date(), setByUserId !== null);
    if (stop) return NextResponse.json({ error: webReason(stop.reason) }, { status: stop.status, headers: NO_STORE });
    await db.$transaction(async (tx) => {
      await lockSignup(tx, raid.id, targetId);
      await withdrawSignup(tx, raid.id, targetId, setByUserId);
      if (raid.discordThreadId) await enqueue('raid.update', { raidId: raid.id }, tx);
    }, { isolationLevel: 'ReadCommitted' });
  } else {
    // SYNC-SPEC §7: the answer takes a free slot or waits on stand-by; an officer answering for
    // someone follows the member's rules and is the one write the lock does not stop, and the
    // switch to the character it brings gets the same override.
    const actor = { role: setByUserId ? 'officer' as const : session.role };
    const result = await answerSignup({
      raid, userId: targetId, actor, officerOverride: setByUserId !== null, characterId, makeDefault, keepCharacter,
      goAhead: setByUserId ? undefined : { confirmed: b.confirm === true },
      notOwned: setByUserId
        ? 'That character is no longer available for this member. Choose another and try again.'
        : 'That character is no longer available. Choose another and try again.',
      decide: () => decideRespond(actor, raid, response, new Date(), setByUserId !== null),
      fields: (outcome) => ({ response: RESPONSE_ENUM[outcome.response], source: 'WEB', reason: outcome.response === 'absent' ? reason : null, setByUserId }),
    });
    if (!result.ok) return NextResponse.json({ error: webReason(result.reason), ...(result.needsConfirm && { needsConfirm: true, ...(result.overlap && { overlap: true }) }) }, { status: result.status, headers: NO_STORE });
    placed = { place: result.place, placement: result.placement };
  }

  const signups = await db.signup.findMany({
    where: { raidId: raid.id },
    select: { userId: true, response: true, standing: true, chosenRole: true, character: { select: MAIN_CHARACTER.select }, user: { select: { characters: MAIN_CHARACTER } } },
  });
  // Composition counts roster acceptances only (SYNC-SPEC §7), the same as the cards.
  const counts = countAccepted(
    signups.filter((s) => s.standing === 'ROSTER').map((s) => ({ response: (s.response?.toLowerCase() as RaidResponse | undefined) ?? null, role: signupCountRole(s.chosenRole, characterBrought(s)) })),
  );
  const own = signups.find((s) => s.userId === targetId);
  const brought = own ? characterBrought(own) : null;
  return NextResponse.json({ raidId: raid.id, userId: targetId, response, characterId: brought?.id ?? null, role: own ? signupCountRole(own.chosenRole, brought) : null, counts, ...placed }, { headers: NO_STORE });
}
