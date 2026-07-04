# Architecture — Job Processing API

**This design is LOCKED.** Implementation follows it exactly; changes require explicit sign-off.

## Overview

Queue-backed background job API. Postgres is **both** the queue and the state store — no Redis, no broker. Two deployables built from one image:

- **api** — HTTP interface (submit jobs, poll status, list, stats).
- **worker** — claim loop(s) pulling jobs with `FOR UPDATE SKIP LOCKED`, plus a reaper recovering crashed workers.

Job lifecycle:

```
pending ──claim──▶ running ──▶ succeeded (terminal)
   ▲                  │
   │                  ├──▶ failed (terminal)
   └──retry/reaper────┘
```

Retryable errors requeue the job as `pending` with exponential backoff; a lease + reaper recover jobs whose worker crashed. `attempts` increments **at claim time**.

## Schema (migration 001)

```sql
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','running','succeeded','failed')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5,
  run_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  progress int NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  result jsonb,
  last_error text,
  idempotency_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_jobs_claim ON jobs (run_at, created_at) WHERE status = 'pending';
CREATE INDEX idx_jobs_list  ON jobs (created_at DESC, id DESC);
CREATE INDEX idx_jobs_reaper ON jobs (lease_expires_at) WHERE status = 'running';

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

Migration 002 adds fixtures: `products` (sku text PK, name, price_cents int, category text, stock int, updated_at) — ~40 products for catalog_import to upsert into. Order data is not seeded: sales_report aggregates an uploaded CSV. Deterministic samples are committed for the demo and reviewers — `scripts/orders-sample.csv` (300 orders) and `scripts/products-sample.csv` (50 products for catalog_import).

## Queue operations (raw SQL via `pg`)

### Claim (verbatim — this exact statement)

```sql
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
RETURNING *;
```

### Progress (doubles as heartbeat — extends the lease)

```sql
UPDATE jobs SET progress=$2, lease_expires_at = now() + make_interval(secs=>$3),
updated_at=now() WHERE id=$1 AND status='running';
```

### Failure handling

- **Retryable** failure: `status='pending'`, `run_at = now() + backoff(attempts)`, `lease_expires_at=NULL`, `last_error=$err` — only while `attempts < max_attempts`, otherwise `status='failed'`.
- **Non-retryable**: `status='failed'` immediately.
- `backoff(n) = min(RETRY_CAP_MS, RETRY_BASE_MS * 2^(n-1)) + random(0, RETRY_JITTER_MS)`.
- Errors carry a class: `RetryableError` / `NonRetryableError`; unknown errors default to retryable.

### Reaper (every REAPER_INTERVAL_MS) — TWO branches, in this order

1. Dead-letter exhausted crashers:

```sql
UPDATE jobs SET status='failed', lease_expires_at=NULL,
  last_error='lease expired after max attempts (worker crash suspected)',
  updated_at=now()
WHERE status='running' AND lease_expires_at < now()
  AND attempts >= max_attempts RETURNING id;
```

2. Requeue the rest:

```sql
UPDATE jobs SET status='pending', lease_expires_at=NULL, updated_at=now()
WHERE status='running' AND lease_expires_at < now()
  AND attempts < max_attempts RETURNING id;
