import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const saved = { characterId: 'alt', character: { id: 'alt', raidRole: 'HEALER' }, user: { characters: [] } };
  const row = { id: 's', userId: 'member', standing: 'ROSTER', response: 'ABSENT', queuedAt: null, movedOffAt: null, character: { name: 'Alt', raidRole: 'HEALER' }, user: { discordId: 'member', rank: 'RAIDER', inGuild: true, characters: [] } };
  const tx = {
    $executeRaw: vi.fn(),
    raid: { findUniqueOrThrow: vi.fn(async () => ({ id: 'raid', requirements: { tank: 0, healer: 1, dps: 0 }, startsAt: new Date('2099-01-01'), status: 'SCHEDULED', cancelledAt: null, standbyAllowed: true })) },
    signup: { findUnique: vi.fn(), upsert: vi.fn(), findMany: vi.fn(async () => [{ ...row, response: 'ACCEPT' }]), update: vi.fn() },
    user: { findUniqueOrThrow: vi.fn(), update: vi.fn() },
    character: { findFirst: vi.fn() },
    raidCore: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) },
  };
  return { saved, row, tx };
});
vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: { $transaction: (run: (tx: unknown) => unknown) => run(h.tx) } }));
vi.mock('@/lib/signup-rules', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/signup-rules')>();
  return { ...actual, characterToBring: vi.fn(actual.characterToBring) };
});
import { answerSignup, answerSignupInTransaction, prepareAnswerSignup } from './character-switch';
import { characterToBring } from './signup-rules';

const raid = { id: 'raid', templateId: null, discordThreadId: null } as unknown as Parameters<typeof answerSignup>[0]['raid'];
const answer = (keepCharacter?: boolean) => answerSignup({
  raid, userId: 'member', characterId: null, keepCharacter, notOwned: 'no', actor: { role: 'member' },
  decide: () => ({ ok: true, response: 'accept' }),
  fields: () => ({ response: 'ACCEPT', source: 'WEB', reason: null, setByUserId: null }),
});

describe('answerSignup keepCharacter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.tx.signup.findUnique.mockResolvedValue(h.row);
    h.tx.signup.upsert.mockResolvedValue(h.saved);
    h.tx.user.findUniqueOrThrow.mockResolvedValue({ defaultCharacter: { id: 'main', userId: 'member' }, characters: [] });
  });

  it('gives characterToBring no default, so Undo after Absent keeps the character', async () => {
    expect(await answer(true)).toMatchObject({ ok: true, characterId: 'alt', place: 'roster', placement: "You're on the roster as a Healer." });
    expect(characterToBring).toHaveBeenCalledWith('absent', 'accept', null, null);
  });

  it('preserves the original unexpected error when savepoint cleanup fails', async () => {
    const tx = h.tx as unknown as Parameters<typeof prepareAnswerSignup>[0];
    const original = new Error('Transaction timed out');
    const prepared = await prepareAnswerSignup(tx, {
      raid, userId: 'member', characterId: null, keepCharacter: true, notOwned: 'no', actor: { role: 'member' },
      decide: () => ({ ok: true, response: 'accept' }), fields: () => { throw original; },
    });
    if (!prepared.ok) throw new Error('Expected a prepared answer');
    h.tx.$executeRaw.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Transaction already closed'));
    await expect(answerSignupInTransaction(tx, prepared)).rejects.toBe(original);
  });

  it('without it, Absent → Accept offers the default', async () => {
    await answer().catch(() => undefined); // the switch to the default needs more of the database than this fake has
    expect(characterToBring).toHaveBeenCalledWith('absent', 'accept', null, 'main');
  });
});
