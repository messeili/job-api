import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { loadConfig } from '../config/config';
import { createLogger } from '../config/logger';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

const logger = createLogger('migrate');

async function migrate(): Promise<void> {
  const config = loadConfig();
  const client = new Client({ connectionString: config.DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM schema_migrations WHERE name = $1',
        [file],
      );
      if (rowCount) {
        logger.info({ file }, 'migration already applied');
        continue;
      }
      const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [
          file,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      logger.info({ file }, 'migration applied');
    }

    const keyHash = createHash('sha256').update(config.API_KEY).digest('hex');
    await client.query(
      `INSERT INTO api_keys (name, key_hash) VALUES ('demo', $1)
       ON CONFLICT (key_hash) DO NOTHING`,
      [keyHash],
    );
    logger.info('demo api key seeded');
  } finally {
    await client.end();
  }
}

migrate()
  .then(() => {
    logger.info('migrations complete');
  })
  .catch((err: unknown) => {
    logger.error({ err }, 'migration failed');
    process.exitCode = 1;
  });
