#!/usr/bin/env bash
# End-to-end demo against a running stack (docker compose up --build).
# Shows: healthz, a catalog import with one bad row (partial failure),
# a sales report that fails twice on purpose (attempts climb, then
# succeeds), the job list, and queue stats.
#
# Usage: ./scripts/demo.sh   [BASE_URL=http://localhost:3000] [API_KEY=dev-api-key]
set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
API_KEY="${API_KEY:-dev-api-key}"

command -v jq >/dev/null || {
  echo "this demo needs jq (https://jqlang.org)" >&2
  exit 1
}

req() { curl -sS -H "X-API-Key: ${API_KEY}" "$@"; }

submit() {
  req -X POST "${BASE_URL}/jobs" -H 'Content-Type: application/json' -d @- |
    jq -r .id
}

poll() {
  local id=$1 job status
  while :; do
    job=$(req "${BASE_URL}/jobs/${id}")
    status=$(jq -r .status <<<"${job}")
    jq -r '"  status=\(.status) progress=\(.progress)% attempts=\(.attempts)/\(.max_attempts) last_error=\(.last_error // "-")"' <<<"${job}"
    if [[ ${status} == succeeded || ${status} == failed ]]; then
      echo "  result:"
      jq .result <<<"${job}"
      return
    fi
    sleep 1
  done
}

echo "== GET /healthz (no auth)"
curl -sS "${BASE_URL}/healthz"
echo

echo
echo "== catalog_import: 5 rows, row 5 has a bad price on purpose"
csv='sku,name,price_cents,category,stock
DEMO-1,Anvil,4999,tools,12
DEMO-2,Hammer,1999,tools,40
DEMO-3,Lamp,2999,home,7
DEMO-4,Mug,899,kitchen,100
DEMO-5,Rug,not-a-price,home,3'
import_id=$(jq -n --arg csv "${csv}" \
  '{type: "catalog_import", payload: {csv: $csv}}' | submit)
echo "  submitted id=${import_id} — bad rows are reported, they do not fail the job"
poll "${import_id}"

echo
echo "== sales_report with simulate_failures=2: attempts 1 and 2 throw a"
echo "   retryable error, backoff requeues the job, attempt 3 succeeds"
from=$(date -u -v-60d +%F 2>/dev/null || date -u -d '60 days ago' +%F)
to=$(date -u +%F)
report_id=$(jq -n --arg from "${from}" --arg to "${to}" \
  '{type: "sales_report", payload: {from: $from, to: $to, simulate_failures: 2}}' | submit)
echo "  submitted id=${report_id} window=${from}..${to}"
poll "${report_id}"

echo
echo "== idempotency: same Idempotency-Key twice returns the same job"
key="demo-$(date -u +%s)"
first=$(jq -n '{type: "sales_report", payload: {from: "2026-01-01", to: "2026-01-02"}}' |
  req -X POST "${BASE_URL}/jobs" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: ${key}" -d @- | jq -r .id)
replay=$(jq -n '{type: "sales_report", payload: {from: "2026-01-01", to: "2026-01-02"}}' |
  req -X POST "${BASE_URL}/jobs" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: ${key}" -d @- | jq -r .id)
echo "  first=${first}"
echo "  replay=${replay}"
[[ ${first} == "${replay}" ]] && echo "  same id — no duplicate work"

echo
echo "== GET /jobs?limit=5 (newest first, keyset-paginated)"
req "${BASE_URL}/jobs?limit=5" |
  jq '{next_cursor, items: [.items[] | {id, type, status, attempts}]}'

echo
echo "== GET /stats"
req "${BASE_URL}/stats" | jq .
