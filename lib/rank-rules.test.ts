import { describe, expect, it } from 'vitest';
import { extendedCheckInAt, inGuildFromDiscordRoles, raidLeadConfigured, memberState, memberUpdate, parseSnapshotMember, parseTrialAction, rankFromDiscordRoles, rankRoleIdsFromEnv, roleChangesForAccept, roleChangesForRank, sweepAllowed, trialCheckInDue, type RankRoleIds, type SyncedUser } from './rank-rules';

const IDS: RankRoleIds = { officer: 'O', member: 'M', raider: 'R', trial: 'T', social: 'S', guest: 'G' };
const WITH_LEAD: RankRoleIds = { ...IDS, raidLead: 'L' };

describe('rank from Discord roles', () => {
  it('reads Officer, then Trial, then Raider, else Social; membership needs Guild Member or Officer', () => {
    expect(rankFromDiscordRoles(['M', 'R'], IDS)).toBe('RAIDER');
    expect(rankFromDiscordRoles(['M', 'R', 'T'], IDS)).toBe('TRIAL');
    expect(rankFromDiscordRoles(['O', 'R'], IDS)).toBe('OFFICER');
    expect(rankFromDiscordRoles(['M', 'S'], IDS)).toBe('SOCIAL');
    expect(rankFromDiscordRoles(['M'], IDS)).toBe('SOCIAL');
    expect(inGuildFromDiscordRoles(['M'], IDS)).toBe(true);
    expect(inGuildFromDiscordRoles(['O'], IDS)).toBe(true);
    expect(inGuildFromDiscordRoles(['G', 'R'], IDS)).toBe(false);
  });

  it('reads Raid Lead below Officer and above Trial and Raider, only when its id is configured', () => {
    expect(rankFromDiscordRoles(['M', 'R', 'L'], WITH_LEAD)).toBe('RAID_LEAD');
    expect(rankFromDiscordRoles(['M', 'L'], WITH_LEAD)).toBe('RAID_LEAD');
    expect(rankFromDiscordRoles(['M', 'R', 'T', 'L'], WITH_LEAD)).toBe('RAID_LEAD');
    expect(rankFromDiscordRoles(['O', 'R', 'L'], WITH_LEAD)).toBe('OFFICER');
    expect(rankFromDiscordRoles(['M', 'R'], WITH_LEAD)).toBe('RAIDER');
    expect(rankFromDiscordRoles(['M', 'R', 'L'], IDS)).toBe('RAIDER');
    expect(raidLeadConfigured({ DISCORD_ROLE_RAID_LEAD: 'L' })).toBe(true);
    expect(raidLeadConfigured({ DISCORD_ROLE_RAID_LEAD: '' })).toBe(false);
    expect(raidLeadConfigured({})).toBe(false);
  });

  it('refuses to judge rank at all when the Trial or Raider id is not configured', () => {
    expect(rankFromDiscordRoles(['M', 'R', 'T'], { officer: 'O', member: 'M' })).toBeNull();
    expect(rankFromDiscordRoles(['O'], { officer: 'O', member: 'M', raider: 'R' })).toBeNull();
  });
});

