import { z } from 'zod';

const catalogImport = z.strictObject({
  csv: z.string(),
  delimiter: z.string().length(1).default(','),
});

const salesReport = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
  chunk_size: z.number().int().min(1).default(200),
  simulate_failures: z.number().int().min(0).default(0),
});

export const jobRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('catalog_import'), payload: catalogImport }),
  z.strictObject({ type: z.literal('sales_report'), payload: salesReport }),
]);

export type JobRequest = z.infer<typeof jobRequestSchema>;
export type CatalogImportPayload = z.infer<typeof catalogImport>;
export type SalesReportPayload = z.infer<typeof salesReport>;
