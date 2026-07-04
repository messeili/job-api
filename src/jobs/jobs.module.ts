import { Module } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { JobsRepository } from '../queue/jobs.repository';
import { JobsController } from './jobs.controller';
import { StatsController } from './stats.controller';

// Provides JobsRepository itself instead of importing QueueModule so the
// api process never instantiates the worker machinery.
@Module({
  providers: [JobsRepository, ApiKeyGuard],
  controllers: [JobsController, StatsController],
})
export class JobsModule {}
