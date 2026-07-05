import { z } from 'zod';
import { parseCsv } from '../../src/handlers/csv-parser';
import { NonRetryableError } from '../../src/queue/errors';

describe('parseCsv', () => {
  const header = ['sku', 'name', 'price'];
  const rowSchema = z.strictObject({
    sku: z.string().min(1, 'must be nonempty'),
    name: z.string(),
    price: z.string().regex(/^\d+$/, 'must be numeric'),
  });

  it('parses valid rows into typed records', () => {
    const csv = ['sku,name,price', 'A-1,Widget,10', 'A-2,Gadget,20'].join('\n');

    expect(parseCsv({ csv, header, delimiter: ',', rowSchema })).toEqual({
      rows: [
        { sku: 'A-1', name: 'Widget', price: '10' },
        { sku: 'A-2', name: 'Gadget', price: '20' },
      ],
      failed_rows: [],
    });
  });

  it('throws NonRetryableError on an empty file', () => {
    expect(() =>
      parseCsv({ csv: '', header, delimiter: ',', rowSchema }),
    ).toThrow(NonRetryableError);
    expect(() =>
      parseCsv({ csv: '  \n \n', header, delimiter: ',', rowSchema }),
    ).toThrow(NonRetryableError);
  });

  it('throws NonRetryableError on a malformed header', () => {
    expect(() =>
      parseCsv({ csv: 'sku,name\nA,B', header, delimiter: ',', rowSchema }),
    ).toThrow(NonRetryableError);
    expect(() =>
      parseCsv({
        csv: 'name,sku,price',
        header,
        delimiter: ',',
        rowSchema,
      }),
    ).toThrow(NonRetryableError);
  });

  it('accepts a header-only file as zero rows', () => {
    expect(
      parseCsv({ csv: 'sku,name,price', header, delimiter: ',', rowSchema }),
    ).toEqual({ rows: [], failed_rows: [] });
  });

  it.each([
    ['empty sku', ',Widget,10', 'sku'],
    ['invalid price', 'A-1,Widget,cheap', 'price'],
    ['too few columns', 'A-1,Widget', 'column'],
    ['too many columns', 'A-1,Widget,10,extra', 'column'],
  ])('rejects a row with %s', (_case, row, errorHint) => {
    const parsed = parseCsv({
      csv: `sku,name,price\n${row}`,
      header,
      delimiter: ',',
      rowSchema,
    });
    expect(parsed.rows).toEqual([]);
    expect(parsed.failed_rows).toEqual([
      { line: 2, error: expect.stringContaining(errorHint) as string },
    ]);
  });

  it('keeps valid rows around invalid ones, with file line numbers', () => {
    const csv = [
      'sku,name,price',
      'A-1,Widget,10',
      'bad row',
      'A-2,Gadget,20',
    ].join('\n');

    const parsed = parseCsv({ csv, header, delimiter: ',', rowSchema });
    expect(parsed.rows.map((r) => r.sku)).toEqual(['A-1', 'A-2']);
    expect(parsed.failed_rows).toEqual([
      { line: 3, error: expect.stringContaining('column') as string },
    ]);
  });

  it('honors a custom delimiter', () => {
    const csv = 'sku;name;price\nA-1;Widget;10';
    expect(parseCsv({ csv, header, delimiter: ';', rowSchema }).rows).toEqual([
      { sku: 'A-1', name: 'Widget', price: '10' },
    ]);
  });

  it('tolerates CRLF line endings and a trailing newline', () => {
    const csv = 'sku,name,price\r\nA-1,Widget,10\r\n';
    expect(parseCsv({ csv, header, delimiter: ',', rowSchema }).rows).toEqual([
      { sku: 'A-1', name: 'Widget', price: '10' },
    ]);
  });
});
