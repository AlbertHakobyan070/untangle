---
name: gb-run
description: "Map any GitHub repo's architecture into an interactive HTML page plus an agent-readable JSON. Produces a swim-lane component map with clickable end-to-end FLOWS — each flow lights up the components it touches and lists numbered steps with the real files and data that pass at each one. Works on public, private, and third-party repos (auth via gh). Pulls mkdocs/Sphinx/OpenAPI docs in as evidence when the repo has them. Use when asked to map/diagram/explain a repo's architecture, 'how does this app work end to end', onboarding a codebase, or producing a codebase brief for another agent to build a feature from. Pass the repo as the argument."
version: 1.1.0
author: Claude Opus 5 (gb-run wave, 2026-07-28)
license: MIT
platforms: [windows, linux, macos]
metadata:
  hermes:
    tags: [github, architecture, diagram, flows, onboarding, handoff, html, json, private-repos]
    category: software-development
    related_skills: [understand-open-source, architecture-cartography, github-remote-inspection, frontend-engineering]
    requires_toolsets: [terminal, file]
---

# GB Run

Turn a repo into two artifacts that stay in sync:

| Artifact | For | What it is |
|---|---|---|
| `architecture.json` | **the next agent** | Every component, edge and flow as structured data. An agent asked to build a feature reads this instead of re-deriving the codebase. |
| `architecture.html` | **you** | A self-contained interactive map. Lanes of components; click a flow and it lights the path with numbered steps. |

**The HTML is rendered *from* the JSON.** Never hand-write the HTML — same JSON in, same page out, every time. That reproducibility is the whole point.

```
/gb-run <repo>
```

`<repo>` accepts `owner/repo`, `github:owner/repo`, a full GitHub URL, or `pypi:pkg` / an npm name. Private repos work — auth comes from `gh auth token`.

---

## Step 1 — Recon (one command, no manual setup)

```bash
bash "A:/Hermes/repo-lego/bin/repo-recon.sh" "<repo>" --out "<OUT_DIR>"
```

`<OUT_DIR>` defaults to `A:/untangle-runs/<owner>_<repo>/`. Use `--out` when the user names a destination.

To inspect an exact GitHub revision, add `--ref "<branch|tag|full-sha>"`.
The engine resolves that value to a full commit SHA first, fetches it into a
SHA-qualified immutable checkout, verifies detached `HEAD`, and records both
the requested ref and resolved SHA in `recon.json`. Slash-containing branch
names are supported. A `/tree/<ref>` GitHub URL is accepted too, but do not
combine that URL form with `--ref`. Use the branch-root URL: the complete path
after `/tree/` is the ref, so a file or directory suffix is indistinguishable
from a slash-containing branch name. Query strings and fragments are ignored.
Named branches and tags require an authenticated `gh` session for GitHub API
resolution. A full SHA can be fetched from a public repository without API
authentication; private repositories still require `GITHUB_TOKEN`.

Without an explicit `--out`, ref runs land under a SHA-specific subdirectory so
two revisions cannot overwrite each other's evidence. An explicit `--out`
continues to mean exactly that directory.

This one script absorbs everything that used to be manual: PATH re-export, `GITHUB_TOKEN` from `gh`, safe source caching, fetch, language/monorepo/docs/entry-point detection, and the graphify build. Default-branch runs use opensrc and enforce its cache junction; exact-ref runs bypass opensrc entirely. It prints the path of `recon.json` and is safe to re-run — an unchanged commit short-circuits.

Useful flags: `--refresh` (rebuild the graph), `--force` (ignore the replay guard).

**The wrapper is safe to call from a tool layer.** It converts its own path with
`cygpath -w` before handing it to `node`, because Windows `node.exe` reads a bare
MSYS path like `/a/Hermes/…` as drive-relative and looks for `C:\a\Hermes\…`. An
interactive MSYS shell hides that; the Hermes `terminal` tool, CI and sub-agents
do not. If you ever bypass the wrapper, convert the path yourself.

**`recon.json` is the evidence bundle — never write anything else over it.** It
carries `source.path`, which every later step reads. Lose it and the failures
surface somewhere else entirely (see Step 5).

### Which model does the thinking

**You are the brain.** Reading the code, deciding what the components are, and writing the flows is your job on whatever model this Hermes profile currently runs. Never route that work elsewhere.

The one exception is **bulk community naming** — graphify leaves 50–150 clusters called "Community 7", and naming them is mechanical, high-volume work that would eat your whole turn budget:

```bash
node "A:/Hermes/repo-lego/bin/fill-labels.mjs" "<OUT_DIR>/recon.json" --backend freellmapi
```

