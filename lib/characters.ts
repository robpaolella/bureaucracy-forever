import 'server-only';

import { queueLevelLookup } from '@/lib/armory-store';
import { characterRoles } from '@/lib/class-roles';
import { isRename, LEVEL_CLEARED } from '@/lib/character-level';
import { db } from '@/lib/db';
import { Prisma, type Character } from '@/lib/generated/prisma/client';
import { enqueue } from '@/lib/outbox';
import { parseCharacterInput } from '@/lib/roster-edit';
import { refreshPostedRaidsForCharacter } from '@/lib/roles-sync';
import { lockMembersRaids, settleSignups } from '@/lib/signup-fill';
import type { ChosenRole } from '@/lib/signup-slots';

export type CharacterFailureReason = 'no_main' | 'has_main' | 'name_taken' | 'limit' | 'main' | 'invalid' | 'not_found' | 'busy';

export type CharacterResult =
  | { status: 200 | 201; character: Character }
  | { status: 400 | 404 | 409; reason: CharacterFailureReason; error: string };
const failure = (status: 400 | 404 | 409, reason: CharacterFailureReason, error: string): CharacterResult => ({ status, reason, error });
const missing = () => failure(404, 'not_found', 'No such character.');
const nameTaken = (own: boolean) => failure(409, 'name_taken', own
  ? 'You already have a character with that name.'
  : 'That name is taken by another member.');

/** A driver adapter error reporting a serialization failure. */
const writeConflict = (error: unknown) => error instanceof Error && error.name === 'DriverAdapterError'
  && error.cause !== null && typeof error.cause === 'object'
  && 'kind' in error.cause && error.cause.kind === 'TransactionWriteConflict';

/** Retry the whole transaction: a unique failure may be either name index or a lost race. */
async function change(run: (tx: Prisma.TransactionClient) => Promise<CharacterResult>): Promise<CharacterResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch (error) {
      const knownRace = error instanceof Prisma.PrismaClientKnownRequestError
        && (['P2002', 'P2034', 'P2025'].includes(error.code)
          // A raw query (the sign-up row lock) reports a serialization failure as P2010.
          || (error.code === 'P2010' && writeConflict(error.meta?.driverAdapterError)));
      // Prisma's pg adapter can expose a COMMIT-time serialization failure directly.
      const commitRace = writeConflict(error);
      if (!knownRace && !commitRace) throw error;
      if (attempt === 3) return failure(409, 'busy', 'Characters changed while you were editing. Try again.');
    }
  }
}

/**
 * SYNC-SPEC §5 member.classes.sync, queued in the change's own transaction so the bot's class
 * roles follow it. The Discord id is read there too, from the character's user.
 */
export async function queueClassSync(tx: Prisma.TransactionClient, userId: string, classes: string[], main: boolean) {
  const { discordId } = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { discordId: true } });
  await enqueue('member.classes.sync', { discordId, classes: [...new Set(classes.map((c) => c.toLowerCase()))].sort(), main }, tx);
}

/** The sign-ups that bring `character`: its own, and a main's legacy ones with no saved character. */
function bringing(character: { id: string; userId: string; isMain: boolean }): Prisma.SignupWhereInput {
  return { userId: character.userId, OR: [{ characterId: character.id }, ...(character.isMain ? [{ characterId: null }] : [])] };
}

/** A new character's level is looked up after the response; a retry's was queued the first time. */
function lookUpNew(result: CharacterResult): CharacterResult {
  if (result.status === 201) queueLevelLookup(result.character.id);
  return result;
}

/** Shared validation; rank is deliberately not writable through these rules. */
function fields(input: unknown) {
  const parsed = parseCharacterInput({ ...(input && typeof input === 'object' ? input : {}), rank: 'social' });
  if (!parsed.ok) return parsed;
  const v = parsed.value;
  return { ok: true as const, value: {
    name: v.name, class: v.wowClass.toUpperCase() as Uppercase<typeof v.wowClass>,
    spec: v.spec, raidRole: v.role.toUpperCase() as Uppercase<typeof v.role>,
  } };
}

