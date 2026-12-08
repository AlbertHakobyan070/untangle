#!/usr/bin/env node
/**
 * diff-graphs — the set arithmetic, and the three ways it silently lies.
 *
 * Everything here is built from fixtures on disk (§4: "write its test suite
 * from fixtures, not from live fetches"), so the suite is hermetic and every
 * run passes --offline.
 *
 * The three traps each have a mutation that makes the tool look fine:
 *
 *   line-keyed ids  drop the re-keying and a whitespace change at the top of a
 *                   file reports every docstring below it as removed+added.
 *                   Measured on real graphs: 33% of aiq's nodes.
 *   absolute paths  drop the normalisation and two checkouts of one repo share
 *                   no path at all, so every node reads as moved.
 *   graph digest    drop the check and a rebuilt cache directory is diffed as
 *                   though it were the commit recon described.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normaliseCompareFiles } from '../bin/_compare-files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '..', 'bin', 'diff-graphs.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-diff-'));

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

/**
 * A run directory in the shape repo-recon writes: recon.json pointing at a
 * graph.json that lives outside it, with the digest that ties the two together.
 */
function makeRun(name, opts) {
  const {
    sha, nodes, links = [], communities = [],
    root = `A:/cache/clones/${name}`, absolute = false,
    repo = { owner: 'acme', name: 'widget' },
    via = 'git-ref', requestedRef = null,
    digest = 'correct',
    engineVersion = '1.1.0', adapterVersion = 'graphify-git/1',
  } = opts;

  const dir = path.join(tmp, name);
  const graphDir = path.join(tmp, `${name}-graph`);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(graphDir, { recursive: true });

  const graph = {
    directed: false,
    graph: { provenance: { source_hash: sha, adapter_version: adapterVersion } },
    nodes: nodes.map((n) => ({
      id: n.id,
      label: n.label,
      file_type: 'code',
      source_file: n.file ? (absolute ? `${root}/${n.file}` : n.file) : '',
      source_location: n.line ? `L${n.line}` : '',
      community: n.community ?? 0,
      community_name: n.communityName ?? 'core',
    })),
    links: links.map((l) => ({
      source: l[0], target: l[1], relation: l[2],
      confidence: 'EXTRACTED', weight: 1,
    })),
  };
  const graphFile = path.join(graphDir, 'graph.json');
  const text = JSON.stringify(graph);
  fs.writeFileSync(graphFile, text);
  const real = createHash('sha256').update(Buffer.from(text)).digest('hex');

  fs.writeFileSync(path.join(dir, 'recon.json'), JSON.stringify({
    schema_version: '1.0', engine_version: engineVersion,
    spec: { resolved: `github:${repo.owner}/${repo.name}`, resolved_sha: sha, requested_ref: requestedRef },
    repo, source: { path: root, via, sha, cache_hit: false },
    graph: {
      nodes: nodes.length, edges: links.length,
      graph_json_path: graphFile.replace(/\\/g, '/'),
      graph_json_sha256: digest === 'correct' ? real : (digest === 'none' ? undefined : 'f'.repeat(64)),
      communities,
    },
    code_files: nodes.filter((n) => n.file).map((n) => n.file),
  }, null, 2));
  return dir;
}

