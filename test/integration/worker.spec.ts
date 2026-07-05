import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import { AppConfig, loadConfig } from '../../src/config/config';
import { runMigrations } from '../../src/db/migrate';
import { HandlerRegistry } from '../../src/handlers/registry';
import { RetryableError } from '../../src/queue/errors';
import { Job, JobsRepository } from '../../src/queue/jobs.repository';
import { WorkerService } from '../../src/queue/worker.service';

describe('worker', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let repo: JobsRepository;
  let config: AppConfig;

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
    config = {
      ...loadConfig({}),
      WORKER_CONCURRENCY: 2,
      POLL_INTERVAL_MS: 25,
      REAPER_INTERVAL_MS: 40,
    };
    repo = new JobsRepository(pool, config);
  }, 120000);

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE jobs');
  });

  function makeWorker(handlers: HandlerRegistry): WorkerService {
    return new WorkerService(repo, config, handlers);
  }

  async function insertJob(type: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO jobs (type, payload) VALUES ($1, '{}') RETURNING id`,
      [type],
    );
    return rows[0].id;
  }

  async function fetchJob(id: string): Promise<Job> {
    const { rows } = await pool.query<Job>('SELECT * FROM jobs WHERE id = $1', [
      id,
    ]);
    return rows[0];
  }

  async function until<T>(
    probe: () => Promise<T | null>,
    timeoutMs = 5000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await probe();
      if (found !== null) return found;
      if (Date.now() > deadline) throw new Error('until: timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it('checkpoint saves the bookmark and extends the lease, only while running', async () => {
    const id = await insertJob('work');
    await repo.claim(60);

    await repo.checkpoint(id, 42, 100, 7200);
    const { rows } = await pool.query<{
      checkpoint: number;
      total: number;
      extended: boolean;
    }>(
      `SELECT checkpoint, total, lease_expires_at > now() + interval '1 hour' AS extended
       FROM jobs WHERE id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ checkpoint: 42, total: 100, extended: true });

    await repo.complete(id, null);
    await repo.checkpoint(id, 7, 100, 60);
    expect((await fetchJob(id)).checkpoint).toBe(42);
  });

  it('processes a job through its handler to succeeded', async () => {
    const seen: number[][] = [];
    const worker = makeWorker({
      work: async (job, ctx) => {
        await ctx.checkpoint(1, 2);
        seen.push([1, 2]);
        return { answer: 42 };
      },
    });
    const id = await insertJob('work');

    worker.start();
    try {
      const job = await until(async () => {
        const j = await fetchJob(id);
        return j.status === 'succeeded' ? j : null;
      });
      expect(job.result).toEqual({ answer: 42 });
      expect(job.checkpoint).toBe(1);
      expect(job.total).toBe(2);
      expect(seen).toEqual([[1, 2]]);
    } finally {
      await worker.stop();
    }
  });

  it('requeues a job whose handler throws a RetryableError', async () => {
    const worker = makeWorker({
      flaky: () => Promise.reject(new RetryableError('blip')),
    });
    const id = await insertJob('flaky');

    worker.start();
    try {
      const job = await until(async () => {
        const j = await fetchJob(id);
        return j.status === 'pending' && j.attempts === 1 ? j : null;
      });
      expect(job.last_error).toBe('blip');
    } finally {
      await worker.stop();
    }
  });

  it('fails a job with no registered handler, without retrying', async () => {
    const worker = makeWorker({});
    const id = await insertJob('mystery');

    worker.start();
    try {
      const job = await until(async () => {
        const j = await fetchJob(id);
        return j.status === 'failed' ? j : null;
      });
      expect(job.last_error).toContain('unknown job type');
      expect(job.attempts).toBe(1);
    } finally {
      await worker.stop();
    }
  });

  it('stop() drains the in-flight job before resolving', async () => {
    const worker = makeWorker({
      slow: async () => {
        await new Promise((r) => setTimeout(r, 300));
        return 'done';
      },
    });
    const id = await insertJob('slow');

    worker.start();
    await until(async () =>
      (await fetchJob(id)).status === 'running' ? true : null,
    );
    await worker.stop();

    expect((await fetchJob(id)).status).toBe('succeeded');
  });

  it('reaper loop rescues a job whose worker crashed', async () => {
    await pool.query(
      `INSERT INTO jobs (type, payload, status, attempts, lease_expires_at)
       VALUES ('revive', '{}', 'running', 1, now() - interval '1 second')`,
    );
    const worker = makeWorker({ revive: () => Promise.resolve('rescued') });

    worker.start();
    try {
      const job = await until(async () => {
        const { rows } = await pool.query<Job>(
          `SELECT * FROM jobs WHERE type = 'revive' AND status = 'succeeded'`,
        );
        return rows[0] ?? null;
      });
      expect(job.result).toBe('rescued');
      expect(job.attempts).toBe(2);
    } finally {
      await worker.stop();
    }
  });
});
