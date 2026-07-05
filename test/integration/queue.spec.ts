import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import { loadConfig } from '../../src/config/config';
import { runMigrations } from '../../src/db/migrate';
import { NonRetryableError, RetryableError } from '../../src/queue/errors';
import { Job, JobsRepository } from '../../src/queue/jobs.repository';

describe('queue core', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let repo: JobsRepository;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine').start();
    const client = new Client({
      connectionString: container.getConnectionUri(),
    });
    await client.connect();
    await runMigrations(client);
    await client.end();
    pool = new Pool({
      connectionString: container.getConnectionUri(),
      max: 12,
    });
    repo = new JobsRepository(pool, loadConfig({}));
  }, 120000);

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE jobs');
  });

  async function insertJob(
    overrides: Record<string, unknown> = {},
  ): Promise<Job> {
    const cols = { type: 'noop', payload: '{}', ...overrides };
    const keys = Object.keys(cols);
    const params = keys.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await pool.query<Job>(
      `INSERT INTO jobs (${keys.join(', ')}) VALUES (${params}) RETURNING *`,
      Object.values(cols),
    );
    return rows[0];
  }

  async function fetchJob(
    id: string,
  ): Promise<Job & { run_at_future: boolean }> {
    const { rows } = await pool.query(
      'SELECT *, run_at > now() AS run_at_future FROM jobs WHERE id = $1',
      [id],
    );
    return rows[0] as Job & { run_at_future: boolean };
  }

  it('MONEY TEST: 50 jobs drained by 10 parallel claimers, each processed exactly once', async () => {
    await pool.query(
      `INSERT INTO jobs (type, payload)
       SELECT 'noop', '{}'::jsonb FROM generate_series(1, 50)`,
    );

    async function drain(): Promise<string[]> {
      const claimed: string[] = [];
      for (;;) {
        const job = await repo.claim(60);
        if (!job) return claimed;
        claimed.push(job.id);
        await repo.complete(job.id, { ok: true });
      }
    }

    const perClaimer = await Promise.all(
      Array.from({ length: 10 }, () => drain()),
    );
    const allClaims = perClaimer.flat();

    expect(allClaims).toHaveLength(50);
    expect(new Set(allClaims).size).toBe(50);

    const { rows } = await pool.query<{
      status: string;
      attempts: number;
      n: string;
    }>(
      'SELECT status, attempts, count(*) AS n FROM jobs GROUP BY status, attempts',
    );
    expect(rows).toEqual([{ status: 'succeeded', attempts: 1, n: '50' }]);
  });

  it('claims oldest first and increments attempts with a lease', async () => {
    const older = await insertJob({
      created_at: new Date(Date.now() - 120000),
    });
    await insertJob({ created_at: new Date(Date.now() - 60000) });

    const job = await repo.claim(60);
    expect(job?.id).toBe(older.id);
    expect(job?.status).toBe('running');
    expect(job?.attempts).toBe(1);
    expect(job?.lease_expires_at).toBeInstanceOf(Date);
  });

  it('does not claim jobs scheduled in the future', async () => {
    await pool.query(
      `INSERT INTO jobs (type, payload, run_at) VALUES ('noop', '{}', now() + interval '1 hour')`,
    );
    expect(await repo.claim(60)).toBeNull();
  });

  it('complete moves running to succeeded with the result', async () => {
    const { id } = await insertJob();
    await repo.claim(60);
    await repo.complete(id, { rows: 3 });

    const job = await fetchJob(id);
    expect(job.status).toBe('succeeded');
    expect(job.result).toEqual({ rows: 3 });
    expect(job.lease_expires_at).toBeNull();
  });

  it('a retryable failure keeps the checkpoint so a retry can resume', async () => {
    const { id } = await insertJob();
    const job = (await repo.claim(60))!;
    await repo.checkpoint(id, 500, 1000, 60);
    await repo.fail(job, new RetryableError('flaky'));

    const failed = await fetchJob(id);
    expect(failed.status).toBe('pending');
    expect(failed.checkpoint).toBe(500);
    expect(failed.total).toBe(1000);
  });

  it('retryable failure requeues with attempts kept and future run_at', async () => {
    const { id } = await insertJob();
    const claimed = (await repo.claim(60))!;
    await repo.fail(claimed, new RetryableError('smtp down'));

    const job = await fetchJob(id);
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(1);
    expect(job.run_at_future).toBe(true);
    expect(job.lease_expires_at).toBeNull();
    expect(job.last_error).toBe('smtp down');
  });

  it('retryable failure on the last attempt goes to failed', async () => {
    const { id } = await insertJob({ max_attempts: 1 });
    const claimed = (await repo.claim(60))!;
    await repo.fail(claimed, new RetryableError('still down'));

    const job = await fetchJob(id);
    expect(job.status).toBe('failed');
    expect(job.last_error).toBe('still down');
  });

  it('non-retryable failure goes straight to failed with attempts left', async () => {
    const { id } = await insertJob();
    const claimed = (await repo.claim(60))!;
    await repo.fail(claimed, new NonRetryableError('bad payload'));

    const job = await fetchJob(id);
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(1);
    expect(job.last_error).toBe('bad payload');
  });

  it('unknown errors are treated as retryable', async () => {
    const { id } = await insertJob();
    const claimed = (await repo.claim(60))!;
    await repo.fail(claimed, new Error('???'));

    expect((await fetchJob(id)).status).toBe('pending');
  });

  it('reaper requeues an expired lease with attempts remaining', async () => {
    const { id } = await insertJob();
    await repo.claim(60);
    await pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );

    const { requeued, deadLettered } = await repo.reap();
    expect(requeued).toEqual([id]);
    expect(deadLettered).toEqual([]);

    const job = await fetchJob(id);
    expect(job.status).toBe('pending');
    expect(job.lease_expires_at).toBeNull();
  });

  it('reaper dead-letters an expired lease at max attempts', async () => {
    const { id } = await insertJob({ max_attempts: 1 });
    await repo.claim(60);
    await pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );

    const { requeued, deadLettered } = await repo.reap();
    expect(deadLettered).toEqual([id]);
    expect(requeued).toEqual([]);

    const job = await fetchJob(id);
    expect(job.status).toBe('failed');
    expect(job.last_error).toBe(
      'lease expired after max attempts (worker crash suspected)',
    );
  });

  it('reaper leaves live leases and pending jobs alone', async () => {
    const running = await insertJob();
    await repo.claim(600);
    const pending = await insertJob();

    const { requeued, deadLettered } = await repo.reap();
    expect(requeued).toEqual([]);
    expect(deadLettered).toEqual([]);
    expect((await fetchJob(running.id)).status).toBe('running');
    expect((await fetchJob(pending.id)).status).toBe('pending');
  });
});
