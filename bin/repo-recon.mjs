#!/usr/bin/env node
/**
 * repo-recon — deterministic evidence gathering for a GitHub repo.
 *
 * ONE command replaces the old hand-run opensrc+graphify pipeline.
 * Emits a single machine-readable evidence bundle (recon.json) that both
 * `understand-open-source` and `gb-run` consume.
 *
 * Usage:
 *   node repo-recon.mjs <repo-spec> [--ref REF] [--out DIR] [--refresh] [--label]
 *
 * repo-spec accepts:
 *   owner/repo · github:owner/repo · https://github.com/owner/repo · pypi:pkg · npm-name
 *
 * Exit codes: 0 ok · 2 bad usage · 3 fetch failed · 4 graph failed
 */

import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ENGINE_VERSION = '1.1.0';
const SCHEMA_VERSION = '1.0';

// ---------------------------------------------------------------- utilities

const warnings = [];
const warn = (m) => { warnings.push(m); console.error(`  ! ${m}`); };
const step = (m) => console.error(`[recon] ${m}`);
const nowIso = () => new Date().toISOString();

/**
 * Resolve an npm-global CLI to something Node can actually spawn on Windows.
 *
 * `opensrc` / `graphify` on PATH are bash shims (ENOENT from spawnSync) and
 * Node >=20 refuses to execFile a `.cmd` (EINVAL). The `.cmd` shim, however,
 * names the real target — so read it and extract either a native .exe or a
 * node entry script. On POSIX the plain name already works.
 */
const _toolCache = new Map();

/** Directories that plausibly hold npm-global shims. */
function shimDirs() {
  const dirs = [path.dirname(process.execPath)];   // npm global bins sit next to node.exe
  const raw = process.env.PATH || '';
  const parts = raw.includes(';') ? raw.split(';') : raw.split(':');
  for (let p of parts) {
    p = p.trim();
    if (!p) continue;
    // MSYS-style "/a/nodejs" -> "A:/nodejs"
    const m = p.match(/^\/([a-z])\/(.*)$/i);
    if (m) p = `${m[1].toUpperCase()}:/${m[2]}`;
    dirs.push(p);
  }
  return [...new Set(dirs)];
}

function resolveTool(name) {
  if (_toolCache.has(name)) return _toolCache.get(name);
  let resolved = { cmd: name, pre: [] };

  if (process.platform === 'win32') {
    let shim = null;
    for (const d of shimDirs()) {
      const c = path.join(d, `${name}.cmd`);
      try { if (fs.existsSync(c)) { shim = c; break; } } catch { /* unreadable PATH entry */ }
    }
    if (shim) {
      const dir = path.dirname(shim);
      const body = readIf(shim, 20_000) || '';
      // A shim can mention several paths (graphify's names node.exe in an
      // `IF EXIST` probe before naming its real cli.js). Collect them all and
      // prefer the one under node_modules — that is the actual entry point.
      const hits = [...body.matchAll(/(?:%~dp0|%dp0%)\\?([^"'\s%]+\.(?:exe|js|mjs|cjs))/gi)].map((m) => m[1]);
      const pick = hits.find((h) => /node_modules/i.test(h)) || hits[0];
      if (pick) {
        const target = path.resolve(dir, pick.replace(/^\\+/, ''));
        if (fs.existsSync(target)) {
          resolved = /\.exe$/i.test(target)
            ? { cmd: target, pre: [] }
            : { cmd: process.execPath, pre: [target] };
        }
      }
    }
  }
  _toolCache.set(name, resolved);
  return resolved;
}

/** Run a command, returning trimmed stdout. Throws on non-zero unless soft. */
function run(cmd, args, { soft = false, timeout = 900_000, cwd, env } = {}) {
  const { cmd: real, pre } = resolveTool(cmd);
  try {
    return execFileSync(real, [...pre, ...args], {
      encoding: 'utf8', timeout, cwd, maxBuffer: 256 * 1024 * 1024,
      env: env ?? process.env, windowsHide: true,
    }).trim();
  } catch (e) {
    if (soft) return null;
    const detail = [e.stderr, e.stdout].filter(Boolean).join('\n').trim();
    throw new Error(`${cmd} ${args.join(' ')} failed: ${detail || e.message}`);
  }
}

/** Windows paths come back with mixed separators from opensrc; normalise to `/`. */
const slash = (p) => (p ? p.replace(/\\/g, '/') : p);

/** Directories never worth walking. */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.graphify', 'dist', 'build', 'out', '.next', '.nuxt',
  '.venv', 'venv', 'env', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  'target', 'vendor', 'Pods', '.gradle', '.idea', '.vscode', 'coverage', '.turbo',
  '.terraform', 'site', '_site', '.cache', '.tox', '.eggs', 'bin', 'obj',
]);

/** Walk a tree, returning repo-relative POSIX paths. Bounded to avoid runaway. */
function walk(root, { maxFiles = 60000 } = {}) {
  const files = [];
  const stack = [''];
  while (stack.length && files.length < maxFiles) {
    const rel = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); }
    catch { continue; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        stack.push(childRel);
      } else if (e.isFile()) {
        files.push(childRel);
        if (files.length >= maxFiles) break;
      }
    }
  }
  return files;
}

const readIf = (p, cap = 400_000) => {
  try {
    if (fs.statSync(p).size > cap) return fs.readFileSync(p, 'utf8').slice(0, cap);
    return fs.readFileSync(p, 'utf8');
  } catch { return null; }
};
const jsonIf = (p, cap = 400_000) => {
  try {
    if (fs.statSync(p).size > cap) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
};

function withDirectoryLock(lockPath, work) {
  try {
    fs.mkdirSync(lockPath);
  } catch (error) {
    if (error.code === 'EEXIST') {
      const owner = jsonIf(path.join(lockPath, 'owner.json'), 16_000);
      let live = null;
      if (Number.isInteger(owner?.pid)) {
        try { process.kill(owner.pid, 0); live = true; }
        catch (probe) { live = probe.code === 'EPERM'; }
      }
      const detail = owner
        ? `pid ${owner.pid}${owner.started_at ? ` since ${owner.started_at}` : ''}${live === false ? ' (not running; lock is stale)' : ''}`
        : 'owner metadata unavailable';
      throw new Error(`repo-recon lock exists at ${slash(lockPath)} (${detail})`);
    }
    throw error;
  }
  try {
    fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
      pid: process.pid, started_at: nowIso(),
    }), 'utf8');
  } catch (error) {
    fs.rmSync(lockPath, { recursive: true, force: true });
    throw error;
  }
  try { return work(); }
  finally { fs.rmSync(lockPath, { recursive: true, force: true }); }
}

function atomicWriteJson(file, value) {
  const temp = `${file}.tmp-${process.pid}-${createHash('sha256')
    .update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 8)}`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temp, file);
  } catch (error) {
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    throw error;
  }
}

// ------------------------------------------------------------- spec parsing

