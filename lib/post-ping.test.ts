import { describe, expect, it, vi } from 'vitest';
import { decidePostPing, loadPostPing, postPingFor, totalSlots } from './post-ping';

// Hyjal's 20: 2 tanks, 4 healers, 14 DPS.
const hyjal = { tank: 2, healer: 4, dps: 14 };

describe('decidePostPing (#808)', () => {
  it('pings the core members when they fill every slot exactly', () => {
    expect(decidePostPing(hyjal, 20)).toBe('CORE');
  });
  it('pings the Raider role when the core list is one short', () => {
    expect(decidePostPing(hyjal, 19)).toBe('RAIDER');
  });
  it('pings the core members when there are more core characters than slots', () => {
    expect(decidePostPing(hyjal, 23)).toBe('CORE');
  });
  it('pings the Raider role for an empty core list, even on a raid with no slots', () => {
    expect(decidePostPing(hyjal, 0)).toBe('RAIDER');
    expect(decidePostPing({ tank: 0, healer: 0, dps: 0 }, 0)).toBe('RAIDER');
  });
  it('counts slots from the older four-number shape, melee and ranged as DPS', () => {
    expect(totalSlots({ tank: 2, healer: 4, melee: 6, ranged: 8 })).toBe(20);
    expect(decidePostPing({ tank: 2, healer: 4, melee: 6, ranged: 8 }, 20)).toBe('CORE');
  });
  it('keeps the Raider ping for a raid with no slots (malformed numbers), rather than throwing', () => {
    expect(totalSlots(null)).toBe(0);
    expect(decidePostPing(null, 1)).toBe('RAIDER');
  });
});

describe('postPingFor', () => {
  it('counts only the raid\'s active core entries, so a released one does not count', async () => {
    const count = vi.fn().mockResolvedValue(19);
    const tx = { raidCore: { count } } as unknown as Parameters<typeof postPingFor>[0];
    expect(await postPingFor(tx, 'r', hyjal)).toBe('RAIDER');
    expect(count).toHaveBeenCalledExactlyOnceWith({ where: { raidId: 'r', releasedAt: null } });
  });
});

describe('loadPostPing', () => {
  const client = (postPing: string | null | undefined, core: string[] = []) => {
    const findMany = vi.fn().mockResolvedValue(core.map((discordId) => ({ user: { discordId } })));
    return { findMany, client: { raid: { findUnique: vi.fn().mockResolvedValue(postPing === undefined ? null : { postPing }) }, raidCore: { findMany } } as unknown as Parameters<typeof loadPostPing>[0] };
  };
  it('is null for an unknown raid', async () => {
    expect(await loadPostPing(client(undefined).client, 'r')).toBeNull();
  });
  it('sends null and no ids before the raid is queued for posting', async () => {
    const c = client(null, ['1']);
    expect(await loadPostPing(c.client, 'r')).toEqual({ postPing: null, postPingDiscordIds: [], postPingPair: false });
    expect(c.findMany).not.toHaveBeenCalled();
  });
  it('sends raider and none without reading the core list', async () => {
    for (const kind of ['RAIDER', 'NONE']) {
      const c = client(kind, ['1']);
      expect(await loadPostPing(c.client, 'r')).toEqual({ postPing: kind.toLowerCase(), postPingDiscordIds: [], postPingPair: false });
      expect(c.findMany).not.toHaveBeenCalled();
    }
  });
  it.each(['firstNight', 'followUp'])('reads both active lists through %s, ordered together and deduplicated', async (relation) => {
    const c = client('CORE', ['222', '111', '222']);
    vi.mocked(c.client.raid.findUnique).mockResolvedValue({ postPing: 'CORE', [relation]: { id: 'other', cancelledAt: null } } as never);
    expect(await loadPostPing(c.client, 'r')).toEqual({ postPing: 'core', postPingDiscordIds: ['222', '111'], postPingPair: true });
    expect(c.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { raidId: { in: ['r', 'other'] }, releasedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }));
  });
  it.each(['firstNight', 'followUp'])('an alone post excludes the restored %s', async (relation) => {
    const c = client('CORE', ['111']);
    vi.mocked(c.client.raid.findUnique).mockResolvedValue({ postPing: 'CORE', postPingAlone: true, [relation]: { id: 'other', cancelledAt: null } } as never);
    expect(await loadPostPing(c.client, 'r')).toEqual({ postPing: 'core', postPingDiscordIds: ['111'], postPingPair: false });
    expect(c.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { raidId: 'r', releasedAt: null } }));
  });
  it.each(['CORE', 'RAIDER', 'NONE', null])('reports pair scope only for CORE with an uncancelled partner (%s)', async (postPing) => {
    const c = client(postPing);
    vi.mocked(c.client.raid.findUnique).mockResolvedValue({ postPing, postPingAlone: false, followUp: { id: 'other', cancelledAt: null } } as never);
    expect((await loadPostPing(c.client, 'r'))?.postPingPair).toBe(postPing === 'CORE');
    vi.mocked(c.client.raid.findUnique).mockResolvedValue({ postPing, postPingAlone: false, followUp: { id: 'other', cancelledAt: new Date() } } as never);
    expect((await loadPostPing(c.client, 'r'))?.postPingPair).toBe(false);
  });
  it('sends core with the active core members as they are now, oldest entry first', async () => {
    const c = client('CORE', ['111', '222']);
    expect(await loadPostPing(c.client, 'r')).toEqual({ postPing: 'core', postPingDiscordIds: ['111', '222'], postPingPair: false });
    expect(c.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { raidId: 'r', releasedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }));
  });
});
