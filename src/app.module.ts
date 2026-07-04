import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { HealthController } from './health.controller';
import { JobsModule } from './jobs/jobs.module';

@Module({
  imports: [
    LoggerModule.forRoot({ pinoHttp: { name: 'api' } }),
    ConfigModule,
    DbModule,
    JobsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
