import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Pool } from 'pg';
import { FIND_API_KEY_BY_HASH } from '../queries/auth.queries';
import { PG_POOL } from '../db/db.module';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const key = request.headers['x-api-key'];
    if (typeof key !== 'string' || key === '') {
      throw new UnauthorizedException();
    }
    const hash = createHash('sha256').update(key).digest('hex');
    const { rows } = await this.pool.query<{ key_hash: string }>(
      FIND_API_KEY_BY_HASH,
      [hash],
    );
    const stored = rows[0]?.key_hash;
    if (!stored || !timingSafeEqual(Buffer.from(hash), Buffer.from(stored))) {
      throw new UnauthorizedException();
    }
    return true;
  }
}