const run = (...a) => spawnSync(process.execPath, [TOOL, ...a], { encoding: 'utf8' });
let outN = 0;
function diffOf(baseDir, headDir, extra = []) {
  const out = path.join(tmp, `diff-${++outN}.json`);
  const r = run(baseDir, headDir, '-o', out, '--offline', ...extra);
  return { r, out, json: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
}

// ── 1. plain set arithmetic ─────────────────────────────────────────────────
{
  const base = makeRun('a-base', {
    sha: 'a'.repeat(40),
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 12 },
      { id: 'api_old', label: 'old.py', file: 'api/old.py', line: 1 },
    ],
    links: [['api_main', 'api_main_serve', 'contains'], ['api_main', 'api_old', 'imports']],
  });
  const head = makeRun('a-head', {
    sha: 'b'.repeat(40),
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 12 },
      { id: 'api_new', label: 'new.py', file: 'api/new.py', line: 1 },
    ],
    links: [['api_main', 'api_main_serve', 'contains'], ['api_main', 'api_new', 'imports']],
  });
  const { r, json } = diffOf(base, head);
  check('the tool runs and writes a diff', () => assert.equal(r.status, 0, r.stderr));
  check('an added node is reported once, with its path', () => {
    assert.equal(json.nodes.added.length, 1);
    assert.equal(json.nodes.added[0].id, 'api_new');
    assert.equal(json.nodes.added[0].path, 'api/new.py');
  });
  check('a removed node is reported once', () => {
    assert.equal(json.nodes.removed.length, 1);
    assert.equal(json.nodes.removed[0].id, 'api_old');
  });
  check('unchanged nodes are kept, not churned', () => assert.equal(json.nodes.kept, 2));
  check('edges diff on (from, to, relation)', () => {
    assert.equal(json.edges.added.length, 1);
    assert.equal(json.edges.removed.length, 1);
    assert.equal(json.edges.kept, 1);
  });
  check('an edge lost with its endpoint says so', () =>
    assert.equal(json.edges.removed[0].reason, 'endpoint changed'));
  check('the kernel reports the invariant core, not just a count', () => {
    assert.equal(json.kernel.nodes, 2);
    assert.equal(json.kernel.edges, 1);
    // union = 4 nodes, intersection = 2
    assert.equal(json.kernel.node_jaccard, 0.5);
    assert.equal(json.kernel.share_of_base, 0.6667);
  });
  check('both shas are recorded', () => {
    assert.equal(json.base.sha, 'a'.repeat(40));
    assert.equal(json.head.sha, 'b'.repeat(40));
  });

  // An edge that vanishes while both ends survive is a different fact.
  const head2 = makeRun('a-head2', {
    sha: 'c'.repeat(40),
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 12 },
      { id: 'api_old', label: 'old.py', file: 'api/old.py', line: 1 },
    ],
    links: [['api_main', 'api_main_serve', 'contains']],
  });
  const d2 = diffOf(base, head2).json;
  check('an edge lost while both ends survive is "relation changed"', () => {
    assert.equal(d2.edges.removed.length, 1);
    assert.equal(d2.edges.removed[0].reason, 'relation changed');
  });
}

