#!/usr/bin/env bash
# Install / refresh the gb-run skill into Hermes profiles.
#
# The engine stays in A:/Hermes/repo-lego/bin — profiles receive only the
# SKILL.md bundles, so there is one copy of the logic to maintain.
#
# Why this split of tools (all three were verified on this machine):
#   - bash `mkdir -p`      works under %LOCALAPPDATA%\hermes\profiles
#   - bash `cp`            ALWAYS fails there with a spurious EEXIST
#   - node fs.mkdirSync    fails there (it uses \\?\ long paths)
#   - node fs.copyFileSync works there, once the directory already exists
# So: directories via bash, files via node. Do not "simplify" this to plain cp.
#
#   bash install.sh              # default profiles
#   bash install.sh alfred       # or name them

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Windows `node.exe` reads a bare MSYS path like /a/Hermes/... as drive-relative
# C:\a\Hermes\... — same trap that repo-recon.sh guards against. Convert HERE
# (and any path we hand to `node`) to a Windows path before spawning.
to_win() { command -v cygpath >/dev/null 2>&1 && cygpath -w "$1" || echo "$1"; }
WIN_HERE="$(to_win "$HERE")"
PROFILES="${GB_RUN_PROFILES_DIR:-C:/Users/${USERNAME:-$USER}/AppData/Local/hermes/profiles}"
BACKUPS="${GB_RUN_BACKUPS_DIR:-$HERE/backups}"
WIN_BACKUPS="$(to_win "$BACKUPS")"
SKILLS=(gb-run)

TARGETS=("$@")
[ ${#TARGETS[@]} -eq 0 ] && TARGETS=(coding-app alfred)

STAMP=$(date +%Y-%m-%dT%H-%M-%S)
installed=0
failed=0

for prof in "${TARGETS[@]}"; do
  dest="$PROFILES/$prof/skills"
  if [ ! -d "$dest" ]; then
    echo "  FAILED $prof — no skills directory at $dest" >&2
    failed=$((failed+1))
    continue
  fi

  for s in "${SKILLS[@]}"; do
    src="$HERE/skills/$s"
    dst="$dest/$s"
    win_src="$(to_win "$src")"
    win_dst="$(to_win "$dst")"
    if [ ! -d "$src" ]; then
      echo "  FAILED missing source: $src" >&2
      failed=$((failed+1))
      continue
    fi

    # Back up any nonempty target onto A: — never inside the profile, because
    # deleting a directory there leaves the name in a Windows delete-pending
    # state that then rejects recreation. This includes partial bundles whose
    # SKILL.md is missing, because mirroring may otherwise prune their files.
    existing=""
    if [ -d "$dst" ]; then
      if ! existing=$(find "$dst" -mindepth 1 -maxdepth 1 -print -quit); then
        echo "  FAILED to inspect existing $prof/$s" >&2
        failed=$((failed+1))
        continue
      fi
    fi
    if [ -n "$existing" ]; then
      backup_parent="$BACKUPS/$prof"
      if ! mkdir -p "$backup_parent"; then
        echo "  FAILED to create backup directory for $prof/$s" >&2
        failed=$((failed+1))
        continue
      fi
      if ! bk=$(mktemp -d "$backup_parent/$s-$STAMP-XXXXXX"); then
        echo "  FAILED to allocate a unique backup directory for $prof/$s" >&2
        failed=$((failed+1))
        continue
      fi
      win_bk="$(to_win "$bk")"
      if ! ( cd "$dst" && find . -type d ) | while read -r d; do mkdir -p "$bk/$d" || exit 1; done; then
        echo "  FAILED to prepare backup directories for $prof/$s" >&2
        failed=$((failed+1))
        continue
      fi
      if ! node "$WIN_HERE/bin/_copyfiles.mjs" "$win_dst" "$win_bk" >/dev/null; then
        echo "  FAILED to back up $prof/$s; installation skipped" >&2
        failed=$((failed+1))
        continue
      fi
      echo "  backed up $prof/$s → $bk/"
    fi

    # Directories first (bash), then every file (node).
    if ! mkdir -p "$dst"; then
      echo "  FAILED to create destination for $prof/$s" >&2
      failed=$((failed+1))
      continue
    fi
    if ! ( cd "$src" && find . -type d ) | while read -r d; do mkdir -p "$dst/$d" || exit 1; done; then
      echo "  FAILED to prepare destination directories for $prof/$s" >&2
      failed=$((failed+1))
      continue
    fi
    if n=$(node "$WIN_HERE/bin/_copyfiles.mjs" "$win_src" "$win_dst"); then
      echo "  installed $prof/$s ($n files)"
      installed=$((installed+1))
    else
      echo "  FAILED to install $prof/$s" >&2
      failed=$((failed+1))
    fi
  done
done

echo
echo "$installed skill bundle(s) installed."
if [ "$failed" -ne 0 ]; then echo "$failed skill bundle(s) failed." >&2; fi
echo "Engine (shared, not copied): $HERE/bin"
echo "Verify: node \"$HERE/tests/run.mjs\""

[ "$failed" -eq 0 ]
