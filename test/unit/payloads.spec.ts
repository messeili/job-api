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
    it('accepts a date range and defaults chunk_size and simulate_failures', () => {
      const parsed = jobRequestSchema.parse({
        type: 'sales_report',
        payload: { from: '2026-05-01', to: '2026-06-01' },
      });
      expect(parsed.payload).toMatchObject({
        chunk_size: 200,
        simulate_failures: 0,
      });
    });

    it('accepts explicit chunk_size and simulate_failures', () => {
      const parsed = jobRequestSchema.parse({
        type: 'sales_report',
        payload: {
          from: '2026-05-01',
          to: '2026-06-01',
          chunk_size: 50,
          simulate_failures: 2,
        },
      });
      expect(parsed.payload).toMatchObject({
        chunk_size: 50,
        simulate_failures: 2,
      });
    });

    it.each([
      ['missing to', { from: '2026-05-01' }],
      ['non-ISO from', { from: '05/01/2026', to: '2026-06-01' }],
      [
        'datetime instead of date',
        { from: '2026-05-01T10:00:00Z', to: '2026-06-01' },
      ],
      [
        'zero chunk_size',
        { from: '2026-05-01', to: '2026-06-01', chunk_size: 0 },
      ],
      [
        'fractional chunk_size',
        { from: '2026-05-01', to: '2026-06-01', chunk_size: 1.5 },
      ],
      [
        'negative simulate_failures',
        { from: '2026-05-01', to: '2026-06-01', simulate_failures: -1 },
      ],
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