// ── 2. THE LINE-NUMBER TRAP ─────────────────────────────────────────────────
// graphify keys docstring nodes <stem>_rationale_<line>. Insert one import and
// every one of them below it gets a new id for text that never changed.
{
  const doc = (line) => ({
    id: `api_main_rationale_${line}`, label: 'Serve the API.', file: 'api/main.py', line,
  });
  const base = makeRun('b-base', {
    sha: 'a'.repeat(40),
    nodes: [{ id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 }, doc(10), { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 11 }],
    links: [['api_main', 'api_main_rationale_10', 'contains']],
  });
  const head = makeRun('b-head', {
    sha: 'b'.repeat(40),
    // one import added at the top: everything shifts down 15 lines, nothing changed
    nodes: [{ id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 }, doc(25), { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 26 }],
    links: [['api_main', 'api_main_rationale_25', 'contains']],
  });
  const { json } = diffOf(base, head);
  check('a pure line shift produces NO node churn', () => {
    assert.deepEqual(json.nodes.added.map((x) => x.id), []);
    assert.deepEqual(json.nodes.removed.map((x) => x.id), []);
    assert.equal(json.nodes.kept, 3);
  });
  check('a pure line shift produces NO edge churn', () => {
    assert.equal(json.edges.added.length, 0);
    assert.equal(json.edges.removed.length, 0);
    assert.equal(json.edges.kept, 1);
  });
  check('line-keyed nodes are counted so a reader can audit the keying', () => {
    assert.equal(json.identity.line_keyed_nodes.base, 1);
    assert.equal(json.identity.line_keyed_nodes.head, 1);
  });
  check('rationale nodes are separable from structural ones', () => {
    assert.equal(json.nodes.by_kind.rationale.kept, 1);
    assert.equal(json.nodes.by_kind.structural.kept, 2);
  });

  // ...but an actual docstring EDIT must still register.
  const edited = makeRun('b-edited', {
    sha: 'c'.repeat(40),
    nodes: [{ id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 }, { id: 'api_main_rationale_25', label: 'Serve the API over HTTP/2.', file: 'api/main.py', line: 25 }, { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 26 }],
    links: [['api_main', 'api_main_rationale_25', 'contains']],
  });
  const e = diffOf(base, edited).json;
  check('editing the docstring text IS reported', () => {
    assert.equal(e.nodes.added.length, 1);
    assert.equal(e.nodes.removed.length, 1);
    assert.equal(e.nodes.added[0].kind, 'rationale');
  });

  // A symbol genuinely named foo_2 must NOT be re-keyed by content, or two
  // same-named constants collapse together and a real change disappears.
  const cBase = makeRun('b-const-base', {
    sha: 'd'.repeat(40),
    nodes: [
      { id: 'mod_seed_1', label: 'SEED', file: 'mod.py', line: 47 },
      { id: 'mod_seed_2', label: 'SEED', file: 'mod.py', line: 60 },
    ],
  });
  const cHead = makeRun('b-const-head', {
    sha: 'e'.repeat(40),
    nodes: [
      { id: 'mod_seed_1', label: 'SEED', file: 'mod.py', line: 47 },
      { id: 'mod_seed_3', label: 'SEED', file: 'mod.py', line: 60 },
    ],
  });
  const c = diffOf(cBase, cHead).json;
  check('a digit-suffixed id whose number is not its line stays id-keyed', () => {
    assert.equal(c.identity.line_keyed_nodes.base, 0, 'these are constants, not line-keyed nodes');
    assert.equal(c.nodes.added.length, 1);
    assert.equal(c.nodes.removed.length, 1);
  });
}

