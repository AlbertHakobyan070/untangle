#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import {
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
} from '../bin/repo-recon.mjs';

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

// realpath, not the raw mkdtemp result. On macOS os.tmpdir() is /var/folders/…,
// which is a symlink to /private/var/folders/…, so anything this suite derives
// from process.cwd() comes back canonicalised while `tmp` does not — and a
// startsWith() against the two forms is false for a path that is perfectly
// correct. The tool under test is right; comparing against an uncanonicalised
// root is what is wrong. Cost of not doing this: one failing assertion that
// appears the moment the repo moves from Windows to a Mac.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gb-run-repo-ref-')));
const gitConfig = path.join(tmp, 'global.gitconfig');
fs.writeFileSync(gitConfig, '');
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
};

function makeRunner(calls = []) {
  return (cmd, args, options = {}) => {
    calls.push({ cmd, args: [...args], options: { ...options } });
    if (cmd !== 'git') throw new Error(`unexpected external command during exact ref fetch: ${cmd}`);
    const result = spawnSync(cmd, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      env: { ...(options.env ?? process.env), ...gitEnv },
      timeout: options.timeout,
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      if (options.soft) return null;
      const detail = (result.stderr || result.stdout || '').trim();
      throw new Error(`${cmd} ${args.join(' ')} failed: ${detail || `exit ${result.status}`}`);
    }
    return result.stdout.trim();
  };
}

function gitSubcommand(call) {
  for (let i = 0; i < call.args.length; i++) {
    if (call.args[i] === '-c' || call.args[i] === '-C') { i++; continue; }
    if (!call.args[i].startsWith('-')) return call.args[i];
  }
  return null;
}