That calls the local FreeLLMAPI proxy on `:3001` and ingests the names. It is **optional** — if the proxy is down, use `--backend hermes`, which writes a batched prompt file you fill in yourself, and the pipeline carries on either way. Run it before Step 3 so the community names are meaningful when you read the graph.

It reports `wrote N/M real names` and now lists any community that kept a generic
`Community 7` label, so a partial run no longer reads like a clean one. Add
`--strict` to exit non-zero on any gap when something downstream depends on it.

**Read `recon.json` before doing anything else.** It is the evidence base: languages, packages, entry points, compose services, CI, docs, god nodes, communities.

## Step 2 — Scaffold the draft

```bash
node "A:/Hermes/repo-lego/bin/scaffold-lego.mjs" "<OUT_DIR>/recon.json" -o "<OUT_DIR>/architecture.json"
```

For a later revision of the same repository, pass the earlier map as read-only
identity evidence:

```bash
node "A:/Hermes/repo-lego/bin/scaffold-lego.mjs" "<HEAD_DIR>/recon.json" --base "<BASE_DIR>/architecture.json" -o "<HEAD_DIR>/architecture.json"
```

The script rejects repeated or missing option values and refuses to overwrite
either the recon input or the base. Keep exactly one `-o` so the destination is
obvious at a glance.

Every path-backed node receives an immutable `primary_path`; its fresh ID is
derived from the complete, case-sensitive path rather than its editable label.
Generated repository, CI and Compose-service nodes use a canonical
`identity_key`, separate from the namespace of real Git paths. `--base` reuses
an ID only for an exact canonical anchor match and reserves IDs belonging to
removed components. Reuse applies only to units rediscovered in the new recon;
an exact surviving monorepo package remains a package even if it is now the only
one. It is deliberately
**identity-only**: it does not copy old descriptions, flows, snippets, edges or
repository metadata into a new commit. The output remains a fresh draft that
must be curated against the head revision. A moved path is a new component.
Legacy maps without either identity anchor can reuse only an unambiguous
single-file or single-directory `files[]` anchor; the warning means you must
verify the match.

This pre-fills what is mechanically derivable — lanes, one node per package/service/data store, and **real edges** aggregated from the code graph and the manifests. It leaves `TODO` markers everywhere judgement is required. You are editing a draft, not starting blank.

## Step 3 — Read the actual code (this is the part that matters)

The graph says *where* to look; it does not tell you what the system does. Before writing a single flow, read:

- every **entry point** in `recon.json` (`main.ts`, `__main__.py`, `func main`, route registration, queue consumers)
- the **top god nodes** — highest-degree files are the real coupling points
- one representative file per major **community**
- the **docs**: if `recon.json` lists a mkdocs/Sphinx/Docusaurus system, read its architecture page first. A design-doc-first repo hands you the intended shape; your job is to check it against the imports and note where they disagree.

Read enough to explain the system from the inside. If you cannot describe what data crosses an edge, you have not read enough yet.

## Step 4 — Curate `architecture.json`

Replace every `TODO`. The schema is in `A:/Hermes/repo-lego/schema/architecture.schema.json`; the worked example is `A:/Hermes/repo-lego/examples/aiq-architecture.json` — a real curated map of `NVIDIA-AI-Blueprints/aiq`. It includes a small, curated source subset so the code drawer works immediately and several judged edges so the intel colour mode demonstrates itself. A real run should still generate snippets from its own checkout in Step 5.

**Nodes** — one box per component a person would name: an app, a service, a queue, a data store, a shared package, an external system. Also add **actors** (the human/system that starts a flow); the map reads wrong without them. Keep `label` short and put the path or tech in `sublabel`. Every node needs a `lane`, a `kind`, and real `files`. Never edit a generated node's `id`, `primary_path` or `identity_key` merely to make it prettier: labels may drift, identity may not. A real path move, split or merge intentionally gets a new identity.

**Flows are the deliverable.** A flow is one end-to-end thing the system does — *place a bid*, *sign in*, *close an auction*, *deploy*. Write the `detail` so a new engineer knows what data passes and why the step exists.

**Use exactly these field names.** They are not interchangeable with the ones on
nodes or at the top level, and `render-lego` now refuses the file rather than
rendering a page that silently loses half its content:

```jsonc
{
  "id": "place-a-bid",
  "title": "Place a bid",            // NOT `label`. The flow list renders this;
                                     // without it the row reads only "5 steps".
  "summary": "One sentence.",        // NOT `description`.
  "steps": [
    {
      "n": 1,                        // REQUIRED, from 1, unique in the flow.
      "from": "bidder", "to": "api", // nodes[].id, and never the same id twice
      "title": "Submit the bid",     // the short name shown above the detail
      "detail": "POST /bids with {lot, amount}; the API revalidates the lot.",
      "kind": "http",
      "files": ["api/bids.py#L40-L88"]   // NOT `evidence` — that key is
                                         // top-level only (see below).
    }
  ]
}
```

