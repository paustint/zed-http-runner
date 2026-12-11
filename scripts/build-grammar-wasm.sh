#!/usr/bin/env bash
# Build the grammar to WebAssembly the way Zed does when it installs the
# extension (crates/extension/src/extension_builder.rs, Dec 2026):
#
#   1. git init <dir>; git remote add origin <repository>;
#      git fetch --depth 1 origin <rev>; git checkout <rev>
#   2. <wasi-sdk>/bin/clang -fPIC -shared -Os -Wl,--export=tree_sitter_<name>
#        -Wl,--max-memory=4294967296 -o <name>.wasm -I src src/parser.c
#
# so it exercises the same commit/path/URL that extension.toml points at.
#
# Usage: scripts/build-grammar-wasm.sh [OUT_DIR]
#   REPOSITORY, REV and GRAMMAR_PATH default to the values in extension.toml.
#   WASI_SDK_PATH may point at an existing wasi-sdk; otherwise wasi-sdk 34 is
#   downloaded to ~/.cache/zed-http-runner.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out_dir="${1:-$repo_root/target/grammar}"
grammar_name="http_request"
wasi_sdk_version="34"

toml_value() { # toml_value KEY: first `KEY = "value"` in the grammar section
  awk -v key="$1" '
    /^\[grammars\.http_request\]/ { in_section = 1; next }
    /^\[/ { in_section = 0 }
    in_section && $1 == key { sub(/^[^=]*=[ \t]*"/, ""); sub(/".*$/, ""); print; exit }
  ' "$repo_root/extension.toml"
}

repository="${REPOSITORY:-$(toml_value repository)}"
rev="${REV:-$(toml_value rev)}"
grammar_path="${GRAMMAR_PATH:-$(toml_value path)}"

if [[ -z "$repository" || -z "$rev" ]]; then
  echo "error: extension.toml has no grammar repository/rev; run ./setup.sh first" >&2
  exit 1
fi

find_clang() {
  if [[ -n "${WASI_SDK_PATH:-}" && -x "$WASI_SDK_PATH/bin/clang" ]]; then
    echo "$WASI_SDK_PATH/bin/clang"; return
  fi
  local os arch platform cache
  os="$(uname -s)"; arch="$(uname -m)"
  case "$os/$arch" in
    Linux/x86_64) platform="x86_64-linux" ;;
    Linux/aarch64) platform="arm64-linux" ;;
    Darwin/x86_64) platform="x86_64-macos" ;;
    Darwin/arm64) platform="arm64-macos" ;;
    *) echo "error: no wasi-sdk build for $os/$arch; set WASI_SDK_PATH" >&2; exit 1 ;;
  esac
  cache="$HOME/.cache/zed-http-runner"
  local sdk="$cache/wasi-sdk-$wasi_sdk_version.0-$platform"
  if [[ ! -x "$sdk/bin/clang" ]]; then
    mkdir -p "$cache"
    local url="https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-$wasi_sdk_version/wasi-sdk-$wasi_sdk_version.0-$platform.tar.gz"
    echo "downloading $url" >&2
    curl -sSfL "$url" | tar xz -C "$cache"
  fi
  echo "$sdk/bin/clang"
}

clang="$(find_clang)"
checkout="$out_dir/grammars/$grammar_name"
rm -rf "$checkout"
mkdir -p "$checkout"
git -C "$checkout" init -q
git --git-dir "$checkout/.git" remote add origin "$repository"
git --git-dir "$checkout/.git" fetch -q --depth 1 origin "$rev"
(cd "$checkout" && git --git-dir "$checkout/.git" checkout -q "$rev")

src="$checkout/${grammar_path:+$grammar_path/}src"
scanner=()
if [[ -f "$src/scanner.c" ]]; then scanner=("$src/scanner.c"); fi
"$clang" -fPIC -shared -Os \
  "-Wl,--export=tree_sitter_$grammar_name" \
  -Wl,--max-memory=4294967296 \
  -o "$out_dir/$grammar_name.wasm" \
  -I "$src" "$src/parser.c" ${scanner[@]+"${scanner[@]}"}

echo "$out_dir/$grammar_name.wasm"
