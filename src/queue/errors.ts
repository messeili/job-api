export class RetryableError extends Error {}

export class NonRetryableError extends Error {}

// Unknown errors default to retryable: a transient blip we cannot classify
// should get another chance rather than dead-letter the job.
export function isRetryable(err: unknown): boolean {
  return !(err instanceof NonRetryableError);
}
