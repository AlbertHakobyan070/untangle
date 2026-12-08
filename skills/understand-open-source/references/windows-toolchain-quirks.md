# Windows toolchain quirks (discovered 2026-07-28)

Every item here was hit and fixed while building `repo-recon`. They are the
reason the pipeline is a script rather than a list of commands to run by hand.
Run `scripts/check-windows-quirks.sh` to verify the environment before blaming
any of them.

---

## 1. Node cannot spawn the npm CLIs directly

`opensrc` and `graphify` on PATH are **bash shims**, not executables:

```
spawnSync opensrc ENOENT          # the extensionless shim
spawnSync opensrc.cmd EINVAL      # Node >=20 refuses to execFile .cmd
```

Node 20+ deliberately blocks `execFile` on `.cmd`/`.bat` (the 2024 BatBadBut
advisory). So neither name works from a Node script.

**Fix** — read the `.cmd` shim and extract the real target. `repo-recon.mjs`
does this in `resolveTool()`. Two traps:

- **`opensrc.cmd`** names a native exe:
  `"%~dp0node_modules\opensrc\bin\opensrc-win32-x64.exe" %*` → spawn it directly.
- **`graphify.cmd`** names **two** paths. It probes `%dp0%\node.exe` in an
  `IF EXIST` line *before* naming its real entry point
  `%dp0%\node_modules\@sentropic\graphify\dist\cli.js`. A first-match regex
  picks up `node.exe` and you end up running `node.exe update <path>`, which
  fails in a confusing way. **Collect every match and prefer the one under
  `node_modules`.**

This one is nasty because it fails *silently* if the caller uses `soft` error
handling: the graph is simply missing, and a repo with no graph looks like a
repo with no structure. `repo-recon` now records the failure in `warnings[]`.

## 2. `cp` does not work under `%LOCALAPPDATA%\hermes\profiles`

MSYS `cp` fails there with a spurious `EEXIST` on files that demonstrably do
not exist:

```
cp: cannot create regular file '.../skills/x/SKILL.md': File exists
```

Meanwhile `mkdir -p` works fine, and Node's `fs.writeFileSync` /
`fs.copyFileSync` work fine. A filter driver (Defender / controlled-folder
access) appears to reject the `O_CREAT|O_EXCL` create pattern `cp` uses.

## 3. Node cannot *create directories* there either

The mirror image of #2: `fs.mkdirSync(..., {recursive:true})` fails with
`ENOENT` under the same tree, because Node prefixes paths with `\\?\`:

```
Error: ENOENT: no such file or directory, mkdir '\\?\C:\Users\...\skills\x'
```

**Working combination — this is what `install.sh` does:**

| Operation | Use |
|---|---|
| create directories | bash `mkdir -p` |
| copy files | node `fs.copyFileSync` (via `bin/_copyfiles.mjs`) |

Do not "simplify" the installer back to plain `cp -r`; it will fail.

## 4. Deleting a directory leaves the name unusable for a while

Windows keeps a removed directory in **delete-pending** state until every
handle closes. Recreating the same name in that window returns `EEXIST` or
`ENOENT` from *both* bash and Node, even though nothing is there.

This is why:

- the installer **never deletes a skill directory** — it overwrites file by file
- backups go to `A:/Hermes/repo-lego/backups/`, **not** to a dot-directory
  inside the profile

If you hit it anyway, wait a few seconds and retry; `mkdir -p` from bash tends
to recover first.

## 5. `opensrc` needs `GITHUB_TOKEN` for private repos

Without it the error reads as if the repo does not exist:

```
Error: Repository "owner/name" not found on GitHub. If this is a private repo, set GITHUB_TOKEN.
```

`repo-recon.sh` exports it from `gh auth token`. The token needs the **`repo`**
scope — check with `gh auth status`.

## 6. `opensrc path` returns mixed separators

It prints e.g.

```
C:\Users\you\.opensrc\repos/github.com/owner/repo/main
```

— backslashes for the cache root, forward slashes for the repo part. Both
`graphify` and Node accept it, so **do not** try to "fix" it before use;
normalise only for display and for prefix-stripping.

## 7. graphify records junction-resolved absolute paths

`graph.json` stores `source_file` as the **junction target**
(`A:/opensrc-cache/repos/...`), not the path you passed
(`C:/Users/you/.opensrc/repos/...`). Anything that maps graph nodes back to
repo-relative paths must handle both roots — `parseGraph()` collects candidate
prefixes from the node list itself rather than assuming the input path.

## 8. `graphify` no longer uses description batch files

Older notes describe `.graphify/description-instructions/batch-*.json` waiting
for an LLM. **graphify 0.17.1 does not emit those.** It has first-class
`describe` / `label` commands with two modes:

- `--label-mode assistant` (default, no key) — writes
  `.graphify/label-instructions/communities.{md,json}` for the agent to fill,
  then re-run `graphify label` to ingest
- `--*-mode direct` — calls an LLM backend itself (`openai` / `anthropic` /
  `gemini` / `ollama`; only `OLLAMA_BASE_URL` is honoured as a base-URL override)

Any procedure that counts `batch-*.json` files to decide whether descriptions
are pending is measuring something that no longer exists.

## 9. graphify ships an offline "studio"

`graphify label`/`cluster-only` also writes
`.graphify/studio/studio.html` — a self-contained interactive graph browser
(~700 kB). It is a generic node/edge explorer with a search box, **not** a
curated architecture document, so it complements rather than replaces the
`github-lego` map. Worth pointing the user at when they want to browse raw
graph structure.

## 10. `String.replace` with a string replacement eats `$'`

Building the HTML by substituting a placeholder looks harmless:

```js
html.replace('__PAYLOAD__', jsonForScript(payload));   // WRONG
```

A **string** replacement interprets `$`-patterns: `` $` `` inserts everything
before the match, `$'` inserts everything after, `$&` the match itself. The
argus repo embeds PowerShell containing `-match '^python[wx]?\.exe$'` — the
`$'` in that source truncated the JSON payload mid-string and pasted the rest
of the template in its place. The page then booted to a blank canvas with **no
console error**, because the failure is a `JSON.parse` inside a try-less path.

Always pass a function, which disables `$`-pattern interpretation:

```js
html.replace('__PAYLOAD__', () => jsonForScript(payload));   // right
```

Any tool that injects untrusted file content into a template is exposed to this.

## 11. graphify's community listing contains lone `\r` characters

It copies docstrings verbatim into `communities.md`, so a single "Community N:"
line can carry bare `\r` bytes in the middle. Regex `.` does **not** match `\r`,
so a pattern like `/^Community (\d+): (.+?)$/` silently skips those lines — it
dropped 36 of 83 communities in one repo, leaving them named "Community N" while
the run reported success. Parse the line by hand (`slice` after the colon) and
sanitise carriage returns and the U+2028 / U+2029 line separators first (write them as escapes in the regex — a literal U+2028 inside a regex literal is a syntax error).

Related: `graphify label` **consumes** `communities.json` when it ingests, so the
file is gone afterwards. Verify by re-reading `recon.json`'s
`unlabeled_communities`, not by looking for the file.

## 12. The browser pane will not screenshot a hidden page

Unrelated to the pipeline but relevant when verifying output: a page in a
non-displayed pane does not composite, so screenshots time out **and
`requestAnimationFrame` never fires**. Any generated HTML that computes layout
in rAF must also draw on `load` and on a timeout, or it renders blank in a
background tab. `render-lego.mjs` does all three.
