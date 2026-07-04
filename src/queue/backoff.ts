import { AppConfig } from '../config/config';

type RetryConfig = Pick<
  AppConfig,
  'RETRY_BASE_MS' | 'RETRY_CAP_MS' | 'RETRY_JITTER_MS'
>;

// rng is injectable so tests can pin the jitter.
export function backoffMs(
  attempt: number,
  config: RetryConfig,
  rng: () => number = Math.random,
): number {
  const exponential = Math.min(
    config.RETRY_CAP_MS,
    config.RETRY_BASE_MS * 2 ** (attempt - 1),
  );
  return exponential + Math.floor(rng() * (config.RETRY_JITTER_MS + 1));
}
