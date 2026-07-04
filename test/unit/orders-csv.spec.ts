import { parseOrdersCsv } from '../../src/handlers/sales-report';
import { NonRetryableError } from '../../src/queue/errors';

describe('parseOrdersCsv', () => {
  const header = 'product_sku,quantity,unit_price_cents,category';

  it('parses valid rows into typed records', () => {
    const csv = [
      header,
      'ELEC-001,2,2499,electronics',
      'HOME-001,1,0,home',
    ].join('\n');

    expect(parseOrdersCsv(csv)).toEqual({
      rows: [
        {
          product_sku: 'ELEC-001',
          quantity: 2,
          unit_price_cents: 2499,
          category: 'electronics',
        },
        {
          product_sku: 'HOME-001',
          quantity: 1,
          unit_price_cents: 0,
          category: 'home',
        },
      ],
      failed_rows: [],
    });
  });

  it('throws NonRetryableError on an empty file', () => {
    expect(() => parseOrdersCsv('')).toThrow(NonRetryableError);
    expect(() => parseOrdersCsv('  \n \n')).toThrow(NonRetryableError);
  });

  it('throws NonRetryableError on a malformed header', () => {
    expect(() => parseOrdersCsv('sku,qty,price\nA,1,1')).toThrow(
      NonRetryableError,
    );
    expect(() =>
      parseOrdersCsv('quantity,product_sku,unit_price_cents,category'),
    ).toThrow(NonRetryableError);
  });

  it('accepts a header-only file as zero rows', () => {
    expect(parseOrdersCsv(header)).toEqual({ rows: [], failed_rows: [] });
  });

  it.each([
    ['empty product_sku', ',2,1000,electronics', 'product_sku'],
    ['zero quantity', 'ELEC-001,0,1000,electronics', 'quantity'],
    ['negative quantity', 'ELEC-001,-1,1000,electronics', 'quantity'],
    ['fractional quantity', 'ELEC-001,1.5,1000,electronics', 'quantity'],
    ['empty quantity', 'ELEC-001,,1000,electronics', 'quantity'],
    ['non-numeric quantity', 'ELEC-001,two,1000,electronics', 'quantity'],
    [
      'negative unit_price_cents',
      'ELEC-001,1,-5,electronics',
      'unit_price_cents',
    ],
    [
      'non-integer unit_price_cents',
      'ELEC-001,1,9.99,electronics',
      'unit_price_cents',
    ],
    ['empty unit_price_cents', 'ELEC-001,1,,electronics', 'unit_price_cents'],
    ['too few columns', 'ELEC-001,1,1000', 'column'],
    ['too many columns', 'ELEC-001,1,1000,electronics,extra', 'column'],
  ])('rejects a row with %s', (_case, row, errorHint) => {
    const parsed = parseOrdersCsv(`${header}\n${row}`);
    expect(parsed.rows).toEqual([]);
    expect(parsed.failed_rows).toEqual([
      { line: 2, error: expect.stringContaining(errorHint) as string },
    ]);
  });

  it('keeps valid rows around invalid ones, with file line numbers', () => {
    const csv = [
      header,
      'ELEC-001,2,2499,electronics',
      'bad row',
      'HOME-001,1,3499,home',
    ].join('\n');

    const parsed = parseOrdersCsv(csv);
    expect(parsed.rows.map((r) => r.product_sku)).toEqual([
      'ELEC-001',
      'HOME-001',
    ]);
    expect(parsed.failed_rows).toEqual([
      { line: 3, error: expect.stringContaining('column') as string },
    ]);
  });

  it('tolerates CRLF line endings and a trailing newline', () => {
    const csv = `${header}\r\nELEC-001,2,2499,electronics\r\n`;
    expect(parseOrdersCsv(csv).rows).toEqual([
      {
        product_sku: 'ELEC-001',
        quantity: 2,
        unit_price_cents: 2499,
        category: 'electronics',
      },
    ]);
  });
});
