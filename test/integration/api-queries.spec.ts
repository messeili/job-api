import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import { loadConfig } from '../../src/config/config';
import { runMigrations } from '../../src/db/migrate';
import { JobsRepository } from '../../src/queue/jobs.repository';

describe('api-side job queries', () => {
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
    pool = new Pool({ connectionString: container.getConnectionUri(), max: 8 });
    repo = new JobsRepository(pool, loadConfig({}));
  }, 120000);

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE jobs');
  });

  const insert = (overrides: Record<string, unknown> = {}) =>
    repo.insert({
      type: 'catalog_import',
      payload: { csv: 'sku' },
      idempotencyKey: null,
      maxAttempts: 5,
      ...overrides,
    });

  describe('insert', () => {
    it('creates a pending job with the given max_attempts', async () => {
      const job = await insert({ maxAttempts: 3 });
      expect(job.status).toBe('pending');
      expect(job.attempts).toBe(0);
      expect(job.max_attempts).toBe(3);
      expect(job.payload).toEqual({ csv: 'sku' });
    });

    it('idempotency replay returns the same job', async () => {
      const first = await insert({ idempotencyKey: 'imp-1' });
      const replay = await insert({ idempotencyKey: 'imp-1' });
      expect(replay.id).toBe(first.id);

      const { rows } = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM jobs',
      );
      expect(rows[0].n).toBe(1);
    });

    it('concurrent inserts with the same key all get the same job', async () => {
      const jobs = await Promise.all(
        Array.from({ length: 5 }, () => insert({ idempotencyKey: 'imp-2' })),
      );
      expect(new Set(jobs.map((j) => j.id)).size).toBe(1);
    });

    it('inserts without a key are independent jobs', async () => {
      const a = await insert();
      const b = await insert();
      expect(a.id).not.toBe(b.id);
    });
  });

  describe('findById', () => {
    it('returns the job or null', async () => {
      const job = await insert();
      expect((await repo.findById(job.id))?.id).toBe(job.id);
      expect(
        await repo.findById('00000000-0000-0000-0000-000000000000'),
      ).toBeNull();
    });
  });

  describe('list', () => {
    it('returns newest first, filtered by status and type', async () => {
      const older = await insert({
        type: 'sales_report',
        payload: { csv: 'product_sku,quantity,unit_price_cents,category' },
      });
      const newer = await insert();
      await pool.query(
        `UPDATE jobs SET created_at = created_at - interval '1 minute', status = 'failed' WHERE id = $1`,
        [older.id],
      );

      const all = await repo.list({ limit: 20 });
      expect(all.items.map((j) => j.id)).toEqual([newer.id, older.id]);
      expect(all.next).toBeNull();

      const failed = await repo.list({ limit: 20, status: 'failed' });
      expect(failed.items.map((j) => j.id)).toEqual([older.id]);

      const imports = await repo.list({ limit: 20, type: 'catalog_import' });
      expect(imports.items.map((j) => j.id)).toEqual([newer.id]);
    });

    it('cursor walk covers every job exactly once, even with created_at ties', async () => {
      await pool.query(
        `INSERT INTO jobs (type, payload)
         SELECT 'noop', '{}'::jsonb FROM generate_series(1, 7)`,
      );

      const seen: string[] = [];
      let before: { createdAt: string; id: string } | undefined;
      for (;;) {
        const page = await repo.list({ limit: 2, before });
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items.map((j) => j.id));
        if (!page.next) break;
        before = page.next;
      }

      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
    });

    it('sets next only when more rows exist', async () => {
      await insert();
      await insert();
      const page = await repo.list({ limit: 2 });
      expect(page.items).toHaveLength(2);
      expect(page.next).toBeNull();
    });
  });

  describe('stats', () => {
    it('counts by status and type and ages the oldest pending job', async () => {
      await insert();
      await insert({
        type: 'sales_report',
        payload: { csv: 'product_sku,quantity,unit_price_cents,category' },
      });
      const failed = await insert();
      await pool.query(`UPDATE jobs SET status = 'failed' WHERE id = $1`, [
        failed.id,
      ]);
      await pool.query(
        `UPDATE jobs SET created_at = now() - interval '90 seconds' WHERE status = 'pending'`,
      );

      const stats = await repo.stats();
      expect(stats.by_status).toEqual({
        pending: 2,
        running: 0,
        succeeded: 0,
        failed: 1,
      });
      expect(stats.by_type).toEqual({ catalog_import: 2, sales_report: 1 });
      expect(stats.oldest_pending_age_seconds).toBeGreaterThanOrEqual(90);
      expect(stats.oldest_pending_age_seconds).toBeLessThan(120);
    });

    it('reports null age when nothing is pending', async () => {
      const stats = await repo.stats();
      expect(stats.by_status).toEqual({
        pending: 0,
        running: 0,
        succeeded: 0,
        failed: 0,
      });
      expect(stats.oldest_pending_age_seconds).toBeNull();
    });
  });
});
