---
name: understand-open-source
description: "Deeply understand any repo — public, private, or third-party. Fetches the real source, builds a code graph, reads the files that actually matter, and writes a self-contained HTML deep-dive explaining how the thing works from the inside. Handles TypeScript, Python, Go, Rust, Java, Ruby, C/C++ and monorepos, and folds in mkdocs/Sphinx/OpenAPI docs when the repo ships them. Use when you want to truly understand a library or codebase rather than skim its README. Pass the repo as the argument."
version: 2.1.0
author: Claude Opus 5 (rewrite 2026-07-28; original coding-app variant 2026-07-08)
license: MIT
platforms: [windows, linux, macos]
metadata:
  hermes:
    tags: [open-source, code-graph, architecture, deep-dive, html-report, graphify, opensrc, private-repos]
    category: software-development
    related_skills: [github-lego, architecture-cartography, codebase-inspection, personal-rag]
    requires_toolsets: [terminal, file]
---

# Understand Open Source

Download a repo's **real source**, let a code graph point you at the parts that matter, **read those files**, and produce a deep-dive HTML report.

```
/understand-open-source <repo>
```

`<repo>` accepts `owner/repo`, `github:owner/repo`, a GitHub URL, `pypi:<pkg>`, or a bare npm name. Private repos work — auth comes from `gh auth token`.

> **The one rule.** The graph finds the interesting parts; reading the real code is what makes you understand them. Always both, in that order. Never write the report from the README or the graph alone.

---

## Step 0 — Have we already studied this?

Two cheap checks before any download:

```bash
# 1. A prior run of this repo at the same commit
cat "A:/untangle-runs/index.json" 2>/dev/null

# 2. The vault (retrieval-only; skip silently if the service is down)
curl -s -m 5 -X POST http://127.0.0.1:8051/search -H 'Content-Type: application/json' \
  -d "{\"q\":\"<repo> architecture internals\",\"preset\":\"concept\",\"top_k\":5}"
```

If `index.json` has this repo at the **same commit sha**, offer the existing report instead of re-analysing. If personal-rag returns relevant hits, read them first and cite them in section 8.

## Step 1 — Recon (one command)

```bash
bash "A:/Hermes/repo-lego/bin/repo-recon.sh" "<repo>" --out "<OUT_DIR>"
```

`<OUT_DIR>` defaults to `Runs/<owner>_<repo>/`. This replaces every manual step the old procedure asked you to remember: PATH re-export, `GITHUB_TOKEN`, the cache-junction check, path-format conversion, fetch, and the graph build. It is idempotent — re-running on an unchanged commit short-circuits.

Flags: `--refresh` rebuild the graph · `--force` ignore the replay guard.

**Then read `recon.json`.** It is the whole evidence base and it already answers most structural questions.

### Which model does the thinking

**You are the brain.** Reading the source, judging what matters and writing the report is your job on whatever model this Hermes profile currently runs. Never delegate that.

The single exception is **bulk community naming** — graphify leaves 50–150 clusters called "Community 7", and naming them one by one would eat the whole turn budget for no insight:

```bash
node "A:/Hermes/repo-lego/bin/fill-labels.mjs" "<OUT_DIR>/recon.json" --backend freellmapi
```

This calls the local FreeLLMAPI proxy on `:3001`, then ingests the names with `graphify label --label-lang en`. It is **optional**: with the proxy down, `--backend hermes` writes a batched prompt file for you to fill instead, and the pipeline works either way. Run it right after Step 1 — named communities make Step 3 far more useful, and the risk table then honestly reports `unlabeled_communities: 0`.

> `--label-lang en` is not cosmetic. graphify guesses a language per community and gets it wrong — it tagged several English test communities `[lang=pt]`, which yields a report with names in mixed languages.

## Step 2 — Let the detected language set your vocabulary

`recon.json` reports `languages.dominant` and a `languages.vocabulary` block. **Use that vocabulary in the report.** A Go repo has packages and `func main`, not "modules and barrels"; a Rust repo has crates; a Java repo has classes and packages. Describing one language's layout in another's terms is the fastest way to sound like you didn't read the code.

For a **monorepo** (`monorepo.is_monorepo`), decide the scope before reading:

| Repo size | Default |
|---|---|
| ≤ 5000 graph nodes | Analyse the whole thing |
| > 5000 nodes | Analyse the top-level glue plus the one package the user named; say so in the report |

Let the user opt up. Never silently analyse a fraction and present it as the whole.

## Step 3 — Traverse the graph, then stop

`recon.json` already contains the god nodes, communities and edge-kind histogram. If you need more, at most **5** further `graphify query` / `explain` / `path` calls. The graph is a map, not a research rabbit hole.

Build a shortlist of the **5–12 files that matter**: entry points, god nodes, one representative file per major community.

> **God nodes exclude tests.** `recon.json` splits them: `graph.god_nodes` is the architecture, `graph.god_nodes_tests` is the test surface. In a well-tested repo the raw top-5 by degree is all `*_test` files — informative about coverage, useless for explaining the design.

> **Community names.** If you skipped `fill-labels`, communities stay "Community 7". Never present a generic label as a finding — name the subsystem yourself from the files it contains, and let the risk table report how many stayed unlabeled.

## Step 4 — Read the actual code

