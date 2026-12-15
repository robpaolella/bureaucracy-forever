import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ actor: null as null | { id: string; role: string; rank: string; inGuild: boolean } }));
vi.mock('@/lib/db', () => ({ db: {
  user: { findUnique: async () => store.actor },
  application: { findUnique: async () => ({ id: 'app', status: 'PENDING' }) },
  officerNote: { findUnique: async () => null, create: async () => ({ id: 'note' }) },
  raid: {
    findMany: async () => [],
    findUnique: async () => ({ id: 'raid', name: 'Sample raid', startsAt: new Date(0), durationMin: 60, status: 'DONE', signups: [] }),
  },
  signup: { findMany: async () => [], updateMany: async () => ({ count: 1 }) },
  applicantMessage: { create: async () => ({ id: 'message' }) },
  $transaction: async (run: (tx: unknown) => unknown) => {
    const { db } = await import('@/lib/db');
    return run(db);
  },
} }));
vi.mock('@/lib/class-needs-data', () => ({ setClassNeed: async () => undefined }));
vi.mock('@/lib/interviews', () => {
  const success = async () => ({ ok: true, interview: { id: 'interview' } });
  return { startInterview: success, bookInterview: success, rescheduleInterview: success, proposeTime: success, cancelInterview: success };
});
vi.mock('@/lib/outbox', () => ({ enqueue: async () => undefined }));
vi.mock('./messages/[id]/message', () => ({ readMessage: async () => ({ id: 'message', status: 'QUEUED' }) }));

import { GET as raids } from './raids/route';
import { GET as signups } from './raids/[id]/signups/route';
import { POST as attendance } from './raids/[id]/attendance/route';
import { PUT as needs } from './needs/route';
import { POST as notes } from './applications/[id]/notes/route';
import { POST as messages } from './applications/[id]/messages/route';
import { POST as interview } from './applications/[id]/interview/route';
import { POST as book } from './interviews/[id]/book/route';
import { POST as reschedule } from './interviews/[id]/reschedule/route';
import { POST as propose } from './interviews/[id]/propose/route';
import { POST as cancel } from './interviews/[id]/cancel/route';
import { POST as decision } from './applications/[id]/decision/route';
import { POST as reopen } from './applications/[id]/reopen/route';
import { POST as trial } from './members/[discordId]/trial/route';

const discordId = '100000000000000001';
const lead = { id: 'actor', role: 'MEMBER', rank: 'RAID_LEAD', inGuild: true };
const body = {
  byDiscordId: discordId, authorDiscordId: discordId, discordMessageId: '100000000000000002',
  body: 'Sample message', wowClass: 'warrior', spec: 'Arms', status: 'high',
  startsAt: '2027-01-01T20:00:00Z', timesRevision: 1, bookedAt: '2026-12-01T20:00:00Z',
  attended: [discordId], absent: [],
};
const context = { params: Promise.resolve({ id: 'sample' }) };
const request = (method: string, extra = {}) => new Request(`https://example.test/api/bot/sample?byDiscordId=${discordId}`, {
  method, headers: { authorization: 'Bearer test-secret', 'content-type': 'application/json' },
  ...(method === 'GET' ? {} : { body: JSON.stringify({ ...body, ...extra }) }),
});
const routes = [
  { name: 'broadcast raids', call: () => raids(request('GET')) },
  { name: 'broadcast signups', call: () => signups(request('GET'), context) },
  { name: 'log attendance', call: () => attendance(request('POST'), context) },
  { name: 'recruitment needs', call: () => needs(request('PUT')) },
  { name: 'application notes', call: () => notes(request('POST'), context) },
  { name: 'applicant message', call: () => messages(request('POST'), context) },
  { name: 'start interview', call: () => interview(request('POST'), context) },
  { name: 'book interview', call: () => book(request('POST'), context) },
  { name: 'reschedule interview', call: () => reschedule(request('POST'), context) },
  { name: 'propose interview', call: () => propose(request('POST'), context) },
  { name: 'cancel interview', call: () => cancel(request('POST'), context) },
];

beforeEach(() => {
  vi.stubEnv('BOT_SHARED_SECRET', 'test-secret');
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '100000000000000003');
  store.actor = { ...lead };
});

afterEach(() => vi.unstubAllEnvs());

// Exercise the actual route gates and fresh roster lookup, not a mocked authority helper.
describe.each(routes)('$name actor permissions', ({ call }) => {
  it('returns the same successful result for an officer and a Raid Lead', async () => {
    store.actor = { ...lead, role: 'OFFICER', rank: 'OFFICER' };
    const officer = await call();
    expect(officer.status).toBeGreaterThanOrEqual(200);
    expect(officer.status).toBeLessThan(300);
    const officerBody = await officer.json();
    store.actor = { ...lead };
    const result = await call();
    expect(result.status).toBe(officer.status);
    expect(await result.json()).toEqual(officerBody);
  });

  it.each([
    { name: 'raider', actor: { ...lead, rank: 'RAIDER' } },
    { name: 'social with a stale lead rank', actor: { ...lead, role: 'SOCIAL' } },
    { name: 'departed lead', actor: { ...lead, inGuild: false } },
    { name: 'unknown actor', actor: null },
  ])('refuses $name', async ({ actor }) => {
    store.actor = actor;
    expect((await call()).status).toBe(403);
  });

  it('refuses a Raid Lead with the setting missing; officers still work', async () => {
    vi.stubEnv('DISCORD_ROLE_RAID_LEAD', '');
    expect((await call()).status).toBe(403);
    store.actor = { ...lead, role: 'OFFICER', rank: 'OFFICER' };
    expect((await call()).status).toBeLessThan(300);
  });
});

describe('routes outside the Raid Lead grant', () => {
  it('keeps application decisions officer-only', async () => {
    expect((await decision(request('POST', { status: 'DECLINED' }), context)).status).toBe(403);
  });
  it('keeps application reopening officer-only', async () => {
    expect((await reopen(request('POST'), context)).status).toBe(403);
  });
  it('keeps trial check-ins officer-only', async () => {
    expect((await trial(request('POST', { action: 'promote' }), { params: Promise.resolve({ discordId }) })).status).toBe(403);
  });
});
