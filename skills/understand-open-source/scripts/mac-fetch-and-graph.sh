#!/usr/bin/env bash
# Single-block Mac setup + run for the understand-open-source skill.
# Paste this whole block into Terminal on your Mac. ONE paste. ONE wait.
# It installs what's missing, then runs the skill on a repo you specify.
#
# USAGE:  paste this block, then change REPO below before running (or pass
#         REPO on stdin).  Default: zod.

set -e

say()  { printf '\n\033[1;36m▸\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✓\033[0m %s\n' "$*"; }

# ---------- CHANGE THIS LINE to the repo you want analyzed ----------
REPO="${REPO:-zod}"
# Examples:
#   REPO="pydantic"
#   REPO="github:owner/repo"
#   REPO="pypi:requests"

# ---------- 1. Install Node if missing ----------
say "Checking Node..."
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed -E 's/v([0-9]+).*/\1/')" -lt 20 ]]; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew not found. Install from https://brew.sh first, then re-run."
    exit 1
  fi
  brew install node
fi
ok "Node $(node -v), npm $(npm -v)"

# ---------- 2. Install the right graphify package ----------
#     (bare `graphify` on npm is a 2015 jQuery lib — wrong package)
say "Installing opensrc + @sentropic/graphify..."
npm install -g opensrc @sentropic/graphify 2>&1 | tail -3

# ---------- 3. Move aside any Anaconda graphify stub that shadows it ----------
if [[ -f /Applications/anaconda3/bin/graphify && ! -f /Applications/anaconda3/bin/graphify.conda-stub-bak ]]; then
  mv /Applications/anaconda3/bin/graphify /Applications/anaconda3/bin/graphify.conda-stub-bak
  hash -r
  ok "Moved Anaconda graphify stub aside"
fi

# ---------- 4. Verify both tools ----------
say "Verifying tools..."
command -v opensrc  >/dev/null || { echo "opensrc not on PATH"; exit 1; }
command -v graphify >/dev/null || { echo "graphify not on PATH"; exit 1; }
ok "opensrc:  $(opensrc --version 2>&1 | head -1)"
ok "graphify: $(graphify --version 2>&1 | head -1)"

# ---------- 5. Fetch + graph the repo ----------
say "Fetching $REPO..."
SRC=$(opensrc path "$REPO")
ok "Source at: $SRC"
cd "$SRC"

say "Building code graph (this is the slow part)..."
graphify update "$SRC" 2>&1 | tail -3

# ---------- 6. Print the 4 artifacts to send back ----------
echo
echo "================================================================"
echo "DONE.  Drag-and-drop these 4 things back to the chat:"
echo "================================================================"
echo
echo "--- ARTIFACT 1: GRAPH_REPORT.md (paste this whole section) ---"
cat "$SRC/.graphify/GRAPH_REPORT.md"
echo
echo "--- ARTIFACT 2: graph.json size ---"
ls -la "$SRC/.graphify/graph.json"
echo
echo "--- ARTIFACT 3: source tree, depth 3 ---"
find "$SRC" -maxdepth 3 -type d \
  -not -path "*/node_modules*" -not -path "*/.git*" \
  -not -path "*/.graphify*" -not -path "*/__pycache__*" \
  -not -path "*/.venv*" -not -path "*/.opensrc*" -not -path "*/dist*" \
  -not -path "*/build*" -not -path "*/target/*" | head -60
echo
echo "--- ARTIFACT 4: top 20 smallest source files (for quick reading) ---"
find "$SRC" -type f \( -name "*.py" -o -name "*.ts" -o -name "*.js" -o -name "*.go" -o -name "*.rs" \) \
  -not -path "*/test*" -not -path "*/.git*" -not -path "*/.graphify*" \
  -not -path "*/__pycache__*" -not -path "*/.venv*" -not -path "*/node_modules*" \
  -not -path "*/dist*" -not -path "*/build*" -size -50k | head -20
echo
echo "================================================================"
echo "If graph.json is bigger than 50 MB, zip it on your Desktop:"
echo "  gzip -c \"$SRC/.graphify/graph.json\" > ~/Desktop/repo-graph.json.gz"
echo "Then drag the .gz file into chat from your Desktop."
echo "(We use ~/Desktop/ instead of /tmp/ because /tmp is hidden from Finder.)"
echo "================================================================"
