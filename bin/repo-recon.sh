#!/usr/bin/env bash
# repo-recon — one-command evidence gathering for any GitHub repo.
#
# Wraps repo-recon.mjs and absorbs every Windows/Hermes quirk so the caller
# never has to think about them:
#   - re-exports PATH (every Hermes `terminal` call is a fresh subshell)
#   - pulls GITHUB_TOKEN from `gh auth token` (private repos 404 without it)
#   - verifies the opensrc cache junction for default-branch fetches
#   - lets exact --ref fetches bypass opensrc and its user-profile cache
#
# Usage:  bash repo-recon.sh <repo-spec> [--ref REF] [--out DIR] [--refresh] [--label] [--force]
# Prints: the absolute path of recon.json on stdout (last line).

set -euo pipefail

export PATH="/a/nodejs:/c/Program Files/GitHub CLI:$PATH"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "BLOCKER: node not on PATH (expected /a/nodejs). Install Node or fix PATH." >&2
  exit 1
fi
command -v graphify >/dev/null 2>&1 || {
  echo "BLOCKER: 'graphify' not found on PATH." >&2
  echo "  install with: npm i -g @sentropic/graphify   (NOT the bare 'graphify' — that is a 2015 jQuery lib)" >&2
  exit 1
}

# Preserve the actionable dependency check for registry/default-branch runs.
# Exact refs never call opensrc, so requiring it there would defeat the point of
# the isolated Git path.
needs_opensrc=1
previous_arg=""
for arg in "$@"; do
  if [ "$previous_arg" = "--ref" ]; then needs_opensrc=0; break; fi
  case "$arg" in
    http://github.com/*/*/tree/*|https://github.com/*/*/tree/*|http://www.github.com/*/*/tree/*|https://www.github.com/*/*/tree/*)
      needs_opensrc=0; break ;;
  esac
  previous_arg="$arg"
done
if [ "$needs_opensrc" = 1 ] && ! command -v opensrc >/dev/null 2>&1; then
  echo "BLOCKER: 'opensrc' not found on PATH." >&2
  echo "  install with: npm install -g opensrc" >&2
  exit 1
fi

# Private repos need a token; opensrc reads GITHUB_TOKEN from the environment.
if [ -z "${GITHUB_TOKEN:-}" ]; then
  if command -v gh >/dev/null 2>&1; then
    GITHUB_TOKEN="$(gh auth token 2>/dev/null || true)"
    export GITHUB_TOKEN
  fi
fi
[ -z "${GITHUB_TOKEN:-}" ] && echo "  ! no GITHUB_TOKEN — public repos only; named refs need gh auth, while a full SHA does not" >&2

# The opensrc cache-junction check is enforced (fatally) inside repo-recon.mjs,
# so it applies however the engine is invoked — this wrapper, a tool layer, CI.
# Nothing to repeat here.

# Windows node.exe cannot load an MSYS-style path. Given /a/Hermes/... it treats
# the leading slash as relative to the current drive and looks for C:\a\Hermes\...
# which does not exist. An interactive MSYS shell hides this; every programmatic
# caller (Hermes `terminal`, CI, a sub-agent) hits it on the very first call.
# `cygpath` exists only on MSYS/Cygwin, so POSIX hosts fall through unchanged.
SCRIPT="$HERE/repo-recon.mjs"
if command -v cygpath >/dev/null 2>&1; then
  SCRIPT="$(cygpath -w "$SCRIPT")"
fi

exec node "$SCRIPT" "$@"
