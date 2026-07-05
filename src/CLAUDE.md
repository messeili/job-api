# Job Processing API — project rules

## What this is
Queue-backed background job API. Postgres is BOTH the queue and the state store.
Two deployables from one image: API (HTTP) and worker (claim loop). Spec lives in ARCHITECTURE.md — it is LOCKED; do not redesign it.

## Hard rules
- Queue path is RAW SQL via `pg`. No ORM, no query builder, anywhere.
- No Redis, no BullMQ, no message broker, no extra services. Postgres only.
- TDD: for every feature, write the failing test FIRST, show it failing, then implement. Never delete or skip a test to go green.
- Keep dependencies minimal. Adding any npm package requires stating why in one line.
- No TODO comments in final code. No dead code. No console.log — use the logger.
- Every job state transition must be covered by a test.
- Conventional commits, one milestone per commit minimum.

## Stack
NestJS 11 + TypeScript (strict). `pg` (raw). Zod for payload validation.
Jest + Supertest + @testcontainers/postgresql. pino for JSON logs (include job_id).
@nestjs/swagger for /docs. Plain SQL migration files + tiny runner script.

## Commands
- `npm run test` — full suite (spins ephemeral Postgres via Testcontainers)
- `npm run test:unit` — unit only, no Docker
- `npm run start:api` / `npm run start:worker` — local dev
- `docker compose up --build` — the whole system, cold

## Layout
src/{config,db,auth,jobs,queue,handlers}, main.api.ts, main.worker.ts,
migrations/*.sql, scripts/demo.sh, test/{unit,integration,e2e}

## Environment (all with defaults in config/)
DATABASE_URL, PORT=3000, API_KEY (demo key, seeded hashed at migrate),
WORKER_CONCURRENCY=5, POLL_INTERVAL_MS=1000, LEASE_SECONDS=60,
REAPER_INTERVAL_MS=30000, RETRY_BASE_MS=3000, RETRY_CAP_MS=300000,
RETRY_JITTER_MS=1000, MAX_ATTEMPTS=5, MAX_PAYLOAD_BYTES=1048576,
CHECKPOINT_EVERY_ROWS=25

## Code style — write like the repo owner
- Comments explain WHY, never WHAT. Clear code gets no comment.
- No section-divider comments, no numbered-step comments, no emoji.
- No filler names (data, result2, helperFn). Short, direct names.
- Validate once at the boundary; don't re-check everywhere.
- No abstractions without a second user: no interface with one
  implementation, no utils file with one function.
- Plain functions unless Nest requires a class.
- Match existing files exactly: import order, spacing, naming.