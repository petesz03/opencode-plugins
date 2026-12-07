#!/usr/bin/env bash
#
# Launch an isolated opencode v1 with a local plugin loaded, for plugin testing.
#
# Usage:
#   tests/run-opencode.sh [<plugin-folder> [opencode args...]]
#
# With no arguments, a stock opencode (no plugin) is started.
# opencode is launched in ./workspace/, relative to the directory the script
# is run from. It is created on first use and kept between runs.
#
# Examples:
#   tests/run-opencode.sh                        # stock opencode, no plugin
#   tests/run-opencode.sh .                      # open the TUI with this plugin
#   tests/run-opencode.sh . auth login           # log in to a provider (sandbox only)
#   tests/run-opencode.sh . debug config         # show the resolved config
#   tests/run-opencode.sh . run "say hi"         # one-shot, non-interactive
#
# Environment:
#   OPENCODE_VERSION   npm version or range of opencode-ai to use (default: 1,
#                      meaning the newest 1.x). Changing it reinstalls.
#
# Everything lives in tests/opencode and is kept between runs:
#   tests/opencode/                   sandbox root
#   tests/opencode/.sandbox/home/     isolated HOME: global config, auth, sessions, cache
#   tests/opencode/.sandbox/runtime/  private opencode install
#
# The system opencode, ~/.config/opencode, ~/.local/share/opencode and
# ~/.opencode are never read or written. To start over: rm -rf tests/opencode
# (the sandbox) and ./workspace (the project opencode works in).

set -euo pipefail

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '[run-opencode] %s\n' "$*" >&2; }

usage() { sed -n '3,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

case "${1:-}" in
  -h | --help) usage; exit 0 ;;
esac

# --- Plugin argument (optional) --------------------------------------------
plugin=
if [[ $# -gt 0 ]]; then
  plugin_arg=$1
  shift
  [[ -e $plugin_arg ]] || die "plugin path not found: $plugin_arg"
  if [[ -d $plugin_arg ]]; then
    plugin=$(cd -- "$plugin_arg" && pwd -P)
  else
    plugin=$(cd -- "$(dirname -- "$plugin_arg")" && pwd -P)/$(basename -- "$plugin_arg")
  fi
fi

# --- Workspace -------------------------------------------------------------
# The project opencode is launched in: ./workspace/ under the caller's cwd.
workspace=$PWD/workspace
mkdir -p "$workspace"
workspace=$(cd -- "$workspace" && pwd -P)

# --- Layout ----------------------------------------------------------------
tests_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=$tests_dir/opencode
sandbox=$root/.sandbox
home=$sandbox/home
runtime=$sandbox/runtime
opencode_bin=$runtime/node_modules/.bin/opencode
version_spec=${OPENCODE_VERSION:-1}

mkdir -p "$home" "$runtime"

# --- Isolated environment --------------------------------------------------
# opencode derives every global path from HOME and the XDG variables, so
# pointing them into the sandbox keeps it away from the real user profile.
export HOME=$home
export XDG_CONFIG_HOME=$home/.config
export XDG_DATA_HOME=$home/.local/share
export XDG_CACHE_HOME=$home/.cache
export XDG_STATE_HOME=$home/.local/state
# Drop settings from the calling shell that would redirect or disable config.
unset OPENCODE_CONFIG OPENCODE_CONFIG_DIR OPENCODE_TUI_CONFIG OPENCODE_TEST_HOME \
  OPENCODE_PURE OPENCODE_DISABLE_PROJECT_CONFIG
# The sandbox copy is pinned; a self-update would go through the global npm.
export OPENCODE_DISABLE_AUTOUPDATE=1
export PATH=$runtime/node_modules/.bin:$PATH

# --- Project boundary ------------------------------------------------------
# Without its own git repository, opencode walks up the directory tree and
# loads (and writes into) opencode.json and .opencode/ of every parent folder.
if [[ ! -e $workspace/.git ]]; then
  command -v git >/dev/null || die "git is required to fence off $workspace"
  git -C "$workspace" init -q
  say "initialised git repository in $workspace (stops config lookup in parent folders)"
fi

# --- Private opencode install ----------------------------------------------
stamp=$runtime/.version-spec
if [[ ! -x $opencode_bin || $(cat "$stamp" 2>/dev/null) != "$version_spec" ]]; then
  say "installing opencode-ai@$version_spec into $runtime"
  if command -v npm >/dev/null; then
    npm install --prefix "$runtime" --no-audit --no-fund --loglevel=error \
      "opencode-ai@$version_spec" >&2
    rm -rf "$home/.npm" # download cache, about 400 MB and not needed again
  elif command -v bun >/dev/null; then
    [[ -e $runtime/package.json ]] || printf '{}\n' >"$runtime/package.json"
    (cd "$runtime" && bun add "opencode-ai@$version_spec") >&2
  else
    die "npm or bun is required to install opencode"
  fi
  printf '%s\n' "$version_spec" >"$stamp"
fi
version=$("$opencode_bin" --version)
[[ $version == 1.* ]] || die "expected opencode v1, got $version (OPENCODE_VERSION=$version_spec)"

# --- Plugin dependencies ---------------------------------------------------
if [[ -n $plugin && -d $plugin && -f $plugin/package.json && ! -d $plugin/node_modules ]]; then
  say "installing plugin dependencies in $plugin"
  if command -v bun >/dev/null; then
    (cd "$plugin" && bun install) >&2
  else
    (cd "$plugin" && npm install --no-audit --no-fund) >&2
  fi
fi

# --- Register the plugin ---------------------------------------------------
# Inline config is merged on top of the config files, and plugin lists are
# concatenated, so the plugin loads without editing the workspace config.
if [[ -n $plugin ]]; then
  json_path=${plugin//\\/\\\\}
  json_path=${json_path//\"/\\\"}
  export OPENCODE_CONFIG_CONTENT="{\"plugin\":[\"$json_path\"]}"
  # TUI plugins are configured separately (tui.json), so a plugin that also
  # has a TUI entrypoint (exports["./tui"]) is registered there as well.
  if [[ -f $plugin/package.json ]] && grep -q '"\./tui"' "$plugin/package.json"; then
    printf '{"plugin":["%s"]}\n' "$json_path" >"$sandbox/tui.json"
    export OPENCODE_TUI_CONFIG=$sandbox/tui.json
  fi
fi

say "opencode $version"
say "plugin:  ${plugin:-(none, stock opencode)}"
say "project: $workspace"

cd "$workspace"
status=0
"$opencode_bin" "$@" || status=$?

say "opencode exited with status $status; sandbox kept at $root, workspace at $workspace"
exit "$status"
