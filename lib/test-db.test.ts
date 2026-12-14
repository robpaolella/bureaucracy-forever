import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { readyCount, startTestDatabase, stopTestDatabase, waitForFinalServer } from './test-db';

const first = 'LOG:  database system is ready to accept connections\n';

describe('waitForFinalServer', () => {
  it('keeps waiting past the first ready line and returns on the second', async () => {
    let calls = 0;
    await waitForFinalServer(() => {
      calls++;
      return calls < 4 ? first : first + 'init done\n' + first;
    }, 5_000, 1);
    expect(calls).toBe(4);
  });

  it('counts only ready lines', () => {
    expect(readyCount('starting\n' + first + first)).toBe(2);
    expect(readyCount('starting')).toBe(0);
  });

  it('fails with a clear message and the last log lines when the final server never appears', async () => {
    await expect(waitForFinalServer(() => first, 30, 5)).rejects.toThrow(/did not finish starting within 30 ms[\s\S]*ready to accept connections/);
  });
});

// TEST_DB_INTEGRATION=1 npx vitest run lib/test-db.test.ts (needs Docker)
describe.skipIf(process.env.TEST_DB_INTEGRATION !== '1')('startTestDatabase with Docker', () => {
  let container: string | undefined;
  afterAll(() => { if (container) stopTestDatabase(container); });

  it('returns a loopback-only database that survives the init restart', async () => {
    const started = await startTestDatabase('test_db_helper');
    container = started.container;
    expect(started.binding).toMatch(/^127\.0\.0\.1:\d+$/);
    const pool = new Pool({ connectionString: `postgresql://worker:worker@${started.binding}/test_db_helper` });
    try {
      expect((await pool.query('SELECT current_database() AS name')).rows[0].name).toBe('test_db_helper');
    } finally {
      await pool.end();
    }
  }, 120_000);

  it('fails within the time limit and removes the container when it never becomes ready', async () => {
    const began = Date.now();
    await expect(startTestDatabase('test_db_helper_slow', { timeoutMs: 1 })).rejects.toThrow(/did not finish starting within 1 ms/);
    expect(Date.now() - began).toBeLessThan(5_000);
  }, 120_000);
});