```

Log every reaped id at warn level, tagged with which branch.

*Rationale:* a crashed worker throws no exception, so the handler-side "attempts exhausted → failed" transition never fires for crash-loops; the reaper is the only place it can live. Integration test required: expired lease + `attempts = max` → `failed`, not requeued.

## Worker process

`WORKER_CONCURRENCY` independent claim loops + one reaper loop. Empty claim → sleep `POLL_INTERVAL_MS`. SIGTERM → stop claiming, await in-flight jobs, exit 0. **All time math uses DB `now()`, never process clocks.**

## API (all under auth except /healthz)

Auth: `X-API-Key` header; sha256 hash looked up in `api_keys`; `timingSafeEqual`; 401 otherwise. Demo key from env `API_KEY` is seeded (hashed) by the migrate step.

| Endpoint | Behavior |
|---|---|
| `POST /jobs` | Body `{type, payload}` (+ optional `Idempotency-Key` header). Validate `type ∈ {catalog_import, sales_report}`; validate payload with the Zod schema for that type (discriminated union); reject > `MAX_PAYLOAD_BYTES` with 413; insert; `202 {id, status:'pending'}`. Idempotency-Key conflict → return the existing job, 202, same id. Also accepts `multipart/form-data` (`type` + csv `file` upload, plus the optional `simulate_failures` demo hook for sales_report); the form is reshaped into the same `{type, payload}` and validated identically. Swagger documents only the form. |
| `GET /jobs/:id` | `{id,type,status,progress,attempts,max_attempts,result,last_error,created_at,updated_at}`; 404 if unknown. |
| `GET /jobs?status=&type=&limit=&cursor=` | Keyset pagination on `(created_at,id)` DESC; limit default 20 max 100; response `{items, next_cursor}`. |
| `GET /stats` | `{by_status:{...}, by_type:{...}, oldest_pending_age_seconds}`. |
| `GET /healthz` | No auth. `200 {ok:true}` iff `SELECT 1` succeeds. |
| `GET /docs` | Swagger via `@nestjs/swagger`. |

## Job handlers

Handler registry maps `type → handler`; handlers receive `(job, ctx)` where `ctx` has `reportProgress(pct)` and a child logger bound to `job_id`.

### catalog_import

Payload: `{ csv: string, delimiter?: ',' }`. CSV header: `sku,name,price_cents,category,stock`. Parse; malformed header or empty file → `NonRetryableError`. Validate each row (sku nonempty, price_cents int ≥ 0, stock int ≥ 0); valid rows UPSERT into `products` by sku; invalid rows collected as `{line, error}`. Progress = processed/total. Result: `{rows_total, imported, failed_rows}`. Row failures do NOT fail the job.

### sales_report

Payload: `{ csv: string, simulate_failures?: 0 }`. CSV header: `product_sku,quantity,unit_price_cents,category`. If `attempts <= simulate_failures` → throw `RetryableError('simulated transient failure')` — the retry demo hook. Parse; malformed header or empty file → `NonRetryableError`; invalid rows collected as `{line, error}` (same philosophy as catalog_import — they do not fail the job). Aggregate the valid rows: `total_orders`, `total_revenue_cents`, `avg_order_value_cents`, `by_category {orders, revenue_cents}`, `top_products` (top 5 by revenue, ties broken by sku). Progress reported per percent while walking rows. Result = the aggregate object + `failed_rows`.

## Deployment (docker compose, cold start, single command)

`postgres` (healthcheck `pg_isready`) → `migrate` (one-shot, runs SQL files in order + seeds demo API key, `restart: "no"`, depends_on postgres healthy) → `api` and `worker` (same image, different command, depends_on migrate `service_completed_successfully`). Worker service: **no `container_name`, no host ports** (must survive `--scale worker=3`). API publishes 3000. `.env.example` committed; compose reads it; sane defaults so `docker compose up --build` works from a fresh clone with zero manual steps.

## Flow diagrams

### Job state machine

```mermaid
%%{init: {'flowchart': {'defaultRenderer': 'elk', 'curve': 'linear'}}}%%
flowchart LR
    C([POST /jobs]) -- "job created, run_at = now" --> P("&nbsp;<br/>pending<br/>&nbsp;")
    P -- "a worker claims it (only when run_at has passed), lease starts" --> R("&nbsp;<br/>running<br/>&nbsp;")
    R -- finished successfully --> S([succeeded])
    R -- permanent error, or no retries left --> F([failed])
    R -. "temporary error: run_at = now + backoff · crash: run_at unchanged" .-> P
```

A job waits in `pending` until exactly one worker claims it (`attempts+1`, lease started). From `running` there are three exits: it finishes and stores its result (`succeeded`); it hits a permanent error — or runs out of retries — and stops for good (`failed`); or something temporary goes wrong — a retryable error, or the worker dies and the reaper notices the expired lease — and it goes back to `pending` to be tried again after the backoff delay. `succeeded` and `failed` are final.

### Happy path — submit, heartbeat, complete

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as Postgres
    participant W as Worker

    C->>A: POST /jobs {type, payload}
    A->>P: INSERT — status=pending, run_at=now (eligible immediately)
    A-->>C: 202 {id, status: pending}

    loop every POLL_INTERVAL_MS until a row wins
        W->>P: claim — UPDATE … SKIP LOCKED
    end
    P-->>W: job (running, attempts=1, lease +60s)

    loop per unit of work
        W->>P: reportProgress(pct) — progress=pct AND lease=now()+60s (heartbeat)
        C->>A: GET /jobs/:id
        A-->>C: {status: running, progress: pct}
    end

    W->>P: complete — succeeded, result, progress=100
    C->>A: GET /jobs/:id
    A-->>C: {status: succeeded, result}
```