function parseSpec(raw) {
  let s = String(raw).trim().replace(/\/+$/, '');
  const out = { raw: s, kind: 'npm', owner: null, name: null, opensrc: s, ref: null };

  let parsedUrl = null;
  try { parsedUrl = new URL(s); } catch { /* shorthand or registry spec */ }
  if (parsedUrl && /^https?:$/.test(parsedUrl.protocol)
      && /^(?:www\.)?github\.com$/i.test(parsedUrl.hostname)) {
    const parts = parsedUrl.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
    const repoRoot = parts.length === 2;
    const treeRoot = parts.length >= 4 && parts[2].toLowerCase() === 'tree';
    if (repoRoot || treeRoot) {
      out.kind = 'github'; out.owner = parts[0]; out.name = parts[1].replace(/\.git$/i, '');
      try { out.ref = treeRoot ? decodeURIComponent(parts.slice(3).join('/')) : null; }
      catch { throw new Error(`invalid URL encoding in GitHub ref: ${s}`); }
      out.opensrc = `github:${out.owner}/${out.name}`;
      return out;
    }
  }
  const gh = s.match(/^github:([^/]+)\/([^/]+)$/i);
  if (gh) {
    out.kind = 'github'; out.owner = gh[1]; out.name = gh[2];
    out.opensrc = `github:${out.owner}/${out.name}`;
    return out;
  }
  // bare owner/repo — but NOT an npm scope (@scope/pkg)
  const bare = s.match(/^([A-Za-z0-9][\w.-]*)\/([\w.-]+)$/);
  if (bare && !s.startsWith('@')) {
    out.kind = 'github'; out.owner = bare[1]; out.name = bare[2];
    out.opensrc = `github:${out.owner}/${out.name}`;
    return out;
  }
  const reg = s.match(/^(pypi|crates|crates\.io|npm):(.+)$/i);
  if (reg) { out.kind = reg[1].toLowerCase(); out.name = reg[2]; out.opensrc = s; return out; }
  out.name = s;
  return out;
}

function parseCli(argv) {
  const flags = new Set();
  const values = { '--out': null, '--ref': null };
  const positional = [];
  const booleanFlags = new Set(['--refresh', '--label', '--force', '--allow-c-cache']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (Object.hasOwn(values, arg)) {
      if (values[arg] !== null) throw new Error(`${arg} may only be provided once`);
      const value = argv[++i];
      if (value == null || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      values[arg] = value;
    } else if (booleanFlags.has(arg)) {
      flags.add(arg);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (!positional.length) throw new Error('missing <repo-spec>');
  if (positional.length > 1) throw new Error(`unexpected argument ${positional[1]}`);
  return {
    specRaw: positional[0],
    explicitOut: values['--out'],
    explicitRef: values['--ref'],
    flags,
  };
}

function applyRequestedRef(spec, explicitRef) {
  if (explicitRef != null && spec.ref != null)
    throw new Error('choose either a /tree/<ref> GitHub URL or --ref, not both');
  const requested = explicitRef != null ? String(explicitRef).trim()
                  : spec.ref != null ? String(spec.ref).trim() : null;
  if (requested === '') throw new Error('--ref requires a non-empty value');
  if (requested != null && spec.kind !== 'github')
    throw new Error('--ref is supported only for GitHub repositories');
  spec.ref = requested;
  return spec;
}

function safeRefName(ref) {
  const raw = String(ref || 'ref');
  const safe = raw
    .replace(/\.\.+/g, '_')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 16) || 'ref';
  // Windows paths are case-insensitive and punctuation sanitisation is lossy.
  // Keep a short digest so distinct refs never alias the same checkout folder.
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${safe}-${digest}`;
}

function safeRepoCacheName(spec) {
  const raw = `${spec.owner}__${spec.name}`;
  const safe = raw.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 24) || 'repo';
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${safe}-${digest}`;
}

const safeName = (spec) => (spec.kind === 'github' ? `${spec.owner}_${spec.name}` : String(spec.name))
  .replace(/[^\w.-]+/g, '_');

// --------------------------------------------------------------- gh metadata

function githubMeta(spec, runner = run) {
  if (spec.kind !== 'github') return null;
  const literalSha = spec.ref && /^[0-9a-f]{40,64}$/i.test(spec.ref)
    ? spec.ref.toLowerCase() : null;
  const fields = 'name,owner,description,isPrivate,defaultBranchRef,stargazerCount,licenseInfo,pushedAt,primaryLanguage,repositoryTopics,homepageUrl,isArchived,diskUsage';
  const raw = runner('gh', ['repo', 'view', `${spec.owner}/${spec.name}`, '--json', fields], { soft: true, timeout: 90_000 });
  if (!raw && !spec.ref) {
    warn(`gh repo view failed for ${spec.owner}/${spec.name} — metadata will be sparse (repo may not exist, or gh not authed)`);
    return null;
  }
  let j = {};
  let hasMetadata = false;
  if (raw) try { j = JSON.parse(raw); hasMetadata = true; } catch {
    if (!spec.ref) return null;
  }
  const branch = j.defaultBranchRef?.name || null;
  let sha = literalSha || (spec.ref ? null : j.defaultBranchRef?.target?.oid || null);
  const commitish = spec.ref || branch;
  if (!sha && commitish) {
    const encoded = encodeURIComponent(commitish);
    const s = runner('gh', ['api', `repos/${spec.owner}/${spec.name}/commits/${encoded}`, '--jq', '.sha'], { soft: true, timeout: 90_000 });
    if (s) sha = s;
  }
  if (spec.ref && !sha)
    throw new Error(`could not resolve GitHub ref "${spec.ref}" in ${spec.owner}/${spec.name}; named refs require GitHub API access (run gh auth login), or pass a full commit SHA`);
  return {
    owner: j.owner?.login ?? spec.owner,
    name: j.name ?? spec.name,
    url: `https://github.com/${spec.owner}/${spec.name}`,
    description: j.description || null,
    private: hasMetadata ? !!j.isPrivate : null,
    archived: hasMetadata ? !!j.isArchived : null,
    default_branch: branch,
    sha,
    requested_ref: spec.ref || null,
    stars: j.stargazerCount ?? null,
    license: j.licenseInfo?.spdxId || null,
    pushed_at: j.pushedAt || null,
    primary_language: j.primaryLanguage?.name || null,
    topics: (j.repositoryTopics || []).map((t) => t.name ?? t?.topic?.name).filter(Boolean),
    homepage: j.homepageUrl || null,
    disk_usage_kb: j.diskUsage ?? null,
  };
}

// ------------------------------------------------------------------- fetch

function ensureToken() {
  if (process.env.GITHUB_TOKEN) return 'env';
  const t = run('gh', ['auth', 'token'], { soft: true, timeout: 60_000 });
  if (t && t.length > 10) { process.env.GITHUB_TOKEN = t; return 'gh'; }
  warn('No GITHUB_TOKEN and `gh auth token` failed — private repos will 404.');
  return null;
}

/** opensrc hardcodes %USERPROFILE%\.opensrc; a junction redirects it off C:. */
function checkJunction(allowC) {
  const p = path.join(os.homedir(), '.opensrc');
  const onWindows = process.platform === 'win32';
  const present = fs.existsSync(p);

  let target = null, junctioned = false;
  if (present) {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) { junctioned = true; try { target = slash(fs.readlinkSync(p)); } catch {} }
    } catch { /* fall through to the reparse probe */ }
    if (!junctioned) {
      const out = run('cmd', ['/c', 'fsutil', 'reparsepoint', 'query', p], { soft: true, timeout: 30_000 });
      if (out && /Reparse Tag Value|Mount Point|Symbolic Link/i.test(out)) junctioned = true;
    }
  }
  // Only Windows has this problem, and only there is it worth blocking for.
  // The old check returned silently when the path did not exist yet — which is
  // exactly the case where nothing is protecting the system drive. opensrc
  // writes the entire fetched repo here and ignores OPENSRC_CACHE_DIR, so a
  // large monorepo fills C: with no warning at all.
  if (onWindows && !junctioned && !allowC) {
    console.error(`BLOCKER: the opensrc cache at ${slash(p)} is ${present ? 'a real directory' : 'not set up'}, not a junction.`);
    console.error('  opensrc writes every fetched repo there and ignores OPENSRC_CACHE_DIR and HOME,');
    console.error('  so an unredirected cache silently fills the system drive.');
    console.error('  Fix (elevated cmd; move any existing cache out of the way first):');
    console.error('    rmdir /S /Q "%USERPROFILE%\\.opensrc"');
    console.error('    mklink /J "%USERPROFILE%\\.opensrc" A:\\opensrc-cache');
    console.error('  See references/opensrc-junction.md. To cache on C: anyway, pass --allow-c-cache.');
    process.exit(4);
  }
  // Windows-only, like the blocker above. Elsewhere there is no junction to be
  // missing and no second drive to redirect to, so this fires on every run and
  // says nothing. Gating the warning does not weaken the blocker.
  if (onWindows && !junctioned && present) warn(`opensrc cache at ${slash(p)} is a real directory, not a junction (--allow-c-cache).`);
  return { present, junctioned, target };
}