/** Callers authorize the member first. userId also scopes edits/deletes against cross-member ids. */
export async function addAlt(userId: string, input: unknown): Promise<CharacterResult> {
  const parsed = fields(input);
  if (!parsed.ok) return failure(400, 'invalid', parsed.error);
  return lookUpNew(await change(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { rank: true, characters: true } });
    if (!user) return failure(404, 'not_found', 'No such member.');
    if (!user.characters.some((c) => c.isMain)) return failure(409, 'no_main', 'Set a main first.');
    const named = await tx.character.findFirst({ where: { name: { equals: parsed.value.name, mode: 'insensitive' } } });
    if (named) {
      // Only a previous alt add is a retry; a main with this name is an own-name conflict.
      if (named.userId === userId && !named.isMain) return { status: 200, character: named };
      return nameTaken(named.userId === userId);
    }
    if (user.characters.length >= 8) return failure(409, 'limit', 'You can have up to 8 characters.');
    const character = await tx.character.create({ data: { ...parsed.value, userId, isMain: false, rank: user.rank } });
    await queueClassSync(tx, userId, [character.class], false);
    return { status: 201, character };
  }));
}

/** Members without a main create one; the character's rank mirrors the member's. */
export async function addMain(userId: string, input: unknown): Promise<CharacterResult> {
  const parsed = fields(input);
  if (!parsed.ok) return failure(400, 'invalid', parsed.error);
  return lookUpNew(await change(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { rank: true, characters: true } });
    if (!user) return failure(404, 'not_found', 'No such member.');
    const main = user.characters.find((c) => c.isMain);
    if (main) {
      // Only a previous add-main with the same name is a retry.
      if (main.name.toLowerCase() === parsed.value.name.toLowerCase()) return { status: 200, character: main };
      return failure(409, 'has_main', 'You already have a main.');
    }
    const named = await tx.character.findFirst({ where: { name: { equals: parsed.value.name, mode: 'insensitive' } } });
    if (named) return nameTaken(named.userId === userId);
    if (user.characters.length >= 8) return failure(409, 'limit', 'You can have up to 8 characters.');
    // Sign-ups that brought no character now bring the main, in its role (SYNC-SPEC §7).
    const character = await settleSignups(tx, [userId], () => tx.character.create({ data: { ...parsed.value, userId, isMain: true, rank: user.rank } }));
    await queueClassSync(tx, userId, [character.class], true);
    return { status: 201, character };
  }));
}

export async function editCharacter(userId: string, characterId: string, input: unknown, options: { altOnly?: boolean } = {}): Promise<CharacterResult> {
  const parsed = fields(input);
  if (!parsed.ok) return failure(400, 'invalid', parsed.error);
  let renamed = false;
  const result = await change(async (tx) => {
    const existing = await tx.character.findFirst({ where: { id: characterId, userId } });
    if (!existing) return missing();
    if (existing.isMain && options.altOnly) return failure(409, 'main', 'Only alt characters can be edited.');
    const named = await tx.character.findFirst({ where: { id: { not: characterId }, name: { equals: parsed.value.name, mode: 'insensitive' } } });
    if (named) return nameTaken(named.userId === userId);
    // A rename clears the old name's level in the same write; the new name is looked up after.
    renamed = isRename(existing.name, parsed.value.name);
    const now = new Date();
    const classChanged = existing.class !== parsed.value.class;
    // A class change and a role switch don't overlap (#757). Locking the member's sign-up rows,
    // after the slot locks settleSignups takes, makes a switch wait and then read the new class,
    // and fails this transaction (retried) if a switch stored a choice since it began.
    if (classChanged) {
      await lockMembersRaids(tx, [userId], now);
      await tx.$queryRaw`SELECT "id" FROM "Signup" WHERE "userId" = ${userId} FOR UPDATE`;
    }
    // A class change clears the chosen roles the new class can't play; one it still plays stays (SYNC-SPEC §7, Chosen role).
    const playable = characterRoles(parsed.value).map((role) => role.toUpperCase() as ChosenRole);
    const unfit: Prisma.SignupWhereInput = { ...bringing(existing), chosenRole: { not: null, notIn: playable } };
    const clears = classChanged && await tx.signup.count({ where: unfit }) > 0;
    const write = async () => {
      if (clears) await tx.signup.updateMany({ where: unfit, data: { chosenRole: null } });
      return tx.character.update({ where: { id: characterId }, data: renamed ? { ...parsed.value, ...LEVEL_CLEARED } : parsed.value });
    };
    // A new raid role, or a cleared choice, moves the character's slots with it and fills the ones it left (SYNC-SPEC §7).
    const character = existing.raidRole === parsed.value.raidRole && !clears ? await write()
      : await settleSignups(tx, [userId], write, { now, refreshed: await refreshPostedRaidsForCharacter(existing, tx) });
    // One job covers both: a class change, or a main's raid role change (its group role follows).
    // Name, spec and an alt's raid role leave Discord as it is.
    if (existing.class !== character.class) await queueClassSync(tx, userId, [existing.class, character.class], existing.isMain);
    else if (existing.isMain && existing.raidRole !== character.raidRole) await queueClassSync(tx, userId, [], true);
    return { status: 200, character };
  });
  if (renamed && result.status === 200) queueLevelLookup(characterId);
  return result;
}