const fixtureRunner = makeRunner();
const source = path.join(tmp, 'source');
fs.mkdirSync(source);
fixtureRunner('git', ['init'], { cwd: source });
fixtureRunner('git', ['config', 'user.name', 'gb-run tests'], { cwd: source });
fixtureRunner('git', ['config', 'user.email', 'gb-run-tests@example.invalid'], { cwd: source });
fixtureRunner('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: source });

function commitState(value, message) {
  fs.writeFileSync(path.join(source, 'state.txt'), `${value}\n`);
  fixtureRunner('git', ['add', 'state.txt'], { cwd: source });
  fixtureRunner('git', ['commit', '-m', message], { cwd: source });
  return fixtureRunner('git', ['rev-parse', 'HEAD'], { cwd: source });
}

const tagSha = commitState('tag', 'tag state');
fixtureRunner('git', ['tag', 'release/v1', tagSha], { cwd: source });
const branchSha = commitState('branch', 'branch state');
fixtureRunner('git', ['branch', 'feature/perf', branchSha], { cwd: source });
const deepRel = path.join('nested-' + 'a'.repeat(42), 'nested-' + 'b'.repeat(42),
  'nested-' + 'c'.repeat(42), 'deep.txt');
fs.mkdirSync(path.dirname(path.join(source, deepRel)), { recursive: true });
fs.writeFileSync(path.join(source, deepRel), 'deep\n');
fixtureRunner('git', ['add', deepRel], { cwd: source });
const rawSha = commitState('raw', 'raw state');
// Windows MSYS git mangles file:///A:/path URLs (it parses A: as a drive and
// prepends a slash, yielding '/A:/path' which then 404s). A forward-slash
// Windows path without a scheme is interpreted natively and Just Works.
const repoUrl = source.replace(/\\/g, '/');

try {
  check('parseCli accepts one non-empty --ref value', () => {
    const cli = parseCli(['acme/widget', '--ref', 'feature/perf', '--force']);
    assert.equal(cli.specRaw, 'acme/widget');
    assert.equal(cli.explicitRef, 'feature/perf');
    assert.equal(cli.flags.has('--force'), true);
  });
  check('parseCli rejects --ref without a value', () => {
    assert.throws(() => parseCli(['acme/widget', '--ref']), /--ref.*value/i);
  });
  check('parseCli rejects a flag in place of the --ref value', () => {
    assert.throws(() => parseCli(['acme/widget', '--ref', '--force']), /--ref.*value/i);
  });
  check('parseCli rejects duplicate --ref options', () => {
    assert.throws(
      () => parseCli(['acme/widget', '--ref', 'main', '--ref', 'feature/perf']),
      /--ref.*(?:duplicate|more than once|once)/i,
    );
  });
  check('replay metadata reads recon files larger than the old truncation cap', () => {
    const largeRecon = path.join(tmp, 'large-recon.json');
    fs.writeFileSync(largeRecon, JSON.stringify({ marker: 'complete', padding: 'x'.repeat(500_000) }));
    assert.equal(jsonIf(largeRecon), null);
    assert.equal(jsonIf(largeRecon, 64 * 1024 * 1024)?.marker, 'complete');
  });
  check('atomic JSON replacement overwrites an existing file without partial output', () => {
    const output = path.join(tmp, 'atomic.json');
    fs.writeFileSync(output, '{"old":true}\n');
    atomicWriteJson(output, { complete: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), { complete: true });
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('atomic.json.tmp-')), []);
  });
  check('directory locks clean up and report stale owner metadata', () => {
    const lock = path.join(tmp, 'probe.lock');
    assert.equal(withDirectoryLock(lock, () => fs.existsSync(lock)), true);
    assert.equal(fs.existsSync(lock), false);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2147483646, started_at: 'test' }));
    try {
      assert.throws(() => withDirectoryLock(lock, () => null), /pid 2147483646.*stale/i);
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  });

  check('tree URLs retain the complete slash-containing ref', () => {
    const spec = parseSpec('https://github.com/acme/widget/tree/feature/perf/tune');
    assert.equal(spec.kind, 'github');
    assert.equal(spec.owner, 'acme');
    assert.equal(spec.name, 'widget');
    assert.equal(spec.ref, 'feature/perf/tune');
  });
  check('tree URL query strings and fragments are not included in the ref', () => {
    const spec = parseSpec('https://github.com/acme/widget/tree/feature/perf?tab=readme#files');
    assert.equal(spec.ref, 'feature/perf');
  });
  check('an explicit slash-containing ref is applied to a GitHub spec', () => {
    const spec = applyRequestedRef(parseSpec('acme/widget'), 'release/2026/v1');
    assert.equal(spec.ref, 'release/2026/v1');
  });
  check('refs are rejected for non-GitHub specs', () => {
    assert.throws(
      () => applyRequestedRef(parseSpec('npm:widget'), 'main'),
      /(?:ref.*GitHub|GitHub.*ref)/i,
    );
  });
  check('safe ref names cannot escape their destination', () => {
    for (const ref of ['../main', 'feature/perf', String.raw`feature\perf`]) {
      const safe = safeRefName(ref);
      assert.match(safe, /^[A-Za-z0-9._-]+$/);
      assert.doesNotMatch(safe, /(?:^|[.])\.{1,}(?:[.]|$)|[\\/]/);
    }
  });
  check('safe ref names distinguish refs that sanitize alike on Windows', () => {
    assert.notEqual(safeRefName('feature/perf').toLowerCase(), safeRefName('feature_perf').toLowerCase());
    assert.notEqual(safeRefName('Feature/Perf').toLowerCase(), safeRefName('feature/perf').toLowerCase());
  });

  check('githubMeta URL-encodes a slash-containing ref in the commits API path', () => {
    const calls = [];
    const defaultSha = '1'.repeat(40);
    const requestedSha = '2'.repeat(40);
    const runner = (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      if (args[0] === 'repo') {
        return JSON.stringify({
          name: 'widget', owner: { login: 'acme' }, defaultBranchRef: { name: 'main', target: { oid: defaultSha } },
          description: null, isPrivate: false, isArchived: false, repositoryTopics: [],
        });
      }
      if (args[0] === 'api') return requestedSha;
      throw new Error(`unexpected gh invocation: ${args.join(' ')}`);
    };
    const spec = applyRequestedRef(parseSpec('acme/widget'), 'feature/perf');
    const meta = githubMeta(spec, runner);
    assert.equal(meta.sha, requestedSha);
    const api = calls.find((call) => call.args[0] === 'api');
    assert.ok(api, 'expected a gh api call for the requested ref');
    assert.equal(api.args[1], 'repos/acme/widget/commits/feature%2Fperf');
  });
  check('githubMeta accepts a full SHA without authenticated GitHub API access', () => {
    const calls = [];
    const sha = 'a'.repeat(40);
    const meta = githubMeta(applyRequestedRef(parseSpec('acme/widget'), sha), (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      return null;
    });
    assert.equal(meta.sha, sha);
    assert.equal(meta.private, null);
    assert.equal(meta.archived, null);
    assert.equal(calls.some((call) => call.args[0] === 'api'), false);
  });
  check('Git authentication is scoped to github.com instead of every HTTP remote', () => {
    const env = gitFetchEnv('secret-token');
    const configKeys = Object.entries(env)
      .filter(([key]) => /^GIT_CONFIG_KEY_\d+$/.test(key))
      .map(([, value]) => value);
    assert.equal(configKeys.includes('http.https://github.com/.extraHeader'), true);
    assert.equal(configKeys.includes('http.extraHeader'), false);
  });
  check('replay requires matching ref provenance and exact source path', () => {
    const sha = '3'.repeat(40);
    const prev = {
      engine_version: '1.1.0',
      schema_version: '1.0',
      repo: { owner: 'acme', name: 'widget', sha },
      spec: { requested_ref: 'release/v1' },
      source: { path: 'A:/cache/release' },
      options: { graph_labeling: false },
    };
    assert.equal(replayMatches(prev, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/release',
      repoOwner: 'acme', repoName: 'widget',
    }), true);
    assert.equal(replayMatches(prev, {
      sha, requestedRef: sha, sourcePath: 'A:/cache/raw-sha',
    }), false);
    assert.equal(replayMatches(prev, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/missing',
    }), false);
    assert.equal(replayMatches(prev, {
      sha, sourcePath: 'A:/cache/missing', repoOwner: 'acme', repoName: 'widget',
    }), false);
    assert.equal(replayMatches(prev, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/release', sourceReady: false,
    }), false);
    assert.equal(replayMatches(prev, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/release', artifactsReady: false,
    }), false);
    assert.equal(replayMatches({ ...prev, engine_version: 'older' }, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/release',
    }), false);
    assert.equal(replayMatches(prev, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/release', repoOwner: 'other',
    }), false);
    assert.equal(replayMatches(prev, {
      sha, requestedRef: 'release/v1', sourcePath: 'A:/cache/release', graphLabeling: true,
    }), false);
  });
  check('replay graph validation requires the recorded content hash and counts', () => {
    const src = path.join(tmp, 'replay-source');
    const graphPath = path.join(src, '.graphify', 'graph.json');
    fs.mkdirSync(path.dirname(graphPath), { recursive: true });
    const raw = JSON.stringify({ nodes: [{ id: 'one' }], links: [] });
    fs.writeFileSync(graphPath, raw);
    const prev = { graph: {
      ok: true,
      graph_json_path: graphPath,
      graph_json_bytes: Buffer.byteLength(raw),
      graph_json_sha256: createHash('sha256').update(raw).digest('hex'),
      nodes: 1,
      edges: 0,
    } };
    assert.equal(replayGraphArtifactsReady(prev, src), true);
    fs.writeFileSync(graphPath, '{}');
    assert.equal(replayGraphArtifactsReady(prev, src), false);
  });

  check('the exact-ref clone root is platform-aware instead of creating a literal A: on POSIX', () => {
    assert.equal(configuredCloneRoot({ env: {}, platform: 'darwin', homeDir: '/Users/you' }),
      path.join('/Users/you', '.opensrc', 'clones'));
    assert.equal(configuredCloneRoot({ env: {}, platform: 'linux', homeDir: '/home/albert' }),
      path.join('/home/albert', '.opensrc', 'clones'));
    assert.equal(configuredCloneRoot({ env: {}, platform: 'win32', homeDir: 'C:/Users/you' }),
      'A:/opensrc-cache/clones');
  });
  check('GB_RUN_CLONES_DIR overrides the platform default unchanged', () => {
    assert.equal(configuredCloneRoot({
      env: { GB_RUN_CLONES_DIR: 'relative-clones' },
      platform: 'darwin',
      homeDir: '/Users/you',
    }), 'relative-clones');
  });

  const cloneRoot = path.join(tmp, 'clones');
  const fetchCalls = [];
  const fetchRunner = makeRunner(fetchCalls);
  const cases = [
    { label: 'branch', ref: 'feature/perf', sha: branchSha, state: 'branch' },
    { label: 'tag', ref: 'release/v1', sha: tagSha, state: 'tag' },
    { label: 'raw SHA', ref: rawSha, sha: rawSha, state: 'raw' },
  ];
  const fetched = new Map();

  check('fetchSource uses GB_RUN_CLONES_DIR when no cloneRoot option is passed', () => {
    const overrideRoot = path.join(tmp, 'env-clones');
    const previous = process.env.GB_RUN_CLONES_DIR;
    process.env.GB_RUN_CLONES_DIR = overrideRoot;
    try {
      const result = fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'env/default'), {
        resolvedSha: branchSha,
        repoUrl,
        runner: makeRunner(),
      });
      assert.equal(path.resolve(result.src).startsWith(overrideRoot), true);
    } finally {
      if (previous === undefined) delete process.env.GB_RUN_CLONES_DIR;
      else process.env.GB_RUN_CLONES_DIR = previous;
    }
  });
  check('fetchSource wires the env-absent POSIX default to HOME/.opensrc/clones', () => {
    if (process.platform === 'win32') return;
    const fallbackHome = path.join(tmp, 'fallback-home');
    const expectedRoot = path.join(fallbackHome, '.opensrc', 'clones');
    const previousHome = process.env.HOME;
    const previousOverride = process.env.GB_RUN_CLONES_DIR;
    process.env.HOME = fallbackHome;
    delete process.env.GB_RUN_CLONES_DIR;
    try {
      const result = fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'home/default'), {
        resolvedSha: branchSha,
        repoUrl,
        runner: makeRunner(),
      });
      assert.equal(path.resolve(result.src).startsWith(`${path.resolve(expectedRoot)}${path.sep}`), true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousOverride === undefined) delete process.env.GB_RUN_CLONES_DIR;
      else process.env.GB_RUN_CLONES_DIR = previousOverride;
    }
  });

  for (const item of cases) {
    check(`${item.label} ref checks out its exact commit in detached HEAD state`, () => {
      const spec = applyRequestedRef(parseSpec('acme/widget'), item.ref);
      const result = fetchSource(spec, {
        resolvedSha: item.sha,
        cloneRoot,
        repoUrl,
        runner: fetchRunner,
      });
      fetched.set(item.label, result);
      assert.equal(result.via, 'git-ref');
      assert.equal(result.cacheHit, false);
      assert.equal(result.sha, item.sha);
      assert.equal(fetchRunner('git', ['rev-parse', 'HEAD'], { cwd: result.src }), item.sha);
      assert.equal(fetchRunner('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: result.src, soft: true }), null);
      assert.equal(fs.readFileSync(path.join(result.src, 'state.txt'), 'utf8').trim(), item.state);
      if (item.label === 'raw SHA')
        assert.equal(fs.readFileSync(path.join(result.src, deepRel), 'utf8').trim(), 'deep');
    });
  }

  check('the durable origin exists before checkout and checkout receives the fetch auth environment', () => {
    const calls = [];
    const runner = makeRunner(calls);
    const dest = path.join(tmp, 'auth-order');
    const fetchEnv = { ...gitEnv, GB_RUN_TEST_AUTH: 'present' };
    checkoutExactGitRef({ url: repoUrl, originUrl: repoUrl, dest, sha: tagSha, runner, fetchEnv });
    const remoteIndex = calls.findIndex((call) => gitSubcommand(call) === 'remote');
    const fetchIndex = calls.findIndex((call) => gitSubcommand(call) === 'fetch');
    const checkoutIndex = calls.findIndex((call) => gitSubcommand(call) === 'checkout');
    assert.equal(remoteIndex >= 0 && remoteIndex < fetchIndex && fetchIndex < checkoutIndex, true);
    assert.equal(calls[checkoutIndex].options.env.GB_RUN_TEST_AUTH, 'present');
  });

  check('different resolved refs use immutable distinct destinations', () => {
    const destinations = [...fetched.values()].map((result) => path.resolve(result.src).toLowerCase());
    assert.equal(new Set(destinations).size, cases.length);
  });
  check('a relative clone-root override is resolved to a durable absolute source path', () => {
    const before = process.cwd();
    process.chdir(tmp);
    try {
      const result = fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'relative/root'), {
        resolvedSha: branchSha,
        cloneRoot: 'relative-clones',
        repoUrl,
        runner: fetchRunner,
      });
      assert.equal(path.isAbsolute(result.src), true);
      assert.equal(path.resolve(result.src).startsWith(path.join(tmp, 'relative-clones')), true);
    } finally {
      process.chdir(before);
    }
  });
  check('ref fetches bypass opensrc entirely', () => {
    assert.equal(fetchCalls.some((call) => call.cmd === 'opensrc'), false);
  });
  check('default Git fallback never deletes an unrelated existing clone-root child', () => {
    const fallbackRoot = path.join(tmp, 'default-fallback');
    const sentinel = path.join(fallbackRoot, 'acme__widget');
    fs.mkdirSync(sentinel, { recursive: true });
    fs.writeFileSync(path.join(sentinel, 'keep.txt'), 'keep\n');
    const gitRunner = makeRunner();
    const fallbackRunner = (cmd, args, options) => (
      cmd === 'opensrc' ? null : gitRunner(cmd, args, options)
    );
    const result = fetchSource(parseSpec('acme/widget'), {
      cloneRoot: fallbackRoot,
      repoUrl,
      runner: fallbackRunner,
    });
    assert.equal(fs.readFileSync(path.join(sentinel, 'keep.txt'), 'utf8').trim(), 'keep');
    assert.equal(result.sha, rawSha);
    assert.equal(result.via, 'git-clone');
  });
  check('a stale opensrc checkout is replaced by an exact resolved-SHA checkout', () => {
    const exactRoot = path.join(tmp, 'stale-opensrc');
    const gitRunner = makeRunner();
    const runner = (cmd, args, options) => {
      if (cmd === 'opensrc' && args[0] === 'list') return 'acme/widget';
      if (cmd === 'opensrc' && args[0] === 'path') return source;
      return gitRunner(cmd, args, options);
    };
    const result = fetchSource(parseSpec('acme/widget'), {
      resolvedSha: branchSha,
      cloneRoot: exactRoot,
      repoUrl,
      runner,
    });
    assert.equal(result.sha, branchSha);
    assert.notEqual(path.resolve(result.src), path.resolve(source));
    assert.equal(fs.readFileSync(path.join(result.src, 'state.txt'), 'utf8').trim(), 'branch');
  });
  check('an exact ref destination is reused only when HEAD matches', () => {
    const initial = fetched.get('branch');
    const cloneOrFetchBefore = fetchCalls.filter((call) => ['clone', 'fetch'].includes(gitSubcommand(call))).length;
    const again = fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'feature/perf'), {
      resolvedSha: branchSha,
      cloneRoot,
      repoUrl,
      runner: fetchRunner,
    });
    const cloneOrFetchAfter = fetchCalls.filter((call) => ['clone', 'fetch'].includes(gitSubcommand(call))).length;
    assert.equal(again.src, initial.src);
    assert.equal(again.sha, branchSha);
    assert.equal(again.cacheHit, true);
    assert.equal(cloneOrFetchAfter, cloneOrFetchBefore);
  });
  check('a matching HEAD with modified tracked files is rejected, not reused', () => {
    const initial = fetched.get('branch');
    const statePath = path.join(initial.src, 'state.txt');
    fs.writeFileSync(statePath, 'locally modified\n');
    try {
      assert.throws(
        () => fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'feature/perf'), {
          resolvedSha: branchSha,
          cloneRoot,
          repoUrl,
          runner: fetchRunner,
        }),
        /(?:immutable|modified|collision)/i,
      );
      assert.equal(fs.readFileSync(statePath, 'utf8').trim(), 'locally modified');
    } finally {
      fetchRunner('git', ['checkout', '--', 'state.txt'], { cwd: initial.src });
    }
  });
  check('graphify-owned untracked output does not invalidate an exact checkout', () => {
    const initial = fetched.get('branch');
    const graphDir = path.join(initial.src, '.graphify');
    fs.mkdirSync(graphDir, { recursive: true });
    fs.writeFileSync(path.join(graphDir, 'probe.json'), '{}\n');
    const again = fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'feature/perf'), {
      resolvedSha: branchSha,
      cloneRoot,
      repoUrl,
      runner: fetchRunner,
    });
    assert.equal(again.cacheHit, true);
  });
  check('unexpected untracked source files invalidate an exact checkout', () => {
    const initial = fetched.get('branch');
    const extra = path.join(initial.src, 'unexpected.js');
    fs.writeFileSync(extra, 'export default 1;\n');
    try {
      assert.throws(
        () => fetchSource(applyRequestedRef(parseSpec('acme/widget'), 'feature/perf'), {
          resolvedSha: branchSha,
          cloneRoot,
          repoUrl,
          runner: fetchRunner,
        }),
        /(?:unexpected|worktree|immutable|collision)/i,
      );
    } finally {
      fs.rmSync(extra);
    }
  });
  check('a populated exact-ref destination with the wrong HEAD is never overwritten', () => {
    const dest = path.join(tmp, 'mismatch');
    const first = checkoutExactGitRef({ url: repoUrl, dest, sha: tagSha, runner: fetchRunner });
    assert.equal(first.sha, tagSha);
    assert.throws(
      () => checkoutExactGitRef({ url: repoUrl, dest, sha: branchSha, runner: fetchRunner }),
      /(?:mismatch|expected|already exists|refus)/i,
    );
    assert.equal(fetchRunner('git', ['rev-parse', 'HEAD'], { cwd: dest }), tagSha);
    assert.equal(fs.readFileSync(path.join(dest, 'state.txt'), 'utf8').trim(), 'tag');
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`repo-recon refs: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL  ${failure}`);
process.exit(failures.length ? 1 : 0);