function removeTempCheckout(dest, temp) {
  const parent = path.dirname(path.resolve(dest));
  const target = path.resolve(temp);
  const expectedPrefix = path.basename(dest) + '.tmp-';
  if (path.dirname(target) !== parent || !path.basename(target).startsWith(expectedPrefix))
    throw new Error(`refusing to remove unexpected checkout path ${target}`);
  fs.rmSync(target, { recursive: true, force: true });
}

function assertDirectChild(root, target) {
  const parent = path.resolve(root);
  const resolved = path.resolve(target);
  if (path.dirname(resolved) !== parent)
    throw new Error(`refusing filesystem operation outside clone root: ${resolved}`);
}

function unexpectedCheckoutState(status) {
  return String(status || '').split(/\r?\n/).filter(Boolean).filter((line) => {
    const code = line.slice(0, 2);
    const file = line.slice(3);
    const graphifyOwned = (code === '??' || code === '!!')
      && (file === '.graphify' || file.startsWith('.graphify/'));
    return !graphifyOwned;
  });
}

function checkoutExactGitRef({ url, originUrl = url, dest, sha, runner = run, fetchEnv } = {}) {
  const resolved = String(sha || '').trim().toLowerCase();
  if (!url || !dest || !/^[0-9a-f]{40,64}$/.test(resolved))
    throw new Error('exact Git checkout requires url, dest, and a full commit SHA');

  if (fs.existsSync(dest)) {
    const head = runner('git', ['-c', 'core.longpaths=true', '-C', dest, 'rev-parse', 'HEAD'],
      { soft: true, timeout: 60_000, env: fetchEnv });
    runner('git', ['-c', 'core.longpaths=true', '-C', dest, 'update-index', '-q', '--refresh'],
      { soft: true, timeout: 60_000, env: fetchEnv });
    const status = runner('git', ['-c', 'core.longpaths=true', '-C', dest, 'status', '--porcelain=v1',
      '--untracked-files=normal', '--ignored=matching'],
      { soft: true, timeout: 60_000, env: fetchEnv });
    const unexpected = status == null ? ['Git status failed'] : unexpectedCheckoutState(status);
    if (head && head.trim().toLowerCase() === resolved && unexpected.length === 0)
      return { src: slash(dest), via: 'git-ref', cacheHit: true, sha: resolved };
    const detail = unexpected.length
      ? `worktree contains unexpected changes: ${unexpected.slice(0, 3).join(', ')}`
      : `expected ${resolved}, found ${head || 'no Git HEAD'}`;
    throw new Error(`immutable checkout collision at ${slash(dest)} (${detail})`);
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = fs.mkdtempSync(`${dest}.tmp-`);
  try {
    runner('git', ['-c', 'core.longpaths=true', 'init', '--quiet', temp], { timeout: 60_000 });
    // Configure the durable, token-free remote before checkout. Git LFS smudge
    // hooks consult origin while materialising files, including in private repos.
    runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'remote', 'add', 'origin', originUrl],
      { timeout: 60_000 });
    runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'fetch', '--depth', '1', '--no-tags', 'origin', resolved],
      { timeout: 900_000, env: fetchEnv });
    runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'checkout', '--detach', '--quiet', 'FETCH_HEAD'],
      { timeout: 900_000, env: fetchEnv });
    const head = runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'rev-parse', 'HEAD'],
      { timeout: 60_000, env: fetchEnv }).trim().toLowerCase();
    if (head !== resolved) throw new Error(`exact checkout verification failed: expected ${resolved}, got ${head}`);
    runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'update-index', '-q', '--refresh'],
      { soft: true, timeout: 60_000, env: fetchEnv });
    const status = runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'status', '--porcelain=v1',
      '--untracked-files=normal', '--ignored=matching'],
      { timeout: 60_000, env: fetchEnv });
    const unexpected = unexpectedCheckoutState(status);
    if (unexpected.length)
      throw new Error(`exact checkout is not clean after materialisation: ${unexpected.slice(0, 3).join(', ')}`);
    fs.renameSync(temp, dest);
    return { src: slash(dest), via: 'git-ref', cacheHit: false, sha: resolved };
  } catch (error) {
    if (fs.existsSync(temp)) removeTempCheckout(dest, temp);
    // Another process may have completed the same immutable checkout between
    // our existence check and rename. Verify and reuse that winner.
    if (fs.existsSync(dest))
      return checkoutExactGitRef({ url, originUrl, dest, sha: resolved, runner, fetchEnv });
    throw error;
  }
}

function exactCheckoutDest(spec, sha, cloneRoot) {
  const dest = path.join(cloneRoot,
    `${safeRepoCacheName(spec)}@${safeRefName(spec.ref || 'default')}--${String(sha).toLowerCase().slice(0, 20)}`);
  assertDirectChild(cloneRoot, dest);
  return dest;
}

function gitFetchEnv(token) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!token) return env;
  const parsed = Number(env.GIT_CONFIG_COUNT || 0);
  const index = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  env.GIT_CONFIG_COUNT = String(index + 1);
  env[`GIT_CONFIG_KEY_${index}`] = 'http.https://github.com/.extraHeader';
  env[`GIT_CONFIG_VALUE_${index}`] = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  return env;
}

function cloneDefaultGit({ url, cloneRoot, spec, runner = run, fetchEnv } = {}) {
  const prefix = `${safeRepoCacheName(spec)}@default.tmp-`;
  fs.mkdirSync(cloneRoot, { recursive: true });
  const temp = fs.mkdtempSync(path.join(cloneRoot, prefix));
  let dest = null;
  let head = null;
  try {
    runner('git', ['-c', 'core.longpaths=true', 'clone', '--depth', '1', '--no-tags', url, temp],
      { timeout: 900_000, env: fetchEnv });
    head = runner('git', ['-c', 'core.longpaths=true', '-C', temp, 'rev-parse', 'HEAD'],
      { timeout: 60_000 }).trim().toLowerCase();
    dest = exactCheckoutDest(spec, head, cloneRoot);
    if (fs.existsSync(dest)) {
      assertDirectChild(cloneRoot, temp);
      fs.rmSync(temp, { recursive: true, force: true });
      const cached = checkoutExactGitRef({
        url, originUrl: url, dest, sha: head, runner, fetchEnv,
      });
      return { ...cached, via: 'git-clone' };
    }
    fs.renameSync(temp, dest);
    return { src: slash(dest), via: 'git-clone', cacheHit: false, sha: head };
  } catch (error) {
    if (fs.existsSync(temp)) {
      assertDirectChild(cloneRoot, temp);
      if (!path.basename(temp).startsWith(prefix))
        throw new Error(`refusing to remove unexpected default-clone path ${temp}`);
      fs.rmSync(temp, { recursive: true, force: true });
    }
    if (dest && head && fs.existsSync(dest)) {
      const cached = checkoutExactGitRef({
        url, originUrl: url, dest, sha: head, runner, fetchEnv,
      });
      return { ...cached, via: 'git-clone' };
    }
    throw error;
  }
}

