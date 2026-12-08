#!/usr/bin/env bash
# Windows one-paste block: fetch a repo, build its graph, stage the artifacts.
#
#   bash windows-fetch-and-graph.sh <repo-spec> [out-dir]
#
# The heavy lifting lives in repo-recon.sh (PATH, GITHUB_TOKEN, junction check,
# fetch, graph). This adds the handoff half: it stages the four artifacts and
# gzips graph.json past the 50 MB Telegram cap so the run can be shared.

set -uo pipefail
export PATH="/a/nodejs:/c/Program Files/GitHub CLI:$PATH"

SPEC="${1:-}"
[ -z "$SPEC" ] && { echo "usage: bash windows-fetch-and-graph.sh <repo-spec> [out-dir]"; exit 2; }
SAFE=$(echo "$SPEC" | sed 's#[/:]#_#g')
OUT="${2:-A:/untangle-runs/$SAFE}"
mkdir -p "$OUT"

echo "== recon =="
RECON=$(bash "A:/Hermes/repo-lego/bin/repo-recon.sh" "$SPEC" --out "$OUT" | tail -1)
[ -f "$RECON" ] || { echo "recon failed — no recon.json produced"; exit 3; }

SRC=$(node -e 'console.log(require(process.argv[1]).source.path)' "$RECON")
GD="$SRC/.graphify"
echo "== staging artifacts to $OUT =="

# 1. graph report
[ -f "$GD/GRAPH_REPORT.md" ] && cp "$GD/GRAPH_REPORT.md" "$OUT/" && echo "  GRAPH_REPORT.md"

# 2. graph.json — gzip past the 50 MB upload cap
if [ -f "$GD/graph.json" ]; then
  SZ=$(stat -c %s "$GD/graph.json" 2>/dev/null || echo 0)
  if [ "$SZ" -gt 52428800 ]; then
    gzip -c "$GD/graph.json" > "$OUT/graph.json.gz"
    echo "  graph.json.gz ($((SZ/1048576)) MB raw — gzipped for upload)"
  else
    cp "$GD/graph.json" "$OUT/"
    echo "  graph.json ($((SZ/1024)) kB)"
  fi
fi

# 3. source tree
find "$SRC" -maxdepth 3 -type d \
  -not -path '*/.git/*' -not -path '*/node_modules/*' -not -path '*/.graphify/*' \
  > "$OUT/source-tree.txt" 2>/dev/null
echo "  source-tree.txt ($(wc -l < "$OUT/source-tree.txt") dirs)"

# 4. the god-node source files the report will quote
node -e '
const fs=require("fs"),path=require("path");
const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const src=r.source.path, out=path.join(process.argv[2],"key-files");
fs.mkdirSync(out,{recursive:true});
let n=0;
for(const g of (r.graph.god_nodes||[]).slice(0,8)){
  if(!g.file) continue;
  const from=path.join(src,g.file);
  if(!fs.existsSync(from)) continue;
  fs.copyFileSync(from, path.join(out, g.file.replace(/[\\/]/g,"__")));
  n++;
}
console.log("  key-files/ ("+n+" god-node sources)");
' "$RECON" "$OUT"

echo
echo "recon.json: $RECON"
echo "Artifacts staged in: $OUT"
