import { parseCatalogCsv } from '../../src/handlers/catalog-import';
import { NonRetryableError } from '../../src/queue/errors';

describe('parseCatalogCsv', () => {
  const header = 'sku,name,price_cents,category,stock';

  it('parses valid rows into typed records', () => {
    const csv = [
      header,
      'ABC-1,Widget,1999,tools,10',
      'ABC-2,Gadget,0,tools,0',
    ].join('\n');

    expect(parseCatalogCsv(csv, ',')).toEqual({
      rows: [
        {
          sku: 'ABC-1',
          name: 'Widget',
          price_cents: 1999,
          category: 'tools',
          stock: 10,
        },
        {
          sku: 'ABC-2',
          name: 'Gadget',
          price_cents: 0,
          category: 'tools',
          stock: 0,
        },
      ],
      failed_rows: [],
    });
  });

  it('throws NonRetryableError on an empty file', () => {
    expect(() => parseCatalogCsv('', ',')).toThrow(NonRetryableError);
    expect(() => parseCatalogCsv('  \n \n', ',')).toThrow(NonRetryableError);
  });

  it('throws NonRetryableError on a malformed header', () => {
    expect(() => parseCatalogCsv('sku,name,price\nA,B,1', ',')).toThrow(
      NonRetryableError,
    );
    expect(() =>
      parseCatalogCsv('name,sku,price_cents,category,stock', ','),
    ).toThrow(NonRetryableError);
  });

  it('accepts a header-only file as zero rows', () => {
    expect(parseCatalogCsv(header, ',')).toEqual({ rows: [], failed_rows: [] });
  });

  it.each([
    ['empty sku', ',Widget,1999,tools,10', 'sku'],
    ['negative price_cents', 'A-1,Widget,-5,tools,10', 'price_cents'],
    ['non-integer price_cents', 'A-1,Widget,19.99,tools,10', 'price_cents'],
    ['non-numeric price_cents', 'A-1,Widget,cheap,tools,10', 'price_cents'],
    ['empty price_cents', 'A-1,Widget,,tools,10', 'price_cents'],
    ['negative stock', 'A-1,Widget,1999,tools,-1', 'stock'],
    ['non-integer stock', 'A-1,Widget,1999,tools,1.5', 'stock'],
    ['too few columns', 'A-1,Widget,1999', 'column'],
    ['too many columns', 'A-1,Widget,1999,tools,10,extra', 'column'],
  ])('rejects a row with %s', (_case, row, errorHint) => {
    const parsed = parseCatalogCsv(`${header}\n${row}`, ',');
    expect(parsed.rows).toEqual([]);
    expect(parsed.failed_rows).toEqual([
      { line: 2, error: expect.stringContaining(errorHint) as string },
    ]);
  });

  it('keeps valid rows around invalid ones, with file line numbers', () => {
    const csv = [
      header,
      'A-1,Widget,1999,tools,10',
      'bad row',
      'A-2,Gadget,999,tools,5',
    ].join('\n');

    const parsed = parseCatalogCsv(csv, ',');
    expect(parsed.rows.map((r) => r.sku)).toEqual(['A-1', 'A-2']);
    expect(parsed.failed_rows).toEqual([
      { line: 3, error: expect.stringContaining('column') as string },
    ]);
  });

  it('honors a custom delimiter', () => {
    const csv = 'sku;name;price_cents;category;stock\nA-1;Widget;1999;tools;10';
    expect(parseCatalogCsv(csv, ';').rows).toEqual([
      {
        sku: 'A-1',
        name: 'Widget',
        price_cents: 1999,
        category: 'tools',
        stock: 10,
      },
    ]);
  });

  it('tolerates CRLF line endings and a trailing newline', () => {
    const csv = `${header}\r\nA-1,Widget,1999,tools,10\r\n`;
    expect(parseCatalogCsv(csv, ',').rows).toEqual([
      {
        sku: 'A-1',
        name: 'Widget',
        price_cents: 1999,
        category: 'tools',
        stock: 10,
      },
    ]);
  });
});
