import { execFileSync, spawnSync } from 'node:child_process';
import { Client } from 'pg';

// Shared setup for the integration suites that own a disposable, loopback-only Postgres.
// The postgres image starts a temporary server to run its init, then restarts: only the second
// "ready to accept connections" is the real server. A connection made after the first can be reset
// mid-setup, so the helper waits for the second line, then for a query to succeed.
const READY = /ready to accept connections/g;
const POLL_MS = 250;

export const readyCount = (log: string) => (log.match(READY) ?? []).length;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once `getLog()` shows the final server is up; throws with the last log lines at `timeoutMs`. */
export async function waitForFinalServer(getLog: () => string, timeoutMs: number, pollMs = POLL_MS, deadline = Date.now() + timeoutMs) {
  for (;;) {
    const log = getLog();
    if (readyCount(log) >= 2) return;
    if (Date.now() >= deadline) {
      const tail = log.trim().split('\n').slice(-5).join('\n');
      throw new Error(`Test database did not finish starting within ${timeoutMs} ms. Last log lines:\n${tail}`);
    }
    await sleep(pollMs);
  }
}

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000 }).trim();

export const stopTestDatabase = (container: string) => docker('stop', container);

/**
 * Starts a throwaway Postgres 17 with user and password `worker`, bound to loopback only, and
 * returns once the final server answers a query. Callers build their own Pool from `binding`
 * and stop it with `stopTestDatabase(container)` in teardown.
 */
export async function startTestDatabase(database: string, { timeoutMs = 60_000 }: { timeoutMs?: number } = {}) {
  const deadline = Date.now() + timeoutMs;
  const container = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=worker', '-e', 'POSTGRES_USER=worker', '-e', `POSTGRES_DB=${database}`, 'postgres:17');
  try {
    const binding = docker('port', container, '5432/tcp');
    if (!/^127\.0\.0\.1:\d+$/.test(binding)) throw new Error('Expected loopback-only database');
    await waitForFinalServer(() => {
      const logs = spawnSync('docker', ['logs', container], { encoding: 'utf8', timeout: 10_000 });
      return logs.stdout + logs.stderr;
    }, timeoutMs, POLL_MS, deadline);
    // The server is final now; retry only a connection that still fails, within what is left of the limit.
    for (;;) {
      const client = new Client({ connectionString: `postgresql://worker:worker@${binding}/${database}`, connectionTimeoutMillis: 2_000, query_timeout: 2_000 });
      client.on('error', () => {});
      try {
        await client.connect();
        await client.query('SELECT 1');
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw new Error(`Test database started but did not accept a query within ${timeoutMs} ms: ${(error as Error).message}`);
        await sleep(POLL_MS);
      } finally {
        await client.end().catch(() => {});
      }
    }
    return { container, binding };
  } catch (error) {
    // kill, not stop: the failed server has nothing worth a graceful shutdown, and this keeps failure inside the limit.
    try { docker('kill', container); } catch { /* already gone */ }
    throw error;
  }
}
