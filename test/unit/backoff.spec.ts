import { backoffMs } from '../../src/queue/backoff';

const retry = {
  RETRY_BASE_MS: 3000,
  RETRY_CAP_MS: 300000,
  RETRY_JITTER_MS: 1000,
};
const noJitter = () => 0;

describe('backoffMs', () => {
  it('doubles per attempt starting from the base', () => {
    expect(backoffMs(1, retry, noJitter)).toBe(3000);
    expect(backoffMs(2, retry, noJitter)).toBe(6000);
    expect(backoffMs(3, retry, noJitter)).toBe(12000);
    expect(backoffMs(4, retry, noJitter)).toBe(24000);
  });

  it('caps the exponential term at RETRY_CAP_MS', () => {
    expect(backoffMs(8, retry, noJitter)).toBe(300000);
    expect(backoffMs(100, retry, noJitter)).toBe(300000);
  });

  it('adds jitter in [0, RETRY_JITTER_MS]', () => {
    expect(backoffMs(1, retry, () => 0.5)).toBe(3000 + 500);
    expect(backoffMs(1, retry, () => 0.9999)).toBe(3000 + 1000);
    expect(backoffMs(100, retry, () => 0.9999)).toBe(300000 + 1000);
  });

  it('stays deterministic for a fixed rng', () => {
    const rng = () => 0.25;
    expect(backoffMs(2, retry, rng)).toBe(backoffMs(2, retry, rng));
  });
});
