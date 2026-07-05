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
  failed_rows: { line: number; error: string }[];
}

describe('job handlers', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let repo: JobsRepository;
  let config: AppConfig;
  let registry: HandlerRegistry;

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
      catalog_import: catalogImport(pool, config),
      sales_report: salesReport(config),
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

  function stubCtx(reports: number[][]): HandlerContext {
    return {
      checkpoint: (done, total) => {
        reports.push([done, total]);
        return Promise.resolve();
      },
      logger: pino({ level: 'silent' }),
    };
  }

  function makeJob(
    type: string,
    payload: unknown,
    attempts = 1,
    checkpoint = 0,
  ): Job {
    return { type, payload, attempts, checkpoint } as Job;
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
        expect(job.checkpoint).toBe(3);
        expect(job.total).toBe(3);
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

    it('saves a checkpoint every CHECKPOINT_EVERY_ROWS rows and at the end', async () => {
      const handler = catalogImport(pool, {
        ...config,
        CHECKPOINT_EVERY_ROWS: 4,
      });
      const rows = Array.from(
        { length: 10 },
        (_, i) => `TST-P${i},Progress ${i},100,tools,1`,
      );
      const csv = ['sku,name,price_cents,category,stock', ...rows].join('\n');
      const reports: number[][] = [];

      await handler(makeJob('catalog_import', { csv }), stubCtx(reports));

      expect(reports).toEqual([
        [4, 10],
        [8, 10],
        [10, 10],
      ]);
      await pool.query(`DELETE FROM products WHERE sku LIKE 'TST-P%'`);
    });

    it('resumes from the checkpoint, skipping rows already imported', async () => {
      const csv = [
        'sku,name,price_cents,category,stock',
        'TST-R1,First,100,tools,1',
        'TST-R2,Second,200,tools,2',
        'TST-R3,Third,300,tools,3',
      ].join('\n');

      const result = await registry.catalog_import(
        makeJob('catalog_import', { csv }, 2, 2),
        stubCtx([]),
      );

      // The bookmark says rows 1-2 were saved by the earlier attempt, so
      // this run must only write row 3.
      const { rows } = await pool.query<{ sku: string }>(
        `SELECT sku FROM products WHERE sku LIKE 'TST-R%' ORDER BY sku`,
      );
      expect(rows).toEqual([{ sku: 'TST-R3' }]);
      expect(result).toEqual({ rows_total: 3, imported: 3, failed_rows: [] });
      await pool.query(`DELETE FROM products WHERE sku LIKE 'TST-R%'`);
    });
  });

  describe('sales_report', () => {
    const header = 'product_sku,quantity,unit_price_cents,category';
    const ordersCsv = [
      header,
      'ELEC-1,2,1000,electronics',
      'ELEC-2,1,5000,electronics',
      'HOME-1,3,1000,home',
      'HOME-1,1,1000,home',
      'BOOK-1,4,500,books',
      'TOYS-1,1,100,toys',
      'SPRT-1,1,50,sports',
    ].join('\n');
    // Hand-computed from ordersCsv: 7 orders, 13150 cents revenue. The
    // BOOK-1/ELEC-1 revenue tie exercises the sku tie-break, the sixth
    // sku (SPRT-1) exercises the top-5 cutoff.
    const expected: SalesReportResult = {
      total_orders: 7,
      total_revenue_cents: 13150,
      avg_order_value_cents: 1879,
      by_category: {
        electronics: { orders: 2, revenue_cents: 7000 },
        home: { orders: 2, revenue_cents: 4000 },
        books: { orders: 1, revenue_cents: 2000 },
        toys: { orders: 1, revenue_cents: 100 },
        sports: { orders: 1, revenue_cents: 50 },
      },
      top_products: [
        { sku: 'ELEC-2', orders: 1, revenue_cents: 5000 },
        { sku: 'HOME-1', orders: 2, revenue_cents: 4000 },
        { sku: 'BOOK-1', orders: 1, revenue_cents: 2000 },
        { sku: 'ELEC-1', orders: 1, revenue_cents: 2000 },
        { sku: 'TOYS-1', orders: 1, revenue_cents: 100 },
      ],
      failed_rows: [],
    };

    it('aggregates an uploaded orders csv with deterministic top products', async () => {
      const handler = salesReport({ ...config, CHECKPOINT_EVERY_ROWS: 3 });
      const reports: number[][] = [];
      const result = (await handler(
        makeJob('sales_report', { csv: ordersCsv, simulate_failures: 0 }),
        stubCtx(reports),
      )) as SalesReportResult;

      expect(result).toEqual(expected);
      expect(reports).toEqual([
        [3, 7],
        [6, 7],
        [7, 7],
      ]);
    });

    it('ignores a stale checkpoint from an earlier attempt and recomputes', async () => {
      // The aggregation lives in memory, so a retry cannot resume; it
      // must start over even when the job row carries an old bookmark.
      const result = (await registry.sales_report(
        makeJob('sales_report', { csv: ordersCsv, simulate_failures: 0 }, 2, 5),
        stubCtx([]),
      )) as SalesReportResult;

      expect(result).toEqual(expected);
    });

    it('collects invalid rows without failing and excludes them from the aggregate', async () => {
      const csv = [
        header,
        'ELEC-1,2,1000,electronics',
        ',1,100,home',
        'HOME-1,0,100,home',
        'BOOK-1,1,500,books',
      ].join('\n');

      const result = (await registry.sales_report(
        makeJob('sales_report', { csv, simulate_failures: 0 }),
        stubCtx([]),
      )) as SalesReportResult;

      expect(result).toEqual({
        total_orders: 2,
        total_revenue_cents: 2500,
        avg_order_value_cents: 1250,
        by_category: {
          electronics: { orders: 1, revenue_cents: 2000 },
          books: { orders: 1, revenue_cents: 500 },
        },
        top_products: [
          { sku: 'ELEC-1', orders: 1, revenue_cents: 2000 },
          { sku: 'BOOK-1', orders: 1, revenue_cents: 500 },
        ],
        failed_rows: [
          { line: 3, error: expect.stringContaining('product_sku') as string },
          { line: 4, error: expect.stringContaining('quantity') as string },
        ],
      });
    });

    it('returns an empty report for a header-only csv', async () => {
      const result = await registry.sales_report(
        makeJob('sales_report', { csv: header, simulate_failures: 0 }),
        stubCtx([]),
      );

      expect(result).toEqual({
        total_orders: 0,
        total_revenue_cents: 0,
        avg_order_value_cents: 0,
        by_category: {},
        top_products: [],
        failed_rows: [],
      });
    });

    it('rejects a payload that fails schema validation as non-retryable', async () => {
      await expect(
        registry.sales_report(
          makeJob('sales_report', { simulate_failures: 2 }),
          stubCtx([]),
        ),
      ).rejects.toBeInstanceOf(NonRetryableError);
    });

    it('fails the job as non-retryable on a malformed header', async () => {
      const id = await insertJob('sales_report', {
        csv: 'not,an,orders,file\nELEC-1,1,100,electronics',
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

    it('simulate_failures forces retryable failures until attempts exceed it', async () => {
      const id = await insertJob('sales_report', {
        csv: ordersCsv,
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