describe('roles from rank', () => {
  it('raiders and officers hold Raider, trials Raider and Trial, socials Social; Officer is never touched', () => {
    expect(roleChangesForRank('RAIDER', IDS)).toEqual({ add: ['R'], remove: ['T', 'S'] });
    expect(roleChangesForRank('OFFICER', IDS)).toEqual({ add: ['R'], remove: ['T', 'S'] });
    expect(roleChangesForRank('TRIAL', IDS)).toEqual({ add: ['R', 'T'], remove: ['S'] });
    expect(roleChangesForRank('SOCIAL', IDS)).toEqual({ add: ['S'], remove: ['R', 'T'] });
  });

  it('raid leads hold Raider and Raid Lead; every other rank loses Raid Lead', () => {
    expect(roleChangesForRank('RAID_LEAD', WITH_LEAD)).toEqual({ add: ['R', 'L'], remove: ['T', 'S'] });
    expect(roleChangesForRank('RAIDER', WITH_LEAD)).toEqual({ add: ['R'], remove: ['T', 'S', 'L'] });
    expect(roleChangesForRank('TRIAL', WITH_LEAD)).toEqual({ add: ['R', 'T'], remove: ['S', 'L'] });
    expect(roleChangesForRank('SOCIAL', WITH_LEAD)).toEqual({ add: ['S'], remove: ['R', 'T', 'L'] });
    expect(roleChangesForRank('RAID_LEAD', IDS)).toEqual({ add: ['R'], remove: ['T', 'S'] });
  });

  it('leaves out ids that are not configured', () => {
    expect(roleChangesForRank('TRIAL', { officer: 'O', member: 'M', raider: 'R' })).toEqual({ add: ['R'], remove: [] });
  });

  it('accepting adds Guild Member and drops Guest, with the rank roles of the path', () => {
    expect(roleChangesForAccept('raider', IDS)).toEqual({ add: ['M', 'R', 'T'], remove: ['G', 'S'] });
    expect(roleChangesForAccept('social', IDS)).toEqual({ add: ['M', 'S'], remove: ['G', 'R', 'T'] });
  });
});

describe('trial check-in', () => {
  const now = new Date('2026-10-15T00:00:00Z');
  const trial = (over: Partial<Parameters<typeof trialCheckInDue>[0]> = {}) => ({ rank: 'TRIAL' as const, trialStartedAt: new Date('2026-10-01T00:00:00Z'), trialNudgedAt: null, trialCheckInAt: null, ...over });

  it('is due fourteen days after the start, once, and only while the rank is still Trial', () => {
    expect(trialCheckInDue(trial(), now)).toBe(true);
    expect(trialCheckInDue(trial({ trialStartedAt: new Date('2026-10-02T00:00:01Z') }), now)).toBe(false);
    expect(trialCheckInDue(trial({ trialNudgedAt: new Date() }), now)).toBe(false);
    expect(trialCheckInDue(trial({ rank: 'RAIDER' }), now)).toBe(false);
    expect(trialCheckInDue(trial({ trialStartedAt: null }), now)).toBe(false);
  });

  it('waits for an extended check-in date instead of the fourteen days', () => {
    expect(trialCheckInDue(trial({ trialCheckInAt: new Date('2026-10-18T00:00:00Z') }), now)).toBe(false);
    expect(trialCheckInDue(trial({ trialCheckInAt: new Date('2026-10-15T00:00:00Z') }), now)).toBe(true);
    // An extension can land before the fourteen days are up; its date is the one that counts.
    expect(trialCheckInDue(trial({ trialStartedAt: new Date('2026-10-10T00:00:00Z'), trialCheckInAt: new Date('2026-10-14T00:00:00Z') }), now)).toBe(true);
    expect(trialCheckInDue(trial({ trialCheckInAt: new Date('2026-10-14T00:00:00Z'), trialNudgedAt: new Date() }), now)).toBe(false);
  });
});

describe('trial check-in answers', () => {
  it('reads promote, and extend with 1 to 7 whole days', () => {
    expect(parseTrialAction({ action: 'promote' })).toEqual({ ok: true, value: { action: 'promote' } });
    expect(parseTrialAction({ action: 'promote', days: 99 })).toEqual({ ok: true, value: { action: 'promote' } });
    expect(parseTrialAction({ action: 'extend', days: 1 })).toEqual({ ok: true, value: { action: 'extend', days: 1 } });
    expect(parseTrialAction({ action: 'extend', days: 7 })).toEqual({ ok: true, value: { action: 'extend', days: 7 } });
    expect(parseTrialAction({ action: 'extend', days: '3' })).toEqual({ ok: true, value: { action: 'extend', days: 3 } });
  });

  it('refuses anything else', () => {
    expect(parseTrialAction({}).ok).toBe(false);
    expect(parseTrialAction({ action: 'demote' }).ok).toBe(false);
    for (const days of [undefined, 0, 8, 2.5, -1, '', 'x', '1e1', null, true]) expect(parseTrialAction({ action: 'extend', days }).ok).toBe(false);
  });

  it('puts the next check-in whole days from now', () => {
    expect(extendedCheckInAt(new Date('2026-10-15T12:00:00Z'), 3)).toEqual(new Date('2026-10-18T12:00:00Z'));
  });
});

