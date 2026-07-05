import type { Logger } from 'pino';
import type { Job } from '../queue/jobs.repository';

export const HANDLERS = Symbol('HANDLERS');

export interface HandlerContext {
  checkpoint(done: number, total: number): Promise<void>;
  logger: Logger;
}

export type JobHandler = (job: Job, ctx: HandlerContext) => Promise<unknown>;

export type HandlerRegistry = Record<string, JobHandler>;
