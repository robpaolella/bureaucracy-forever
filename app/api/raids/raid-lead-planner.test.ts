import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: null as { role: string; discordId: string; name: string } | null,
  rank: null as { rank: string; inGuild: boolean } | null,
  lookup: vi.fn(),
}));

vi.mock('@/lib/session', () => ({ getSession: async () => mocks.session }));
vi.mock('@/lib/outbox', () => ({ enqueue: vi.fn() }));
// Every other read finds nothing, so a request that passes the guard stops at its own 400 or 404.
vi.mock('@/lib/db', () => {
  const model = (name: string) => new Proxy({}, { get: (_t, method: string) => async (args: { where?: { discordId?: string } }) => {
    if (name === 'user' && method === 'findUnique') { mocks.lookup(args); return args.where?.discordId ? mocks.rank : null; }
    return method === 'count' ? 0 : method === 'findMany' ? [] : null;
  } });
  const db: object = new Proxy({}, { get: (_t, name: string) => (name === '$transaction' ? (fn: (tx: object) => unknown) => fn(db) : model(name)) });
  return { db };
});

import { PATCH as editRaid, DELETE as cancelRaid } from './[id]/route';
import { POST as attendance } from './[id]/attendance/route';
import { POST as remind } from './[id]/remind/route';
import { PUT as reserve } from './[id]/reserves/route';
import { PUT as answer } from './[id]/signup/route';
import { PUT as switchCharacter } from './[id]/signup/character/route';
import { PATCH as moveSignup, DELETE as removeSignup } from './[id]/signups/[userId]/route';
import { POST as addSeries } from '../raid-series/route';
import { PATCH as editSeries } from '../raid-series/[id]/route';
import { POST as addTemplate } from '../raid-templates/route';
import { PATCH as editTemplate } from '../raid-templates/[id]/route';

// The Raid Lead check reads the signed-in member's own row by Discord id.
const rankLookups = () => mocks.lookup.mock.calls.filter(([args]) => args.select?.rank);
const json = (body: unknown = {}) => new Request('https://example.test/api', { method: 'POST', body: JSON.stringify(body) });
const at = { params: Promise.resolve({ id: 'r1', userId: 'u9' }) };
// Each call is a raid-planner action; a Raid Lead gets past the 403 and meets the 400 or 404 of an empty database.
const actions: [string, () => Promise<Response>][] = [
  ['edit a raid', () => editRaid(json(), at)],
  ['delete a raid', () => cancelRaid(json(), at)],
  ['take attendance', () => attendance(json(), at)],
  ['remind core members', () => remind(json(), at)],
  ['move a signup', () => moveSignup(json({ standing: 'BENCH' }), at)],
  ['remove a signup', () => removeSignup(json(), at)],
  ['answer for a member', () => answer(json({ response: 'accept', forUserId: 'u9' }), at)],
  ['choose a member\'s character', () => switchCharacter(json({ characterId: 'c1', forUserId: 'u9' }), at)],
  ['reserve for a member', () => reserve(json({ characterId: 'c1', hr: null, sr: null, forUserId: 'u9' }), at)],
  ['add a series', () => addSeries(json())],
  ['edit a series', () => editSeries(json({}), at)],
  ['add a template', () => addTemplate(json())],
  ['edit a template', () => editTemplate(json({}), at)],
];

describe('Raid Lead raid-planner permissions (#829)', () => {
  beforeEach(() => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '200000000000000006');
    vi.stubEnv('LOOT_ENABLED', '1');
    mocks.lookup.mockReset();
    mocks.session = { role: 'member', discordId: '2', name: 'Lead' };
    mocks.rank = { rank: 'RAID_LEAD', inGuild: true };
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(actions)('lets a Raid Lead %s', async (_name, call) => {
    const status = (await call()).status;
    expect(status).not.toBe(401);
    expect(status).not.toBe(403);
    expect(rankLookups()).toHaveLength(1);
  });

  it.each(actions)('refuses a raider to %s', async (_name, call) => {
    mocks.rank = { rank: 'RAIDER', inGuild: true };
    expect((await call()).status).toBe(403);
  });

  it.each(actions)('refuses a social to %s, without a lookup', async (_name, call) => {
    mocks.session = { role: 'social', discordId: '3', name: 'Social' };
    expect((await call()).status).toBe(403);
    expect(rankLookups()).toHaveLength(0);
  });

  it.each(actions)('refuses a Raid Lead to %s while the Raid Lead role is not set', async (_name, call) => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    expect((await call()).status).toBe(403);
    expect(rankLookups()).toHaveLength(0);
  });

  it.each(actions)('leaves an officer able to %s, without a lookup', async (_name, call) => {
    mocks.session = { role: 'officer', discordId: '1', name: 'Officer' };
    const status = (await call()).status;
    expect(status).not.toBe(403);
    expect(rankLookups()).toHaveLength(0);
  });

  it('keeps a Raid Lead\'s own answer a member\'s: no forUserId, no officer rights needed', async () => {
    const res = await answer(json({ response: 'accept' }), at);
    expect(res.status).toBe(404);
  });
});