describe('snapshot members', () => {
  it('accepts a Discord id, a name and role ids; drops anything else', () => {
    expect(parseSnapshotMember({ discordId: '202297378256977920', name: ' konvett ', roles: ['M', 7], avatarUrl: 'https://cdn.discordapp.com/a.png' })).toEqual({ discordId: '202297378256977920', name: 'konvett', avatarUrl: 'https://cdn.discordapp.com/a.png', roles: ['M'] });
    expect(parseSnapshotMember({ discordId: 'abc', name: 'x', roles: [] })).toBeNull();
    expect(parseSnapshotMember({ discordId: '202297378256977920', name: '', roles: [] })).toBeNull();
    expect(parseSnapshotMember({ discordId: '202297378256977920', name: 'x' })).toBeNull();
    expect(parseSnapshotMember({ discordId: '202297378256977920', name: 'x', roles: [], avatarUrl: 'javascript:alert(1)' })?.avatarUrl).toBeNull();
  });

  it('reads the optional role ids from the environment', () => {
    expect(rankRoleIdsFromEnv({ DISCORD_ROLE_OFFICER: 'O', DISCORD_ROLE_MEMBER: 'M', DISCORD_ROLE_TRIAL: '' })).toEqual({ officer: 'O', member: 'M', raider: undefined, raidLead: undefined, trial: undefined, social: undefined, guest: undefined });
    expect(rankRoleIdsFromEnv({ DISCORD_ROLE_OFFICER: 'O', DISCORD_ROLE_MEMBER: 'M', DISCORD_ROLE_RAID_LEAD: 'L' }).raidLead).toBe('L');
    expect(() => rankRoleIdsFromEnv({ DISCORD_ROLE_OFFICER: 'O' })).toThrow();
  });
});

