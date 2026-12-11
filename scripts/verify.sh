#!/usr/bin/env bash
# Everything that can be checked without the Zed GUI. Run from a clean clone:
#
#   scripts/verify.sh
#
# Needs: node 18+, npm, git, curl, a C compiler (for `tree-sitter test`),
# Rust + cmake (for the wasm query checker; wasi-sdk is downloaded).
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo"
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

# User-space tool locations used on the development machine.
if [[ -f "$HOME/.cargo/env" ]]; then source "$HOME/.cargo/env"; fi
for d in "$HOME"/.cache/zed-http-runner/cmake-*/bin; do
  if [[ -d "$d" ]]; then PATH="$d:$PATH"; fi
done
export PATH

step "npm install (tree-sitter-cli)"
npm ci --no-audit --no-fund --loglevel=error

step "generated parser is up to date with grammar.js"
(cd grammar && npx tree-sitter generate --abi 14)
git diff --exit-code -- grammar/src || { echo "grammar/src is stale: commit the regenerated parser"; exit 1; }

step "grammar corpus tests"
(cd grammar && npx tree-sitter test)

step "extension manifest"
node scripts/configure-manifest.mjs

step "grammar → WebAssembly, the way Zed builds it"
scripts/build-grammar-wasm.sh

step "query checker (tree-sitter $(grep -o 'rev = "[0-9a-f]*"' tools/zed-query-check/Cargo.toml | head -1), wasmtime)"
(cd tools/zed-query-check && CARGO_TARGET_DIR="$repo/target" cargo build --release --quiet)

step "queries compile against the wasm grammar; samples parse without errors"
target/release/zed-query-check --wasm target/grammar/http_request.wasm --lang-dir languages/http-request \
  test/samples/*.http examples/*.http
target/release/zed-query-check --wasm target/grammar/http_request.wasm --lang-dir languages/http-response \
  test/samples/response.http

step "CLI, document model and end-to-end tests"
node --test --test-concurrency=4 "test/*.test.mjs"

step "all checks passed"
