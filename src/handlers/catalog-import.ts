import { Pool } from 'pg';
import { z } from 'zod';
import { catalogImportSchema } from '../jobs/payloads';
import { NonRetryableError } from '../queue/errors';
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
  const lines = csv.split(/\r?\n/);
  const header = lines[0]?.trim();
  if (!header) throw new NonRetryableError('empty csv');
  if (header.split(delimiter).join(',') !== HEADER.join(',')) {
    throw new NonRetryableError(
      `malformed header: expected ${HEADER.join(delimiter)}`,
    );
  }

  const parsed: ParsedCatalog = { rows: [], failed_rows: [] };
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const line = i + 1;
    const cells = lines[i].split(delimiter);
    if (cells.length !== HEADER.length) {
      parsed.failed_rows.push({
        line,
        error: `expected ${HEADER.length} columns, got ${cells.length}`,
      });
      continue;
    }
    const row = rowSchema.safeParse(
      Object.fromEntries(HEADER.map((name, col) => [name, cells[col].trim()])),
    );
    if (row.success) {
      parsed.rows.push(row.data);
    } else {
      parsed.failed_rows.push({
        line,
        error: row.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      });
    }
  }
  return parsed;
}

export function catalogImport(pool: Pool): JobHandler {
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
    const total = rows.length + failed_rows.length;

    // Failed rows count as processed too — only valid rows need an upsert.
    let processed = failed_rows.length;
    let reported = -1;
    for (const row of rows) {
      await pool.query(
        `INSERT INTO products (sku, name, price_cents, category, stock, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (sku) DO UPDATE SET
           name = EXCLUDED.name, price_cents = EXCLUDED.price_cents,
           category = EXCLUDED.category, stock = EXCLUDED.stock,
           updated_at = now()`,
        [row.sku, row.name, row.price_cents, row.category, row.stock],
      );
      processed++;
      const pct = Math.floor((processed / total) * 100);
      // One DB update per percent, not per row.
      if (pct !== reported) {
        reported = pct;
        await ctx.reportProgress(pct);
      }
    }
    if (failed_rows.length > 0) {
      ctx.logger.warn({ failed_rows }, 'catalog rows rejected');
    }
    return { rows_total: total, imported: rows.length, failed_rows };
  };
}
