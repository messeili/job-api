import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json } from 'express';
import { AppConfig } from './config/config';

// Shared by main.api.ts and the e2e harness so both run the exact same
// body limit and docs setup. Requires the app to be created with
// bodyParser: false.
export function setupApp(app: INestApplication, config: AppConfig): void {
  app.use(json({ limit: config.MAX_PAYLOAD_BYTES }));
  const document = new DocumentBuilder()
    .setTitle('Job Processing API')
    .setDescription('Queue-backed background jobs on Postgres')
    .setVersion('1.0')
    .addApiKey({ type: 'apiKey', name: 'X-API-Key', in: 'header' }, 'api-key')
    .build();
  const openapi = SwaggerModule.createDocument(app, document);
  // The documented way to submit is the multipart form (type dropdown +
  // file picker), which decorators can't express, so it replaces the
  // generated request body here. The controller still quietly accepts the
  // same {type, payload} as JSON (demo.sh and the tests use it); e2e pins
  // the shape.
  const submit = openapi.paths['/jobs'].post as {
    requestBody?: { required: boolean; content: Record<string, unknown> };
  };
  submit.requestBody = {
    required: true,
    content: {
      'multipart/form-data': {
        schema: {
          type: 'object',
          required: ['type', 'file'],
          properties: {
            type: { type: 'string', enum: ['catalog_import', 'sales_report'] },
            file: {
              type: 'string',
              format: 'binary',
              description:
                'CSV upload — sample files in scripts/. catalog_import header: ' +
                'sku,name,price_cents,category,stock. sales_report header: ' +
                'product_sku,quantity,unit_price_cents,category',
            },
          },
        },
      },
    },
  };
  SwaggerModule.setup('docs', app, openapi);
}
