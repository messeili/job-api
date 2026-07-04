import { Module } from '@nestjs/common';
import { HandlersModule } from '../handlers/handlers.module';
import { JobsRepository } from './jobs.repository';
import { WorkerService } from './worker.service';

@Module({
  imports: [HandlersModule],
  providers: [JobsRepository, WorkerService],
  exports: [JobsRepository, WorkerService],
})
export class QueueModule {}
