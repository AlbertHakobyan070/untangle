# opensrc cache: Windows directory junction pattern

## TL;DR

`opensrc` (vercel-labs) is a native Node binary that hardcodes its cache to
`%USERPROFILE%\.opensrc`. **It ignores `OPENSRC_CACHE_DIR` and `HOME`** (verified
2026-07-08). To keep the cache off C: drive on the user's Coding App machine, a
**Windows directory junction** redirects the path at the filesystem layer:

```
C:\Users\you\.opensrc  ──junction──▶  A:\opensrc-cache\
```

From `opensrc`'s view, the path is the usual `C:\Users\you\.opensrc` and
behaves normally. Bytes physically live on A: (959 GB free vs C: limited).

## Why env vars don't work

Tested both:

| Attempt | Result |
|---|---|
| `OPENSRC_CACHE_DIR=A:\opensrc-cache opensrc fetch nanoid` | Ignored — wrote to `C:\Users\you\.opensrc` |
| `HOME=/a/fakehome opensrc fetch nanoid` | Ignored — wrote to `C:\Users\you\.opensrc` |
| `user.dir`/CWD change | Ignored — same hardcoded path |

`opensrc` is a Go-compiled-to-x64 native binary (`opensrc-win32-x64.exe` in
`node_modules`). It reads its cache path from a constant, not from any env var
hook. The CLI's documented knobs (`--cwd` for fetch, `path`/`list`/`remove`/
`clean` subcommands) don't include a cache-dir override.

## The junction mechanism

Windows supports two kinds of filesystem links:

| Type | Command | Needs admin? | Can link to a directory? |
|---|---|---|---|
| Symbolic link | `mklink /D` | Usually yes (varies) | Yes |
| **Directory junction** | `mklink /J` | **No** (for own dirs) | **Yes** |

Junctions are NTFS-level reparse points that look like normal directories to
every program. They're older than symlinks, work in more contexts, and don't
require elevation when the user owns both endpoints.

### Setting it up (the one-time recipe)

```bash
# 1. Create the target on A:
mkdir -p /a/opensrc-cache

# 2. Copy any existing data from C: stub to A: target
cp -r /c/Users/you/.opensrc/repos /a/opensrc-cache/
cp /c/Users/you/.opensrc/sources.json /a/opensrc-cache/

# 3. Delete the C: stub (junction creation fails if target exists)
rm -rf /c/Users/you/.opensrc

# 4. Create the junction
cmd.exe /c "mklink /J C:\Users\you\.opensrc A:\opensrc-cache"
# → "Junction created for C:\Users\you\.opensrc <<===>> A:\opensrc-cache"

# 5. Verify the reparse point exists
cmd.exe /c "fsutil reparsepoint query C:\Users\you\.opensrc"
# → "Reparse Tag Value : 0xa0000003" + "Name Surrogate"
```

The reparse tag `0xa0000003` is the NTFS junction marker. If you ever see that
tag in `fsutil` output, the junction is intact.

### Verifying it works end-to-end

```bash
# Should list packages from the A: target transparently
opensrc list
# → shows nanoid@5.1.16 with path "C:\Users\you\.opensrc\repos/..."

# Physical bytes should be on A:
ls /a/opensrc-cache/repos/github.com/ai/nanoid/
# → 5.1.16/
```

### Recreating it

If the OS is reinstalled, the user profile is rebuilt, or the C: drive is
replaced, the junction is gone. The `scripts/check-deps.sh` script in this
skill detects a missing junction and bails with the recreate command. Always
re-run the recipe above — copying the A: contents back to a fresh C: stub
first, then re-junctioning.

## Why this generalizes (apply to other CLIs)

This isn't a one-tool trick. Any CLI that hardcodes a path under
`%USERPROFILE%` can be redirected the same way:

| Tool | Hardcoded path | Symptom | Junction target |
|---|---|---|---|
| `opensrc` | `~/.opensrc/` | Writes to C: | ✅ A:\opensrc-cache (done) |
| Anything using `os.UserHomeDir()` | `~/.<name>/` | Same | `<A:\cache\<name>>` |
| Go CLIs using `os.UserCacheDir()` | `%LocalAppData%` | Same | `<A:\cache>` |

**General recipe** for any new such tool:

1. Identify the hardcoded path (run the tool once, watch where it writes).
2. `mkdir -p /a/<name>-cache`
3. Copy existing data if any
4. `rm -rf` the C: stub
5. `mklink /J` the junction
6. Verify with `fsutil reparsepoint query`

## Pitfalls

- **Don't `rm -rf` the junction target by mistake.** If you `rm -rf
  C:\Users\you\.opensrc` and the junction is still there, you delete the
  *contents of A:\opensrc-cache* (junctions are transparent). Always check
  `fsutil reparsepoint query` before recursive deletes.
- **Backup tools that don't understand junctions** can copy the data twice
  (once as the C: path, once as the A: path). Standard robocopy handles
  junctions correctly; some older sync tools do not.
- **Robocopy `/MIR` is safe** for the C: stub — it follows the junction and
  updates the A: target.
- **Don't try to delete the A: target via the C: junction while the tool is
  running** — file handles get confused.
