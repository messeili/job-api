import { Pool } from 'pg';
import { catalogImportSchema } from '../jobs/payloads';
import { NonRetryableError } from '../queue/errors';
import type { JobHandler } from './registry';

const HEADER = ['sku', 'name', 'price_cents', 'category', 'stock'];

export interface CatalogRow {
  sku: string;
  name: string;
  price_cents: number;
  category: string;
  stock: number;
}

export interface ParsedCatalog {
  rows: CatalogRow[];
  failed_rows: { line: number; error: string }[];
}

function nonNegativeInt(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null;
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
    const [sku, name, price, category, stock] = cells.map((c) => c.trim());
    const price_cents = nonNegativeInt(price);
    const stockUnits = nonNegativeInt(stock);
    if (!sku) {
      parsed.failed_rows.push({ line, error: 'sku must be nonempty' });
    } else if (price_cents === null) {
      parsed.failed_rows.push({
        line,
        error: 'price_cents must be a non-negative integer',
      });
    } else if (stockUnits === null) {
      parsed.failed_rows.push({
        line,
        error: 'stock must be a non-negative integer',
      });
    } else {
      parsed.rows.push({ sku, name, price_cents, category, stock: stockUnits });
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

    // Bad rows are already "processed" by the parse; only upserts remain.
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
      // Skip no-op heartbeats: a big CSV moves pct far slower than rows.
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