`n` looks like decoration and is not: the staged flow identifies each wire's
draggable joint by it. Steps without `n` collapse every joint in the flow onto
one shared anchor, so dragging one joint re-routes every other wire. A flow with
no `title` renders as a nameless row. Both have shipped; both are now fatal.

A step **may not go from a component to itself** — the staged flow cannot draw
it, so it would vanish from the picture while still being listed in the panel.
If two parts of one box really do talk to each other, they are two boxes.

Aim for **4–8 flows** covering the paths that matter. Prefer real user-visible behaviour over internal plumbing. If a repo is a library rather than an app, flows become "how a call travels through the library".

Record what would bite the next contributor in `risks[]` — non-obvious invariants, ordering constraints, precision traps.

**`evidence[]` takes repo-relative paths and nothing else** (optionally with
`#L10-L40`). It is resolved against the source tree, so a sentence like
`"grep 'from app.nlp.substrate' in backend/app/ -> 10 hits"` is not evidence —
it is prose that belongs in `risk`. Directories are ignored too; name the file.

`evidence` belongs to `risks[]`, `rejected_alternatives[]` and the top-level
block — **never to a step**. A step cites its sources in `files`, and nothing
reads a step's `evidence`, so a map that used it shipped with every file chip
missing. Same paths, different key.

Every source-code entry in `steps[].files` must be repo-relative and include an
exact `#Lx-Ly` range, and every step must cite at least one such range. Use a
range-free path only when the evidence is genuinely whole-file or not
line-specific, such as a manifest. The renderer uses these ranges to highlight
the implementation of the selected step instead of lighting the whole excerpt.

Record the structural calls you *didn't* take in `rejected_alternatives[]`
(`decision`, `why_rejected`, `evidence`). When you fold one component into
another, or decline to give something its own node, that judgement is invisible
in the result — and the next agent will either re-derive it or quietly reverse
it. This is the cheapest thing in the whole file to write and the most expensive
to reconstruct.

### If `write_file` rejects your JSON

Hermes runs a pre-write validator that can reject **parseable** JSON with
`fails .json syntax validation`. It is a Hermes-side guard, not a problem with
your content. Confirm the content is valid (`json.load`), then bypass it: build
the file in `execute_code` with `json.dump` to a temp path and `shutil.copy` it
to the destination. Do not start rewriting a map that was already correct.

### Typing the edges

Give every edge and step a `kind` — it drives the line style, the legend and the icons. Use what the code actually does, not a guess:

`calls` · `imports` · `http` · `ws` · `queue` · `emits` · `subscribes` · `reads` · `writes` · `db` · `deploys` · `extends` · `implements` · `uses`

A REST call and a WebSocket are not both "calls"; a job pushed onto Redis is `queue`, not `writes`. `scaffold-lego` pre-types edges from the graph's own relation vocabulary — correct them where you read something different.

`kind` also drives the **conveyor animation**: `calls`/`http`/`ws` animate fast
and near-solid, `queue`/`emits`/`subscribes` slow and sparse. A correctly typed
flow therefore *shows* which steps block the caller and which do not. Type the
steps, not just the edges.

### Recording judgement on an edge — `tone`

Any edge or step takes an optional `tone`, surfaced by the renderer's **intel**
colour mode:

`ok` · `good` · `warn` · `risk` · `bad` · `error` · `hot` · `info` · `cold` · `legacy` · `new`

Use it for what a reader cannot infer from structure alone — a hot path, a
deprecated call kept for one consumer, coupling you consider risky, a link you
inferred but could not verify. **Omit it when you have no judgement**; a missing
tone renders neutral, and that is honest. `color` overrides `tone` with an
explicit CSS colour, but prefer `tone` so the map follows the active theme.

## Step 5 — Embed the source, render, deliver

```bash
node "A:/Hermes/repo-lego/bin/extract-snippets.mjs" "<OUT_DIR>/architecture.json"
node "A:/Hermes/repo-lego/bin/render-lego.mjs"      "<OUT_DIR>/architecture.json" -o "<OUT_DIR>/architecture.html"
```

`extract-snippets` pulls a bounded excerpt for every file the map references, so a reader can click any step and see the real code, plus a commit-pinned GitHub link for the rest. The exact ranges required above are what open highlighted. Before rendering, verify its summary reports no missing referenced files; do not ship a map with dead file chips.

It finds the source tree via `source.path` in `<OUT_DIR>/recon.json`, so normally
there is nothing to pass. **`error: source tree not found` almost always means
`recon.json` was overwritten or is in another directory**, not that a flag is
missing — check that file before reaching for `--src <DIR>`.

