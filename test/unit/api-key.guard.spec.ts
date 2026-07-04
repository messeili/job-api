import { createHash } from 'node:crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Pool } from 'pg';
import { ApiKeyGuard } from '../../src/auth/api-key.guard';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function contextWithHeaders(headers: Record<string, string>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  } as ExecutionContext;
}

describe('ApiKeyGuard', () => {
  let query: jest.Mock;
  let guard: ApiKeyGuard;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue({ rows: [] });
    guard = new ApiKeyGuard({ query } as unknown as Pool);
  });

  it('rejects a request without the header and never hits the db', async () => {
    await expect(guard.canActivate(contextWithHeaders({}))).rejects.toThrow(
      UnauthorizedException,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects an unknown key', async () => {
    await expect(
      guard.canActivate(contextWithHeaders({ 'x-api-key': 'wrong' })),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('accepts a key whose hash is in api_keys', async () => {
    query.mockResolvedValue({ rows: [{ key_hash: sha256('good-key') }] });
    await expect(
      guard.canActivate(contextWithHeaders({ 'x-api-key': 'good-key' })),
    ).resolves.toBe(true);
  });

  it('looks the key up by its sha256 hash, never the raw key', async () => {
    query.mockResolvedValue({ rows: [{ key_hash: sha256('good-key') }] });
    await guard.canActivate(contextWithHeaders({ 'x-api-key': 'good-key' }));

    const [, params] = query.mock.calls[0] as [string, string[]];
    expect(params).toEqual([sha256('good-key')]);
  });
});
