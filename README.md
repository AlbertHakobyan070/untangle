# Untangle

[![CI](https://github.com/AlbertHakobyan070/untangle/actions/workflows/ci.yml/badge.svg)](https://github.com/AlbertHakobyan070/untangle/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/AlbertHakobyan070/untangle?sort=semver)](https://github.com/AlbertHakobyan070/untangle/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Map a GitHub repository into an interactive architecture page plus
agent-readable JSON.**

**[Live demo](https://alberthakobyan070.github.io/untangle/demo/)** · the map of
[NVIDIA-AI-Blueprints/aiq](https://github.com/NVIDIA-AI-Blueprints/aiq), rendered by this repo's CI
on every push · **[Documentation](https://alberthakobyan070.github.io/untangle/)**

<!-- --8<-- [start:intro] -->
Untangle turns a repository into two artifacts that stay in sync:

| Artifact | For | What it is |
|---|---|---|
| `architecture.json` | the next agent | Every component, edge and flow as structured data. An agent asked to build a feature reads this instead of re-deriving the codebase. |
| `architecture.html` | you | A self-contained interactive map: swim lanes of components, clickable end-to-end flows, embedded source, themeable. |

The HTML is rendered *from* the JSON, never hand-written: same JSON in, same page
out, every time. It ships as an agent skill (`skills/gb-run/SKILL.md`) that
drives a dependency-free Node engine (`bin/`), so a coding agent does the
curation and the engine does everything deterministic.
<!-- --8<-- [end:intro] -->

## Quick start

<!-- --8<-- [start:quickstart] -->
Requirements: **Node.js 18+** and **git**. Fetching and graphing a repo also
needs [`opensrc`](https://www.npmjs.com/package/opensrc) and
[`@sentropic/graphify`](https://www.npmjs.com/package/@sentropic/graphify)
(the bare npm name `graphify` is an unrelated jQuery library), plus an
authenticated `gh` for branch/tag refs.

```bash
git clone https://github.com/AlbertHakobyan070/untangle.git
cd untangle
node tests/run.mjs                      # all suites, no network needed

# render the bundled worked example
node bin/render-lego.mjs skills/gb-run/examples/aiq-architecture.json -o aiq.html
open aiq.html                           # or xdg-open / start
```

To map your own repository, install the skill into your agent and ask it to
map a repo; it runs the pipeline below.

```bash
bash macos/claude-code/install.sh       # Claude Code, macOS/Linux
bash macos/hermes/install.sh            # Hermes Agent, macOS/Linux
bash install.sh                         # Hermes Agent, Windows (Git Bash)
```
<!-- --8<-- [end:quickstart] -->

## Layout

```
skills/gb-run/        the skill: SKILL.md, references, a worked example
skills/understand-open-source/   companion skill for a one-off "understand this repo" report
bin/                  the engine the skill drives
templates/            lego-app.html, the interactive app. Edit this, never a rendered .html
schema/               architecture.schema.json and the real-move corpus schema
tests/                dependency-free suites: template, geometry, highlighter, installer, diffing
docs/                 protocols and one-off repair scripts
macos/                GENERATED from skills/ by bin/pack-macos.mjs, with installers per host
website/              the documentation site (MkDocs)
```

`macos/` is derived from `skills/` by `bin/pack-macos.mjs`, never edited by hand;
`node bin/pack-macos.mjs --check` fails when it has fallen behind, and the test
suite runs that check.

<!-- --8<-- [start:pipeline] -->
## The pipeline

1. `bin/repo-recon.sh <repo> [--ref <branch|tag|sha>] --out <dir>` — fetch, graph, harvest docs → `recon.json`
2. `bin/fill-labels.mjs` — name the unlabeled graph communities
3. `bin/scaffold-lego.mjs [--base <old-architecture.json>]` — draft `architecture.json` from the graph
4. *(curate)* — the agent writes the components, edges and flows
5. `bin/extract-snippets.mjs` — embed the real source for every referenced file
6. `bin/render-lego.mjs <architecture.json> -o <out.html>` — render the app

`SKILL.md` is the authoritative description of each step.

For GitHub repositories, `--ref` resolves the requested branch, tag or commit
to a full SHA before fetching. It bypasses opensrc, creates an exact detached
checkout in an immutable SHA-qualified cache directory, and verifies `HEAD`
before analysis. When `--out` is omitted, ref runs are separated by resolved
SHA; an explicit `--out` remains literal.

Named branches and tags are resolved through the GitHub API and therefore need
an authenticated `gh` session. A full commit SHA can be fetched from a public
repository without GitHub API authentication; private repositories still need
`GITHUB_TOKEN`. A `/tree/<ref>` URL is supported only as a branch-root URL: its
entire path after `/tree/` is treated as the ref, while query strings and
fragments are ignored.

<!-- --8<-- [end:pipeline] -->

<!-- --8<-- [start:identity] -->
## Stable component identity

Path-backed nodes carry an immutable `primary_path`. Their fresh IDs use a
readable path slug plus a digest of the complete, case-sensitive path, so
punctuation, Unicode and long-prefix collisions cannot silently merge boxes.
Generated conceptual and source-qualified nodes (repository fallback, CI and
Compose services) carry a separate canonical `identity_key`; this prevents a
real Git path from colliding with a generated namespace. Labels remain editable
prose and never determine identity.

When scaffolding another revision, reuse the previous map as read-only identity
evidence:

```bash
node bin/scaffold-lego.mjs head/recon.json --base base/architecture.json -o head/architecture.json
```

Only an exact canonical `primary_path` or `identity_key` match reuses an ID, and
every old ID is reserved so a new component cannot impersonate a removed one. A
move or rename therefore becomes a new identity by design. Reuse applies to
units the new scaffold still discovers; an exact surviving monorepo package is
kept in package mode even when it becomes the only package. `--base` does not
copy prose, flows, snippets, edges or old repository metadata; the output is
fresh evidence that still needs curation. Older maps without either anchor get
only a conservative, unambiguous single-file or single-directory compatibility
match and produce a warning.

<!-- --8<-- [end:identity] -->

<!-- --8<-- [start:compare] -->
## Comparing two commits

The graph at a commit already *is* the repo's structure, so the diff is set
arithmetic — no model, no judgement, and the curated map stays authored once.

```bash
bash bin/repo-recon.sh <owner/repo> --ref <base-sha> --out <dir>/base
bash bin/repo-recon.sh <owner/repo> --ref <head-sha> --out <dir>/head
node bin/diff-graphs.mjs   <dir>/base <dir>/head -o <dir>/graph-diff.json
node bin/project-diff.mjs  <dir>/head/architecture.json <dir>/graph-diff.json
```

`diff-graphs` compares the two graphs by node, edge and community, and asks
`gh api …/compare` for the authoritative changed-file list — which separates
"the code changed" from "a different agent described it differently". It reports
the invariant core as a `kernel` block with exact Jaccard figures. Pass
`--offline` to skip the network, `--require-compare` to make its absence fatal,
or `--graph-base`/`--graph-head` when the opensrc cache no longer holds the
graph a run described.

When GitHub classifies a changed file as `renamed`, `files.renamed[]` preserves
its old and new repo-relative paths plus the returned line-change counts.
`project-diff` carries those pairs in `file_evidence.renamed[]` and attributes
each endpoint to the current map independently. This is file-level forge
evidence only: it never joins removed and added symbols, and a file GitHub calls
renamed may have been substantially rewritten. The compare JSON does not expose
a numeric similarity percentage, so the engine does not invent one from line
counts. Check `file_evidence.complete`/`truncated`, because GitHub caps the
comparison file list at 300. An unmatched removed path that GitHub names as the
source of a rename is reported under `file_evidence.historical_sources`, not as
a blind spot in the head map.

`project-diff` folds that delta onto the curated components, which is what makes
it readable: a few thousand graph nodes become "4 of 13 components changed". A
changed file that matches no component is reported as **unattributed** rather
than dropped — that list is how you find out the map has a blind spot.

Two things the naive version gets wrong, both measured rather than reasoned
about. About a third of graphify's node ids embed their own line number
(`…_rationale_<line>`), so keying on the raw id reports every docstring below an
inserted import as removed+added; those nodes are re-keyed by file and content
digest. And `source_file` is absolute in `opensrc` runs but relative in `--ref`
runs, so paths are normalised against the recorded checkout root before anything
is compared. A move or rename remains a new identity by design; it shows up as a
removal plus an addition. Churn reveals which components the two sides touch;
file rename evidence may link their paths, but never their symbols.

`bin/wl-fingerprint.mjs` is a **closed spike**, not part of the pipeline, kept
as the record of a negative result. It asked whether a Weisfeiler-Lehman
neighbourhood fingerprint, anchored on the nodes both commits keep, can tell that
a removal and an addition are one symbol moved. It writes an advisory `hints`
block and never touches a diff fact.

The answer is no. Precision is 1.000 against synthesised commits and **0.75
across three real ones**, and a baseline that ignores the graph entirely — same
file, same kind, best label-token overlap — matches it on every pair except the
one where the fingerprint is wrong. The structure contributed exactly one false
positive. Do
not render its output and do not develop it further.

```bash
node bin/wl-fingerprint.mjs census <run>              # how many nodes share a shape
node bin/wl-fingerprint.mjs mutate <run> --seed 7     # precision/recall vs known answers
node bin/wl-fingerprint.mjs pair   <base> <head>      # candidates for a real diff
```

<!-- --8<-- [end:compare] -->

<!-- --8<-- [start:app] -->
## What the current app includes

The map has Lanes and Canvas views, routed/curved edges, animated flows, source
drawers, intel tones and editable themes. Wires route **around** the components
between their endpoints rather than through them, and **Tidy** searches the
order of components within their lanes for the fewest crossings. Focus flow is
its own zoomable/pannable viewport with Compact/Cozy/Airy spacing. Edit mode can
reposition cards and move either wire joint to any point on any face,
repeatedly; layouts survive reload. A selected component can stage its complete
inbound/outbound neighbourhood.

The worked example embeds a curated source subset and judged edges, so the code
drawer and intel colour mode work immediately.

<!-- --8<-- [end:app] -->
## Verify after editing

The app is one file with an inline `<script>`. The suites cover script parsing,
NUL/non-ASCII traps, highlighter round-tripping, staged fit/overlap, exact-ref
checkout behavior, file-rename provenance, installer pruning, real-move
validation and the skill/example contract.

```bash
node tests/run.mjs
```

## Configuration

<!-- --8<-- [start:config] -->
Defaults come from the Windows workstation the engine was built on (a second
`A:` drive for caches and runs); every one is overridable, and macOS/Linux get
home-directory defaults.

| Setting | Variable | Windows default | macOS / Linux default |
|---|---|---|---|
| Run output root | `REPO_LEGO_RUNS` | `A:/untangle-runs` | `~/repo-lego-runs` |
| Exact-ref git clones | `GB_RUN_CLONES_DIR` | `A:/opensrc-cache/clones` | `~/.opensrc/clones` |
| Hermes profiles (installer) | `GB_RUN_PROFILES_DIR` | `%LOCALAPPDATA%/hermes/profiles` | `~/.hermes/profiles` |
| Installer backups | `GB_RUN_BACKUPS_DIR` | `./backups` | `./backups` |
| Engine root (in the skill prose) | `--engine-root` of `pack-macos.mjs` | `A:/Hermes/repo-lego` | `$HOME/repo-lego` |

On Windows, `repo-recon.mjs` refuses default-branch fetches unless
`%USERPROFILE%\.opensrc` is junctioned to a second drive, so the source cache
cannot fill the system drive (`skills/gb-run/references/opensrc-junction.md`).
Exact-ref fetches bypass that cache. Elsewhere `~/.opensrc` grows unguarded.
<!-- --8<-- [end:config] -->

<!-- --8<-- [start:windows] -->
## Windows notes that cost real debugging time

- `graphify` is `@sentropic/graphify`; the bare name is a 2015 jQuery library.
- Node cannot spawn the npm shims — `resolveTool()` reads the `.cmd` and must
  prefer the `node_modules` match.
- `cp` and `fs.mkdirSync` both fail under `%LOCALAPPDATA%\hermes\profiles` with a
  spurious `EEXIST`. `install.sh` therefore makes directories with bash and
  copies files with node. Do not "simplify" it back to `cp`.
- Deleting a directory there leaves it delete-pending; never delete-then-create
  a skill directory.
- Recon uses sibling lock directories while graph/output files are being
  written. If an interrupted process leaves one behind, the next error reports
  its path, PID and start time; remove only that reported lock after confirming
  the PID is no longer running.
- `--label-lang en` is required or community names come back in mixed languages.

`skills/gb-run/references/` has the full set.

<!-- --8<-- [end:windows] -->

## Versioning

Releases follow [Semantic Versioning](https://semver.org/). Until 1.0.0 the
`architecture.json` schema and the CLI flags may change in a minor release; each
change is listed in [CHANGELOG.md](CHANGELOG.md). Tags are `vMAJOR.MINOR.PATCH`.

## License

[MIT](LICENSE)