/**
 * Exact-ref checkouts share opensrc's cache family, but not its fetch path.
 * Keep the workstation's guarded second-drive default on Windows; on POSIX a
 * Windows drive-looking path is merely relative and would create `A:` in the
 * caller's working directory.
 */
function configuredCloneRoot({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  if (env.GB_RUN_CLONES_DIR) return env.GB_RUN_CLONES_DIR;
  return platform === 'win32'
    ? 'A:/opensrc-cache/clones'
    : path.join(homeDir, '.opensrc', 'clones');
}

function fetchSource(spec, {
  resolvedSha = null,
  cloneRoot = configuredCloneRoot(),
  repoUrl = null,
  runner = run,
} = {}) {
  cloneRoot = path.resolve(cloneRoot);
  const publicUrl = repoUrl || `https://github.com/${spec.owner}/${spec.name}.git`;
  if (spec.kind === 'github' && spec.ref) {
    if (!resolvedSha) throw new Error(`GitHub ref "${spec.ref}" was not resolved to a commit SHA`);
    const dest = exactCheckoutDest(spec, resolvedSha, cloneRoot);
    return checkoutExactGitRef({
      url: publicUrl,
      originUrl: publicUrl,
      dest,
      sha: resolvedSha,
      runner,
      fetchEnv: gitFetchEnv(repoUrl ? null : process.env.GITHUB_TOKEN),
    });
  }

  const before = runner('opensrc', ['list'], { soft: true, timeout: 120_000 }) || '';
  const key = spec.kind === 'github' ? `${spec.owner}/${spec.name}` : String(spec.name);
  const cacheHit = before.includes(key);

  let p = runner('opensrc', ['path', spec.opensrc], { soft: true });
  if (p) {
    const lines = p.split('\n').map((l) => l.trim()).filter(Boolean);
    p = lines[lines.length - 1];
  }
  if (p && /not found|error/i.test(p)) p = null;
  if (p && fs.existsSync(slash(p))) {
    const src = slash(p);
    const head = spec.kind === 'github'
      ? runner('git', ['-c', 'core.longpaths=true', '-C', src, 'rev-parse', 'HEAD'],
        { soft: true, timeout: 60_000 })
      : null;
    const sha = head && /^[0-9a-f]{40,64}$/i.test(head.trim()) ? head.trim().toLowerCase() : null;
    if (spec.kind === 'github' && resolvedSha
        && sha !== String(resolvedSha).toLowerCase()) {
      warn(`opensrc checkout HEAD ${sha || 'could not be verified'} does not match ${resolvedSha}; using an exact Git checkout instead.`);
      const dest = exactCheckoutDest(spec, resolvedSha, cloneRoot);
      return checkoutExactGitRef({
        url: publicUrl, originUrl: publicUrl, dest, sha: resolvedSha, runner,
        fetchEnv: gitFetchEnv(repoUrl ? null : process.env.GITHUB_TOKEN),
      });
    }
    return { src, via: 'opensrc', cacheHit, sha };
  }

  // Fallback for the default branch when opensrc cannot resolve the repo.
  if (spec.kind === 'github') {
    warn('opensrc could not resolve the repo — falling back to `git clone --depth 1`.');
    if (resolvedSha) {
      const dest = exactCheckoutDest(spec, resolvedSha, cloneRoot);
      const exact = checkoutExactGitRef({
        url: publicUrl, originUrl: publicUrl, dest, sha: resolvedSha, runner,
        fetchEnv: gitFetchEnv(repoUrl ? null : process.env.GITHUB_TOKEN),
      });
      return { ...exact, via: 'git-clone' };
    }
    return cloneDefaultGit({
      url: publicUrl, cloneRoot, spec, runner,
      fetchEnv: gitFetchEnv(repoUrl ? null : process.env.GITHUB_TOKEN),
    });
  }
  return null;
}

// ---------------------------------------------------------------- detection

const LANG_BY_EXT = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', pyi: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
  kts: 'kotlin', rb: 'ruby', php: 'php', cs: 'csharp', swift: 'swift',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  scala: 'scala', ex: 'elixir', exs: 'elixir', erl: 'erlang', hs: 'haskell',
  lua: 'lua', dart: 'dart', sh: 'shell', bash: 'shell', ps1: 'powershell',
  sql: 'sql', vue: 'vue', svelte: 'svelte', zig: 'zig', m: 'objc', mm: 'objc',
};
/** Vocabulary the report should use per language — kills "modules and barrels" on a Go repo. */
const LANG_VOCAB = {
  typescript: { unit: 'module', group: 'package', entry: 'entry module', pkgfile: 'package.json' },
  javascript: { unit: 'module', group: 'package', entry: 'entry module', pkgfile: 'package.json' },
  python: { unit: 'module', group: 'package', entry: '__main__ / console_script', pkgfile: 'pyproject.toml' },
  go: { unit: 'package', group: 'module', entry: 'func main', pkgfile: 'go.mod' },
  rust: { unit: 'module', group: 'crate', entry: 'main.rs / lib.rs', pkgfile: 'Cargo.toml' },
  java: { unit: 'class', group: 'package', entry: 'public static void main', pkgfile: 'pom.xml' },
  kotlin: { unit: 'class', group: 'package', entry: 'fun main', pkgfile: 'build.gradle.kts' },
  ruby: { unit: 'class', group: 'gem', entry: 'bin/ executable', pkgfile: 'Gemfile' },
  csharp: { unit: 'class', group: 'assembly', entry: 'Main()', pkgfile: '.csproj' },
  php: { unit: 'class', group: 'namespace', entry: 'index.php', pkgfile: 'composer.json' },
  cpp: { unit: 'translation unit', group: 'library', entry: 'int main', pkgfile: 'CMakeLists.txt' },
  c: { unit: 'translation unit', group: 'library', entry: 'int main', pkgfile: 'Makefile' },
  swift: { unit: 'type', group: 'module', entry: '@main', pkgfile: 'Package.swift' },
  elixir: { unit: 'module', group: 'app', entry: 'Application.start', pkgfile: 'mix.exs' },
};

function detectLanguages(files) {
  const byExt = {}, byLang = {};
  for (const f of files) {
    const ext = (f.split('.').pop() || '').toLowerCase();
    if (!ext || ext === f) continue;
    byExt[ext] = (byExt[ext] || 0) + 1;
    const lang = LANG_BY_EXT[ext];
    if (lang) byLang[lang] = (byLang[lang] || 0) + 1;
  }
  const total = Object.values(byLang).reduce((a, b) => a + b, 0) || 1;
  const ranked = Object.entries(byLang).sort((a, b) => b[1] - a[1])
    .map(([lang, n]) => ({ lang, files: n, pct: +((n / total) * 100).toFixed(1) }));
  const dominant = ranked.filter((r) => r.pct >= 15).map((r) => r.lang);
  if (!dominant.length && ranked[0]) dominant.push(ranked[0].lang);
  return {
    by_extension: byExt,
    ranked,
    dominant,
    vocabulary: LANG_VOCAB[dominant[0]] || { unit: 'module', group: 'package', entry: 'entry point', pkgfile: 'manifest' },
  };
}

const MONOREPO_MARKERS = [
  'pnpm-workspace.yaml', 'lerna.json', 'turbo.json', 'nx.json', 'rush.json',
  'go.work', 'Cargo.toml', 'package.json', 'pants.toml', 'WORKSPACE', 'MODULE.bazel',
];

