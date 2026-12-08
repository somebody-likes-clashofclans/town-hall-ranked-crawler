#!/usr/bin/env bash
# Runs the whole crawler against the mock API (no key needed): crawl -> resume -> stats -> export.
set -eu
cd "$(dirname "$0")/.."
export DATA_DIR="${DATA_DIR:-/tmp/th-crawler-test}" MOCK_PORT=8787
rm -rf "$DATA_DIR"
node scripts/mock-api.mjs > /tmp/th-mock.log 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null || true' EXIT
sleep 1
export COC_API_KEY=test COC_API_BASE="http://127.0.0.1:$MOCK_PORT/v1" MAX_RPS=0 MAX_MINUTES=2 SEED_PLAYERS="#80000"
echo '=== run 1'; node src/crawl.mjs | tail -40
echo '=== run 2 (resume: should be mostly skips, no new groups)'; node src/crawl.mjs | grep -E 'queued|calls|saved'
echo '=== stats';  node src/status.mjs
echo '=== export'; node src/export.mjs --season latest --ndjson; head -3 "$DATA_DIR"/export/*/players.csv
