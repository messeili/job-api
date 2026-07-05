/** SQL queries for schema migrations and seeding. */

/** Create the migrations tracking table if it does not exist. */
export const CREATE_MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`;

/** Check whether a migration file has already been applied.
 * @param $1 migration filename
 */
export const IS_MIGRATION_APPLIED = `
  SELECT 1 FROM schema_migrations WHERE name = $1
`;

/** Record a migration as applied.
 * @param $1 migration filename
 */
export const RECORD_MIGRATION = `
  INSERT INTO schema_migrations (name) VALUES ($1)
`;

/** Seed the demo API key.
 * @param $1 key_hash
 */
export const SEED_DEMO_API_KEY = `
  INSERT INTO api_keys (name, key_hash) VALUES ('demo', $1)
  ON CONFLICT (key_hash) DO NOTHING
`;
