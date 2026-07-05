import { Pool } from 'pg';
import { z } from 'zod';
import type { AppConfig } from '../config/config';
import { catalogImportSchema } from '../jobs/payloads';
import { UPSERT_PRODUCT } from '../queries/catalog-import.queries';
import { NonRetryableError } from '../queue/errors';
import { parseCsv } from './csv-parser';
import type { JobHandler } from './registry';

const HEADER = ['sku', 'name', 'price_cents', 'category', 'stock'];

// Not z.coerce: Number('') is 0, which would let empty cells through.
const intCell = z
  .string()
  .regex(/^\d+$/, 'must be a non-negative integer')
  .transform(Number);

const rowSchema = z.strictObject({
  sku: z.string().min(1, 'must be nonempty'),
  name: z.string(),
  price_cents: intCell,
  category: z.string(),
  stock: intCell,
});

export type CatalogRow = z.infer<typeof rowSchema>;

export interface ParsedCatalog {
  rows: CatalogRow[];
  failed_rows: { line: number; error: string }[];
}

export function parseCatalogCsv(csv: string, delimiter: string): ParsedCatalog {
  return parseCsv({ csv, header: HEADER, delimiter, rowSchema });
}

export function catalogImport(pool: Pool, config: AppConfig): JobHandler {
  return async (job, ctx) => {
    const payload = catalogImportSchema.safeParse(job.payload);
    if (!payload.success) {
      throw new NonRetryableError(
        `invalid catalog_import payload: ${payload.error.message}`,
      );
    }
    const { rows, failed_rows } = parseCatalogCsv(
      payload.data.csv,
      payload.data.delimiter,
    );

    // The checkpoint counts upserted rows: a retry re-parses the same
    // payload csv and skips rows an earlier attempt already committed —
    // the bookmark is only ever written after those rows.
    let done = Math.min(job.checkpoint, rows.length);
    for (const row of rows.slice(done)) {
      await pool.query(UPSERT_PRODUCT, [
        row.sku,
        row.name,
        row.price_cents,
        row.category,
        row.stock,
      ]);
      done++;
      if (done % config.CHECKPOINT_EVERY_ROWS === 0 || done === rows.length) {
        await ctx.checkpoint(done, rows.length);
      }
    }
    if (failed_rows.length > 0) {
      ctx.logger.warn({ failed_rows }, 'catalog rows rejected');
    }
    return {
      rows_total: rows.length + failed_rows.length,
      imported: rows.length,
      failed_rows,
    };
  };
}
