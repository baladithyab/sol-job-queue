#!/bin/bash
set -e
export PATH="$HOME/.local/share/solana/install/active_release/bin:$HOME/.cargo/bin:$PATH"

echo "🔨 Building program..."
anchor build --no-idl

echo "🧪 Starting validator..."
solana-test-validator --reset \
  --bpf-program CpdeyQWY8ZeAdXyCz5gyicSP12oFL8w8wfxQRAVvejS2 target/deploy/sol_job_queue.so \
  --quiet &
VALIDATOR_PID=$!
sleep 5

cleanup() {
  echo "Cleaning up..."
  kill $VALIDATOR_PID 2>/dev/null
}
trap cleanup EXIT

echo "🚀 Running tests..."
ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 \
ANCHOR_WALLET=~/.config/solana/id.json \
  yarn run ts-mocha -p ./tsconfig.json -t 120000 tests/**/*.ts

echo "✅ All tests passed!"
