# Job Processing API

Queue-backed background job API. Postgres is **both** the queue and the state
store — no Redis, no broker. Workers claim jobs with `FOR UPDATE SKIP LOCKED`;
retryable failures requeue with exponential backoff; a lease + reaper recover
jobs whose worker crashed.

The full design (schema, claim SQL, state machine, failure handling, diagrams)
lives in [ARCHITECTURE.md](ARCHITECTURE.md).

## Quickstart

Needs Docker. From a fresh clone:

```bash
docker compose up --build
```

That starts Postgres, runs migrations + seeds (demo API key, ~40 products,
~1000 orders), then starts the API on port 3000 and one worker. Workers scale
horizontally:

```bash
docker compose up --build --scale worker=3
```

Submit a job and poll it:

```bash
curl -s -X POST localhost:3000/jobs \
  -H 'X-API-Key: dev-api-key' -H 'Content-Type: application/json' \
  -d '{"type":"sales_report","payload":{"from":"2026-05-01","to":"2026-07-01"}}'
# → 202 {"id":"<uuid>","status":"pending"}

curl -s localhost:3000/jobs/<uuid> -H 'X-API-Key: dev-api-key'
# → {"status":"succeeded","progress":100,"result":{...},...}
```

## Demo

With the stack running:

```bash
./scripts/demo.sh
```

Walks the whole system: a catalog import with a deliberately bad row (row
failures are reported in the result, they don't fail the job), a sales report
with `simulate_failures: 2` so you can watch attempts climb through two
retries before succeeding, an idempotency replay, the job list, and stats.
Needs `jq`.

## API

Auth is an `X-API-Key` header (demo key: `dev-api-key`, seeded at migrate).
Everything except `/healthz` returns 401 without it. Interactive docs at
`/docs` (Swagger).

| Endpoint | Behavior |
|---|---|
| `POST /jobs` | Body `{type, payload}`, type ∈ `catalog_import` \| `sales_report`, payload Zod-validated per type. Optional `Idempotency-Key` header: a replay returns the original job. `202 {id, status}`; 400 invalid; 413 oversized. |
| `GET /jobs/:id` | Job with status, progress, attempts, result, last_error. 404 if unknown. |
| `GET /jobs?status=&type=&limit=&cursor=` | Newest first, keyset pagination. `{items, next_cursor}`. |
| `GET /stats` | `{by_status, by_type, oldest_pending_age_seconds}`. |
| `GET /healthz` | No auth. `200 {ok:true}` iff the DB answers `SELECT 1`. |

Job types:

- **catalog_import** — `{csv, delimiter?}`. Upserts valid rows into
  `products`; invalid rows come back as `{line, error}` in the result.
- **sales_report** — `{from, to, chunk_size?, simulate_failures?}`. Chunked
  aggregation over seeded `orders`; `simulate_failures: n` makes the first
  `n` attempts throw a retryable error — the retry/backoff demo hook.

## Configuration

Every variable has a working default; see [.env.example](.env.example).
Compose reads that file as-is, so a fresh clone needs zero manual steps.
Knobs: `WORKER_CONCURRENCY`, `POLL_INTERVAL_MS`, `LEASE_SECONDS`,
`REAPER_INTERVAL_MS`, retry backoff (`RETRY_BASE_MS`, `RETRY_CAP_MS`,
`RETRY_JITTER_MS`), `MAX_ATTEMPTS`, `MAX_PAYLOAD_BYTES`.

## Tests

```bash
npm run test:unit          # no Docker needed
npm run test:integration   # ephemeral Postgres via Testcontainers
npm run test:e2e           # full HTTP surface via Supertest
npm run test               # all three tiers
```

Integration and e2e tiers need Docker (Testcontainers spins up a throwaway
Postgres per suite). The suite covers the claim-exactly-once guarantee under
10 parallel claimers, the retry/backoff path, attempt exhaustion, reaper
requeue and dead-lettering, idempotent submission, and both handlers
end-to-end.

## Local development

```bash
docker compose up postgres -d    # just the database
npm ci
node dist/db/migrate.js          # after npm run build; or use compose's migrate
npm run start:api                # nest dev server, port 3000
npm run start:worker             # claim loops + reaper
```

## Layout

```
src/
  auth/       X-API-Key guard (sha256 + timingSafeEqual)
  config/     env parsing with defaults, pino logger
  db/         pg pool module, migration runner
  jobs/       HTTP layer: controllers, payload schemas
  queue/      claim/complete/fail/reaper SQL, backoff, worker loops
  handlers/   catalog_import, sales_report
migrations/   plain SQL, run in filename order
scripts/      demo.sh
test/         unit / integration / e2e
```
