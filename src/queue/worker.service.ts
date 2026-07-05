import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../config/config';
import type { AppConfig } from '../config/config';
import { createLogger } from '../config/logger';
import { HANDLERS } from '../handlers/registry';
import type { HandlerRegistry } from '../handlers/registry';
import { NonRetryableError } from './errors';
import { JobsRepository } from './jobs.repository';
import type { Job } from './jobs.repository';

@Injectable()
export class WorkerService {
  private readonly logger = createLogger('worker');
  private stopping = false;
  private release!: () => void;
  private readonly stopRequested = new Promise<void>(
    (resolve) => (this.release = resolve),
  );
  private loops: Promise<void>[] = [];

  constructor(
    private readonly jobs: JobsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(HANDLERS) private readonly handlers: HandlerRegistry,
  ) {}

  start(): void {
    this.loops = Array.from({ length: this.config.WORKER_CONCURRENCY }, () =>
      this.claimLoop(),
    );
    this.loops.push(this.reaperLoop());
    this.logger.info(
      { concurrency: this.config.WORKER_CONCURRENCY },
      'worker started',
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.release();
    await Promise.all(this.loops);
    this.logger.info('worker drained');
  }

  private async claimLoop(): Promise<void> {
    while (!this.stopping) {
      let job: Job | null = null;
      try {
        job = await this.jobs.claim(this.config.LEASE_SECONDS);
      } catch (err) {
        this.logger.error({ err }, 'claim failed');
      }
      if (!job) {
        await this.sleep(this.config.POLL_INTERVAL_MS);
        continue;
      }
      // A failure here (e.g. DB gone while finishing) leaves the job
      // running; its lease will expire and the reaper takes over.
      await this.run(job).catch((err: unknown) =>
        this.logger.error({ err, job_id: job.id }, 'job finalization failed'),
      );
    }
  }

  private async run(job: Job): Promise<void> {
    const logger = this.logger.child({
      job_id: job.id,
      type: job.type,
      attempt: job.attempts,
    });
    const handler = this.handlers[job.type];
    if (!handler) {
      await this.jobs.fail(
        job,
        new NonRetryableError(`unknown job type: ${job.type}`),
      );
      logger.error('no handler registered for job type');
      return;
    }
    try {
      const result = await handler(job, {
        checkpoint: (done, total) =>
          this.jobs.checkpoint(job.id, done, total, this.config.LEASE_SECONDS),
        logger,
      });
      await this.jobs.complete(job.id, result);
      logger.info('job succeeded');
    } catch (err) {
      await this.jobs.fail(job, err);
      logger.warn({ err }, 'job attempt failed');
    }
  }

  private async reaperLoop(): Promise<void> {
    while (!this.stopping) {
      await this.sleep(this.config.REAPER_INTERVAL_MS);
      if (this.stopping) return;
      try {
        const { deadLettered, requeued } = await this.jobs.reap();
        for (const id of deadLettered) {
          this.logger.warn({ job_id: id, branch: 'dead-letter' }, 'reaped');
        }
        for (const id of requeued) {
          this.logger.warn({ job_id: id, branch: 'requeue' }, 'reaped');
        }
      } catch (err) {
        this.logger.error({ err }, 'reap failed');
      }
    }
  }

  // Resolves early when stop() is called so shutdown never waits out
  // a full poll or reaper interval.
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      void this.stopRequested.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