// ── 3. THE PATH TRAP ────────────────────────────────────────────────────────
// --ref runs land in SHA-specific directories, so two absolute-path recons of
// one repo share no prefix. Without normalisation everything reads as moved.
{
  const nodes = [
    { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
    { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 12 },
  ];
  const base = makeRun('c-base', {
    sha: 'a'.repeat(40), nodes, absolute: true, via: 'opensrc',
    root: 'C:/Users/x/.opensrc/repos/github.com/acme/widget/aaaaaaa',
  });
  const head = makeRun('c-head', {
    sha: 'b'.repeat(40),
    nodes: [...nodes, { id: 'api_new', label: 'new.py', file: 'api/new.py', line: 1 }],
    absolute: true, via: 'opensrc',
    root: 'C:/Users/x/.opensrc/repos/github.com/acme/widget/bbbbbbb',
  });
  const { r, json } = diffOf(base, head);
  check('two absolute checkouts of one repo do not churn the shared nodes', () => {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(json.nodes.removed.length, 0);
    assert.equal(json.nodes.kept, 2);
  });
  check('the checkout root is identified and recorded', () => {
    assert.equal(json.identity.paths.base.mode, 'absolute');
    assert.equal(json.identity.paths.base.stripped_prefix,
      'C:/Users/x/.opensrc/repos/github.com/acme/widget/aaaaaaa/');
  });
  // This is the assertion that matters. Node ids never contained the checkout
  // prefix, so un-normalised paths do NOT move the node sets — they corrupt the
  // one field step 3 joins on, and the churn projection silently matches
  // nothing for every component.
  check('a reported path is repo-relative, which is what project-diff joins on', () => {
    assert.equal(json.nodes.added.length, 1);
    assert.equal(json.nodes.added[0].path, 'api/new.py');
  });
  check('NO path anywhere in the diff is absolute', () => {
    const absolute = [];
    const walk = (value, at) => {
      if (typeof value === 'string') {
        const key = at.split('.').pop();
        if (/(^|_)path$/.test(key) && /^[A-Za-z]:\//.test(value)) absolute.push(`${at} = ${value}`);
      } else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${at}[${i}]`));
      else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, `${at}.${k}`);
    };
    walk(json.nodes, 'nodes');
    walk(json.edges, 'edges');
    assert.deepEqual(absolute, []);
  });

  // The junction: recon says C:/Users/…/.opensrc, the graph says A:/opensrc-cache.
  const j = makeRun('c-junction', {
    sha: 'c'.repeat(40), nodes, absolute: true, via: 'opensrc',
    root: 'A:/opensrc-cache/repos/github.com/acme/widget/aaaaaaa',
  });
  const jr = JSON.parse(fs.readFileSync(path.join(j, 'recon.json'), 'utf8'));
  jr.source.path = 'C:/Users/x/.opensrc/repos/github.com/acme/widget/aaaaaaa';
  fs.writeFileSync(path.join(j, 'recon.json'), JSON.stringify(jr));
  const dj = diffOf(j, base);
  check('the cache junction does not defeat normalisation', () => {
    assert.equal(dj.r.status, 0, dj.r.stderr);
    assert.equal(dj.json.nodes.kept, 2);
  });

  // Mixed: an old opensrc recon against a new --ref one.
  const rel = makeRun('c-rel', { sha: 'd'.repeat(40), nodes, absolute: false, root: 'A:/cache/clones/w' });
  const dm = diffOf(base, rel);
  check('an absolute run diffs cleanly against a relative one', () => {
    assert.equal(dm.r.status, 0, dm.r.stderr);
    assert.equal(dm.json.nodes.kept, 2);
    assert.equal(dm.json.identity.paths.head.mode, 'relative');
  });
}

// ── 4. integrity and refusals ───────────────────────────────────────────────
{
  const good = makeRun('d-good', { sha: 'a'.repeat(40), nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }] });
  const bad = makeRun('d-bad', { sha: 'b'.repeat(40), nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }], digest: 'wrong' });
  const r1 = run(good, bad, '-o', path.join(tmp, 'x.json'), '--offline');
  check('a graph that does not match its recorded digest is fatal', () => {
    assert.equal(r1.status, 1);
    assert.match(r1.stderr, /rebuilt at another commit/);
  });

  const nodigest = makeRun('d-nodigest', { sha: 'c'.repeat(40), nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }], digest: 'none' });
  const d2 = diffOf(good, nodigest);
  check('an older recon without a digest still runs', () => assert.equal(d2.r.status, 0, d2.r.stderr));
  check('but says the graph could not be verified', () => {
    assert.equal(d2.json.head.graph_verified, false);
    assert.match(d2.r.stderr, /could not be verified/);
  });

  const other = makeRun('d-other', {
    sha: 'd'.repeat(40), repo: { owner: 'other', name: 'thing' },
    nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }],
  });
  const r3 = run(good, other, '-o', path.join(tmp, 'y.json'), '--offline');
  check('diffing two different repositories is refused', () => {
    assert.equal(r3.status, 1);
    assert.match(r3.stderr, /different repositories/);
  });

  const gone = makeRun('d-gone', { sha: 'e'.repeat(40), nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }] });
  const goneRecon = JSON.parse(fs.readFileSync(path.join(gone, 'recon.json'), 'utf8'));
  fs.rmSync(goneRecon.graph.graph_json_path);
  const r4 = run(good, gone, '-o', path.join(tmp, 'z.json'), '--offline');
  check('an evicted graph names the file and says how to recover', () => {
    assert.equal(r4.status, 1);
    assert.match(r4.stderr, /no longer on disk/);
    assert.match(r4.stderr, /--graph-head/);
  });
}

// ── 5. communities ──────────────────────────────────────────────────────────
// Community integers are reassigned on every clustering run and the labels are
// generated, so matching is by file-set overlap.
{
  const nodes = [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }];
  const base = makeRun('e-base', {
    sha: 'a'.repeat(40), nodes,
    communities: [
      { id: 0, label: 'auth-layer', size: 4, files: ['a.py', 'b.py', 'c.py', 'd.py'] },
      { id: 1, label: 'legacy-import', size: 2, files: ['old1.py', 'old2.py'] },
      { id: 2, label: 'Community 7', size: 2, files: ['m.py', 'n.py'] },
    ],
  });
  const head = makeRun('e-head', {
    sha: 'b'.repeat(40), nodes,
    communities: [
      // same files, new integer id, new generated label => renamed, not churned
      { id: 5, label: 'identity-layer', size: 4, files: ['a.py', 'b.py', 'c.py', 'd.py'] },
      { id: 6, label: 'billing', size: 2, files: ['bill1.py', 'bill2.py'] },
      { id: 7, label: 'Community 3', size: 2, files: ['m.py', 'n.py'] },
    ],
  });
  const { json } = diffOf(base, head);
  check('a community whose files survive is matched, not churned', () =>
    assert.equal(json.communities.matched, 2));
  check('a re-labelled community is reported as renamed', () => {
    assert.equal(json.communities.renamed.length, 1);
    assert.equal(json.communities.renamed[0].from, 'auth-layer');
    assert.equal(json.communities.renamed[0].to, 'identity-layer');
    assert.equal(json.communities.renamed[0].overlap, 1);
  });
  check('a generated "Community N" label is not reported as a rename', () =>
    assert.ok(!json.communities.renamed.some((x) => /Community \d/.test(x.from + x.to)),
      JSON.stringify(json.communities.renamed)));
  check('a genuinely new community is added and a gone one removed', () => {
    assert.deepEqual(json.communities.added.map((c) => c.label), ['billing']);
    assert.deepEqual(json.communities.removed.map((c) => c.label), ['legacy-import']);
  });
}

// ── 6. the gh compare lane ──────────────────────────────────────────────────
{
  const base = makeRun('f-base', { sha: 'a'.repeat(40), nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }] });
  const head = makeRun('f-head', { sha: 'b'.repeat(40), nodes: [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }] });
  const { r, json } = diffOf(base, head);
  check('--offline still produces a diff', () => assert.equal(r.status, 0, r.stderr));
  check('and says why the changed-file list is empty', () => {
    assert.deepEqual(json.files.changed, []);
    assert.match(json.files.source, /--offline/);
  });
  check('graph structure and file changes are kept as separate facts', () => {
    assert.ok('changed' in json.files);
    assert.ok('commits_between' in json.files);
  });
  check('an unavailable compare is explicitly incomplete and fabricates no renames', () => {
    assert.deepEqual(json.files.renamed, []);
    assert.equal(json.files.complete, false);
    assert.equal(json.files.truncated, null);
  });
}

// ── 6a. GitHub file-level rename evidence ───────────────────────────────────
// Keep this fixture-only. The live endpoint is how the contract was discovered,
// not something the regression suite should depend on.
{
  const evidence = normaliseCompareFiles([
    {
      filename: 'src/new name.py', previous_filename: 'legacy\\old name.py', status: 'renamed',
      additions: 7, deletions: 3, changes: 10,
    },
    { filename: 'src/stable.py', status: 'modified', additions: 0, deletions: 0, changes: 0 },
  ]);
  check('a renamed file retains the authoritative old-to-new path pair', () => {
    assert.deepEqual(evidence.renamed, [{
      from: 'legacy\\old name.py', to: 'src/new name.py', status: 'renamed',
      additions: 7, deletions: 3, changes: 10,
    }]);
    assert.deepEqual(evidence.changed[0].rename, { previous_path: 'legacy\\old name.py' });
  });
  check('ordinary changed-file fields remain present, including zero counts', () => {
    assert.deepEqual(evidence.changed[1], {
      path: 'src/stable.py', status: 'modified', additions: 0, deletions: 0, changes: 0,
    });
  });
  check('no numeric similarity is invented from additions and deletions', () => {
    assert.equal('similarity' in evidence.renamed[0], false);
    assert.equal('similarity_percent' in evidence.renamed[0], false);
  });
  check('a malformed renamed row stays explicit instead of guessing its old path', () => {
    const malformed = normaliseCompareFiles([{ filename: 'new.py', status: 'renamed' }]);
    assert.deepEqual(malformed.changed[0].rename, { previous_path: null });
    assert.equal(malformed.renamed[0].from, null);
    assert.equal(malformed.renamed[0].to, 'new.py');
  });
  check('a compare payload with no files array is incomplete rather than an empty success', () => {
    for (const input of [undefined, null, {}]) {
      const absent = normaliseCompareFiles(input);
      assert.deepEqual(absent.changed, []);
      assert.equal(absent.truncated, null);
      assert.equal(absent.complete, false);
    }
    const empty = normaliseCompareFiles([]);
    assert.equal(empty.truncated, false);
    assert.equal(empty.complete, true);
  });
  check('malformed entries are omitted and make the file lane incomplete', () => {
    for (const input of [
      [null],
      [{}],
      [{ filename: '', status: 'modified' }],
      [{ filename: 'x', status: '' }],
    ]) {
      const malformed = normaliseCompareFiles(input);
      assert.deepEqual(malformed.changed, []);
      assert.deepEqual(malformed.renamed, []);
      assert.equal(malformed.truncated, false);
      assert.equal(malformed.complete, false);
    }
  });
  check('a future row carrying previous_filename keeps it neutrally under another status', () => {
    const future = normaliseCompareFiles([{
      filename: 'copy.py', previous_filename: 'source.py', status: 'copied',
    }]);
    assert.equal('rename' in future.changed[0], false);
    assert.equal(future.changed[0].previous_path, 'source.py');
    assert.deepEqual(future.renamed, []);
  });

  const rows = Array.from({ length: 300 }, (_, i) => ({
    filename: `f/${i}.py`, status: 'modified', additions: 1, deletions: 0, changes: 1,
  }));
  rows[299] = {
    filename: 'f/new.py', previous_filename: 'f/old.py', status: 'renamed',
    additions: 1, deletions: 1, changes: 2,
  };
  check('299 compare rows are complete while 300 are conservatively marked truncated', () => {
    assert.equal(normaliseCompareFiles(rows.slice(0, 299)).complete, true);
    assert.equal(normaliseCompareFiles(rows.slice(0, 299)).truncated, false);
    assert.equal(normaliseCompareFiles(rows).complete, false);
    assert.equal(normaliseCompareFiles(rows).truncated, true);
  });
  check('rename evidence at the 300-file boundary is retained', () => {
    const capped = normaliseCompareFiles(rows);
    assert.equal(capped.changed.length, 300);
    assert.deepEqual(capped.renamed.map(({ from, to }) => ({ from, to })),
      [{ from: 'f/old.py', to: 'f/new.py' }]);
  });
}

// ── 6b. the production gh lane ─────────────────────────────────────────────
// Exercise the production success and schema-failure lanes without depending
// on a signed-in GitHub session. A tiny fake `gh` is first on PATH and emits a
// fixture selected by the test. Windows cannot execute a shebang-only shim, so
// the pure mapper and source-wiring assertions remain its portable coverage.
{
  check('the successful gh lane carries rename evidence and rejects malformed payloads', () => {
    if (process.platform === 'win32') return;
    const base = makeRun('gh-base', {
      sha: '1'.repeat(40),
      nodes: [{ id: 'old', label: 'old.py', file: 'old.py', line: 1 }],
    });
    const head = makeRun('gh-head', {
      sha: '2'.repeat(40),
      nodes: [{ id: 'new', label: 'new.py', file: 'new.py', line: 1 }],
    });
    const bin = path.join(tmp, 'fake-gh-bin');
    const fixture = path.join(tmp, 'gh-compare.json');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gh'),
      `#!/usr/bin/env node\nprocess.stdout.write(require('node:fs').readFileSync(process.env.GB_RUN_GH_FIXTURE, 'utf8'));\n`);
    fs.chmodSync(path.join(bin, 'gh'), 0o755);

    const invoke = (payload) => {
      fs.writeFileSync(fixture, JSON.stringify(payload));
      const out = path.join(tmp, `gh-diff-${++outN}.json`);
      const result = spawnSync(process.execPath,
        [TOOL, base, head, '-o', out, '--require-compare'], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
            GB_RUN_GH_FIXTURE: fixture,
          },
        });
      return { result, json: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
    };

    const good = invoke({
      total_commits: 3,
      files: [{
        filename: 'new.py', previous_filename: 'old.py', status: 'renamed',
        additions: 2, deletions: 1, changes: 3,
      }],
    });
    assert.equal(good.result.status, 0, good.result.stderr);
    assert.deepEqual(good.json.files.renamed.map(({ from, to }) => ({ from, to })),
      [{ from: 'old.py', to: 'new.py' }]);
    assert.deepEqual(good.json.nodes.added.map((node) => node.id), ['new']);
    assert.deepEqual(good.json.nodes.removed.map((node) => node.id), ['old']);
    assert.equal('moved' in good.json.nodes, false);

    for (const badPayload of [
      null,
      [],
      'not an object',
      7,
      {},
      { files: [null] },
      { files: [{}] },
      { files: [{ filename: '', status: 'modified' }] },
      { files: [{ filename: 'x', status: '' }] },
    ]) {
      const bad = invoke(badPayload);
      assert.equal(bad.result.status, 1, bad.result.stderr);
      assert.match(bad.result.stderr, /invalid files array/);
      assert.equal(bad.json, null);
    }
  });
}

// ── 6c. the analyser version ────────────────────────────────────────────────
// graphify itself is deterministic — two runs over one tree are byte-identical,
// community partitions included. What is NOT comparable is two runs from
// different ENGINE versions, and recons on this machine already span 1.0.0
// (no adapter recorded) and 1.1.0 (graphify-git/1). That difference is
// indistinguishable from churn once it reaches the map.
{
  const nodes = [{ id: 'x', label: 'x.py', file: 'x.py', line: 1 }];
  const base = makeRun('g-base', { sha: 'a'.repeat(40), nodes, engineVersion: '1.0.0', adapterVersion: null });
  const head = makeRun('g-head', { sha: 'b'.repeat(40), nodes, engineVersion: '1.1.0' });

  const same = diffOf(makeRun('g-s1', { sha: 'c'.repeat(40), nodes }), makeRun('g-s2', { sha: 'd'.repeat(40), nodes }));
  check('matching analyser versions are recorded as matching', () => {
    assert.equal(same.json.identity.engine.match, true);
    assert.equal(same.json.identity.engine.note, null);
    assert.doesNotMatch(same.r.stderr, /WARNING/);
  });

  const mixed = diffOf(base, head);
  check('a version mismatch still produces a diff', () => assert.equal(mixed.r.status, 0, mixed.r.stderr));
  check('but it is recorded in the payload, not just printed', () => {
    assert.equal(mixed.json.identity.engine.match, false);
    assert.match(mixed.json.identity.engine.note, /analyser changing rather than the repo/);
    assert.equal(mixed.json.identity.engine.base.engine_version, '1.0.0');
    assert.equal(mixed.json.identity.engine.head.adapter_version, 'graphify-git/1');
  });
  check('and warned about loudly', () => assert.match(mixed.r.stderr, /WARNING/));

  const strict = run(base, head, '-o', path.join(tmp, 'eng.json'), '--offline', '--require-same-engine');
  check('--require-same-engine makes it fatal for a caller that needs certainty', () => {
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /different analyser versions/);
  });
}

// ── 7. the source itself ────────────────────────────────────────────────────
{
  const src = fs.readFileSync(TOOL, 'utf8');
  check('no LLM or network call hides in the set arithmetic', () => {
    assert.doesNotMatch(src, /fetch\(|https?:\/\/[^\s)"']*\/v1\//);
  });
  check('a rename is not silently repaired into a move', () => {
    assert.doesNotMatch(src, /\bmoved\b\s*[:=]/);
  });
  check('the successful gh JSON lane wires the normalised file evidence into the final diff', () => {
    assert.match(src, /const evidence = normaliseCompareFiles\(compareFiles\)/);
    assert.match(src, /return \{\s*\.\.\.evidence,\s*commits_between:/);
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`diff-graphs: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);
