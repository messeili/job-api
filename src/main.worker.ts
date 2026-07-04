import { NestFactory } from '@nestjs/core';
import { WorkerService } from './queue/worker.service';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: false,
  });
  const worker = app.get(WorkerService);
  worker.start();

  const shutdown = async (): Promise<void> => {
    await worker.stop();
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

void bootstrap();
