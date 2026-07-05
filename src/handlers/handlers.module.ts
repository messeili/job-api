import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { APP_CONFIG } from '../config/config';
import type { AppConfig } from '../config/config';
import { PG_POOL } from '../db/db.module';
import { catalogImport } from './catalog-import';
import { HANDLERS, HandlerRegistry } from './registry';
import { salesReport } from './sales-report';

@Module({
  providers: [
    {
      provide: HANDLERS,
      inject: [PG_POOL, APP_CONFIG],
      useFactory: (pool: Pool, config: AppConfig): HandlerRegistry => ({
        catalog_import: catalogImport(pool, config),
        sales_report: salesReport(config),
      }),
    },
  ],
  exports: [HANDLERS],
})
export class HandlersModule {}
