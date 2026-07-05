import { z } from 'zod';
import { NonRetryableError } from '../queue/errors';

export interface ParsedCsv<T> {
  rows: T[];
  failed_rows: { line: number; error: string }[];
}

export function parseCsv<T extends z.ZodTypeAny>(opts: {
  csv: string;
  header: string[];
  delimiter: string;
  rowSchema: T;
}): ParsedCsv<z.infer<T>> {
  const { csv, header, delimiter, rowSchema } = opts;
  const lines = csv.split(/\r?\n/);
  const headerLine = lines[0]?.trim();
  if (!headerLine) throw new NonRetryableError('empty csv');
  if (headerLine.split(delimiter).join(',') !== header.join(',')) {
    throw new NonRetryableError(
      `malformed header: expected ${header.join(delimiter)}`,
    );
  }

  const parsed: ParsedCsv<z.infer<T>> = { rows: [], failed_rows: [] };
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const line = i + 1;
    const cells = lines[i].split(delimiter);
    if (cells.length !== header.length) {
      parsed.failed_rows.push({
        line,
        error: `expected ${header.length} columns, got ${cells.length}`,
      });
      continue;
    }
    const row = rowSchema.safeParse(
      Object.fromEntries(header.map((name, col) => [name, cells[col].trim()])),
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