/** Officer callers authorize first; ownership and rank come from the stored character. */
export async function changeMain(characterId: string): Promise<CharacterResult> {
  return change(async (tx) => {
    const chosen = await tx.character.findUnique({ where: { id: characterId } });
    if (!chosen) return missing();
    if (chosen.isMain) return { status: 200, character: chosen };
    const user = await tx.user.findUniqueOrThrow({ where: { id: chosen.userId }, select: { rank: true } });
    const oldMain = await tx.character.findFirst({ where: { userId: chosen.userId, isMain: true } });
    if (!oldMain) return failure(409, 'no_main', 'Set a main first.');
    // Pin legacy choices before their current-main fallback would change, including past raids.
    await tx.signup.updateMany({ where: { userId: chosen.userId, characterId: null }, data: { characterId: oldMain.id } });
    // The partial unique index is checked per statement: demote before promoting.
    await tx.character.update({ where: { id: oldMain.id }, data: { isMain: false } });
    // These roster values describe the member, not the character they choose to bring.
    const character = await tx.character.update({ where: { id: characterId }, data: {
      isMain: true, rank: user.rank, joinedAt: oldMain.joinedAt, attendance: oldMain.attendance,
    } });
    // Stored choices and their roles are unchanged, so no posted raid needs refreshing.
    await queueClassSync(tx, chosen.userId, [oldMain.class, character.class], true);
    return { status: 200, character };
  });
}

export async function removeCharacter(userId: string, characterId: string, options: { altOnly?: boolean } = {}): Promise<CharacterResult> {
  return change(async (tx) => {
    const existing = await tx.character.findFirst({ where: { id: characterId, userId } });
    if (!existing) return missing();
    if (existing.isMain && options.altOnly) return failure(409, 'main', 'Only alt characters can be removed.');
    if (existing.isMain && await tx.character.count({ where: { userId, id: { not: characterId } } })) {
      return failure(409, 'main', 'Make another character the main first.');
    }
    // Select and queue before SetNull erases the chosen character. Jobs and deletion are atomic.
    const refreshed = await refreshPostedRaidsForCharacter(existing, tx);
    // Its sign-ups go on stand-by with the character they now bring; their slots fill (SYNC-SPEC §7).
    // Its chosen roles go with it: the main they fall back to comes in its own role (SYNC-SPEC §7, Chosen role).
    const character = await settleSignups(tx, [userId], async () => {
      // Picks are locked before the character is touched, in id order, as the first-night handoff locks them: the delete below cascades to them, so either order of the two requests would otherwise cross.
      await tx.$queryRaw`SELECT "id" FROM "Reserve" WHERE "characterId" = ${characterId} ORDER BY "id" FOR UPDATE`;
      // A pair's picks are stored under one character but cover both nights: when that character goes, they stay under the main the member
      // now brings. A single raid's reserves still go with the character (the cascade).
      if (!existing.isMain) {
        const main = await tx.character.findFirst({ where: { userId, isMain: true }, select: { id: true } });
        if (main) await tx.reserve.updateMany({ where: { characterId, userId, raid: { followUp: { is: { sharedReserves: true } } } }, data: { characterId: main.id } });
      }
      await tx.signup.updateMany({ where: { ...bringing(existing), chosenRole: { not: null } }, data: { chosenRole: null } });
      return tx.character.delete({ where: { id: characterId } });
    }, { refreshed });
    await queueClassSync(tx, userId, [character.class], existing.isMain);
    return { status: 200, character };
  });
}
