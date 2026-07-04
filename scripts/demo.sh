#!/usr/bin/env bash
# End-to-end demo against a running stack (docker compose up --build).
# Shows: healthz, a catalog import with one bad row (partial failure),
# a sales report over an uploaded orders CSV that fails twice on purpose
# (attempts climb, then succeeds), the job list, and queue stats.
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
echo "== sales_report as a multipart upload with simulate_failures=2:"
echo "   attempts 1 and 2 throw a retryable error, backoff requeues the"
echo "   job, attempt 3 succeeds"
report_id=$(req -X POST "${BASE_URL}/jobs" \
  -F type=sales_report -F simulate_failures=2 \
  -F "file=@$(dirname "$0")/orders-sample.csv" | jq -r .id)
echo "  submitted id=${report_id} — 300 orders uploaded from scripts/orders-sample.csv"
poll "${report_id}"

echo
echo "== idempotency: same Idempotency-Key twice returns the same job"
key="demo-$(date -u +%s)"
orders='product_sku,quantity,unit_price_cents,category
ELEC-001,1,2499,electronics'
first=$(jq -n --arg csv "${orders}" '{type: "sales_report", payload: {csv: $csv}}' |
  req -X POST "${BASE_URL}/jobs" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: ${key}" -d @- | jq -r .id)
replay=$(jq -n --arg csv "${orders}" '{type: "sales_report", payload: {csv: $csv}}' |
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
