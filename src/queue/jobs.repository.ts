import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG } from '../config/config';
import type { AppConfig } from '../config/config';
import { PG_POOL } from '../db/db.module';
import { backoffMs } from './backoff';
import { isRetryable } from './errors';

export interface ListPage {
  items: Job[];
  next: { createdAt: string; id: string } | null;
}

export interface JobStats {
  by_status: Record<Job['status'], number>;
  by_type: Record<string, number>;
  oldest_pending_age_seconds: number | null;
}

export interface Job {
  id: string;
  type: string;
  payload: unknown;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  max_attempts: number;
  run_at: Date;
  lease_expires_at: Date | null;
  checkpoint: number;
  total: number | null;
  result: unknown;
  last_error: string | null;
  idempotency_key: string | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class JobsRepository {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // The no-op DO UPDATE makes a replay return the existing row in the
  // same statement; DO NOTHING would return nothing and race a follow-up
  // SELECT against a concurrent uncommitted insert.
  async insert(input: {
    type: string;
    payload: unknown;
    idempotencyKey: string | null;
    maxAttempts: number;
  }): Promise<Job> {
    const { rows } = await this.pool.query<Job>(
      `INSERT INTO jobs (type, payload, idempotency_key, max_attempts)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key)
         DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
       RETURNING *`,
      [
        input.type,
        JSON.stringify(input.payload),
        input.idempotencyKey,
        input.maxAttempts,
      ],
    );
    return rows[0];
  }

  async findById(id: string): Promise<Job | null> {
    const { rows } = await this.pool.query<Job>(
      'SELECT * FROM jobs WHERE id = $1',
      [id],
    );
    return rows[0] ?? null;
  }

  // Keyset cursors carry created_at as Postgres text, not a JS Date:
  // timestamptz has microsecond precision and Date would truncate it,
  // skipping rows that tie on the millisecond.
  async list(opts: {
    limit: number;
    status?: string;
    type?: string;
    before?: { createdAt: string; id: string };
  }): Promise<ListPage> {
    const { rows } = await this.pool.query<Job & { created_at_text: string }>(
      `SELECT *, created_at::text AS created_at_text FROM jobs
       WHERE ($1::text IS NULL OR status = $1)
         AND ($2::text IS NULL OR type = $2)
         AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
       ORDER BY created_at DESC, id DESC
       LIMIT $5`,
      [
        opts.status ?? null,
        opts.type ?? null,
        opts.before?.createdAt ?? null,
        opts.before?.id ?? null,
        opts.limit + 1,
      ],
    );
    const items = rows.slice(0, opts.limit);
    const last = items[items.length - 1];
    return {
      items,
      next:
        rows.length > opts.limit
          ? { createdAt: last.created_at_text, id: last.id }
          : null,
    };
  }

  async stats(): Promise<JobStats> {
    const [byStatus, byType, oldest] = await Promise.all([
      this.pool.query<{ status: Job['status']; n: number }>(
        'SELECT status, count(*)::int AS n FROM jobs GROUP BY status',
      ),
      this.pool.query<{ type: string; n: number }>(
        'SELECT type, count(*)::int AS n FROM jobs GROUP BY type',
      ),
      this.pool.query<{ age: number | null }>(
        `SELECT floor(extract(epoch FROM now() - min(created_at)))::int AS age
         FROM jobs WHERE status = 'pending'`,
      ),
    ]);
    const by_status: JobStats['by_status'] = {
      pending: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
    };
    for (const row of byStatus.rows) by_status[row.status] = row.n;
    const by_type: Record<string, number> = {};
    for (const row of byType.rows) by_type[row.type] = row.n;
    return {
      by_status,
      by_type,
      oldest_pending_age_seconds: oldest.rows[0].age,
    };
  }

  async claim(leaseSeconds: number): Promise<Job | null> {
    const { rows } = await this.pool.query<Job>(
      `UPDATE jobs SET
         status = 'running', attempts = attempts + 1,
         lease_expires_at = now() + make_interval(secs => $1), updated_at = now()
       WHERE id = (
         SELECT id FROM jobs
         WHERE status = 'pending' AND run_at <= now()
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [leaseSeconds],
    );
    return rows[0] ?? null;
  }

  async complete(id: string, result: unknown): Promise<void> {
    await this.pool.query(
      `UPDATE jobs SET status = 'succeeded', result = $2,
         lease_expires_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [id, JSON.stringify(result)],
    );
  }

  // The bookmark write doubles as the heartbeat: saving how far the job
  // got also extends the lease. It survives requeue so a retry can skip
  // work that is already committed.
  async checkpoint(
    id: string,
    done: number,
    total: number,
    leaseSeconds: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE jobs SET checkpoint = $2, total = $3,
         lease_expires_at = now() + make_interval(secs => $4), updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [id, done, total, leaseSeconds],
    );
  }

  async fail(job: Job, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    if (isRetryable(error) && job.attempts < job.max_attempts) {
      await this.pool.query(
        `UPDATE jobs SET status = 'pending',
           run_at = now() + make_interval(secs => $2),
           lease_expires_at = NULL, last_error = $3, updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [job.id, backoffMs(job.attempts, this.config) / 1000, message],
      );
      return;
    }
    await this.pool.query(
      `UPDATE jobs SET status = 'failed', lease_expires_at = NULL,
         last_error = $2, updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [job.id, message],
    );
  }

  // Dead-letter before requeue: a crashed worker never runs its error
  // handler, so this is the only place a crash-looping job can exhaust.
  async reap(): Promise<{ deadLettered: string[]; requeued: string[] }> {
    const deadLettered = await this.pool.query<{ id: string }>(
      `UPDATE jobs SET status = 'failed', lease_expires_at = NULL,
         last_error = 'lease expired after max attempts (worker crash suspected)',
         updated_at = now()
       WHERE status = 'running' AND lease_expires_at < now()
         AND attempts >= max_attempts RETURNING id`,
    );
    const requeued = await this.pool.query<{ id: string }>(
      `UPDATE jobs SET status = 'pending', lease_expires_at = NULL, updated_at = now()
       WHERE status = 'running' AND lease_expires_at < now()
         AND attempts < max_attempts RETURNING id`,
    );
    return {
      deadLettered: deadLettered.rows.map((r) => r.id),
      requeued: requeued.rows.map((r) => r.id),
    };
  }
}
