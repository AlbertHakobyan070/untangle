# Mac/Linux cross-host delegation — the four-artifact handoff

When this skill runs from a Windows Hermes session but the user is on a Mac
(or any non-Windows host), the heavy work moves off-session. The chat side
only does Steps 4–6 (read source, write report) from the artifacts the user
drags back. This file captures the *specific* quirks of that handoff,
discovered during the 2026-07-08 AI-Q run.

## The 4 artifacts the chat side needs

After the user runs `mac-fetch-and-graph.sh` (or its equivalent), they have
~5 files on disk. **Only 4 of them are useful for the chat side.** The rest
is metadata the user can ignore.

| # | File | Size estimate | What it gives the chat side |
|---|------|---------------|------------------------------|
| 1 | `GRAPH_REPORT.md` | 50–200 KB | God nodes + community structure (text — read directly) |
| 2 | `graph.json` (or `graph.json.gz`) | 1–50 MB | Raw graph; parse for top-degree nodes, neighbors, paths |
| 3 | Source tree (`find ... \| head -60`) | text | Where the god-node files actually live |
| 4 | Top 5–10 god-node source files, zipped | <500 KB | The actual code excerpts for the report |

**Critical UX rule**: tell the user the *exact 4 files* in your reply. If you
say "send me the artifacts", they will pick the wrong ones. The successful
prompts that worked in practice were:

- *"Drag these 3 files into this chat: GRAPH_REPORT.md, aiq-graph.json.gz,
  aiq-keyfiles.zip"* (concrete filenames)
- *"Open the .graphify folder in Finder and drag the .md and .json files
  out"* (visual instruction for non-developer hosts)
- *"Put them on your Desktop first if Finder is hiding them"* (anticipating
  the `/tmp` invisibility problem)

## The 3 known Mac failure modes

### Failure 1 — Anaconda's `graphify` stub shadows Homebrew

`/Applications/anaconda3/bin/graphify` is a 234-byte stub. It's in `$PATH`
before `/opt/homebrew/bin/graphify` and preempts every call. Symptoms:
`graphify --version` works (the stub doesn't reject `--version`), but
`graphify update` fails with `error: unknown command 'update'`.

**Fix** (one command, run once):
```bash
mv /Applications/anaconda3/bin/graphify /Applications/anaconda3/bin/graphify.conda-stub-bak
hash -r
```

The `mac-fetch-and-graph.sh` script does this automatically.

### Failure 2 — `graph.json` is too big to upload raw

Telegram caps uploads at 50 MB. Compress before sending:
```bash
gzip -c /path/to/.graphify/graph.json > /tmp/graph.json.gz
ls -lh /tmp/graph.json.gz  # typically 5–10x smaller
```

If the user is dragging into Telegram, send the `.gz`. The chat side
decompresses with `gunzip -k` and parses.

### Failure 3 — `/tmp` is invisible to Finder

The default output dir on Mac is `/tmp` (hidden by macOS Finder). The user
will say "I have no idea where these paths are in finder". Either:
- Use `~/Desktop/` as the output dir (visible in Finder, drag-and-drop works)
- Or send the user an `open ~/Desktop` command after staging files there

The `mac-fetch-and-graph.sh` script should default to `~/Desktop/` to avoid
this — not `/tmp/`.

## The chat-side parse recipe

Once the user sends `graph.json` (or `.gz`), the chat side needs to:

1. Decompress if needed: `gunzip -k <file>.json.gz`
2. Parse with Python's stdlib (no jq dependency):
   ```python
   import json, gzip
   with gzip.open('graph.json.gz', 'rt') as f:
       g = json.load(f)
   nodes, links = g['nodes'], g['links']
   ```
3. **Important schema fact**: the edges live in `links`, not `edges`. Each
   link has `source`, `target`, `relation`, `confidence`, `source_file`.
4. Compute degree per node, sort, take top 20:
   ```python
   from collections import Counter
   deg = Counter()
   for link in links:
       deg[link['source']] += 1
       deg[link['target']] += 1
   top = deg.most_common(20)
   ```
5. For each top-N node, look up its `source_file` field — that's the file
   the chat side should read for the report's Section 3.

## The "wrong package" trap (re-stated for clarity)

On the Mac, **`npm install -g graphify` installs the WRONG package** —
Nicky Laczko's 2015 jQuery graph library. The correct one is
`@sentropic/graphify`. Always use the scoped name. The Mac setup script
uses the scoped name. If the user reports a missing/odd CLI, the first
check is `which graphify && file $(which graphify)` — file size should
be megabytes, not 234 bytes.

## The "version skew" trap

`@sentropic/graphify` version 0.17.1 is what installed on the Mac via
`brew install node` + `npm install -g @sentropic/graphify`. The same
0.17.1 version installed on the Windows machine via the same Homebrew
analog (`A:\nodejs\`) has a *different* CLI surface — the Mac version
exposes many more subcommands (`build`, `extract`, `clone`, `merge-graphs`,
`wiki`, `export`, `studio`, `flows`, `affected-flows`, `review-context`,
`detect-changes`, etc.).

**Implication for the skill**: the upstream `graphify update <path>`
recipe is the common denominator that works on both. Don't assume any
newer subcommand exists on the Windows install without testing first.
If a future run needs `graphify build` or `graphify extract`, verify
with `graphify --help` on the actual host before writing the recipe.

## The "I just don't want to hustle" hard rule

the user's standing UX directive (2026-07-08): when the user is on a
different host, the entire handoff is **one paste, four artifacts back**.
No multi-step tutorials. No `chmod` explanations. No "now you need to..."
walkthroughs. If the script has more than 5 lines the user has to read,
simplify it before sending.

Anti-patterns to avoid:
- "First, run X. Then check the output. Then run Y." → no. One paste.
- "Make the script executable with `chmod +x`" → no. Use `bash <script>`.
- "Verify the output looks correct before continuing" → no. The user
  pastes; the script does; the artifacts go to Desktop; the user drags.

## Checkpoint: did the handoff work?

When the chat side has all 4 artifacts, it has enough to write the report
without asking the user another question. Specifically:

- GRAPH_REPORT.md → Sections 1, 2 (architecture), 6 (risks)
- graph.json (top 20 god nodes + source files) → Section 2 (god-node table), 5 (where to start)
- Source tree → Section 2 (architecture layers)
- Top-5 source files → Section 3 (the core abstractions) with verbatim code excerpts

If any artifact is missing, ask for that **specific** file, not "send me
the artifacts again". The user has already done the work; they don't need
to re-run anything.
