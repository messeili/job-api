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
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiHeader,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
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

// The multipart form is flat (type + file + simulate_failures); reshape it
// into the same {type, payload} the JSON body carries so one schema
// validates both.
function fromForm(body: unknown, file?: { buffer: Buffer }): unknown {
  const form = (body ?? {}) as Record<string, unknown>;
  if (!file) {
    throw new BadRequestException('a csv file upload is required');
  }
  const payload: Record<string, unknown> = {
    csv: file.buffer.toString('utf8'),
  };
  if (form.type === 'sales_report') {
    const raw = form.simulate_failures;
    // Form fields arrive as strings. An empty field means "not sent", and
    // non-numeric text goes through untouched for Zod to reject —
    // z.coerce.number() would silently turn both into a number.
    if (raw !== undefined && raw !== '') {
      payload.simulate_failures =
        typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    }
  }
  return { type: form.type, payload };
}

// progress is not stored — it is computed from the checkpoint bookmark
// and the total the worker reported. A finished job is always 100%.
function progressOf(job: Job): number {
  if (job.status === 'succeeded') return 100;
  if (!job.total) return 0;
  return Math.min(100, Math.floor((job.checkpoint / job.total) * 100));
}

function toJobView(job: Job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progress: progressOf(job),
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
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Submit a job',
    description:
      'Pick the type and attach the matching csv file — products for ' +
      'catalog_import, orders for sales_report. Ready-made samples live in ' +
      'scripts/products-sample.csv and scripts/orders-sample.csv. An ' +
      'Idempotency-Key header makes retries return the original job.',
  })
  // Must match @Headers('idempotency-key') exactly, or swagger renders the
  // auto-detected required param next to this one.
  @ApiHeader({
    name: 'idempotency-key',
    required: false,
    description:
      'Optional client-chosen key; a retry with the same key returns the original job.',
  })
  @ApiResponse({ status: 202, description: 'Job accepted (or replayed)' })
  @ApiResponse({ status: 400, description: 'Unknown type or invalid payload' })
  @ApiResponse({ status: 413, description: 'Body exceeds MAX_PAYLOAD_BYTES' })
  async submit(
    @Req() req: Request,
    @Body() body: unknown,
    @UploadedFile() file?: { buffer: Buffer },
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<{ id: string; status: Job['status'] }> {
    const parsed = jobRequestSchema.safeParse(
      req.is('multipart/form-data') ? fromForm(body, file) : body,
    );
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
