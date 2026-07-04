import { z } from 'zod';
import { salesReportSchema } from '../jobs/payloads';
import { NonRetryableError, RetryableError } from '../queue/errors';
import type { JobHandler } from './registry';

const HEADER = ['product_sku', 'quantity', 'unit_price_cents', 'category'];

// Not z.coerce: Number('') is 0, which would let empty cells through.
const countCell = z
  .string()
  .regex(/^[1-9]\d*$/, 'must be a positive integer')
  .transform(Number);

const centsCell = z
  .string()
  .regex(/^\d+$/, 'must be a non-negative integer')
  .transform(Number);

const rowSchema = z.strictObject({
  product_sku: z.string().min(1, 'must be nonempty'),
  quantity: countCell,
  unit_price_cents: centsCell,
  category: z.string(),
});

export type OrderRow = z.infer<typeof rowSchema>;

export interface ParsedOrders {
  rows: OrderRow[];
  failed_rows: { line: number; error: string }[];
}

export function parseOrdersCsv(csv: string): ParsedOrders {
  const lines = csv.split(/\r?\n/);
  const header = lines[0]?.trim();
  if (!header) throw new NonRetryableError('empty csv');
  if (header !== HEADER.join(',')) {
    throw new NonRetryableError(
      `malformed header: expected ${HEADER.join(',')}`,
    );
  }

  const parsed: ParsedOrders = { rows: [], failed_rows: [] };
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const line = i + 1;
    const cells = lines[i].split(',');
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

interface Bucket {
  orders: number;
  revenue_cents: number;
}

export function salesReport(): JobHandler {
  return async (job, ctx) => {
    const payload = salesReportSchema.safeParse(job.payload);
    if (!payload.success) {
      throw new NonRetryableError(
        `invalid sales_report payload: ${payload.error.message}`,
      );
    }
    if (job.attempts <= payload.data.simulate_failures) {
      throw new RetryableError('simulated transient failure');
    }
    const { rows, failed_rows } = parseOrdersCsv(payload.data.csv);
    const total = rows.length + failed_rows.length;

    const by_category: Record<string, Bucket> = {};
    const bySku = new Map<string, Bucket>();
    let revenue = 0;
    // Failed rows count as processed too — only valid rows are aggregated.
    let processed = failed_rows.length;
    let reported = -1;
    for (const row of rows) {
      const line_cents = row.quantity * row.unit_price_cents;
      revenue += line_cents;
      const category = (by_category[row.category] ??= {
        orders: 0,
        revenue_cents: 0,
      });
      category.orders++;
      category.revenue_cents += line_cents;
      const product = bySku.get(row.product_sku) ?? {
        orders: 0,
        revenue_cents: 0,
      };
      product.orders++;
      product.revenue_cents += line_cents;
      bySku.set(row.product_sku, product);
      processed++;
      const pct = Math.floor((processed / total) * 100);
      // One DB update per percent, not per row.
      if (pct !== reported) {
        reported = pct;
        await ctx.reportProgress(pct);
      }
    }
    if (failed_rows.length > 0) {
      ctx.logger.warn({ failed_rows }, 'order rows rejected');
    }

    const top_products = [...bySku.entries()]
      .map(([sku, bucket]) => ({ sku, ...bucket }))
      .sort(
        (a, b) =>
          b.revenue_cents - a.revenue_cents || a.sku.localeCompare(b.sku),
      )
      .slice(0, 5);
    return {
      total_orders: rows.length,
      total_revenue_cents: revenue,
      avg_order_value_cents:
        rows.length === 0 ? 0 : Math.round(revenue / rows.length),
      by_category,
      top_products,
      failed_rows,
    };
  };
}