The progress update **is** the heartbeat: one statement both reports progress and pushes the lease deadline forward, so a job that reports progress can never be reaped mid-work.

### Failure classification, backoff and jitter

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
flowchart LR
    T([handler throws]) --> C{non-retryable?}
    C -- yes --> F[failed]
    C -- no --> A{attempts left?}
    A -- no --> F
    A -- yes --> B[backoff + jitter] --> R[pending]
    R -. reclaim, attempts+1 .-> T
```

Unknown errors count as retryable. The wait is `min(RETRY_CAP_MS, RETRY_BASE_MS * 2^(attempts-1)) + random(0, RETRY_JITTER_MS)` — exponential growth, capped at 5 min, with jitter to break the thundering herd. Either terminal branch saves `last_error` and clears the lease.

### Crash recovery — lease + reaper

```mermaid
sequenceDiagram
    participant W as Worker
    participant P as Postgres
    participant R as Reaper loop

    W->>P: claim → lease_expires_at = now()+60s
    W->>P: reportProgress(30) → lease extended
    Note over W: worker crashes (kill -9, OOM)<br/>no exception, no cleanup
    Note over P: job stuck in running,<br/>lease_expires_at passes silently

    loop every REAPER_INTERVAL_MS
        R->>P: 1) dead-letter — running, lease expired, attempts ≥ max → failed
        R->>P: 2) requeue — running, lease expired, attempts < max → pending (run_at unchanged)
        P-->>R: reaped ids → logged at warn, tagged by branch
    end
```

### POST /jobs — request path

```mermaid
%%{init: {'flowchart': {'curve': 'linear'}}}%%
flowchart LR
    REQ([POST /jobs]) --> K{auth?}
    K -- no --> E401[401]
    K -- yes --> S{size ok?}
    S -- no --> E413[413]
    S -- yes --> V{payload valid?}
    V -- no --> E400[400]
    V -- yes --> I{idem-key seen?}
    I -- yes --> OLD[202 same id]
    I -- no --> INS[insert pending] --> NEW[202 new id]
```

Auth = sha256 of `X-API-Key` looked up in `api_keys` with `timingSafeEqual`. Size gate = raw body vs `MAX_PAYLOAD_BYTES`. Valid = known type + that type's Zod schema. An idempotency replay returns the previously created job unchanged.

### Idempotent submission — why the Idempotency-Key exists

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant P as Postgres

    C->>A: POST /jobs + Idempotency-Key: k1
    A->>P: INSERT … ON CONFLICT (idempotency_key) DO UPDATE … RETURNING *
    P-->>A: new row J1
    A-->>C: ✗ 202 lost (timeout / network blip / client crash)

    Note over C: client cannot tell "job created,<br/>response lost" from "job never created" —<br/>so it retries

    C->>A: retry — same body, same Idempotency-Key: k1
    A->>P: same INSERT — conflicts on k1
    P-->>A: existing row J1
    A-->>C: 202 {id: J1} — same job, no duplicate work
```

`POST` is not naturally idempotent: a client that retries after a lost response would enqueue the same work twice (a catalog imported twice, a report billed twice). The client can opt out of that risk by sending an `Idempotency-Key` header — any string it picks that uniquely names the *logical* submission (a UUID minted before the first attempt, or a business key like `catalog-2026-07-04`). The key is stored in `jobs.idempotency_key` (UNIQUE); a replay hits the conflict and gets back the original job — same id, 202, no new row. The header is optional: without it every `POST` creates a fresh job. The no-op `ON CONFLICT … DO UPDATE … RETURNING *` makes create-or-replay a single atomic statement, so even concurrent duplicate submits all receive the same job.

## Test strategy (the suite is the deliverable's spine)

- **Unit**: backoff math (inject RNG for determinism) · Zod schemas accept/reject tables · CSV row validation · error classification · auth guard.
- **Integration (Testcontainers)**: THE MONEY TEST — insert 50 pending jobs, run 10 parallel claimers until drained, assert every job claimed exactly once and processed exactly once · retry path: failing job returns to pending with attempts+1 and run_at in the future · attempts exhaustion → failed · reaper requeues an expired lease · reaper dead-letters expired lease at max attempts · idempotency replay returns same id · catalog_import end-to-end incl. partial failures · sales_report end-to-end over an uploaded orders CSV incl. invalid rows and simulate_failures.
- **E2E (Supertest)**: 401 without key · submit→poll to succeeded with worker running · list filters + cursor walk · 413 oversized payload · healthz.
