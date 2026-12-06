/**
 * Outbox scheduling rules (SYNC-SPEC §4 /outbox, §5). Pure, so the backoff and the lock
 * timeout are unit-tested apart from the database.
 */
export const MAX_ATTEMPTS = 5;
/** A RUNNING job the bot never acked is handed out again after this long. */
export const LOCK_TIMEOUT_MS = 5 * 60_000;

export type JobType =
  | 'application.post'
  | 'application.update'
  | 'application.note.post'
  | 'application.note.edit'
  | 'application.note.delete'
  | 'application.decide'
  | 'application.reopen'
  | 'application.nudge'
  | 'application.message.send'
  | 'application.message.copy'
  | 'raid.post'
  | 'raid.update'
  | 'raid.remind'
  | 'raid.reserves.remind'
  | 'raid.lock'
  | 'raid.cancel'
  | 'raid.close'
  | 'raid.delete'
  | 'raid.slot.given'
  | 'raid.standby.moved'
  | 'raid.signup.changed'
  | 'raid.core.released'
  | 'raid.core.remind'
  | 'raid.officers.post'
  | 'member.roles.sync'
  | 'member.classes.sync'
  | 'trial.checkin'
  | 'interview.request'
  | 'interview.times'
  | 'interview.booked'
  | 'interview.moved'
  | 'interview.proposed'
  | 'interview.ended'
  | 'interview.headsup'
  | 'interview.remind'
  | 'interview.joined'
  | 'interview.digest'
  | 'interview.clash'
  | 'officers.notify';

/** `{ ok: false }` acks: PENDING again after 2^attempts minutes, FAILED after the fifth try. */
export function nextAttempt(attempts: number, now: Date): { status: 'PENDING' | 'FAILED'; attempts: number; runAfter: Date } {
  const next = attempts + 1;
  if (next >= MAX_ATTEMPTS) return { status: 'FAILED', attempts: next, runAfter: now };
  return { status: 'PENDING', attempts: next, runAfter: new Date(now.getTime() + 2 ** next * 60_000) };
}

/** Which claimed jobs count as abandoned by the bot. */
export function lockExpired(lockedAt: Date | null, now: Date): boolean {
  return lockedAt !== null && now.getTime() - lockedAt.getTime() > LOCK_TIMEOUT_MS;
}

/** The ack body the bot sends. */
export type AckBody = { ok: true; result?: Record<string, unknown> } | { ok: false; error: string };

export function parseAck(body: unknown): AckBody | null {
  const b = (body && typeof body === 'object' ? body : null) as Record<string, unknown> | null;
  if (!b || typeof b.ok !== 'boolean') return null;
  if (b.ok) return { ok: true, result: b.result && typeof b.result === 'object' ? (b.result as Record<string, unknown>) : undefined };
  return { ok: false, error: typeof b.error === 'string' && b.error ? b.error.slice(0, 1000) : 'unknown error' };
}

/**
 * SYNC-SPEC §5: one job per entity in flight. Given the candidates in claim order and the
 * entities that already have a fresh RUNNING job, keep only the first candidate per free
 * entity; the rest wait for the next poll.
 */
export function oneJobPerEntity<T extends { entity: string }>(candidates: T[], busy: ReadonlySet<string>): T[] {
  const taken = new Set(busy);
  const out: T[] = [];
  for (const c of candidates) {
    if (taken.has(c.entity)) continue;
    taken.add(c.entity);
    out.push(c);
  }
  return out;
}

/**
 * An officers' post waits while an older one for the same raid is unfinished (PENDING, even
 * backed off, or RUNNING): the first post's ack stores the thread the later ones post in
 * (SYNC-SPEC §8, Officers' raid threads). Other jobs never wait on it.
 */
export function waitsForEarlierPost(job: { id: string; type: string; payload: unknown; createdAt: Date }, unfinished: { id: string; payload: unknown; createdAt: Date }[]): boolean {
  if (job.type !== 'raid.officers.post') return false;
  const raidOf = (payload: unknown) => String((payload as Record<string, unknown> | null)?.raidId ?? '');
  return unfinished.some((other) => other.id !== job.id && raidOf(other.payload) === raidOf(job.payload)
    && (other.createdAt.getTime() < job.createdAt.getTime() || (other.createdAt.getTime() === job.createdAt.getTime() && other.id < job.id)));
}

/** The entity a job belongs to, so the bot can order work per entity. */
export function entityKey(type: JobType, payload: Record<string, unknown>): string {
  // Interview jobs run in order with their application's other jobs (SYNC-SPEC §12).
  // The digest and the clash notice are not application jobs: one officers message each (§12).
  if (type === 'interview.digest' || type === 'interview.clash') return 'officers';
  if (type.startsWith('application.') || type.startsWith('interview.')) return `application:${String(payload.applicationId ?? '')}`;
  if (type.startsWith('raid.')) return `raid:${String(payload.raidId ?? '')}`;
  if (type === 'member.roles.sync' || type === 'member.classes.sync' || type === 'trial.checkin') return `member:${String(payload.discordId ?? '')}`;
  return 'officers';
}
