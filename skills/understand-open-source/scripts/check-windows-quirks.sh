#!/usr/bin/env bash
# Windows preflight for the understand-open-source / github-lego pipeline.
# Checks everything that has actually broken a run before. Read-only.
#
#   bash check-windows-quirks.sh
#
# Exit 0 = ready. Exit 1 = at least one BLOCKER.

export PATH="/a/nodejs:/c/Program Files/GitHub CLI:$PATH"
blockers=0
ok()    { echo "  ok      $*"; }
warn()  { echo "  WARN    $*"; }
block() { echo "  BLOCKER $*"; blockers=$((blockers+1)); }

echo "== toolchain =="
if command -v node >/dev/null 2>&1; then
  v=$(node --version); maj=${v#v}; maj=${maj%%.*}
  if [ "$maj" -ge 18 ] 2>/dev/null; then ok "node $v"; else block "node $v is older than v18"; fi
else
  block "node not found (expected /a/nodejs on PATH)"
fi
command -v git >/dev/null 2>&1 && ok "git $(git --version | awk '{print $3}')" || block "git not found"

echo "== opensrc =="
if command -v opensrc >/dev/null 2>&1; then
  ok "opensrc $(opensrc --version 2>/dev/null | head -1)"
else
  block "opensrc missing — npm install -g opensrc"
fi

echo "== graphify (must be the SCOPED package) =="
if command -v graphify >/dev/null 2>&1; then
  gv=$(graphify --version 2>/dev/null | head -1)
  if graphify --help 2>/dev/null | grep -q "knowledge graph"; then
    ok "graphify $gv (@sentropic/graphify)"
  else
    block "a 'graphify' is on PATH but it is not @sentropic/graphify (the bare npm name is a 2015 jQuery lib). Reinstall: npm i -g @sentropic/graphify"
  fi
else
  block "graphify missing — npm i -g @sentropic/graphify"
fi

echo "== npm shim resolution (Node cannot execFile a .cmd) =="
for t in opensrc graphify; do
  s=$(where "$t.cmd" 2>/dev/null | head -1)
  if [ -n "$s" ]; then ok "$t.cmd shim found — repo-recon can resolve the real binary"
  else warn "$t.cmd not found on PATH; repo-recon falls back to the plain name (fine on POSIX)"; fi
done

echo "== github auth (private repos 404 without this) =="
if command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then
    ok "gh authed as $(gh api user --jq .login 2>/dev/null || echo '?')"
    scopes=$(gh auth status 2>&1 | grep -o "Token scopes:.*" | head -1)
    case "$scopes" in *repo*) ok "token has 'repo' scope — private repos readable";;
                       *) warn "token may lack 'repo' scope — private repos will 404: $scopes";; esac
  else
    block "gh installed but not authenticated — run: gh auth login"
  fi
else
  warn "gh CLI not found — public repos only unless GITHUB_TOKEN is exported"
fi

echo "== opensrc cache junction (keeps the cache off C:) =="
CACHE="/c/Users/you/.opensrc"
if [ ! -e "$CACHE" ]; then
  warn "$CACHE does not exist yet — it is created on first fetch. Create the junction FIRST:"
  echo "          mklink /J C:\\Users\\you\\.opensrc A:\\opensrc-cache"
elif [ -L "$CACHE" ] || cmd //c fsutil reparsepoint query "C:\\Users\\you\\.opensrc" >/dev/null 2>&1; then
  ok "cache is a reparse point → A:\\opensrc-cache"
else
  block "cache is a REAL directory on C: — it is filling the system drive. Fix:
            rmdir /S C:\\Users\\you\\.opensrc  (after moving contents to A:\\opensrc-cache)
            mklink /J C:\\Users\\you\\.opensrc A:\\opensrc-cache"
fi

echo "== disk space on A: =="
avail=$(df -Pm /a 2>/dev/null | awk 'NR==2{print $4}')
if [ -n "$avail" ]; then
  if [ "$avail" -gt 2048 ]; then ok "A: has ${avail} MB free"; else warn "A: has only ${avail} MB free — large monorepos may fail"; fi
else
  warn "could not read free space on A:"
fi

echo "== engine =="
for f in repo-recon.sh repo-recon.mjs scaffold-lego.mjs render-lego.mjs render-understanding.mjs; do
  [ -f "A:/Hermes/repo-lego/bin/$f" ] && ok "$f present" || block "A:/Hermes/repo-lego/bin/$f missing"
done

echo
if [ "$blockers" -eq 0 ]; then echo "READY — no blockers."; else echo "$blockers BLOCKER(S) — fix before running the pipeline."; fi
exit $([ "$blockers" -eq 0 ] && echo 0 || echo 1)
