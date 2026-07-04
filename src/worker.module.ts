import { Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { QueueModule } from './queue/queue.module';

@Module({
  imports: [ConfigModule, DbModule, QueueModule],
})
export class WorkerModule {}
