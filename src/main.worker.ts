import { NestFactory } from '@nestjs/core';
import { createLogger } from './config/logger';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const logger = createLogger('worker');
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: false,
  });
  logger.info('worker started');

  // Keeps the process alive until a signal arrives; the claim loops that
  // replace this land in M3 (worker milestone).
  const keepAlive = setInterval(() => undefined, 60_000);

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    logger.info({ signal }, 'worker shutting down');
    clearInterval(keepAlive);
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

void bootstrap();
