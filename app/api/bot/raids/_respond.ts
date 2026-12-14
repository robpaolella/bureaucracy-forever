import { db } from '@/lib/db';
import { answerSignup } from '@/lib/character-switch';
import { reply, type Reply } from '@/lib/idempotency';
import { loadRaidView } from '@/lib/raid-view';
import { isRaidResponse, type RaidResponse } from '@/lib/raids';
import { decideRespond, type Actor } from '@/lib/signup-rules';
import { userByDiscordId } from '../_lib';

const RESPONSE_ENUM = { accept: 'ACCEPT', tentative: 'TENTATIVE', absent: 'ABSENT' } as const;

/** ACCEPT / TENTATIVE / ABSENT in either case, or the bot's DECLINE alias. */
export function parseResponse(v: unknown): RaidResponse | null {
  const s = String(v ?? '').toLowerCase();
  if (s === 'decline' || s === 'declined') return 'absent';
  return isRaidResponse(s) ? s : null;
}

/**
 * Shared by /respond and /bench (SYNC-SPEC §7): resolve the member, apply the rules,
 * write the sign-up with source DISCORD and the character it brings (answerSignup), which
 * places it on a slot or stand-by, queue raid.update if the raid is posted, and answer with
 * the viewer block the bot echoes back ephemerally. An old Join bench click is an Accept with
 * no character chosen, with /respond's reply (SYNC-SPEC §4).
 */
export async function applyDiscordAnswer(raidId: string, discordId: string, input: { kind: 'respond'; response: RaidResponse; reason: string | null; characterId?: string; confirm?: boolean } | { kind: 'bench' }): Promise<Reply> {
  const action = input.kind === 'bench' ? { response: 'accept' as const, reason: null, characterId: undefined } : input;
  const user = await userByDiscordId(discordId);
  if (!user) return reply(404, { reason: "You're not on the site yet. Log in at the site once with Discord, then try again." });
  const raid = await db.raid.findUnique({ where: { id: raidId }, select: { id: true, status: true, locksAt: true, discordThreadId: true, templateId: true } });
  if (!raid) return reply(404, { error: 'No such raid.' });
  const actor: Actor = { role: user.role.toLowerCase() as Actor['role'] };
  const now = new Date();
  // Without a characterId, a first Accept/Tentative brings the member's default (SYNC-SPEC §4).
  // /respond is the member's own change, so it needs the go-ahead to give up a slot; /bench never does.
  const result = await answerSignup({
    raid, userId: user.id, actor,
    goAhead: input.kind === 'respond' ? { confirmed: input.confirm === true } : undefined,
    characterId: action.characterId ?? null,
    notOwned: 'Choose one of your characters for Accept or Tentative.',
    decide: () => decideRespond(actor, raid, action.response, now),
    fields: (outcome) => ({ response: RESPONSE_ENUM[outcome.response], source: 'DISCORD', reason: outcome.response === 'absent' ? action.reason : null, setByUserId: null }),
  });
  if (!result.ok) {
    if (result.needsConfirm) return reply(409, { reason: result.reason, needsConfirm: true, ...(result.overlap && { overlap: true }) });
    return result.status === 400 ? reply(400, { error: result.reason }) : reply(result.status, { reason: result.reason });
  }
  const removedReserves = result.removed.map(({ kind, itemName, reason }) => ({ kind, itemName, reason }));
  const view = await loadRaidView(raidId, discordId);
  return reply(200, { raidId, viewer: view?.viewer ?? null, counts: view?.counts ?? null, bars: view?.bars ?? null, removedReserves });
}
