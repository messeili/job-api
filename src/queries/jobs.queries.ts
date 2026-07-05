/** SQL queries for the jobs queue table. */

/** Insert a new job. Idempotent on idempotency_key.
 * @param $1 type
 * @param $2 payload (jsonb string)
 * @param $3 idempotency_key
 * @param $4 max_attempts
 */
export const INSERT_JOB = `
  INSERT INTO jobs (type, payload, idempotency_key, max_attempts)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (idempotency_key)
    DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
  RETURNING *
`;

/** Fetch one job by id.
 * @param $1 id
 */
export const FIND_JOB_BY_ID = `
  SELECT * FROM jobs WHERE id = $1
`;

/** List jobs, newest first, keyset-paginated.
 * @param $1 status filter (or null)
 * @param $2 type filter (or null)
 * @param $3 cursor created_at (or null)
 * @param $4 cursor id (or null)
 * @param $5 limit
 */
export const LIST_JOBS = `
  SELECT *, created_at::text AS created_at_text FROM jobs
  WHERE ($1::text IS NULL OR status = $1)
    AND ($2::text IS NULL OR type = $2)
    AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
  ORDER BY created_at DESC, id DESC
  LIMIT $5
`;

/** Count jobs grouped by status. No parameters. */
export const JOB_STATS_BY_STATUS = `
  SELECT status, count(*)::int AS n FROM jobs GROUP BY status
`;

/** Count jobs grouped by type. No parameters. */
export const JOB_STATS_BY_TYPE = `
  SELECT type, count(*)::int AS n FROM jobs GROUP BY type
`;

/** Age of the oldest pending job in seconds. No parameters. */
export const JOB_STATS_OLDEST_PENDING = `
  SELECT floor(extract(epoch FROM now() - min(created_at)))::int AS age
  FROM jobs WHERE status = 'pending'
`;

/** Claim the next eligible pending job.
 * @param $1 lease duration in seconds
 */
export const CLAIM_JOB = `
  UPDATE jobs SET
    status = 'running', attempts = attempts + 1,
    lease_expires_at = now() + make_interval(secs => $1), updated_at = now()
  WHERE id = (
    SELECT id FROM jobs
    WHERE status = 'pending' AND run_at <= now()
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *
`;

/** Mark a running job as succeeded.
 * @param $1 job id
 * @param $2 result (jsonb string)
 */
export const COMPLETE_JOB = `
  UPDATE jobs SET status = 'succeeded', result = $2,
    lease_expires_at = NULL, updated_at = now()
  WHERE id = $1 AND status = 'running'
`;

/** Update checkpoint and extend lease.
 * @param $1 job id
 * @param $2 checkpoint (rows done)
 * @param $3 total rows
 * @param $4 lease duration in seconds
 */
export const CHECKPOINT_JOB = `
  UPDATE jobs SET checkpoint = $2, total = $3,
    lease_expires_at = now() + make_interval(secs => $4), updated_at = now()
  WHERE id = $1 AND status = 'running'
`;

/** Fail a running job for retry.
 * @param $1 job id
 * @param $2 future run_at offset in seconds
 * @param $3 last_error message
 */
export const FAIL_JOB = `
  UPDATE jobs SET status = 'pending',
    run_at = now() + make_interval(secs => $2),
    lease_expires_at = NULL, last_error = $3, updated_at = now()
  WHERE id = $1 AND status = 'running'
`;

/** Fail a running job permanently.
 * @param $1 job id
 * @param $2 last_error message
 */
export const FAIL_JOB_FINAL = `
  UPDATE jobs SET status = 'failed', lease_expires_at = NULL,
    last_error = $2, updated_at = now()
  WHERE id = $1 AND status = 'running'
`;

/** Move expired running jobs to failed at max attempts. No parameters. */
export const REAP_DEAD_LETTER = `
  UPDATE jobs SET status = 'failed', lease_expires_at = NULL,
    last_error = 'lease expired after max attempts (worker crash suspected)',
    updated_at = now()
  WHERE status = 'running' AND lease_expires_at < now()
    AND attempts >= max_attempts RETURNING id
`;

/** Requeue expired running jobs with attempts remaining. No parameters. */
export const REAP_REQUEUE = `
  UPDATE jobs SET status = 'pending', lease_expires_at = NULL, updated_at = now()
  WHERE status = 'running' AND lease_expires_at < now()
    AND attempts < max_attempts RETURNING id
`;
