import { jobRequestSchema } from '../../src/jobs/payloads';

describe('jobRequestSchema', () => {
  describe('catalog_import', () => {
    it('accepts a csv payload and defaults the delimiter', () => {
      const parsed = jobRequestSchema.parse({
        type: 'catalog_import',
        payload: {
          csv: 'sku,name,price_cents,category,stock\nA,Ant,100,toys,3',
        },
      });
      expect(parsed.type).toBe('catalog_import');
      expect(parsed.payload).toMatchObject({ delimiter: ',' });
    });

    it('accepts an explicit single-character delimiter', () => {
      const parsed = jobRequestSchema.parse({
        type: 'catalog_import',
        payload: { csv: 'sku;name', delimiter: ';' },
      });
      expect(parsed.payload).toMatchObject({ delimiter: ';' });
    });

    it.each([
      ['missing csv', {}],
      ['non-string csv', { csv: 42 }],
      ['multi-character delimiter', { csv: 'sku', delimiter: ';;' }],
      ['unknown payload keys', { csv: 'sku', dryRun: true }],
    ])('rejects %s', (_name, payload) => {
      expect(
        jobRequestSchema.safeParse({ type: 'catalog_import', payload }).success,
      ).toBe(false);
    });
  });

  describe('sales_report', () => {
    const csv =
      'product_sku,quantity,unit_price_cents,category\nELEC-001,2,2499,electronics';

    it('accepts an orders csv and defaults simulate_failures', () => {
      const parsed = jobRequestSchema.parse({
        type: 'sales_report',
        payload: { csv },
      });
      expect(parsed.type).toBe('sales_report');
      expect(parsed.payload).toMatchObject({ simulate_failures: 0 });
    });

    it('accepts explicit simulate_failures', () => {
      const parsed = jobRequestSchema.parse({
        type: 'sales_report',
        payload: { csv, simulate_failures: 2 },
      });
      expect(parsed.payload).toMatchObject({ simulate_failures: 2 });
    });

    it.each([
      ['missing csv', {}],
      ['non-string csv', { csv: 42 }],
      ['negative simulate_failures', { csv, simulate_failures: -1 }],
      ['fractional simulate_failures', { csv, simulate_failures: 1.5 }],
      ['non-numeric simulate_failures', { csv, simulate_failures: 'two' }],
      ['removed from/to keys', { csv, from: '2026-05-01', to: '2026-06-01' }],
      ['removed chunk_size key', { csv, chunk_size: 200 }],
    ])('rejects %s', (_name, payload) => {
      expect(
        jobRequestSchema.safeParse({ type: 'sales_report', payload }).success,
      ).toBe(false);
    });
  });

  it.each([
    ['unknown type', { type: 'email_blast', payload: {} }],
    ['missing type', { payload: { csv: 'sku' } }],
    ['missing payload', { type: 'catalog_import' }],
  ])('rejects %s', (_name, body) => {
    expect(jobRequestSchema.safeParse(body).success).toBe(false);
  });
});
