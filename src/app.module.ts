import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { ConfigModule } from './config/config.module';
import { DbModule } from './db/db.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    LoggerModule.forRoot({ pinoHttp: { name: 'api' } }),
    ConfigModule,
    DbModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
