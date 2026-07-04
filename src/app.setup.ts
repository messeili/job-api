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
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, document));
}
