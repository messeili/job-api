import { Module } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from '../db/db.module';
import { catalogImport } from './catalog-import';
import { HANDLERS, HandlerRegistry } from './registry';
import { salesReport } from './sales-report';

@Module({
  providers: [
    {
      provide: HANDLERS,
      inject: [PG_POOL],
      useFactory: (pool: Pool): HandlerRegistry => ({
        catalog_import: catalogImport(pool),
        sales_report: salesReport(pool),
      }),
    },
  ],
  exports: [HANDLERS],
})
export class HandlersModule {}
