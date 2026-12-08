#!/usr/bin/env bash
# check-deps.sh — verify the understand-open-source skill can run on this host.
#
# Checks:
#   1. opensrc is on PATH (after re-exporting A:\nodejs)
#   2. graphify is on PATH (after re-exporting A:\nodejs)
#   3. The opensrc cache directory is junction'd to A:\opensrc-cache
#   4. The CodingApp\Runs output directory exists and is writable
#
# Exit code: 0 if all checks pass, 1 if any fails. Prints diagnostic info to
# stdout regardless.
#
# Usage: bash check-deps.sh

set -u

# Every Hermes terminal() call starts a fresh subshell, so the user-level PATH
# added during setup doesn't carry over. Re-export here unconditionally.
export PATH="/a/nodejs:$PATH"

FAIL=0
say_ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
say_warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }
say_fail() { printf '  \033[31m✗\033[0m %s\n' "$1"; FAIL=1; }

echo "=== understand-open-source: dependency check ==="
echo

# 1. opensrc
echo "opensrc:"
if command -v opensrc >/dev/null 2>&1; then
  VERSION=$(opensrc --version 2>&1 | head -1)
  say_ok "found — version: $VERSION"
else
  say_fail "MISSING — install with:  npm install -g opensrc"
  say_warn "make sure npm prefix is A:\nodejs (not the default %APPDATA%\npm)"
  say_warn "  npm config set prefix 'A:\\nodejs'"
  say_warn "  set PATH='%A:\nodejs;%PATH%' (User env var, persistent)"
fi
echo

# 2. graphify (must be @sentropic/graphify, not the bare jQuery lib)
echo "graphify:"
if command -v graphify >/dev/null 2>&1; then
  VERSION=$(graphify --version 2>&1 | head -1)
  # The wrong package (bare `graphify`) is a 2015 jQuery lib that has no CLI.
  # The right one (@sentropic/graphify) reports a real version.
  if [ -z "$VERSION" ] || echo "$VERSION" | grep -qi 'jquery\|random.*graph'; then
    say_fail "found wrong package — bare \`graphify\` on npm is a 2015 jQuery library"
    say_warn "install the correct one:  npm install -g @sentropic/graphify"
  else
    say_ok "found — version: $VERSION"
  fi
else
  say_fail "MISSING — install with:  npm install -g @sentropic/graphify"
fi
echo

# 3. opensrc cache junction
echo "opensrc cache (off C: drive):"
JUNCTION_TARGET="/a/opensrc-cache"
C_STUB="/c/Users/you/.opensrc"
if [ -L "$C_STUB" ]; then
  # MSYS bash shows junctions as symlinks. Verify the reparse point with fsutil.
  REPARSE=$(cmd.exe //c "fsutil reparsepoint query C:\\Users\\you\\.opensrc" 2>&1 | grep -i "reparse tag")
  if echo "$REPARSE" | grep -q "0xa0000003"; then
    say_ok "junction intact — $C_STUB → $JUNCTION_TARGET"
    if [ -d "$JUNCTION_TARGET" ]; then
      SIZE=$(du -sh "$JUNCTION_TARGET" 2>/dev/null | cut -f1)
      PACKAGES=$(find "$JUNCTION_TARGET/repos" -mindepth 2 -maxdepth 2 -type d 2>/dev/null | wc -l)
      say_ok "$JUNCTION_TARGET exists — $SIZE, $PACKAGES cached packages"
    else
      say_warn "junction points to $JUNCTION_TARGET but that path is missing!"
    fi
  else
    say_fail "$C_STUB is a symlink but NOT a junction (no reparse tag)"
    say_warn "see references/opensrc-junction.md for the recreation recipe"
  fi
elif [ -d "$C_STUB" ]; then
  say_fail "$C_STUB exists as a real directory — opensrc would write to C:"
  say_warn "fix:  rm -rf $C_STUB && cmd //c 'mklink /J C:\\Users\\you\\.opensrc A:\\opensrc-cache'"
else
  say_fail "$C_STUB does not exist — opensrc will recreate it on C:"
  say_warn "fix: see references/opensrc-junction.md, set up the junction"
fi
echo

# 4. output directory
echo "CodingApp\\Runs output directory:"
RUNS_DIR="/a/untangle-runs"
if [ -d "$RUNS_DIR" ]; then
  if [ -w "$RUNS_DIR" ]; then
    COUNT=$(ls "$RUNS_DIR" 2>/dev/null | wc -l)
    say_ok "$RUNS_DIR exists, writable, $COUNT existing reports"
  else
    say_fail "$RUNS_DIR exists but is not writable"
  fi
else
  say_warn "$RUNS_DIR does not exist — will be created on first report"
  mkdir -p "$RUNS_DIR" 2>/dev/null && say_ok "created $RUNS_DIR" \
    || say_fail "cannot create $RUNS_DIR"
fi
echo

# Summary
if [ $FAIL -eq 0 ]; then
  echo "=== all checks passed — ready to run ==="
  exit 0
else
  echo "=== one or more checks failed — fix the above before running the skill ==="
  exit 1
fi