Open every file on the shortlist. For each, capture what it does, its key types/functions, the control and data flow, and how it connects to its neighbours.

If `recon.json` lists a **docs system** (mkdocs, Sphinx, Docusaurus, mdBook, TypeDoc, OpenAPI), read the architecture page early — a design-doc-first repo hands you the intended shape. Then check it against the imports and **note where they disagree**; that gap is usually the most valuable paragraph in the report.

## Step 5 — Write `understanding.json`, render the HTML

Author the JSON, then render:

```bash
node "A:/Hermes/repo-lego/bin/render-understanding.mjs" "<OUT_DIR>/understanding.json" -o "<OUT_DIR>/understanding-<safe-repo>.html"
```

The renderer reads `templates/understanding-app.html`; do not embed or hand-edit
the generated page. The report is self-contained and includes the same reusable
theme workflow as the architecture map: dark and light presets (including
Dracula, Material Mint and Midnight Sorbet), report shapes, gradients, an
alpha-aware colour disk, custom CSS, named presets, and CSS/JSON export. Named
presets are shared with architecture maps; the active choice is remembered per
report.

The worked example is `A:/Hermes/repo-lego/examples/aiq-understanding.json` — a real
report on `NVIDIA-AI-Blueprints/aiq` with all eight sections filled, five
abstractions carrying real excerpts, and a complete `risk_table`.

`<safe-repo>` = the repo spec with `/` and `:` replaced by `_`. Sections:

1. **What this repo is** — plain English, one paragraph.
2. **Architecture at a glance** — the real subsystems and how they connect; include a claimed-vs-real block when the README and the imports disagree.
3. **The core abstractions** — god nodes and central types, each with a **short real excerpt** from the source you read.
4. **How a typical flow works** — one path traced end-to-end through real files.
5. **Where to start if you want to contribute** — the 3–5 files that matter and why.
6. **Risks & sharp edges** — the structured risk table (auto-rendered from `risk_table`) plus prose bullets.
7. **Documentation used as evidence** — which docs pages contributed what.
8. **Vault cross-references** — personal-rag / NotebookLM notes that informed this, or a note that none existed.

Fill `risk_table` from `recon.json`: `languages_detected`, `graph_nodes`, `graph_edges`, `graph_size_bytes`, `communities`, `unlabeled_communities`, `described_pct`, `analysis_wall_seconds` (`timings.total_seconds`), `opensrc_cache_hit` (`source.cache_hit`), `graphify_version`, `sha`.

The report is more useful when it admits its limits. Always fill section 6 honestly.

## Step 6 — Register and deliver

Append to `Runs/index.json` so Step 0 can short-circuit next time:

```json
{ "repo": "owner/repo", "sha": "<commit>", "report_path": "<owner>_<repo>/understanding-<safe>.html",
  "generated_at": "<iso>", "graphify_version": "0.17.1", "languages_detected": ["typescript"],
  "unlabeled_communities": 0 }
```

Then give the user the path plus a 3–4 line spoken summary of the most useful thing you learned. Flag anything worth ingesting into personal-rag as a `rag-ops` candidate.

---

## Non-negotiables (each cost a debugging round-trip)

- **`graphify` is `@sentropic/graphify`** (scoped). The bare `graphify` on npm is a 2015 jQuery library — the #1 setup failure.
- **Private repos need `GITHUB_TOKEN`.** Without it `opensrc` says "not found on GitHub", which reads like the repo doesn't exist. `repo-recon.sh` sets it from `gh auth token`.
- **Never `execFile` the npm shims from Node** — they're bash shims (ENOENT) and Node ≥20 refuses `.cmd` (EINVAL). `repo-recon.mjs` resolves the real binary; reuse it.
- **`graphify update` rejects MSYS paths** (`/c/…`) on Windows. Pass Windows paths.
- **The opensrc cache is hardcoded to `%USERPROFILE%\.opensrc`** and ignores `OPENSRC_CACHE_DIR`/`HOME`. A junction redirects it to `A:\opensrc-cache\`; if it breaks, C: silently fills. `repo-recon` warns — don't ignore it.
- **Every Hermes `terminal` call is a fresh subshell** — any manual snippet needs `export PATH="/a/nodejs:$PATH"`. `repo-recon.sh` does this for you.
- **HTML stays self-contained** (inline CSS, no external assets).
- **Write only to the vault Runs dir**, never `C:\Users\you\Documents\`.

## Running on another machine

If the user is on a Mac/Linux box, the pipeline must be **delegated, not run here** — a `terminal` call executes on the Windows host. Signals: *"from my macbook"*, *"on my other computer"*, *"I don't want to hustle with manual stuff"*.

Send **one paste, one wait, four artifacts back**: `scripts/mac-fetch-and-graph.sh`. Ask for `GRAPH_REPORT.md`, `graph.json` (gzipped if >50 MB — Telegram cap), the `find -maxdepth 3 -type d` tree, and a zip of the top-5 god-node files. Stage to `~/Desktop`, never `/tmp` (invisible in Finder). Then do Steps 4–6 in chat. Details in `references/cross-host-quirks.md` and `references/mac-fetch-and-graph-quirks.md`.

## Related

`github-lego` produces the interactive component map + agent-readable JSON for the same repo, sharing the same `repo-recon` engine — if you've already run one, the other is nearly free. Reuse the existing `recon.json`.
