import { Server } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { setupApp } from '../../src/app.setup';
import { APP_CONFIG, AppConfig } from '../../src/config/config';
import { PG_POOL } from '../../src/db/db.module';
import { runMigrations, seedApiKey } from '../../src/db/migrate';
import { JobsRepository } from '../../src/queue/jobs.repository';
import { WorkerService } from '../../src/queue/worker.service';

const KEY = 'e2e-test-key';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface SubmitBody {
  id: string;
  status: string;
}

interface JobView extends SubmitBody {
  type: string;
  progress: number;
  attempts: number;
  result: unknown;
  last_error: string | null;
}

interface ListBody {
  items: JobView[];
  next_cursor: string | null;
}

const catalogBody = {
  type: 'catalog_import',
  payload: { csv: 'sku,name,price_cents,category,stock\nA,Ant,100,toys,3' },
};

describe('api (e2e)', () => {
  let container: StartedPostgreSqlContainer;
  let app: INestApplication;
  let pool: Pool;
  let config: AppConfig;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:17-alpine').start();
    process.env.DATABASE_URL = container.getConnectionUri();
    process.env.API_KEY = KEY;
    process.env.MAX_PAYLOAD_BYTES = '2048';
    process.env.POLL_INTERVAL_MS = '25';

    const client = new Client({
      connectionString: container.getConnectionUri(),
    });
    await client.connect();
    await runMigrations(client);
    await seedApiKey(client, KEY);
    await client.end();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    config = app.get<AppConfig>(APP_CONFIG);
    setupApp(app, config);
    await app.init();
    pool = app.get(PG_POOL);
  }, 120000);

  afterAll(async () => {
    await app.close();
    await container.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE jobs');
  });

  const api = () => request(app.getHttpServer() as Server);
  const post = (body: unknown) =>
    api().post('/jobs').set('X-API-Key', KEY).send(body);

  it('healthz responds without auth', async () => {
    await api().get('/healthz').expect(200, { ok: true });
  });

  it('serves swagger docs', async () => {
    await api().get('/docs').expect(200);
  });

  it('documents the multipart submit form and optional idempotency header', async () => {
    interface OpenApiOperation {
      parameters?: {
        name: string;
        required?: boolean;
        schema?: { enum?: string[] };
      }[];
      requestBody?: {
        content: Record<
          string,
          {
            schema?: {
              required?: string[];
              properties?: Record<string, { enum?: string[] }>;
            };
          }
        >;
      };
    }

    const res = await api().get('/docs-json').expect(200);
    const doc = res.body as {
      paths: Record<string, Record<string, OpenApiOperation>>;
    };

    const submit = doc.paths['/jobs'].post;
    expect(Object.keys(submit.requestBody?.content ?? {})).toEqual([
      'multipart/form-data',
    ]);

    const multipart = submit.requestBody?.content['multipart/form-data'].schema;
    expect(multipart?.required).toEqual(['type', 'file']);
    expect(multipart?.properties?.type.enum).toEqual([
      'catalog_import',
      'sales_report',
    ]);
    expect(Object.keys(multipart?.properties ?? {})).toEqual(['type', 'file']);

    const idem = (submit.parameters ?? []).filter(
      (p) => p.name.toLowerCase() === 'idempotency-key',
    );
    expect(idem).toHaveLength(1);
    expect(idem[0].required).toBe(false);

    const list = doc.paths['/jobs'].get;
    const names = (list.parameters ?? []).map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining(['status', 'type', 'limit', 'cursor']),
    );
    const status = list.parameters?.find((p) => p.name === 'status');
    expect(status?.schema?.enum).toEqual([
      'pending',
      'running',
      'succeeded',
      'failed',
    ]);
    const type = list.parameters?.find((p) => p.name === 'type');
    expect(type?.schema?.enum).toEqual(['catalog_import', 'sales_report']);
  });

  describe('auth', () => {
    it.each([
      ['POST /jobs', () => api().post('/jobs').send(catalogBody)],
      ['GET /jobs', () => api().get('/jobs')],
      ['GET /jobs/:id', () => api().get(`/jobs/${crypto.randomUUID()}`)],
      ['GET /stats', () => api().get('/stats')],
    ])('%s rejects a missing key with 401', async (_name, req) => {
      await req().expect(401);
    });

    it('rejects a wrong key with 401', async () => {
      await api().get('/jobs').set('X-API-Key', 'not-the-key').expect(401);
    });
  });

  describe('POST /jobs', () => {
    it('accepts a valid job with 202 {id, status}', async () => {
      const res = await post(catalogBody).expect(202);
      const body = res.body as SubmitBody;
      expect(body.id).toMatch(UUID);
      expect(body.status).toBe('pending');
    });

    it('rejects an unknown type with 400', async () => {
      await post({ type: 'email_blast', payload: {} }).expect(400);
    });

    it('rejects an invalid payload for a known type with 400', async () => {
      await post({
        type: 'sales_report',
        payload: { simulate_failures: 2 },
      }).expect(400);
    });

    it('rejects a body over MAX_PAYLOAD_BYTES with 413', async () => {
      await post({
        type: 'catalog_import',
        payload: { csv: 'x'.repeat(3000) },
      }).expect(413);
    });

    it('replays an Idempotency-Key with 202 and the same id', async () => {
      const first = await post(catalogBody)
        .set('Idempotency-Key', 'imp-e2e')
        .expect(202);
      const replay = await post(catalogBody)
        .set('Idempotency-Key', 'imp-e2e')
        .expect(202);
      const firstBody = first.body as SubmitBody;
      expect((replay.body as SubmitBody).id).toBe(firstBody.id);

      const other = await post(catalogBody)
        .set('Idempotency-Key', 'imp-other')
        .expect(202);
      expect((other.body as SubmitBody).id).not.toBe(firstBody.id);
    });
  });

  describe('POST /jobs as multipart form', () => {
    const CSV = 'sku,name,price_cents,category,stock\nUP-1,Upload,500,tools,2';
    const form = () => api().post('/jobs').set('X-API-Key', KEY);

    it('enqueues a catalog_import from an uploaded csv file', async () => {
      const res = await form()
        .field('type', 'catalog_import')
        .attach('file', Buffer.from(CSV), 'products.csv')
        .expect(202);
      const body = res.body as SubmitBody;
      expect(body.id).toMatch(UUID);
      expect(body.status).toBe('pending');

      const { rows } = await pool.query<{
        type: string;
        payload: { csv: string; delimiter: string };
      }>('SELECT type, payload FROM jobs WHERE id = $1', [body.id]);
      expect(rows[0].type).toBe('catalog_import');
      expect(rows[0].payload).toEqual({ csv: CSV, delimiter: ',' });
    });

    it('enqueues a sales_report from an uploaded csv file', async () => {
      const orders =
        'product_sku,quantity,unit_price_cents,category\nA-1,2,500,tools';
      const res = await form()
        .field('type', 'sales_report')
        .field('simulate_failures', '2')
        .attach('file', Buffer.from(orders), 'orders.csv')
        .expect(202);
      const { rows } = await pool.query<{ payload: unknown }>(
        'SELECT payload FROM jobs WHERE id = $1',
        [(res.body as SubmitBody).id],
      );
      expect(rows[0].payload).toEqual({ csv: orders, simulate_failures: 2 });
    });

    it('treats an empty simulate_failures field as absent, not zero-by-coercion', async () => {
      const orders = 'product_sku,quantity,unit_price_cents,category';
      const res = await form()
        .field('type', 'sales_report')
        .field('simulate_failures', '')
        .attach('file', Buffer.from(orders), 'orders.csv')
        .expect(202);
      const { rows } = await pool.query<{ payload: unknown }>(
        'SELECT payload FROM jobs WHERE id = $1',
        [(res.body as SubmitBody).id],
      );
      expect(rows[0].payload).toEqual({ csv: orders, simulate_failures: 0 });
    });

    it('400s a non-numeric simulate_failures field', async () => {
      await form()
        .field('type', 'sales_report')
        .field('simulate_failures', 'two')
        .attach(
          'file',
          Buffer.from('product_sku,quantity,unit_price_cents,category'),
          'orders.csv',
        )
        .expect(400);
    });

    it('400s either type without a file and an unknown type', async () => {
      await form().field('type', 'catalog_import').expect(400);
      await form().field('type', 'sales_report').expect(400);
      await form().field('type', 'email_blast').expect(400);
    });

    it('401s without a key', async () => {
      await api()
        .post('/jobs')
        .field('type', 'catalog_import')
        .attach('file', Buffer.from(CSV), 'products.csv')
        .expect(401);
    });

    it('rejects a file over MAX_PAYLOAD_BYTES with 413', async () => {
      await form()
        .field('type', 'catalog_import')
        .attach('file', Buffer.from('x'.repeat(3000)), 'big.csv')
        .expect(413);
    });

    it('replays an Idempotency-Key with the same id', async () => {
      const first = await form()
        .set('Idempotency-Key', 'upload-e2e')
        .field('type', 'catalog_import')
        .attach('file', Buffer.from(CSV), 'products.csv')
        .expect(202);
      const replay = await form()
        .set('Idempotency-Key', 'upload-e2e')
        .field('type', 'catalog_import')
        .attach('file', Buffer.from(CSV), 'products.csv')
        .expect(202);
      expect((replay.body as SubmitBody).id).toBe(
        (first.body as SubmitBody).id,
      );
    });
  });

  describe('GET /jobs/:id', () => {
    it('404s an unknown id and 400s a malformed one', async () => {
      await api()
        .get(`/jobs/${crypto.randomUUID()}`)
        .set('X-API-Key', KEY)
        .expect(404);
      await api().get('/jobs/nope').set('X-API-Key', KEY).expect(400);
    });
  });

  it('runs a submitted job to succeeded while the client polls', async () => {
    const worker = new WorkerService(new JobsRepository(pool, config), config, {
      catalog_import: async (_job, ctx) => {
        await ctx.reportProgress(50);
        return { imported: 1 };
      },
    });
    worker.start();
    try {
      const submitted = (await post(catalogBody).expect(202))
        .body as SubmitBody;

      const deadline = Date.now() + 5000;
      let job: JobView = { ...submitted } as JobView;
      while (job.status !== 'succeeded') {
        if (Date.now() > deadline)
          throw new Error(`timed out in status ${job.status}`);
        await new Promise((r) => setTimeout(r, 25));
        const res = await api()
          .get(`/jobs/${submitted.id}`)
          .set('X-API-Key', KEY)
          .expect(200);
        job = res.body as JobView;
      }

      expect(job).toMatchObject({
        id: submitted.id,
        type: 'catalog_import',
        status: 'succeeded',
        progress: 100,
        attempts: 1,
        result: { imported: 1 },
        last_error: null,
      });
      expect(Object.keys(job).sort()).toEqual([
        'attempts',
        'created_at',
        'id',
        'last_error',
        'max_attempts',
        'progress',
        'result',
        'status',
        'type',
        'updated_at',
      ]);
    } finally {
      await worker.stop();
    }
  });

  describe('GET /jobs', () => {
    it('walks all jobs through the cursor without gaps or overlaps', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await post(catalogBody).expect(202);
        ids.push((res.body as SubmitBody).id);
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      for (;;) {
        const res = await api()
          .get('/jobs')
          .query(cursor ? { limit: 2, cursor } : { limit: 2 })
          .set('X-API-Key', KEY)
          .expect(200);
        const page = res.body as ListBody;
        seen.push(...page.items.map((j) => j.id));
        cursor = page.next_cursor;
        if (!cursor) break;
      }

      expect(seen).toEqual([...ids].reverse());
    });

    it('filters by status and type', async () => {
      await post(catalogBody).expect(202);
      await post({
        type: 'sales_report',
        payload: { csv: 'product_sku,quantity,unit_price_cents,category' },
      }).expect(202);

      const byType = await api()
        .get('/jobs')
        .query({ type: 'sales_report' })
        .set('X-API-Key', KEY)
        .expect(200);
      const typeItems = (byType.body as ListBody).items;
      expect(typeItems).toHaveLength(1);
      expect(typeItems[0].type).toBe('sales_report');

      const byStatus = await api()
        .get('/jobs')
        .query({ status: 'succeeded' })
        .set('X-API-Key', KEY)
        .expect(200);
      expect((byStatus.body as ListBody).items).toHaveLength(0);
    });

    it('400s a bad limit, status or cursor', async () => {
      const get = (query: Record<string, string>) =>
        api().get('/jobs').query(query).set('X-API-Key', KEY);
      await get({ limit: '101' }).expect(400);
      await get({ limit: '0' }).expect(400);
      await get({ status: 'sleeping' }).expect(400);
      await get({ cursor: '%%%not-base64%%%' }).expect(400);
    });
  });

  describe('GET /stats', () => {
    it('counts by status and type and ages the oldest pending job', async () => {
      await post(catalogBody).expect(202);
      await post(catalogBody).expect(202);

      const res = await api().get('/stats').set('X-API-Key', KEY).expect(200);
      const body = res.body as {
        by_status: Record<string, number>;
        by_type: Record<string, number>;
        oldest_pending_age_seconds: number | null;
      };
      expect(body.by_status).toEqual({
        pending: 2,
        running: 0,
        succeeded: 0,
        failed: 0,
      });
      expect(body.by_type).toEqual({ catalog_import: 2 });
      expect(body.oldest_pending_age_seconds).toBeGreaterThanOrEqual(0);
    });
  });
});
