import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import { pino } from 'pino';
import { AppConfig, loadConfig } from '../../src/config/config';
import { runMigrations } from '../../src/db/migrate';
import { catalogImport } from '../../src/handlers/catalog-import';
import { salesReport } from '../../src/handlers/sales-report';
import { HandlerContext, HandlerRegistry } from '../../src/handlers/registry';
import { NonRetryableError } from '../../src/queue/errors';
import { Job, JobsRepository } from '../../src/queue/jobs.repository';
import { WorkerService } from '../../src/queue/worker.service';

interface SalesReportResult {
  total_orders: number;
  total_revenue_cents: number;
  avg_order_value_cents: number;
  by_category: Record<string, { orders: number; revenue_cents: number }>;
  top_products: { sku: string; orders: number; revenue_cents: number }[];
}

const ORDERS_IN_RANGE =
  "ordered_at >= $1::date AND ordered_at < $2::date + interval '1 day'";

describe('job handlers', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let repo: JobsRepository;
  let config: AppConfig;
  let registry: HandlerRegistry;

  const isoDaysAgo = (days: number) =>
    new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine').start();
    const client = new Client({
      connectionString: container.getConnectionUri(),
    });
    await client.connect();
    await runMigrations(client);
    await client.end();
    pool = new Pool({ connectionString: container.getConnectionUri(), max: 8 });
    config = {
      ...loadConfig({}),
      WORKER_CONCURRENCY: 2,
      POLL_INTERVAL_MS: 25,
      REAPER_INTERVAL_MS: 60000,
      RETRY_BASE_MS: 1,
      RETRY_CAP_MS: 2,
      RETRY_JITTER_MS: 0,
    };
    repo = new JobsRepository(pool, config);
    registry = {
      catalog_import: catalogImport(pool),
      sales_report: salesReport(pool),
    };
  }, 120000);

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE jobs');
    await pool.query(`DELETE FROM products WHERE sku LIKE 'TST-%'`);
  });

  function stubCtx(progress: number[]): HandlerContext {
    return {
      reportProgress: (pct) => {
        progress.push(pct);
        return Promise.resolve();
      },
      logger: pino({ level: 'silent' }),
    };
  }

  function makeJob(type: string, payload: unknown, attempts = 1): Job {
    return { type, payload, attempts } as Job;
  }

  async function insertJob(type: string, payload: unknown): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO jobs (type, payload) VALUES ($1, $2) RETURNING id`,
      [type, JSON.stringify(payload)],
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
    timeoutMs = 15000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await probe();
      if (found !== null) return found;
      if (Date.now() > deadline) throw new Error('until: timed out');
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  describe('catalog_import', () => {
    it('imports valid rows, upserts by sku, and collects bad rows without failing the job', async () => {
      const csv = [
        'sku,name,price_cents,category,stock',
        'TST-001,Test Widget,1234,tools,7',
        ',Nameless,100,tools,1',
        'ELEC-001,Wireless Mouse v2,2599,electronics,90',
        'TST-002,Test Gadget,999,tools,broken',
        'TST-001,Test Widget Rev B,4321,tools,3',
      ].join('\n');
      const id = await insertJob('catalog_import', { csv, delimiter: ',' });

      const worker = new WorkerService(repo, config, registry);
      worker.start();
      try {
        const job = await until(async () => {
          const j = await fetchJob(id);
          return j.status === 'succeeded' ? j : null;
        });
        expect(job.result).toEqual({
          rows_total: 5,
          imported: 3,
          failed_rows: [
            { line: 3, error: expect.stringContaining('sku') as string },
            { line: 5, error: expect.stringContaining('stock') as string },
          ],
        });
        expect(job.progress).toBe(100);
      } finally {
        await worker.stop();
      }

      const { rows } = await pool.query<{
        sku: string;
        name: string;
        price_cents: number;
        stock: number;
      }>(
        `SELECT sku, name, price_cents, stock FROM products
         WHERE sku IN ('TST-001', 'TST-002', 'ELEC-001') ORDER BY sku`,
      );
      expect(rows).toEqual([
        {
          sku: 'ELEC-001',
          name: 'Wireless Mouse v2',
          price_cents: 2599,
          stock: 90,
        },
        {
          sku: 'TST-001',
          name: 'Test Widget Rev B',
          price_cents: 4321,
          stock: 3,
        },
      ]);
    });

    it('fails the job as non-retryable on a malformed header', async () => {
      const id = await insertJob('catalog_import', {
        csv: 'not,a,catalog\nTST-009,x,1,y,1',
        delimiter: ',',
      });

      const worker = new WorkerService(repo, config, registry);
      worker.start();
      try {
        const job = await until(async () => {
          const j = await fetchJob(id);
          return j.status === 'failed' ? j : null;
        });
        expect(job.attempts).toBe(1);
        expect(job.last_error).toContain('malformed header');
      } finally {
        await worker.stop();
      }
    });

    it('rejects a payload that fails schema validation as non-retryable', async () => {
      await expect(
        registry.catalog_import(
          makeJob('catalog_import', { csv: 42 }),
          stubCtx([]),
        ),
      ).rejects.toBeInstanceOf(NonRetryableError);
    });

    it('applies the schema default delimiter when the payload omits it', async () => {
      const csv =
        'sku,name,price_cents,category,stock\nTST-DEF,Widget,100,tools,1';
      const result = await registry.catalog_import(
        makeJob('catalog_import', { csv }),
        stubCtx([]),
      );
      expect(result).toEqual({ rows_total: 1, imported: 1, failed_rows: [] });
      await pool.query(`DELETE FROM products WHERE sku = 'TST-DEF'`);
    });

    it('reports progress as rows are processed', async () => {
      const rows = Array.from(
        { length: 10 },
        (_, i) => `TST-P${i},Progress ${i},100,tools,1`,
      );
      const csv = ['sku,name,price_cents,category,stock', ...rows].join('\n');
      const progress: number[] = [];

      await registry.catalog_import(
        makeJob('catalog_import', { csv, delimiter: ',' }),
        stubCtx(progress),
      );

      expect(progress.length).toBeGreaterThan(1);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
      expect(progress[progress.length - 1]).toBe(100);
      await pool.query(`DELETE FROM products WHERE sku LIKE 'TST-P%'`);
    });
  });

  describe('sales_report', () => {
    async function expectedReport(
      from: string,
      to: string,
    ): Promise<SalesReportResult> {
      const totals = await pool.query<{ orders: number; revenue: string }>(
        `SELECT count(*)::int AS orders,
                coalesce(sum(quantity * unit_price_cents), 0)::text AS revenue
         FROM orders WHERE ${ORDERS_IN_RANGE}`,
        [from, to],
      );
      const byCategory = await pool.query<{
        category: string;
        orders: number;
        revenue: string;
      }>(
        `SELECT category, count(*)::int AS orders,
                sum(quantity * unit_price_cents)::text AS revenue
         FROM orders WHERE ${ORDERS_IN_RANGE} GROUP BY category`,
        [from, to],
      );
      const topProducts = await pool.query<{
        sku: string;
        orders: number;
        revenue: string;
      }>(
        `SELECT product_sku AS sku, count(*)::int AS orders,
                sum(quantity * unit_price_cents)::text AS revenue
         FROM orders WHERE ${ORDERS_IN_RANGE}
         GROUP BY product_sku
         ORDER BY sum(quantity * unit_price_cents) DESC, product_sku
         LIMIT 5`,
        [from, to],
      );
      const orders = totals.rows[0].orders;
      const revenue = Number(totals.rows[0].revenue);
      return {
        total_orders: orders,
        total_revenue_cents: revenue,
        avg_order_value_cents: orders === 0 ? 0 : Math.round(revenue / orders),
        by_category: Object.fromEntries(
          byCategory.rows.map((r) => [
            r.category,
            { orders: r.orders, revenue_cents: Number(r.revenue) },
          ]),
        ),
        top_products: topProducts.rows.map((r) => ({
          sku: r.sku,
          orders: r.orders,
          revenue_cents: Number(r.revenue),
        })),
      };
    }

    it('aggregates seeded orders in chunks and matches a direct SQL rollup', async () => {
      const from = isoDaysAgo(30);
      const to = isoDaysAgo(0);
      const expected = await expectedReport(from, to);
      expect(expected.total_orders).toBeGreaterThan(100);

      const progress: number[] = [];
      const result = (await registry.sales_report(
        makeJob('sales_report', {
          from,
          to,
          chunk_size: 97,
          simulate_failures: 0,
        }),
        stubCtx(progress),
      )) as SalesReportResult;

      expect(result).toEqual(expected);
      expect(progress.length).toBe(Math.ceil(expected.total_orders / 97));
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
      expect(progress[progress.length - 1]).toBe(100);
    });

    it('returns an empty report for a range with no orders', async () => {
      const result = await registry.sales_report(
        makeJob('sales_report', {
          from: '2000-01-01',
          to: '2000-01-02',
          chunk_size: 200,
          simulate_failures: 0,
        }),
        stubCtx([]),
      );

      expect(result).toEqual({
        total_orders: 0,
        total_revenue_cents: 0,
        avg_order_value_cents: 0,
        by_category: {},
        top_products: [],
      });
    });

    it('rejects a payload that fails schema validation as non-retryable', async () => {
      await expect(
        registry.sales_report(
          makeJob('sales_report', { from: 'yesterday', to: 'today' }),
          stubCtx([]),
        ),
      ).rejects.toBeInstanceOf(NonRetryableError);
    });

    it('rejects from > to as non-retryable', async () => {
      await expect(
        registry.sales_report(
          makeJob('sales_report', {
            from: '2026-07-04',
            to: '2026-07-01',
            chunk_size: 200,
            simulate_failures: 0,
          }),
          stubCtx([]),
        ),
      ).rejects.toBeInstanceOf(NonRetryableError);
    });

    it('simulate_failures forces retryable failures until attempts exceed it', async () => {
      const from = isoDaysAgo(10);
      const to = isoDaysAgo(0);
      const expected = await expectedReport(from, to);
      const id = await insertJob('sales_report', {
        from,
        to,
        chunk_size: 200,
        simulate_failures: 2,
      });

      const worker = new WorkerService(repo, config, registry);
      worker.start();
      try {
        const job = await until(async () => {
          const j = await fetchJob(id);
          return j.status === 'succeeded' ? j : null;
        });
        expect(job.attempts).toBe(3);
        expect(job.last_error).toBe('simulated transient failure');
        expect(job.result).toEqual(expected);
      } finally {
        await worker.stop();
      }
    });
  });
});