function detectMonorepo(src, files) {
  const markers = [];
  const top = new Set(files.filter((f) => !f.includes('/')));
  for (const m of MONOREPO_MARKERS) {
    if (!top.has(m)) continue;
    if (m === 'Cargo.toml') {
      const t = readIf(path.join(src, m)) || '';
      if (/^\s*\[workspace\]/m.test(t)) markers.push('Cargo.toml [workspace]');
      continue;
    }
    if (m === 'package.json') {
      const j = jsonIf(path.join(src, m));
      if (j && j.workspaces) markers.push('package.json workspaces');
      continue;
    }
    markers.push(m);
  }
  // Packages = dirs holding their own manifest, two levels down
  const pkgs = [];
  const MANIFESTS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'setup.py', 'composer.json', 'build.gradle', 'pom.xml'];
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length < 2 || parts.length > 3) continue;
    const base = parts[parts.length - 1];
    if (!MANIFESTS.includes(base)) continue;
    const dir = parts.slice(0, -1).join('/');
    let name = dir;
    if (base === 'package.json') { const j = jsonIf(path.join(src, f)); if (j?.name) name = j.name; }
    pkgs.push({ path: dir, name, manifest: base });
  }
  const seen = new Set();
  const packages = pkgs.filter((p) => !seen.has(p.path) && seen.add(p.path))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { is_monorepo: markers.length > 0 && packages.length > 1, markers, packages };
}

// `PRE` allows the same conventions to match inside monorepo packages
// (apps/workers/src/main.ts) as well as at the repo root.
const PRE = String.raw`(?:[\w.-]+\/){0,4}`;
const ENTRY_PATTERNS = [
  [new RegExp(`^${PRE}(?:src/)?main\\.(ts|js|mjs|py|go|rs)$`, 'i'), 'main'],
  [new RegExp(`^${PRE}(?:src/)?(app|server|cli|bot|worker|api|index)\\.(ts|js|mjs|py|go|rs)$`, 'i'), 'service entry'],
  [new RegExp(`^${PRE}__main__\\.py$`, 'i'), 'python -m entry'],
  [/^cmd\/[^/]+\/main\.go$/i, 'go command'],
  [new RegExp(`^${PRE}(?:src/)?(lib|main)\\.rs$`, 'i'), 'rust crate root'],
  [new RegExp(`^${PRE}app/(page|layout|route)\\.(tsx|jsx|ts|js)$`, 'i'), 'next.js app-router entry'],
  [/^manage\.py$/i, 'django'],
  [new RegExp(`^${PRE}Dockerfile(\\.\\w+)?$`), 'container entry'],
];

function detectEntryPoints(src, files, manifests) {
  const eps = [];
  for (const f of files) {
    for (const [re, kind] of ENTRY_PATTERNS) {
      if (re.test(f)) { eps.push({ file: f, kind, evidence: 'filename convention' }); break; }
    }
  }
  for (const m of manifests) {
    for (const [k, v] of Object.entries(m.bin || {})) eps.push({ file: String(v), kind: `bin: ${k}`, evidence: `${m.file} bin` });
    for (const s of m.scripts_of_interest || []) eps.push({ file: m.file, kind: `script: ${s}`, evidence: `${m.file} scripts` });
  }
  const seen = new Set();
  return eps.filter((e) => { const k = `${e.file}|${e.kind}`; return !seen.has(k) && seen.add(k); }).slice(0, 60);
}

function readManifests(src, files) {
  const out = [];
  const INTEREST = ['dev', 'start', 'build', 'test', 'serve', 'lint'];
  for (const f of files) {
    const base = f.split('/').pop();
    if (base === 'package.json') {
      const j = jsonIf(path.join(src, f)); if (!j) continue;
      out.push({
        file: f, type: 'npm', name: j.name || null, version: j.version || null,
        bin: typeof j.bin === 'string' ? { [j.name || 'bin']: j.bin } : (j.bin || {}),
        scripts_of_interest: Object.keys(j.scripts || {}).filter((s) => INTEREST.includes(s)),
        dependencies: Object.keys(j.dependencies || {}),
        dev_dependencies: Object.keys(j.devDependencies || {}),
      });
    } else if (base === 'pyproject.toml' || base === 'requirements.txt' || base === 'Cargo.toml' || base === 'go.mod') {
      const t = readIf(path.join(src, f), 60_000); if (!t) continue;
      const type = { 'pyproject.toml': 'python', 'requirements.txt': 'python', 'Cargo.toml': 'cargo', 'go.mod': 'go' }[base];
      let name = null;
      const nm = t.match(/^\s*name\s*=\s*["']([^"']+)["']/m) || t.match(/^module\s+(\S+)/m);
      if (nm) name = nm[1];
      out.push({ file: f, type, name, version: (t.match(/^\s*version\s*=\s*["']([^"']+)["']/m) || [])[1] || null, bin: {}, scripts_of_interest: [], dependencies: [], dev_dependencies: [] });
    }
    if (out.length > 200) break;
  }
  return out;
}

// ------------------------------------------------------- documentation mining

/** Extract markdown headings (## level and deeper) as a shallow outline. */
function headings(md, cap = 40) {
  const out = [];
  for (const line of md.split(/\r?\n/)) {
    const m = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (m) out.push({ level: m[1].length, text: m[2].trim() });
    if (out.length >= cap) break;
  }
  return out;
}

