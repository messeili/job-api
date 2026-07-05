import { loadConfig } from '../../src/config/config';

describe('loadConfig', () => {
  it('applies documented defaults when env is empty', () => {
    const cfg = loadConfig({});
    expect(cfg).toEqual({
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/jobs',
      PORT: 3000,
      API_KEY: 'dev-api-key',
      WORKER_CONCURRENCY: 5,
      POLL_INTERVAL_MS: 1000,
      LEASE_SECONDS: 60,
      REAPER_INTERVAL_MS: 30000,
      RETRY_BASE_MS: 3000,
      RETRY_CAP_MS: 300000,
      RETRY_JITTER_MS: 1000,
      MAX_ATTEMPTS: 5,
      MAX_PAYLOAD_BYTES: 1048576,
      CHECKPOINT_EVERY_ROWS: 25,
    });
  });

  it('reads values from env and coerces numeric strings', () => {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://u:p@db:5432/x',
      PORT: '8080',
      API_KEY: 'secret',
      WORKER_CONCURRENCY: '2',
      LEASE_SECONDS: '30',
    });
    expect(cfg.DATABASE_URL).toBe('postgres://u:p@db:5432/x');
    expect(cfg.PORT).toBe(8080);
    expect(cfg.API_KEY).toBe('secret');
    expect(cfg.WORKER_CONCURRENCY).toBe(2);
    expect(cfg.LEASE_SECONDS).toBe(30);
    expect(cfg.POLL_INTERVAL_MS).toBe(1000);
  });

  it('rejects non-numeric values for numeric settings', () => {
    expect(() => loadConfig({ PORT: 'not-a-port' })).toThrow();
    expect(() => loadConfig({ WORKER_CONCURRENCY: '2.5' })).toThrow();
  });

  it('rejects non-positive concurrency and payload limits', () => {
    expect(() => loadConfig({ WORKER_CONCURRENCY: '0' })).toThrow();
    expect(() => loadConfig({ MAX_PAYLOAD_BYTES: '-1' })).toThrow();
  });

  it('reads CHECKPOINT_EVERY_ROWS and rejects zero', () => {
    expect(
      loadConfig({ CHECKPOINT_EVERY_ROWS: '200' }).CHECKPOINT_EVERY_ROWS,
    ).toBe(200);
    expect(() => loadConfig({ CHECKPOINT_EVERY_ROWS: '0' })).toThrow();
  });

  it('ignores unrelated env vars', () => {
    const cfg = loadConfig({ HOME: '/home/x', PATH: '/usr/bin' });
    expect(cfg.PORT).toBe(3000);
  });
});
