import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import { ApiKeyGuard } from '../auth/api-key.guard';
import { APP_CONFIG } from '../config/config';
import type { AppConfig } from '../config/config';
import { JobsRepository } from '../queue/jobs.repository';
import type { Job } from '../queue/jobs.repository';
import { jobRequestSchema } from './payloads';

const listQuerySchema = z.object({
  status: z.enum(['pending', 'running', 'succeeded', 'failed']).optional(),
  type: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

const CURSOR_TS =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?[+-]\d{2}(:\d{2})?$/;
const CURSOR_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function encodeCursor(next: { createdAt: string; id: string }): string {
  return Buffer.from(`${next.createdAt}|${next.id}`).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString();
  const sep = raw.lastIndexOf('|');
  const createdAt = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (sep === -1 || !CURSOR_TS.test(createdAt) || !CURSOR_ID.test(id)) {
    throw new BadRequestException('invalid cursor');
  }
  return { createdAt, id };
}

function toJobView(job: Job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    attempts: job.attempts,
    max_attempts: job.max_attempts,
    result: job.result,
    last_error: job.last_error,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

@ApiTags('jobs')
@ApiSecurity('api-key')
@Controller('jobs')
@UseGuards(ApiKeyGuard)
export class JobsController {
  constructor(
    private readonly jobs: JobsRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post()
  @HttpCode(202)
  @ApiOperation({
    summary: 'Submit a job',
    description:
      'Body is {type, payload}; type is catalog_import or sales_report. ' +
      'An Idempotency-Key header makes retries return the original job.',
  })
  // Must match @Headers('idempotency-key') exactly, or swagger renders the
  // auto-detected required param next to this one.
  @ApiHeader({
    name: 'idempotency-key',
    required: false,
    description:
      'Optional client-chosen key; a retry with the same key returns the original job.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['type', 'payload'],
      properties: {
        type: {
          type: 'string',
          enum: ['catalog_import', 'sales_report'],
        },
        payload: {
          type: 'object',
          description:
            'Shape depends on type — see the examples; validated with Zod.',
        },
      },
    },
    examples: {
      catalog_import: {
        summary: 'CSV upsert into products',
        value: {
          type: 'catalog_import',
          payload: {
            csv: 'sku,name,price_cents,category,stock\nA-1,Anvil,4999,tools,12',
          },
        },
      },
      sales_report: {
        summary: 'Aggregate orders in a date range',
        value: {
          type: 'sales_report',
          payload: { from: '2026-05-01', to: '2026-07-01' },
        },
      },
    },
  })
  @ApiResponse({ status: 202, description: 'Job accepted (or replayed)' })
  @ApiResponse({ status: 400, description: 'Unknown type or invalid payload' })
  @ApiResponse({ status: 413, description: 'Body exceeds MAX_PAYLOAD_BYTES' })
  async submit(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ id: string; status: Job['status'] }> {
    const parsed = jobRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'invalid job request',
        errors: parsed.error.issues,
      });
    }
    const job = await this.jobs.insert({
      type: parsed.data.type,
      payload: parsed.data.payload,
      idempotencyKey: idempotencyKey ?? null,
      maxAttempts: this.config.MAX_ATTEMPTS,
    });
    return { id: job.id, status: job.status };
  }

  @Get()
  @ApiOperation({ summary: 'List jobs, newest first, keyset-paginated' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['pending', 'running', 'succeeded', 'failed'],
  })
  @ApiQuery({
    name: 'type',
    required: false,
    enum: ['catalog_import', 'sales_report'],
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'next_cursor from the previous page',
  })
  async list(@Query() query: Record<string, unknown>) {
    const parsed = listQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'invalid list query',
        errors: parsed.error.issues,
      });
    }
    const { status, type, limit, cursor } = parsed.data;
    const page = await this.jobs.list({
      status,
      type,
      limit,
      before: cursor === undefined ? undefined : decodeCursor(cursor),
    });
    return {
      items: page.items.map(toJobView),
      next_cursor: page.next ? encodeCursor(page.next) : null,
    };
  }

  @Get(':id')
  @ApiOperation({ summary: 'Fetch one job' })
  @ApiResponse({ status: 404, description: 'Unknown job id' })
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const job = await this.jobs.findById(id);
    if (!job) throw new NotFoundException();
    return toJobView(job);
  }
}