Its summary line separates three different things, and only the first is a
problem worth chasing: files referenced but absent from the tree (a typo, or a
gitignored artefact), directory references, and non-path strings in `evidence[]`.

The renderer **validates before it writes**: unknown lane/node references fail loudly with the offending id. If it errors, fix the JSON — never patch the HTML.

### What the reader gets

Lanes and Canvas modes · zoom/pan (selecting a flow auto-fits to just that flow) ·
routed or curved edges that attach to whichever side of a box the line actually
comes from and **route around the components in between** rather than through
them · **Tidy**, which searches the order of components within their lanes for
the arrangement with the fewest crossings and remembers it · edge glow and a conveyor animation
driven by each step's `kind` · five edge colour modes (theme / relation / source
kind / **intel** / weight) · **Focus flow**, which lifts the selected flow out of
the map onto its own plane, re-laid left-to-right in step order with the data
flow animated · focus-stage wheel zoom, drag-pan, − / + / Fit controls and
double-click-to-zoom on a card · Compact/Cozy/Airy focus spacing · **Edit mode**,
where cards can be repositioned and each wire joint can be moved to any face and
any position along that face, repeatedly, with double-click returning one joint
to automatic · persisted Re-organize choices, card positions and joints keyed by
flow · **Stage neighbourhood** on a selected component to show everything touching
it · click a step or a badge to jump · code drawer with syntax highlighting and a
file outline · dark, light and high-chroma theme presets, including Dracula,
Material Mint and Midnight Sorbet, with a colour-disk editor that handles alpha,
node shapes, optional gradients, saved named presets and stylesheet export · a
Compact/Cozy/Airy spacing control in Canvas, where dragging a group's panel moves
the whole group · search · an Info sheet with the harvested docs, risks and
provenance.

Everything the reader changes — theme, spacing, dragged map positions, staged
arrangements, staged card positions and manual joints — is remembered in
`localStorage`; saved themes are shared across maps and understanding reports.
None of it touches the JSON.

Then tell the user both paths, and give a 3–4 line spoken summary of the single most useful structural thing you learned.

---

## Non-negotiables (each of these cost a debugging round-trip)

- **`graphify` is `@sentropic/graphify`** (scoped). The bare `graphify` on npm is a 2015 jQuery library. Wrong package = the #1 setup failure.
- **Never `execFile` the npm shims from Node.** `opensrc`/`graphify` on PATH are bash shims (ENOENT) and Node ≥20 refuses `.cmd` (EINVAL). `repo-recon.mjs` resolves the real `.exe`/entry script; use it rather than re-inventing the call.
- **Private repos need `GITHUB_TOKEN`.** `opensrc` returns a bare "not found on GitHub" otherwise, which reads like the repo doesn't exist. The wrapper sets it from `gh auth token`.
- **The opensrc cache is hardcoded to `%USERPROFILE%\.opensrc`** and ignores `OPENSRC_CACHE_DIR` and `HOME`. A directory junction redirects it to `A:\opensrc-cache\`. What lands there is the **entire fetched repo**, so an unredirected cache fills the system drive — quietly, and in proportion to the repo. On Windows `repo-recon` now **exits 4** when the junction is missing *or* wrong (the old check only warned, and only when the path already existed — so a machine that never had the junction got no warning at all). `--allow-c-cache` overrides it deliberately.
- **Exact refs never go through opensrc.** `--ref` resolves with GitHub, fetches
  the full SHA into an immutable checkout under `A:\opensrc-cache\clones`, and
  refuses to reuse a destination whose `HEAD` differs. Set `GB_RUN_CLONES_DIR`
  only when that cache root must move; do not point two mutable checkouts at the
  same directory. Named branches and tags need `gh auth`; a literal full SHA
  avoids that API lookup for public repositories.
- **Recon locks graph and output writes.** A lock error includes its PID, start
  time and exact directory. If that PID is no longer running after an
  interrupted command, remove only the reported stale lock and retry; never
  remove a lock owned by a live process.
- **HTML stays self-contained** — inline CSS/JS only, no external assets, no CDN.
- **Write outputs to the vault Runs dir** (or wherever the user asked), never `C:\Users\you\Documents\`.

## When to use a subagent

On the `coding-app` profile, delegate Step 3 to the **Frontend** subagent for the client-surface half of a full-stack repo while you read the backend — then merge both into one `architecture.json`. Worth it above roughly 300 files; below that the coordination costs more than it saves.

## Related

`understand-open-source` answers *"explain this library to me"* with a narrative deep-dive. `gb-run` answers *"map this system so I can build in it"*. Both share the same `repo-recon` engine, so running one makes the other nearly free — reuse the existing `recon.json`.
