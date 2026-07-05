import { z } from 'zod';

const intWithDefault = (def: number, opts: { min?: number } = {}) =>
  z.coerce
    .number()
    .int()
    .min(opts.min ?? 0)
    .default(def);

const envSchema = z.object({
  DATABASE_URL: z
    .string()
    .default('postgres://postgres:postgres@localhost:5432/jobs'),
  PORT: intWithDefault(3000, { min: 1 }),
  API_KEY: z.string().default('dev-api-key'),
  WORKER_CONCURRENCY: intWithDefault(5, { min: 1 }),
  POLL_INTERVAL_MS: intWithDefault(1000, { min: 1 }),
  LEASE_SECONDS: intWithDefault(60, { min: 1 }),
  REAPER_INTERVAL_MS: intWithDefault(30000, { min: 1 }),
  RETRY_BASE_MS: intWithDefault(3000),
  RETRY_CAP_MS: intWithDefault(300000),
  RETRY_JITTER_MS: intWithDefault(1000),
  MAX_ATTEMPTS: intWithDefault(5, { min: 1 }),
  MAX_PAYLOAD_BYTES: intWithDefault(1048576, { min: 1 }),
  CHECKPOINT_EVERY_ROWS: intWithDefault(25, { min: 1 }),
});

export type AppConfig = z.infer<typeof envSchema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  return envSchema.parse(env);
}
