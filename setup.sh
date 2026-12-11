#!/usr/bin/env bash
# One-time (and after every `git pull`) setup for zed-http-runner.
#
#   1. writes extension.toml so Zed builds the grammar from this checkout
#      (file:// URL + the commit that last touched grammar/)
#   2. installs the `zed-http` launcher in ~/.local/bin
#   3. with --global-task, adds an "HTTP: send selection" task to Zed's global
#      tasks.json (for unsaved scratch buffers; see README)
#
# Then, in Zed: "zed: install dev extension" and pick this directory.
#
# Usage: ./setup.sh [--global-task] [--no-launcher]
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
bin_dir="$HOME/.local/bin"
launcher="$bin_dir/zed-http"
global_task=0
install_launcher=1

# `for arg` (not `in "$@"`): bash 3.2 with set -u fails on an empty "$@".
for arg; do
  case "$arg" in
    --global-task) global_task=1 ;;
    --no-launcher) install_launcher=0 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "setup.sh: unknown option $arg" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'setup.sh: %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null || die "git is required"
command -v curl >/dev/null || die "curl is required"
node_bin="$(command -v node || true)"
[[ -n "$node_bin" ]] || die "node (18 or newer) is required and was not found on PATH"
node_major="$("$node_bin" -p 'process.versions.node.split(".")[0]')"
(( node_major >= 18 )) || die "node $("$node_bin" --version) is too old; 18 or newer is required"
# Keep stable paths as found (Homebrew's /opt/homebrew/bin/node survives
# upgrades; its Cellar target does not). fnm's per-shell shim directories are
# temporary, so resolve those to the real binary.
node_real="$node_bin"
case "$node_bin" in
  *fnm_multishells*) node_real="$("$node_bin" -p 'require("fs").realpathSync(process.execPath)')" ;;
esac

say "== extension manifest"
node "$repo/scripts/configure-manifest.mjs"
# Zed caches its clone of the grammar here; a stale clone of another path
# makes the next install fail, so start fresh.
rm -rf "$repo/grammars"

if (( install_launcher )); then
  say "== launcher"
  mkdir -p "$bin_dir"
  quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
  cat > "$launcher.tmp" <<EOF
#!/bin/sh
# Installed by $(quote "$repo")/setup.sh. Re-run setup.sh if you move the checkout.
ZED_HTTP_HOME=$(quote "$repo")
NODE=$(quote "$node_real")
if [ ! -x "\$NODE" ]; then
  NODE="\$(command -v node 2>/dev/null || true)"
fi
if [ -z "\$NODE" ]; then
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "\$HOME/.volta/bin/node" \\
    "\$HOME/Library/Application Support/fnm/aliases/default/bin/node" \\
    "\$HOME/.local/share/fnm/aliases/default/bin/node" "\$HOME/.fnm/aliases/default/bin/node"; do
    if [ -x "\$candidate" ]; then NODE="\$candidate"; break; fi
  done
fi
if [ -z "\$NODE" ]; then
  echo "zed-http: cannot find node; install Node.js 18+ or re-run setup.sh" >&2
  exit 127
fi
exec "\$NODE" "\$ZED_HTTP_HOME/cli/zed-http.mjs" "\$@"
EOF
  chmod 755 "$launcher.tmp"
  mv "$launcher.tmp" "$launcher"
  say "installed $launcher (node: $node_real)"
fi

if (( global_task )); then
  say "== global task"
  node "$repo/scripts/install-global-task.mjs"
fi

say "== check"
if [[ -x "$launcher" ]]; then
  "$launcher" doctor || say "(fix the items above; the extension still installs)"
else
  node "$repo/cli/zed-http.mjs" doctor || true
fi

cat <<EOF

Next, in Zed:
  1. Open the command palette and run "zed: install dev extension".
  2. Choose this directory: $repo
  3. Open a .http file (try $repo/examples/try-me.http) and click the
     run button in the gutter next to a request.
EOF
