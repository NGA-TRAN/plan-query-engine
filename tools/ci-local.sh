#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PWD/.local:$PATH"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
export CARGO_PROFILE_DEV_DEBUG=0
unset DATAFUSION_WASM_OUT_DIR CARGO_ENCODED_RUSTFLAGS CARGO_TARGET_DIR

gitleaks git --log-opts="--all" --redact --no-banner
gitleaks git --staged --redact --no-banner
npm ci --ignore-scripts --no-fund --no-audit
npm audit --audit-level=high
npm run lint
npm run format:check
npm run type-check
(
  cd datafusion-wasm
  cargo fmt --check
  cargo clippy --locked --all-targets -- -D warnings
  cargo test --locked
)
npm run build:wasm
npm test
VERIFY_TEACHING_NATIVE=true npm run pack:query
node tools/pack-query.mjs --candidate
node tools/check-bike-range.mjs
npm run test:browser
