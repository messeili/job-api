import { Pool } from 'pg';
import { salesReportSchema } from '../jobs/payloads';
import { NonRetryableError, RetryableError } from '../queue/errors';
import type { JobHandler } from './registry';

const IN_RANGE =
  "ordered_at >= $1::date AND ordered_at < $2::date + interval '1 day'";

const UUID_MIN = '00000000-0000-0000-0000-000000000000';

interface Bucket {
  orders: number;
  revenue_cents: number;
}

export function salesReport(pool: Pool): JobHandler {
  return async (job, ctx) => {
    const payload = salesReportSchema.safeParse(job.payload);
    if (!payload.success) {
      throw new NonRetryableError(
        `invalid sales_report payload: ${payload.error.message}`,
      );
    }
    const { from, to, chunk_size, simulate_failures } = payload.data;
    if (from > to) {
      throw new NonRetryableError(`from (${from}) is after to (${to})`);
    }
    if (job.attempts <= simulate_failures) {
      throw new RetryableError('simulated transient failure');
    }

    const counted = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM orders WHERE ${IN_RANGE}`,
      [from, to],
    );
    const total = counted.rows[0].n;

    const by_category: Record<string, Bucket> = {};
    const bySku = new Map<string, Bucket>();
    let revenue = 0;
    let processed = 0;
    let cursor = UUID_MIN;
    while (processed < total) {
      const { rows } = await pool.query<{
        id: string;
        category: string;
        sku: string;
        line_cents: number;
      }>(
        `SELECT id, category, product_sku AS sku,
                quantity * unit_price_cents AS line_cents
         FROM orders WHERE ${IN_RANGE} AND id > $3::uuid
         ORDER BY id LIMIT $4`,
        [from, to, cursor, chunk_size],
      );
      // Orders shrinking mid-run would otherwise loop forever on the count.
      if (rows.length === 0) break;
      for (const row of rows) {
        revenue += row.line_cents;
        const category = (by_category[row.category] ??= {
          orders: 0,
          revenue_cents: 0,
        });
        category.orders++;
        category.revenue_cents += row.line_cents;
        const product = bySku.get(row.sku) ?? { orders: 0, revenue_cents: 0 };
        product.orders++;
        product.revenue_cents += row.line_cents;
        bySku.set(row.sku, product);
      }
      processed += rows.length;
      cursor = rows[rows.length - 1].id;
      await ctx.reportProgress(
        Math.min(100, Math.floor((processed / total) * 100)),
      );
    }

    const top_products = [...bySku.entries()]
      .map(([sku, bucket]) => ({ sku, ...bucket }))
      .sort(
        (a, b) =>
          b.revenue_cents - a.revenue_cents || a.sku.localeCompare(b.sku),
      )
      .slice(0, 5);
    return {
      total_orders: processed,
      total_revenue_cents: revenue,
      avg_order_value_cents:
        processed === 0 ? 0 : Math.round(revenue / processed),
      by_category,
      top_products,
    };
  };
}
