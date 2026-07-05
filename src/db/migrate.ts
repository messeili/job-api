import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { loadConfig } from '../config/config';
import { createLogger } from '../config/logger';
import {
  CREATE_MIGRATIONS_TABLE,
  IS_MIGRATION_APPLIED,
  RECORD_MIGRATION,
  SEED_DEMO_API_KEY,
} from '../queries/migrations.queries';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

const logger = createLogger('migrate');

export async function runMigrations(client: Client): Promise<void> {
  await client.query(CREATE_MIGRATIONS_TABLE);

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const { rowCount } = await client.query(IS_MIGRATION_APPLIED, [file]);
    if (rowCount) {
      logger.info({ file }, 'migration already applied');
      continue;
    }
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query(RECORD_MIGRATION, [file]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
    logger.info({ file }, 'migration applied');
  }
}

export async function seedApiKey(
  client: Client,
  apiKey: string,
): Promise<void> {
  const keyHash = createHash('sha256').update(apiKey).digest('hex');
  await client.query(SEED_DEMO_API_KEY, [keyHash]);
  logger.info('demo api key seeded');
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new Client({ connectionString: config.DATABASE_URL });
  await client.connect();
  try {
    await runMigrations(client);
    await seedApiKey(client, config.API_KEY);
    logger.info('migrations complete');
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    logger.error({ err }, 'migration failed');
    process.exitCode = 1;
  });
}
