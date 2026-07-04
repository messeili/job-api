import {
  NonRetryableError,
  RetryableError,
  isRetryable,
} from '../../src/queue/errors';

describe('isRetryable', () => {
  it('treats RetryableError as retryable', () => {
    expect(isRetryable(new RetryableError('smtp down'))).toBe(true);
  });

  it('treats NonRetryableError as terminal', () => {
    expect(isRetryable(new NonRetryableError('bad payload'))).toBe(false);
  });

  it('defaults unknown errors to retryable', () => {
    expect(isRetryable(new Error('who knows'))).toBe(true);
    expect(isRetryable('not even an error')).toBe(true);
    expect(isRetryable(undefined)).toBe(true);
  });

  it('keeps the message on both classes', () => {
    expect(new RetryableError('a').message).toBe('a');
    expect(new NonRetryableError('b').message).toBe('b');
  });
});