describe('applying a snapshot entry', () => {
  const now = new Date('2026-10-01T00:00:00Z');
  const base: SyncedUser = { rank: 'RAIDER', role: 'MEMBER', inGuild: true, discordName: 'Konvett', avatarUrl: null, trialStartedAt: null };
  const entry = (roles: string[], name = 'Konvett') => ({ discordId: '202297378256977920', name, avatarUrl: null, roles });

  it('reads role, membership and rank from the roles', () => {
    expect(memberState(entry(['M', 'R']), IDS)).toEqual({ role: 'MEMBER', inGuild: true, rank: 'RAIDER', raidLeadKnown: false });
    expect(memberState(entry(['O']), IDS)).toEqual({ role: 'OFFICER', inGuild: true, rank: 'OFFICER', raidLeadKnown: false });
    expect(memberState(entry([]), IDS)).toEqual({ role: 'SOCIAL', inGuild: false, rank: 'SOCIAL', raidLeadKnown: false });
    expect(memberState(entry(['M', 'R', 'L']), WITH_LEAD)).toEqual({ role: 'MEMBER', inGuild: true, rank: 'RAID_LEAD', raidLeadKnown: true });
  });

  it('writes nothing when nothing changed', () => {
    expect(memberUpdate(base, entry(['M', 'R']), memberState(entry(['M', 'R']), IDS), false, now)).toBeNull();
  });

  it('keeps the rank while a web write is still on its way, but still takes the name', () => {
    expect(memberUpdate(base, entry(['M', 'S'], 'Konv'), memberState(entry(['M', 'S']), IDS), true, now)).toEqual({ discordName: 'Konv' });
  });

  it('leaves the rank alone when the ids cannot judge it', () => {
    const partial: RankRoleIds = { officer: 'O', member: 'M' };
    expect(memberUpdate(base, entry(['M']), memberState(entry(['M']), partial), false, now)).toBeNull();
  });

  it('takes Raid Lead on and off from the roles when its id is configured', () => {
    const lead: SyncedUser = { ...base, rank: 'RAID_LEAD' };
    expect(memberUpdate(base, entry(['M', 'R', 'L']), memberState(entry(['M', 'R', 'L']), WITH_LEAD), false, now)).toEqual({ rank: 'RAID_LEAD', trialStartedAt: null, trialNudgedAt: null, trialCheckInAt: null });
    expect(memberUpdate(lead, entry(['M', 'R']), memberState(entry(['M', 'R']), WITH_LEAD), false, now)).toEqual({ rank: 'RAIDER', trialStartedAt: null, trialNudgedAt: null, trialCheckInAt: null });
  });

  it('without the Raid Lead id, keeps a stored Raid Lead but still syncs everyone else and the other fields', () => {
    const lead: SyncedUser = { ...base, rank: 'RAID_LEAD' };
    expect(memberUpdate(lead, entry(['M', 'R']), memberState(entry(['M', 'R']), IDS), false, now)).toBeNull();
    expect(memberUpdate(lead, entry(['M', 'S'], 'Konv'), memberState(entry(['M', 'S']), IDS), false, now)).toEqual({ discordName: 'Konv' });
    expect(memberUpdate(lead, entry(['O', 'R']), memberState(entry(['O', 'R']), IDS), false, now)).toMatchObject({ role: 'OFFICER', rank: 'OFFICER' });
    expect(memberUpdate(lead, entry([]), memberState(entry([]), IDS), false, now)).toMatchObject({ inGuild: false, rank: 'SOCIAL' });
    expect(memberUpdate(base, entry(['M', 'R', 'T']), memberState(entry(['M', 'R', 'T']), IDS), false, now)).toMatchObject({ rank: 'TRIAL' });
  });

  it('starts the trial clock on entering Trial, keeps it while staying, clears it, the nudge and any extension on leaving', () => {
    expect(memberUpdate(base, entry(['M', 'R', 'T']), memberState(entry(['M', 'R', 'T']), IDS), false, now)).toEqual({ rank: 'TRIAL', trialStartedAt: now, trialCheckInAt: null });
    const started = new Date('2026-09-20T00:00:00Z');
    const trial: SyncedUser = { ...base, rank: 'TRIAL', trialStartedAt: started };
    expect(memberUpdate(trial, entry(['M', 'R', 'T']), memberState(entry(['M', 'R', 'T']), IDS), false, now)).toBeNull();
    expect(memberUpdate(trial, entry(['M', 'R']), memberState(entry(['M', 'R']), IDS), false, now)).toEqual({ rank: 'RAIDER', trialStartedAt: null, trialNudgedAt: null, trialCheckInAt: null });
  });

  it('records a leaver as out of the guild and social', () => {
    expect(memberUpdate(base, entry([]), memberState(entry([]), IDS), false, now)).toEqual({ role: 'SOCIAL', inGuild: false, rank: 'SOCIAL', trialStartedAt: null, trialNudgedAt: null, trialCheckInAt: null });
  });

  it('refuses a sweep that would drop more than a quarter of a guild of eight or more', () => {
    expect(sweepAllowed(40, 0)).toBe(true);
    expect(sweepAllowed(40, 10)).toBe(true);
    expect(sweepAllowed(40, 11)).toBe(false);
    expect(sweepAllowed(5, 4)).toBe(true);
  });
});
