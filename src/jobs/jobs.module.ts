import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { APP_CONFIG } from '../config/config';
import type { AppConfig } from '../config/config';
import { JobsRepository } from '../queue/jobs.repository';
import { JobsController } from './jobs.controller';
import { StatsController } from './stats.controller';

// Provides JobsRepository itself instead of importing QueueModule so the
// api process never instantiates the worker machinery.
@Module({
  imports: [
    // Multer aborts uploads past the limit mid-stream, so an oversized
    // file 413s without ever being buffered whole.
    MulterModule.registerAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        limits: { fileSize: config.MAX_PAYLOAD_BYTES },
      }),
    }),
  ],
  providers: [JobsRepository, ApiKeyGuard],
  controllers: [JobsController, StatsController],
})
export class JobsModule {}
