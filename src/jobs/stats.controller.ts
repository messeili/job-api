import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { JobsRepository } from '../queue/jobs.repository';
import type { JobStats } from '../queue/jobs.repository';

@ApiTags('stats')
@ApiSecurity('api-key')
@Controller('stats')
@UseGuards(ApiKeyGuard)
export class StatsController {
  constructor(private readonly jobs: JobsRepository) {}

  @Get()
  @ApiOperation({ summary: 'Queue counters and oldest pending age' })
  stats(): Promise<JobStats> {
    return this.jobs.stats();
  }
}
