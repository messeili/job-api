import { z } from 'zod';

// Handlers re-parse with these schemas: the worker is its own deployable
// and a jobs row is an untyped boundary, plus safeParse fills the defaults.
export const catalogImportSchema = z.strictObject({
  csv: z.string(),
  delimiter: z.string().length(1).default(','),
});

export const salesReportSchema = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
  chunk_size: z.number().int().min(1).default(200),
  simulate_failures: z.number().int().min(0).default(0),
});

export const jobRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('catalog_import'),
    payload: catalogImportSchema,
  }),
  z.strictObject({
    type: z.literal('sales_report'),
    payload: salesReportSchema,
  }),
]);

export type JobRequest = z.infer<typeof jobRequestSchema>;
