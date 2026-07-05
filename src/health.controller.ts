import {
  Controller,
  Get,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { HEALTH_CHECK } from './queries/health.queries';
import { PG_POOL } from './db/db.module';

@Controller('healthz')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get()
  async check(): Promise<{ ok: true }> {
    try {
      await this.pool.query(HEALTH_CHECK);
    } catch {
      throw new ServiceUnavailableException({ ok: false });
    }
    return { ok: true };
  }
}
