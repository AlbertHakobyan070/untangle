# Cross-host execution quirks (Mac / Linux / remote)

When the user is on a host that the Hermes `terminal` tool can't reach (their MacBook, a
remote box, anything that isn't the Coding App's Windows host), the skill has to be
**delegated, not run locally**. This file captures the tool quirks that surface only
in that mode — every one of them cost a round-trip in the 2026-07-08 session.

---

## The 4 cross-host pitfalls (and their fixes)

### 1. Anaconda may shadow Homebrew's `graphify`

**Symptom**: `graphify --version` works, returns a version, but `graphify update` and
`graphify --version` (with a flag) both fail with `error: unknown command`.

**Cause**: Anaconda ships a tiny `graphify` stub
(`/Applications/anaconda3/bin/graphify`, ~234 bytes) that preempts the real Homebrew
binary. The stub's CLI surface is unrelated (it's an Anaconda ecosystem tool).

**Fix** (one line, Mac only — Linux doesn't have this issue):

```bash
mv /Applications/anaconda3/bin/graphify /Applications/anaconda3/bin/graphify.conda-stub-bak
hash -r
graphify --version   # should now report 0.17.1 from Homebrew
```

If `/Applications/anaconda3/bin/graphify` does not exist, skip this — you're clean.

### 2. `graphify` package name on npm is the wrong package

**Symptom**: `npm install -g graphify` succeeds, but the installed binary is from a
2015 jQuery graphing library with no useful commands.

**Cause**: The npm name `graphify` is owned by Nicky Laczko's `RGG (Random Graph Generator)`.

**Fix**: install the scoped name instead.

```bash
npm install -g @sentropic/graphify
```

The skill's `Dependencies` section already warns about this. Make sure the user's first
install on a new host uses the scoped name — re-installing to fix the wrong package
later is a wasted round-trip.

### 3. `opensrc` cache location: Mac/Linux honor env vars, Windows does not

**Symptom**: setting `OPENSRC_CACHE_DIR=/some/path` works on Mac/Linux, ignored on Windows.

**Cause**: `opensrc` is a native Node binary that hardcodes `%USERPROFILE%\.opensrc` on
Windows regardless of env vars. On Mac/Linux it honors `OPENSRC_CACHE_DIR` and `HOME`
correctly.

**Fix**:
- **Mac / Linux**: set the env var in `~/.zshrc` / `~/.bashrc`:
  ```bash
  export OPENSRC_CACHE_DIR="$HOME/.cache/opensrc"
  ```
  Done. Future `opensrc` calls cache to that location.
- **Windows**: env var is a no-op. Use a Windows directory junction instead. See
  `opensrc-junction.md` for the full recipe.

### 4. `graphify update` on Windows rejects MSYS-style paths

**Symptom**: `graphify update /c/Users/you/.opensrc/repos/...` fails with
`error: path not found` on Windows, even though the directory exists.

**Cause**: graphify's Windows binary expects Windows-native paths (`C:\…`).

**Fix**: `opensrc path` returns the path in Windows format on Windows, so usually the
`$SRC` variable works as-is. If a script converted it to MSYS form (e.g. `cygpath`),
convert back: `cygpath -w "$SRC"` before passing to `graphify update`.

Mac/Linux are unaffected — POSIX paths work natively.

---

## Delegation protocol (the pattern that actually works)

When the user is on a different host, the chat-side role shifts from "run the pipeline"
to "spec the pipeline and ingest its output". The minimum viable flow:

### 1. Send ONE block (not 3+)

The 2026-07-08 lesson: a multi-step setup script + separate run-script + separate
verification = user friction. **One paste, one wait, one set of artifacts back.**

Use `scripts/mac-fetch-and-graph.sh` (this skill) as the single block. It installs
if needed, fetches, graphs, and prints the 4 artifacts in one go.

### 2. Specify the 4 artifacts to drag-and-drop back

After the block runs, the user should drag-and-drop these into the chat:

1. The terminal output (text — copy/paste is fine)
2. `.graphify/GRAPH_REPORT.md` (text — usually <300 KB)
3. `.graphify/graph.json` or `.graphify/graph.json.gz` if >50 MB
4. The small source files the graph flagged as god nodes

Tell the user explicitly: "drag these 4 things into this chat, then I'll write the
report from here."

### 3. Do Steps 4-6 in-chat, not on the host

The host has done the heavy lifting (download graph, build graph, read structure). The
chat side now:

- Reads `GRAPH_REPORT.md` for god nodes
- Reads the top 5-10 source files (the user just sent them)
- Writes the HTML report from the findings
- Delivers via `MEDIA:` path

**Do NOT** ask the user to do the source-reading. They have the files; we have the
context to read them intelligently.

### 4. If the user pushes back on the script, simplify

The first Mac-setup script (2026-07-08) was over-engineered for a non-developer
audience. User reaction: "Too difficult for me to understand these instructions."
Pivot: provide the **minimum command** that works, with comments inline explaining
what it does. If the user still doesn't get it, run each line interactively and
report results.

### 5. The Mac is not the only non-Windows host

Linux, WSL, and remote boxes have the same delegation pattern. Mac-specific script
naming is just because that's what we hit first. The protocol generalizes.

---

## What NOT to do (anti-patterns observed 2026-07-08)

- **Don't** send a multi-file plan with "Step 1, Step 2, Step 3" and ask the user to
  execute them sequentially. They came for a result, not a tutorial.
- **Don't** apologize for a tool failing with "this tool doesn't work on Windows."
  Capture the FIX in this file, not the limitation.
- **Don't** keep recommending `terminal` tool calls when the user has said "from my
  MacBook." The `terminal` tool runs on the Hermes host, not theirs.
- **Don't** ask the user to install a single thing at a time. Bundle all dependencies
  into one block. They will lose track of "wait, was that the second step or the third".
