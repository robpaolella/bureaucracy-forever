import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ session: null as null | { role: string; discordId: string; name: string }, user: vi.fn(), write: vi.fn(), inbox: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidateTag: vi.fn() }));
vi.mock('@/lib/session', () => ({ getSession: async () => m.session }));
vi.mock('@/lib/db', () => ({ db: {
  user: { findUnique: m.user }, application: { findUnique: async () => ({ id: 'app' }) },
  officerNote: { create: async (args: unknown) => { m.write(args); return { id: 'note', createdAt: new Date('2026-12-14') }; } },
  classNeed: { updateMany: async (args: unknown) => { m.write(args); return { count: 1 }; } },
  $transaction: async (fn: (tx: unknown) => unknown) => { const { db } = await import('@/lib/db'); return fn(db); },
} }));
vi.mock('@/lib/users', () => ({ ensureUser: async () => ({ id: 'lead' }) }));
vi.mock('@/lib/outbox', () => ({ enqueue: m.write }));
vi.mock('@/lib/applications-data', () => ({ loadInbox: m.inbox }));
vi.mock('@/lib/roster-availability', () => ({
  getRosterAvailability: async () => [],
  loadNotSubmitted: async () => [{ discordId: '2', discordName: 'Sample Member' }],
}));
vi.mock('@/lib/class-needs-data', () => ({ getClassNeeds: async () => [], setClassNeed: m.write, CLASS_NEEDS_TAG: 'needs' }));
import { GET as inbox } from '@/app/api/applications/route';
import { POST as note } from '@/app/api/applications/[id]/notes/route';
import { PATCH as decision } from '@/app/api/applications/[id]/route';
import { GET as heatmap } from '@/app/api/availability/heatmap/route';
import { POST as nudge } from '@/app/api/availability/nudge/route';
import { PUT as needs } from '@/app/api/class-needs/route';
import { PUT as featured } from '@/app/api/class-needs/featured/route';
import { requireOfficer, requireOfficerOrRaidLead } from '@/app/api/_officer';

const params = { params: Promise.resolve({ id: 'app' }) };
const request = (body: unknown) => new Request('http://localhost', { method: 'POST', body: JSON.stringify(body) });
const calls = [
  ['inbox', () => inbox(), 200],
  ['notes', () => note(request({ body: 'Local sample note' }), params), 201],
  ['heatmap', () => heatmap(new NextRequest('http://localhost/api/availability/heatmap?tz=UTC')), 200],
  ['nudge', () => nudge(), 200],
  ['needs', () => needs(request({ wowClass: 'priest', spec: 'Holy', status: 'high' })), 200],
  ['featured', () => featured(request({ wowClass: 'priest', spec: 'Holy', featured: true })), 200],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DISCORD_ROLE_RAID_LEAD', 'sample-role');
  m.session = { role: 'member', discordId: '1', name: 'Sample Lead' };
  m.user.mockResolvedValue({ rank: 'RAID_LEAD', inGuild: true });
  m.inbox.mockResolvedValue([{ id: 'app' }]);
});
afterEach(() => vi.unstubAllEnvs());

it.each(calls)('lets a Raid Lead use %s', async (_name, call, status) => {
  const response = await call();
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
});
it.each(calls)('preserves officer access to %s without a roster lookup', async (_name, call, status) => {
  m.session!.role = 'officer';
  expect((await call()).status).toBe(status);
  expect(m.user).not.toHaveBeenCalled();
});
it.each(calls)('denies unauthorized callers to %s before side effects', async (_name, call) => {
  for (const role of ['member', 'social']) {
    m.session!.role = role;
    m.user.mockResolvedValue({ rank: 'RAIDER', inGuild: true });
    expect((await call()).status).toBe(403);
  }
  m.session = null;
  expect((await call()).status).toBe(401);
  expect(m.write).not.toHaveBeenCalled();
  expect(m.inbox).not.toHaveBeenCalled();
});
it.each([{ status: 'accepted', acceptAs: 'raider' }, { status: 'declined', message: { kind: 'none' } }, { path: 'social' }])('refuses a Raid Lead decision %j', async (body) => {
  expect((await decision(request(body), params)).status).toBe(403);
  expect(m.write).not.toHaveBeenCalled();
});
it('keeps the two API guards distinct', async () => {
  expect(await requireOfficerOrRaidLead()).toHaveProperty('session.discordId', '1');
  const denied = await requireOfficer();
  expect('deny' in denied && denied.deny.status).toBe(403);
});
