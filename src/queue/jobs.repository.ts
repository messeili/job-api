import { Inject, Injectable } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG } from '../config/config';
import type { AppConfig } from '../config/config';
import { PG_POOL } from '../db/db.module';
import { backoffMs } from './backoff';
import { isRetryable } from './errors';

export interface Job {
  id: string;
  type: string;
  payload: unknown;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  max_attempts: number;
  run_at: Date;
  lease_expires_at: Date | null;
  progress: number;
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
      `UPDATE jobs SET status = 'succeeded', progress = 100, result = $2,
         lease_expires_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [id, JSON.stringify(result)],
    );
  }

  async updateProgress(
    id: string,
    progress: number,
    leaseSeconds: number,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE jobs SET progress = $2,
         lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
       WHERE id = $1 AND status = 'running'`,
      [id, progress, leaseSeconds],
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