/** Parse mkdocs/readthedocs-style nav out of YAML without a YAML dependency. */
function parseMkdocsNav(yaml) {
  const nav = [];
  const lines = yaml.split(/\r?\n/);
  let inNav = false, baseIndent = null;
  for (const raw of lines) {
    if (/^nav\s*:/.test(raw)) { inNav = true; continue; }
    if (!inNav) continue;
    if (/^\S/.test(raw) && raw.trim()) break;           // next top-level key ends nav
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^\s*/)[0].length;
    if (baseIndent === null) baseIndent = indent;
    const m = raw.match(/^\s*-\s*(?:(['"]?)(.+?)\1\s*:\s*)?(\S.*?)?\s*$/);
    if (!m) continue;
    const title = (m[2] || '').trim();
    const target = (m[3] || '').trim().replace(/^['"]|['"]$/g, '');
    if (!title && !target) continue;
    nav.push({ title: title || target, path: target && /\.(md|html)$/i.test(target) ? target : null, depth: Math.max(0, Math.round((indent - baseIndent) / 2)) });
    if (nav.length > 200) break;
  }
  return nav;
}

function detectDocs(src, files) {
  const systems = [], pages = [], openapi = [];
  const top = new Set(files.filter((f) => !f.includes('/')));

  // --- mkdocs -------------------------------------------------------------
  for (const cfg of ['mkdocs.yml', 'mkdocs.yaml']) {
    if (!top.has(cfg)) continue;
    const y = readIf(path.join(src, cfg), 200_000) || '';
    systems.push({
      type: 'mkdocs', config: cfg,
      site_name: (y.match(/^site_name\s*:\s*(.+)$/m) || [])[1]?.trim().replace(/^['"]|['"]$/g, '') || null,
      theme: (y.match(/^\s*name\s*:\s*(.+)$/m) || [])[1]?.trim() || null,
      nav: parseMkdocsNav(y),
      docs_dir: (y.match(/^docs_dir\s*:\s*(.+)$/m) || [])[1]?.trim() || 'docs',
      has_mkdocstrings: /mkdocstrings/.test(y),
    });
  }
  // --- sphinx -------------------------------------------------------------
  for (const f of files) {
    if (!/(^|\/)conf\.py$/.test(f)) continue;
    const t = readIf(path.join(src, f), 80_000) || '';
    if (!/sphinx|extensions\s*=/.test(t)) continue;
    systems.push({
      type: 'sphinx', config: f,
      project: (t.match(/^project\s*=\s*["'](.+?)["']/m) || [])[1] || null,
      extensions: (t.match(/extensions\s*=\s*\[([\s\S]{0,600}?)\]/) || [])[1]?.match(/["']([\w.]+)["']/g)?.map((s) => s.replace(/["']/g, '')) || [],
    });
  }
  // --- docusaurus / mdbook / other static docs ----------------------------
  if (files.some((f) => /(^|\/)docusaurus\.config\.(js|ts|mjs)$/.test(f))) systems.push({ type: 'docusaurus', config: files.find((f) => /docusaurus\.config\./.test(f)) });
  if (top.has('book.toml')) systems.push({ type: 'mdbook', config: 'book.toml' });
  if (files.some((f) => /(^|\/)typedoc\.json$/.test(f))) systems.push({ type: 'typedoc', config: files.find((f) => /typedoc\.json$/.test(f)) });
  if (top.has('readthedocs.yml') || top.has('.readthedocs.yaml') || top.has('.readthedocs.yml')) systems.push({ type: 'readthedocs', config: ['readthedocs.yml', '.readthedocs.yaml', '.readthedocs.yml'].find((c) => top.has(c)) });

  // --- OpenAPI / AsyncAPI specs ------------------------------------------
  for (const f of files) {
    if (!/\.(ya?ml|json)$/i.test(f)) continue;
    if (!/(openapi|swagger|asyncapi|api-?spec)/i.test(f)) continue;
    const t = readIf(path.join(src, f), 300_000); if (!t) continue;
    if (!/(openapi|swagger|asyncapi)\s*[:=]/i.test(t)) continue;
    const paths = [...t.matchAll(/^\s{2}(\/[\w/{}.-]*)\s*:/gm)].map((m) => m[1]).slice(0, 80);
    openapi.push({
      file: f,
      version: (t.match(/(?:openapi|swagger|asyncapi)\s*:\s*["']?([\d.]+)/i) || [])[1] || null,
      title: (t.match(/^\s*title\s*:\s*(.+)$/m) || [])[1]?.trim().replace(/^['"]|['"]$/g, '') || null,
      path_count: paths.length, paths,
    });
    if (openapi.length > 10) break;
  }

  // --- markdown pages -----------------------------------------------------
  const docFiles = files.filter((f) => /\.mdx?$/i.test(f)).sort((a, b) => {
    const rank = (p) => (/^readme\.md$/i.test(p) ? 0 : p.startsWith('docs/') ? 1 : /^(architecture|design|contributing|handoff)/i.test(p) ? 2 : 3);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  for (const f of docFiles.slice(0, 60)) {
    const t = readIf(path.join(src, f), 200_000); if (!t) continue;
    const h = headings(t);
    pages.push({
      path: f,
      title: (t.match(/^#\s+(.+)$/m) || [])[1]?.trim() || h[0]?.text || f,
      words: t.split(/\s+/).length,
      headings: h,
      excerpt: t.replace(/^---[\s\S]*?---/, '').replace(/^#.*$/gm, '').trim().slice(0, 700),
    });
  }
  return { systems, pages, openapi, page_count: docFiles.length };
}

function detectCiAndInfra(src, files) {
  const ci = files.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/.test(f)).map((f) => ({
    file: f, name: (readIf(path.join(src, f), 60_000)?.match(/^name\s*:\s*(.+)$/m) || [])[1]?.trim() || f.split('/').pop(),
  }));
  const dockerfiles = files.filter((f) => /(^|\/)Dockerfile(\.\w+)?$/.test(f));
  const composes = files.filter((f) => /(^|\/)docker-compose(\.\w+)?\.ya?ml$/.test(f));
  const services = [];
  for (const c of composes) {
    const t = readIf(path.join(src, c), 120_000) || '';
    const after = t.split(/^services\s*:\s*$/m)[1];
    if (!after) continue;
    // A compose file continues with sibling top-level keys (networks:, volumes:).
    // Stop at the first column-0 key so those don't get read as services.
    const seg = after.split(/\n(?=\S)/)[0];
    for (const m of seg.matchAll(/^\s{2}([\w.-]+)\s*:/gm)) services.push({ compose: c, service: m[1] });
  }
  const iac = files.filter((f) => /\.(tf|bicep)$/.test(f) || /(^|\/)(serverless|template)\.ya?ml$/.test(f)).slice(0, 40);
  return { ci, dockerfiles, composes, compose_services: services.slice(0, 60), iac };
}

function detectTests(files) {
  const t = files.filter((f) => /(^|\/)(tests?|__tests__|spec)\//i.test(f) || /\.(test|spec)\.[\w]+$/i.test(f) || /(^|\/)test_[\w]+\.py$/.test(f));
  const frameworks = new Set();
  for (const f of files) {
    if (/(^|\/)(pytest\.ini|conftest\.py)$/.test(f)) frameworks.add('pytest');
    if (/(^|\/)(jest\.config\.\w+)$/.test(f)) frameworks.add('jest');
    if (/(^|\/)(vitest\.config\.\w+)$/.test(f)) frameworks.add('vitest');
    if (/(^|\/)(playwright\.config\.\w+)$/.test(f)) frameworks.add('playwright');
    if (/(^|\/)(cypress\.config\.\w+)$/.test(f)) frameworks.add('cypress');
  }
  return { test_files: t.length, sample: t.slice(0, 25), frameworks: [...frameworks] };
}

// ------------------------------------------------------------------- graph

function runGraphify(srcWin, { label = false, refresh = false } = {}) {
  const gdir = path.join(srcWin, '.graphify');
  const gjson = path.join(gdir, 'graph.json');
  if (!refresh && fs.existsSync(gjson)) {
    step('graphify: reusing existing .graphify (pass --refresh to rebuild)');
  } else {
    step('graphify: building code graph (AST, no LLM)…');
    const args = ['update', srcWin, '--no-description'];
    if (!label) args.push('--no-label');
    try {
      run('graphify', args, { timeout: 1_800_000 });
    } catch (e) {
      // Never swallow this — a silent "no graph" looks like the repo has no
      // structure, which is a much more misleading failure than a loud one.
      warn(`graphify update failed — continuing without a code graph. ${String(e.message).slice(0, 600)}`);
      return fs.existsSync(gjson) ? gdir : null;
    }
  }
  if (!fs.existsSync(gjson)) { warn('graphify produced no graph.json.'); return null; }
  return gdir;
}

function parseGraph(gdir, srcWin) {
  const gjson = path.join(gdir, 'graph.json');
  const bytes = fs.statSync(gjson).size;
  if (bytes > 300 * 1024 * 1024) { warn(`graph.json is ${(bytes / 1e6).toFixed(0)} MB — too large to parse; skipping graph analysis.`); return { ok: false, graph_json_bytes: bytes }; }
  let raw;
  let g; try { raw = fs.readFileSync(gjson, 'utf8'); g = JSON.parse(raw); }
  catch (e) { warn(`graph.json unparseable: ${e.message}`); return { ok: false, graph_json_bytes: bytes }; }

  const nodes = g.nodes || [];
  const links = g.links || g.edges || [];

  // graphify records absolute source paths resolved through the junction;
  // rebase them onto repo-relative paths so the report is portable.
  const prefixes = new Set();
  const srcPosix = slash(srcWin).toLowerCase();
  prefixes.add(srcPosix);
  for (const n of nodes.slice(0, 400)) {
    const sf = slash(n.source_file || '').toLowerCase();
    const idx = sf.lastIndexOf('/.graphify/');
    if (idx > 0) prefixes.add(sf.slice(0, idx));
  }
  const rel = (p) => {
    if (!p) return null;
    let s = slash(p); const low = s.toLowerCase();
    for (const pre of prefixes) if (low.startsWith(pre + '/')) return s.slice(pre.length + 1);
    // last resort: cut at the repo dir name
    const m = s.match(/\/(?:main|master|develop)\/(.+)$/); return m ? m[1] : s;
  };

  const deg = new Map();
  const kinds = {};
  for (const l of links) {
    const s = l.source?.id ?? l.source, t = l.target?.id ?? l.target;
    deg.set(s, (deg.get(s) || 0) + 1);
    deg.set(t, (deg.get(t) || 0) + 1);
    const k = l.relation || l.kind || 'related';
    kinds[k] = (kinds[k] || 0) + 1;
  }

  // Test files dominate degree in well-tested repos (gin's top 5 are all
  // *_test.go) but they describe verification, not architecture. Rank them
  // separately so the god-node list stays about the design.
  const isTest = (p) => !!p && (
    /(^|\/)(tests?|__tests__|spec|testdata)\//i.test(p) ||
    /(_test|\.test|\.spec)\.[\w]+$/i.test(p) ||
    /(^|\/)test_[\w]+\.\w+$/i.test(p)
  );

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const mk = ([id, edges]) => {
    const n = byId.get(id) || {};
    const file = rel(n.source_file);
    return { id, label: n.label || id, edges, file, line: n.source_location || null, community: n.community ?? null, description: n.description || null };
  };
  const ranked = [...deg.entries()].sort((a, b) => b[1] - a[1]).map(mk);
  const god = ranked.filter((g) => !isTest(g.file)).slice(0, 25);
  const godTests = ranked.filter((g) => isTest(g.file)).slice(0, 10);

  const comms = new Map();
  for (const n of nodes) {
    const c = n.community ?? -1;
    if (!comms.has(c)) comms.set(c, { id: c, label: n.community_name || `Community ${c}`, members: [], files: new Set() });
    const e = comms.get(c);
    e.members.push(n.label || n.id);
    const f = rel(n.source_file); if (f) e.files.add(f);
  }
  const communities = [...comms.values()]
    .map((c) => ({ id: c.id, label: c.label, size: c.members.length, members: c.members.slice(0, 40), files: [...c.files].slice(0, 30), top_dirs: topDirs([...c.files]) }))
    .sort((a, b) => b.size - a.size);

  const described = nodes.filter((n) => n.description && String(n.description).trim()).length;
  const unlabeled = communities.filter((c) => /^Community \d+$/.test(c.label)).length;

  const report = readIf(path.join(gdir, 'GRAPH_REPORT.md'), 300_000);

  return {
    ok: true, graph_json_bytes: bytes,
    graph_json_sha256: createHash('sha256').update(raw).digest('hex'),
    graph_json_path: slash(gjson),
    nodes: nodes.length, edges: links.length, communities_count: communities.length,
    edge_kinds: kinds, god_nodes: god, god_nodes_tests: godTests, communities: communities.slice(0, 40),
    described_nodes: described, described_pct: +((described / (nodes.length || 1)) * 100).toFixed(1),
    unlabeled_communities: unlabeled,
    studio_html: fs.existsSync(path.join(gdir, 'studio', 'studio.html')) ? slash(path.join(gdir, 'studio', 'studio.html')) : null,
    graph_report_excerpt: report ? report.slice(0, 12_000) : null,
  };
}

function topDirs(files) {
  const c = {};
  for (const f of files) { const d = f.split('/').slice(0, 2).join('/'); c[d] = (c[d] || 0) + 1; }
  return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([dir, n]) => ({ dir, files: n }));
}

function replayMatches(prev, {
  sha,
  requestedRef = null,
  sourcePath = null,
  sourceReady = true,
  artifactsReady = true,
  repoOwner = null,
  repoName = null,
  graphLabeling = false,
} = {}) {
  if (!prev || prev.engine_version !== ENGINE_VERSION || prev.schema_version !== SCHEMA_VERSION)
    return false;
  if (!sha || prev?.repo?.sha !== sha || !sourceReady || !artifactsReady) return false;
  if (repoOwner && String(prev?.repo?.owner || '').toLowerCase() !== String(repoOwner).toLowerCase())
    return false;
  if (repoName && String(prev?.repo?.name || '').toLowerCase() !== String(repoName).toLowerCase())
    return false;
  if (!!prev?.options?.graph_labeling !== !!graphLabeling) return false;
  if (sourcePath && !samePath(prev?.source?.path, sourcePath)) return false;
  if (!requestedRef) return true;
  return prev?.spec?.requested_ref === requestedRef;
}

function samePath(left, right) {
  if (!left || !right) return false;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function replayGraphArtifactsReady(prev, sourcePath) {
  if (!prev?.graph?.ok) return true;
  const graphPath = prev.graph.graph_json_path;
  if (!pathInside(path.join(sourcePath || '', '.graphify'), graphPath)) return false;
  try {
    const stat = fs.statSync(graphPath);
    if (stat.size > 300 * 1024 * 1024 || stat.size !== prev.graph.graph_json_bytes)
      return false;
    const raw = fs.readFileSync(graphPath, 'utf8');
    if (!prev.graph.graph_json_sha256
        || createHash('sha256').update(raw).digest('hex') !== prev.graph.graph_json_sha256)
      return false;
    const graphJson = JSON.parse(raw);
    const nodes = Array.isArray(graphJson?.nodes) ? graphJson.nodes : [];
    const links = Array.isArray(graphJson?.links) ? graphJson.links
      : Array.isArray(graphJson?.edges) ? graphJson.edges : [];
    return nodes.length === prev.graph.nodes && links.length === prev.graph.edges;
  } catch { return false; }
}

function pathInside(root, candidate) {
  if (!root || !candidate) return false;
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return !!rel && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
}

// -------------------------------------------------------------------- main

function usage(msg) {
  if (msg) console.error(`error: ${msg}\n`);
  console.error(`usage: node repo-recon.mjs <repo-spec> [--ref REF] [--out DIR] [--refresh] [--label] [--force]

  <repo-spec>   owner/repo | github:owner/repo | https://github.com/owner/repo | pypi:pkg | npm-name
  --ref REF     exact GitHub branch, tag, or full commit SHA to analyze
  --out DIR     where recon.json is written (default: .../Runs/<safe>; ref runs add <sha>)
  --refresh     rebuild the code graph even if .graphify already exists
  --label       let graphify name communities via an LLM backend (needs an API key)
  --force       re-run even when an identical (repo, sha) recon already exists
  --allow-c-cache  proceed even though %USERPROFILE%\\.opensrc is not junctioned
                   off the system drive (Windows only; the check is fatal by default)`);
  process.exit(2);
}

function main(argv = process.argv.slice(2)) {
  if (!argv.length || argv.includes('-h') || argv.includes('--help')) usage();
  let cli;
  let spec;
  try {
    cli = parseCli(argv);
    spec = applyRequestedRef(parseSpec(cli.specRaw), cli.explicitRef);
  } catch (error) {
    usage(error.message);
  }
  const { explicitOut, flags } = cli;
  const t0 = Date.now();
  const safe = safeName(spec);

  step(`spec: ${spec.raw} → ${spec.opensrc}${spec.ref ? ` @ ${spec.ref}` : ''} (kind=${spec.kind})`);
  const tokenSource = ensureToken();
  // Exact-ref checkouts go directly to the configured clone root and never ask
  // opensrc to write through its hard-coded user-profile cache.
  const junction = spec.ref
    ? { present: null, junctioned: null, target: null, skipped: 'exact-ref-checkout' }
    : checkJunction(flags.has('--allow-c-cache'));

  let meta;
  try {
    meta = githubMeta(spec);
  } catch (error) {
    console.error(`FATAL: ${error.message}`);
    process.exit(3);
  }
  if (meta) {
    const revision = spec.ref ? `${spec.ref} @ ${meta.sha?.slice(0, 8) || 'no-sha'}`
                              : `${meta.default_branch} · ${meta.sha?.slice(0, 8) || 'no-sha'}`;
    step(`repo: ${meta.owner}/${meta.name}${meta.private ? ' [PRIVATE]' : ''} · ${revision}`);
  }

  // The Windows default is deliberate and load-bearing: runs go to A:, never to
  // the system drive, for the same reason the opensrc cache is junctioned there.
  // It is unchanged. macOS has no A:, so the fork's existing convention (see
  // section 7 of the handoff) becomes the default there, and REPO_LEGO_RUNS
  // overrides both. Explicit configuration, not a deletion of the guard.
  const DEFAULT_RUNS = process.env.REPO_LEGO_RUNS
    || (process.platform === 'win32'
          ? 'A:/untangle-runs'
          : path.join(os.homedir(), 'repo-lego-runs'));
  const implicitOut = spec.ref && meta?.sha
    ? path.join(DEFAULT_RUNS, safe, meta.sha.slice(0, 12))
    : path.join(DEFAULT_RUNS, safe);
  const outDir = slash(explicitOut || implicitOut);
  fs.mkdirSync(outDir, { recursive: true });

  const tFetch = Date.now();
  let fetched = null;
  function fetchOrExit() {
    try {
      const result = fetchSource(spec, { resolvedSha: meta?.sha || null });
      if (!result) throw new Error('no source path was returned');
      return result;
    } catch (error) {
      console.error(`FATAL: could not fetch source. ${error.message}`);
      process.exit(3);
    }
  }
  // GitHub replay still resolves the concrete source checkout. This both
  // verifies exact refs and supplies provenance when GitHub metadata is sparse.
  if (spec.kind === 'github') fetched = fetchOrExit();
  const resolvedSha = meta?.sha || fetched?.sha || null;
  if (meta?.sha && fetched?.sha && meta.sha.toLowerCase() !== fetched.sha.toLowerCase()) {
    console.error(`FATAL: fetched source HEAD ${fetched.sha} does not match resolved GitHub SHA ${meta.sha}`);
    process.exit(3);
  }

  // --- replay guard: identical (repo, sha) → reuse -------------------------
  const reconPath = path.join(outDir, 'recon.json');
  if (!flags.has('--force') && !flags.has('--refresh') && fs.existsSync(reconPath) && resolvedSha) {
    const prev = jsonIf(reconPath, 64 * 1024 * 1024);
    const expectedSource = fetched?.src || prev?.source?.path;
    const sourceReady = spec.ref
      ? !!fetched?.cacheHit && fs.existsSync(fetched.src)
      : !!expectedSource && fs.existsSync(expectedSource);
    let replay = false;
    if (sourceReady) withDirectoryLock(`${expectedSource}.gb-run-graph.lock`, () => {
      replay = replayMatches(prev, {
        sha: resolvedSha,
        requestedRef: spec.ref,
        sourcePath: fetched?.src || null,
        sourceReady,
        artifactsReady: replayGraphArtifactsReady(prev, expectedSource),
        repoOwner: meta?.owner || spec.owner,
        repoName: meta?.name || spec.name,
        graphLabeling: flags.has('--label'),
      });
    });
    if (replay) {
      step(`replay: recon.json already matches sha ${resolvedSha.slice(0, 8)} — reusing (pass --force to redo)`);
      console.log(slash(reconPath));
      return;
    }
  }

  if (!fetched) fetched = fetchOrExit();
  const src = fetched.src;
  const fetchSecs = +((Date.now() - tFetch) / 1000).toFixed(1);
  step(`source: ${src} (via ${fetched.via}${fetched.cacheHit ? ', cache hit' : ''}) in ${fetchSecs}s`);

  const files = walk(src);
  step(`tree: ${files.length} files`);

  const languages = detectLanguages(files);
  step(`languages: ${languages.ranked.slice(0, 4).map((r) => `${r.lang} ${r.pct}%`).join(', ') || 'none detected'}`);

  const manifests = readManifests(src, files);
  const monorepo = detectMonorepo(src, files);
  if (monorepo.is_monorepo) step(`monorepo: ${monorepo.markers.join(', ')} · ${monorepo.packages.length} packages`);

  const docs = detectDocs(src, files);
  if (docs.systems.length) step(`docs: ${docs.systems.map((s) => s.type).join(', ')} · ${docs.page_count} markdown pages`);

  const entry_points = detectEntryPoints(src, files, manifests);
  const infra = detectCiAndInfra(src, files);
  const tests = detectTests(files);

  const tGraph = Date.now();
  const graph = withDirectoryLock(`${src}.gb-run-graph.lock`, () => {
    const gdir = runGraphify(src, { label: flags.has('--label'), refresh: flags.has('--refresh') });
    return gdir ? parseGraph(gdir, src) : { ok: false };
  });
  const graphSecs = +((Date.now() - tGraph) / 1000).toFixed(1);
  if (graph.ok) step(`graph: ${graph.nodes} nodes · ${graph.edges} edges · ${graph.communities_count} communities in ${graphSecs}s`);

  const recon = {
    schema_version: SCHEMA_VERSION,
    engine_version: ENGINE_VERSION,
    generated_at: nowIso(),
    spec: {
      raw: spec.raw, resolved: spec.opensrc, kind: spec.kind, safe_name: safe,
      requested_ref: spec.ref || null, resolved_sha: resolvedSha,
    },
    repo: meta
      ? { ...meta, sha: resolvedSha }
      : { owner: spec.owner, name: spec.name, url: spec.kind === 'github' ? `https://github.com/${spec.owner}/${spec.name}` : null, private: null, sha: resolvedSha, default_branch: null, requested_ref: null },
    source: {
      path: src, via: fetched.via, cache_hit: fetched.cacheHit, file_count: files.length,
      requested_ref: spec.ref || null, sha: fetched.sha || meta?.sha || null, junction,
    },
    languages,
    monorepo,
    manifests: manifests.slice(0, 60),
    entry_points,
    docs,
    infra,
    tests,
    graph,
    file_tree_sample: files.filter((f) => f.split('/').length <= 3).slice(0, 400),
    // Full code-file list (not depth-capped) — the scaffolder needs real depth to
    // find nested source roots like src/<pkg>/<module>/.
    code_files: files.filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs|py|pyi|go|rs|rb|java|kt|cs|php|swift|scala|ex|exs|c|cc|cpp|h|hpp|vue|svelte)$/i.test(f)).slice(0, 6000),
    timings: { fetch_seconds: fetchSecs, graph_seconds: graphSecs, total_seconds: +((Date.now() - t0) / 1000).toFixed(1) },
    environment: {
      node: process.version,
      graphify: run('graphify', ['--version'], { soft: true, timeout: 60_000 }),
      opensrc: spec.ref ? null : run('opensrc', ['--version'], { soft: true, timeout: 60_000 }),
      token_source: tokenSource,
      host: os.platform(),
    },
    options: { graph_labeling: flags.has('--label') },
    warnings,
  };

  withDirectoryLock(`${reconPath}.lock`, () => atomicWriteJson(reconPath, recon));
  step(`done in ${recon.timings.total_seconds}s → ${slash(reconPath)}`);
  if (warnings.length) step(`${warnings.length} warning(s) recorded in recon.json`);
  console.log(slash(reconPath));
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();

export {
  applyRequestedRef,
  atomicWriteJson,
  checkoutExactGitRef,
  configuredCloneRoot,
  fetchSource,
  gitFetchEnv,
  githubMeta,
  jsonIf,
  parseCli,
  parseSpec,
  replayGraphArtifactsReady,
  replayMatches,
  safeRefName,
  withDirectoryLock,
};
