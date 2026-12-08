#!/usr/bin/env node
/**
 * wl-fingerprint — the spike that reopened "graph kernel intersection".
 *
 * Everything here is fixture-built and hermetic, like the diff-graphs suite.
 * The assertions are grouped around the four things that could make this tool
 * dishonest rather than merely wrong:
 *
 *   guessing        it must decline on an ambiguous bucket, not pick one. A
 *                   wrong "this was renamed to that" is worse than silence,
 *                   because a reader cannot audit it without the graph.
 *   contamination   the output is a hints block. If a diff fact ever appears in
 *                   it, or diff-graphs ever grows a `moved` field, §4's "a
 *                   rename is a new identity" has quietly been repealed.
 *   drift           the loader is copied from diff-graphs.mjs. Both copies are
 *                   run over one fixture and must agree on the stable keys.
 *   Trap 28         fingerprints built from line-keyed ids would move a third
 *                   of the graph when an import is added at the top of a file.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.resolve(HERE, '..', 'bin', 'wl-fingerprint.mjs');
const DIFF = path.resolve(HERE, '..', 'bin', 'diff-graphs.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-wl-'));

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}

/** A run directory in the shape repo-recon writes (mirrors diff-graphs.test). */
function makeRun(name, { sha, nodes, links = [], root = `A:/cache/clones/${name}`, absolute = false }) {
  const dir = path.join(tmp, name);
  const graphDir = path.join(tmp, `${name}-graph`);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(graphDir, { recursive: true });
  const graph = {
    directed: false,
    graph: { provenance: { source_hash: sha, adapter_version: 'graphify-git/1' } },
    nodes: nodes.map((n) => ({
      id: n.id, label: n.label, file_type: n.file_type ?? 'code',
      source_file: n.file ? (absolute ? `${root}/${n.file}` : n.file) : '',
      source_location: n.line ? `L${n.line}` : '',
      community: 0, community_name: 'core',
    })),
    links: links.map((l) => ({ source: l[0], target: l[1], relation: l[2], confidence: 'EXTRACTED', weight: 1 })),
  };
  const graphFile = path.join(graphDir, 'graph.json');
  const text = JSON.stringify(graph);
  fs.writeFileSync(graphFile, text);
  fs.writeFileSync(path.join(dir, 'recon.json'), JSON.stringify({
    schema_version: '1.0', engine_version: '1.1.0',
    spec: { resolved: 'github:acme/widget', resolved_sha: sha },
    repo: { owner: 'acme', name: 'widget' },
    source: { path: root, via: 'git-ref', sha },
    graph: {
      nodes: nodes.length, edges: links.length,
      graph_json_path: graphFile.replace(/\\/g, '/'),
      graph_json_sha256: createHash('sha256').update(Buffer.from(text)).digest('hex'),
      communities: [],
    },
  }, null, 2));
  return dir;
}

let outN = 0;
const run = (...a) => spawnSync(process.execPath, [TOOL, ...a], { encoding: 'utf8' });
function pairOf(baseDir, headDir, extra = []) {
  const out = path.join(tmp, `hints-${++outN}.json`);
  const r = run('pair', baseDir, headDir, '-o', out, ...extra);
  return { r, out, json: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null };
}
const candidates = (json) => json.hints.moved_candidates;

// A small app: one module containing two functions, each calling a shared util.
const app = (serveId, extra = []) => ({
  nodes: [
    { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
    { id: serveId, label: 'serve()', file: 'api/main.py', line: 12 },
    { id: 'api_main_boot', label: 'boot()', file: 'api/main.py', line: 40 },
    { id: 'util_log', label: 'log.py', file: 'util/log.py', line: 1 },
    { id: 'util_log_write', label: 'write()', file: 'util/log.py', line: 5 },
    ...extra,
  ],
  links: [
    ['api_main', serveId, 'contains'],
    ['api_main', 'api_main_boot', 'contains'],
    ['util_log', 'util_log_write', 'contains'],
    [serveId, 'util_log_write', 'calls'],
  ],
});

// ── 1. it finds the rename the set arithmetic cannot ────────────────────────
{
  const base = makeRun('r-base', { sha: 'a'.repeat(40), ...app('api_main_serve') });
  const head = makeRun('r-head', { sha: 'b'.repeat(40), ...app('api_main_handle') });
  const { r, json } = pairOf(base, head);

  check('the tool runs and writes its hints', () => assert.equal(r.status, 0, r.stderr));
  check('the renamed symbol is offered as one candidate', () => {
    assert.equal(candidates(json).length, 1);
    assert.equal(candidates(json)[0].from.key, 'node:api_main_serve');
    assert.equal(candidates(json)[0].to.key, 'node:api_main_handle');
  });
  check('the candidate carries evidence the rule did not use', () => {
    const e = candidates(json)[0].evidence;
    assert.equal(e.same_path, true);
    assert.equal(e.same_kind, true);
    assert.equal(typeof e.label_overlap, 'number');
  });
  check('the anchors are the kernel, not the whole graph', () => {
    assert.equal(json.hints.anchors, 4);
    assert.equal(json.hints.removed, 1);
    assert.equal(json.hints.added, 1);
  });
  check('the run is deterministic', () => {
    const again = pairOf(base, head);
    assert.deepEqual(candidates(again.json), candidates(json));
  });
  check('an unambiguous pair is reported at the deepest round, not the shallowest', () => {
    // Nothing about this pair is ambiguous at any round, so a cascade running
    // low-to-high would label it round 1. High-first is what makes the recorded
    // round mean "the deepest round at which this match was still unique".
    assert.equal(candidates(json)[0].round, json.hints.rounds);
  });
}

// ── 1b. the fingerprint is a multiset, not a tuple ─────────────────────────
/**
 * graphify emits links in whatever order it found them, and two commits have no
 * obligation to agree on that order. If the neighbour list is hashed unsorted,
 * an identical neighbourhood listed in a different order fingerprints
 * differently and every candidate silently disappears.
 */
{
  const base = makeRun('o-base', { sha: '8'.repeat(40), ...app('api_main_serve') });
  const shuffled = app('api_main_handle');
  shuffled.links = shuffled.links.slice().reverse();
  const head = makeRun('o-head', { sha: '9'.repeat(40), ...shuffled });
  const { json } = pairOf(base, head);
  check('reordering the link list changes no fingerprint', () => {
    assert.equal(candidates(json).length, 1, JSON.stringify(json.hints.per_round));
    assert.equal(candidates(json)[0].to.key, 'node:api_main_handle');
  });
}

// ── 1c. an edge read upward is not an edge read downward ───────────────────
/**
 * Four candidates around one surviving node, differing only in which way the
 * `calls` runs. Drop the direction marker and all four collapse into one
 * bucket, which the rule then correctly refuses to pair: the visible symptom of
 * an undirected fingerprint is not a wrong answer but a silent loss of every
 * answer.
 */
{
  const wired = (caller, callee) => ({
    nodes: [
      { id: 'util_hub', label: 'hub.py', file: 'util/hub.py', line: 1 },
      { id: caller, label: 'caller()', file: 'api/a.py', line: 3 },
      { id: callee, label: 'callee()', file: 'api/b.py', line: 3 },
    ],
    links: [[caller, 'util_hub', 'calls'], ['util_hub', callee, 'calls']],
  });
  const base = makeRun('dir-base', { sha: 'a1'.repeat(20), ...wired('api_a_up', 'api_b_down') });
  const head = makeRun('dir-head', { sha: 'b1'.repeat(20), ...wired('api_a_over', 'api_b_under') });
  const { json } = pairOf(base, head);
  check('direction keeps a caller and a callee apart', () => {
    const got = candidates(json).map((c) => `${c.from.key}->${c.to.key}`).sort();
    assert.deepEqual(got, ['node:api_a_up->node:api_a_over', 'node:api_b_down->node:api_b_under']);
  });
}

// ── 1d. a duplicated link is one relation, not two ─────────────────────────
/**
 * graphify's graph declares itself `multigraph`, and a relation extracted twice
 * from one file appears twice in `links`. diff-graphs already dedupes on
 * (from, to, relation); the fingerprint must too, or the same neighbourhood
 * counted once on one side and twice on the other hashes differently and the
 * candidate silently vanishes.
 */
{
  const base = makeRun('dup-base', { sha: 'd1'.repeat(20), ...app('api_main_serve') });
  const doubled = app('api_main_handle');
  doubled.links = doubled.links.concat([['api_main_handle', 'util_log_write', 'calls']]);
  const head = makeRun('dup-head', { sha: 'e1'.repeat(20), ...doubled });
  const { json } = pairOf(base, head);
  check('a relation listed twice does not change the fingerprint', () => {
    assert.equal(candidates(json).length, 1, JSON.stringify(json.hints.per_round));
    assert.equal(candidates(json)[0].to.key, 'node:api_main_handle');
  });
}

// ── 1e. round 0 is not a match ─────────────────────────────────────────────
/**
 * At round 0 an unanchored node's colour is just its file_type and kind, so
 * every changed code node in the graph looks alike. If round 0 were offered to
 * the matcher, a lone removal and a lone addition with nothing whatsoever in
 * common would pair purely because both are code — and it would look like a
 * confident answer.
 */
{
  const shaped = (id, dir) => ({
    nodes: [
      { id: 'util_hub', label: 'hub.py', file: 'util/hub.py', line: 1 },
      { id: 'util_hub_run', label: 'run()', file: 'util/hub.py', line: 4 },
      { id, label: 'thing()', file: 'api/x.py', line: 9 },
    ],
    links: [
      ['util_hub', 'util_hub_run', 'contains'],
      dir === 'out' ? [id, 'util_hub_run', 'calls'] : ['util_hub', id, 'contains'],
    ],
  });
  const base = makeRun('z-base', { sha: 'f1'.repeat(20), ...shaped('api_x_gone', 'out') });
  const head = makeRun('z-head', { sha: '01'.repeat(20), ...shaped('api_x_fresh', 'in') });
  const { json } = pairOf(base, head);
  check('a lone removal and a lone addition with no shared structure do not pair', () => {
    assert.equal(json.hints.removed, 1);
    assert.equal(json.hints.added, 1);
    assert.equal(candidates(json).length, 0, JSON.stringify(candidates(json)));
  });
}

// ── 1f. the relation is part of the fingerprint, not just the direction ────
/**
 * Two candidates hanging off one surviving module, same direction, differing
 * only in whether the module `contains` them or `calls` them. Drop the relation
 * from the hash and a contained class is interchangeable with a called
 * function.
 */
{
  const wired = (a, b) => ({
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: a, label: 'inner()', file: 'api/main.py', line: 8 },
      { id: b, label: 'helper()', file: 'api/main.py', line: 20 },
    ],
    links: [['api_main', a, 'contains'], ['api_main', b, 'calls']],
  });
  const base = makeRun('rel-base', { sha: '11'.repeat(20), ...wired('api_main_held', 'api_main_used') });
  const head = makeRun('rel-head', { sha: '21'.repeat(20), ...wired('api_main_kept', 'api_main_run') });
  const { json } = pairOf(base, head);
  check('the relation keeps a contained node apart from a called one', () => {
    const got = candidates(json).map((c) => `${c.from.key}->${c.to.key}`).sort();
    assert.deepEqual(got, ['node:api_main_held->node:api_main_kept', 'node:api_main_used->node:api_main_run']);
  });
}

// ── 1g. a node's own colour survives into the next round ──────────────────
/**
 * Two candidates with byte-identical neighbourhoods that differ only in what
 * they themselves are: one lives in a code file, one in a doc file. If a round
 * hashes only the neighbours and forgets the node's own label, the two become
 * indistinguishable after the first iteration and both pairs are lost.
 */
{
  const kinds = (codeId, docId) => ({
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: codeId, label: 'thing()', file: 'api/main.py', line: 8, file_type: 'code' },
      { id: docId, label: 'thing', file: 'docs/thing.md', line: 8, file_type: 'doc' },
    ],
    links: [['api_main', codeId, 'contains'], ['api_main', docId, 'contains']],
  });
  const base = makeRun('own-base', { sha: '31'.repeat(20), ...kinds('api_main_code', 'docs_thing_doc') });
  const head = makeRun('own-head', { sha: '41'.repeat(20), ...kinds('api_main_codex', 'docs_thing_docx') });
  const { json } = pairOf(base, head);
  check('what a node is, not only what it touches, stays in its fingerprint', () => {
    const got = candidates(json).map((c) => `${c.from.key}->${c.to.key}`).sort();
    assert.deepEqual(got, ['node:api_main_code->node:api_main_codex', 'node:docs_thing_doc->node:docs_thing_docx']);
  });
}

// ── 2. it declines rather than guesses ──────────────────────────────────────
/**
 * Two siblings with identical structure, both renamed. Nothing in the graph can
 * say which became which, so the honest output is no candidate at all. This is
 * the assertion that stops the tool from becoming a plausible-sounding liar.
 */
{
  const twins = (a, b) => ({
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: a, label: 'one()', file: 'api/main.py', line: 10 },
      { id: b, label: 'two()', file: 'api/main.py', line: 20 },
      { id: 'util_log', label: 'log.py', file: 'util/log.py', line: 1 },
    ],
    links: [
      ['api_main', a, 'contains'], ['api_main', b, 'contains'],
      [a, 'util_log', 'calls'], [b, 'util_log', 'calls'],
    ],
  });
  const base = makeRun('t-base', { sha: 'c'.repeat(40), ...twins('api_main_one', 'api_main_two') });
  const head = makeRun('t-head', { sha: 'd'.repeat(40), ...twins('api_main_alpha', 'api_main_beta') });
  const { json } = pairOf(base, head);

  check('structurally identical siblings produce no candidate', () => {
    assert.equal(candidates(json).length, 0);
  });
  check('and the ambiguity is counted rather than hidden', () => {
    assert.ok(json.hints.per_round.some((r) => r.ambiguous > 0),
      `expected an ambiguous bucket, got ${JSON.stringify(json.hints.per_round)}`);
  });
}

// ── 3. anchoring on the kernel is what makes a candidate specific ───────────
/**
 * Two functions that differ ONLY in which surviving util they call. Anonymous
 * WL sees one shape twice; anchored WL sees two different neighbours, because
 * the neighbours are kept nodes pre-coloured with their own identity.
 */
{
  const shape = (id, callee) => ([
    { id, label: `${id}()`, file: 'api/main.py', line: 10 },
  ]);
  const build = (aId, bId) => ({
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: 'util_alpha', label: 'alpha()', file: 'util/a.py', line: 1 },
      { id: 'util_beta', label: 'beta()', file: 'util/b.py', line: 1 },
      ...shape(aId), ...shape(bId),
    ],
    links: [
      ['api_main', aId, 'contains'], ['api_main', bId, 'contains'],
      [aId, 'util_alpha', 'calls'], [bId, 'util_beta', 'calls'],
    ],
  });
  const base = makeRun('k-base', { sha: 'e'.repeat(40), ...build('api_main_first', 'api_main_second') });
  const head = makeRun('k-head', { sha: 'f'.repeat(40), ...build('api_main_uno', 'api_main_dos') });
  const { json } = pairOf(base, head);

  check('two same-shaped nodes are told apart by their surviving neighbours', () => {
    const got = candidates(json).map((c) => `${c.from.key}->${c.to.key}`).sort();
    assert.deepEqual(got, ['node:api_main_first->node:api_main_uno', 'node:api_main_second->node:api_main_dos']);
  });
}

// ── 4. Trap 28: line-keyed ids must not reach the fingerprint ───────────────
/**
 * A docstring node keyed `<stem>_rationale_<line>` slides down when an import is
 * added above it. Its identity is stable because diff-graphs re-keys it by
 * (file, content digest); the fingerprint must inherit that, or a whitespace
 * change invents a graph-wide rename storm.
 */
{
  const withRationale = (line) => ({
    nodes: [
      { id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 },
      { id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: line + 2 },
      { id: `api_main_rationale_${line}`, label: 'why we retry twice', file: 'api/main.py', line },
    ],
    links: [['api_main', 'api_main_serve', 'contains'], ['api_main', `api_main_rationale_${line}`, 'rationale_for']],
  });
  const base = makeRun('l-base', { sha: '1'.repeat(40), ...withRationale(10) });
  const head = makeRun('l-head', { sha: '2'.repeat(40), ...withRationale(31) });
  const { json } = pairOf(base, head);

  check('a docstring sliding down the file invents no candidate', () => {
    assert.equal(candidates(json).length, 0, JSON.stringify(candidates(json)));
    assert.equal(json.hints.removed, 0);
    assert.equal(json.hints.added, 0);
  });
}

// ── 5. the loader has not drifted from diff-graphs ─────────────────────────
/**
 * The copied `normalisePaths` + `stableKeys` are the reason this suite exists
 * as well as the diff-graphs one. Run both tools over one absolute-path fixture
 * and require the same view of what is kept, added and removed. If this fails,
 * the copies have diverged and the fix is to extract a shared module.
 */
{
  const base = makeRun('d-base', { sha: '3'.repeat(40), absolute: true, ...app('api_main_serve') });
  const head = makeRun('d-head', { sha: '4'.repeat(40), absolute: true, ...app('api_main_handle') });
  const diffOut = path.join(tmp, 'crosscheck.json');
  const d = spawnSync(process.execPath, [DIFF, base, head, '-o', diffOut, '--offline'], { encoding: 'utf8' });
  const { json } = pairOf(base, head);

  check('diff-graphs still runs on the shared fixture', () => assert.equal(d.status, 0, d.stderr));
  check('both tools agree on kept, added and removed', () => {
    const diff = JSON.parse(fs.readFileSync(diffOut, 'utf8'));
    assert.equal(diff.kernel.nodes, json.hints.anchors, 'anchor count must equal the kernel');
    assert.equal(diff.nodes.added.length, json.hints.added);
    assert.equal(diff.nodes.removed.length, json.hints.removed);
  });
  check('both tools agree on the stable keys themselves', () => {
    const diff = JSON.parse(fs.readFileSync(diffOut, 'utf8'));
    assert.deepEqual(diff.nodes.added.map((n) => n.key), candidates(json).map((c) => c.to.key));
    assert.deepEqual(diff.nodes.removed.map((n) => n.key), candidates(json).map((c) => c.from.key));
  });
  check('absolute checkout paths are normalised away in the hints too', () => {
    for (const c of candidates(json)) {
      assert.doesNotMatch(c.from.path, /^[A-Za-z]:\//, c.from.path);
      assert.doesNotMatch(c.to.path, /^[A-Za-z]:\//, c.to.path);
    }
  });
}

// ── 6. the mutation harness is a real measurement, not a rehearsal ─────────
{
  const base = makeRun('m-base', { sha: '5'.repeat(40), ...app('api_main_serve') });
  const m = run('mutate', base, '--seed', '3', '--renames', '2', '--moves', '1',
    '--drop', '1', '--add', '1', '--json');
  check('mutate runs and reports both arms', () => {
    assert.equal(m.status, 0, m.stderr);
    const r = JSON.parse(m.stdout);
    assert.ok(r.anchored && r.anonymous, 'both arms must be reported');
    assert.ok(r.scale.ground_truth_pairs > 0, 'a harness with no ground truth measures nothing');
  });
  check('mutate is deterministic for a fixed seed', () => {
    const again = run('mutate', base, '--seed', '3', '--renames', '2', '--moves', '1',
      '--drop', '1', '--add', '1', '--json');
    assert.equal(again.stdout, m.stdout);
  });
  check('a different seed mutates a different set of nodes', () => {
    // Compare the mutation digest, not the whole report: the report echoes the
    // seed back, so two runs that ignored the seed entirely would still differ
    // on paper while measuring the identical synthetic commit.
    const other = run('mutate', base, '--seed', '9', '--renames', '2', '--moves', '1',
      '--drop', '1', '--add', '1', '--json');
    assert.notEqual(JSON.parse(other.stdout).mutation_digest, JSON.parse(m.stdout).mutation_digest);
  });
  check('the harness refuses to mutate nodes whose identity it cannot move', () => {
    // A rationale node is keyed by (file, content digest), so giving it a new
    // id changes nothing. Letting the harness "rename" one would spend a
    // mutation that produces no ground-truth pair, quietly shrinking the
    // denominator and flattering recall.
    const nodes = [{ id: 'api_main', label: 'main.py', file: 'api/main.py', line: 1 }];
    const links = [];
    for (let i = 0; i < 12; i++) {
      const line = 10 + i * 3;
      nodes.push({ id: `api_main_rationale_${line}`, label: `why ${i}`, file: 'api/main.py', line });
      links.push(['api_main', `api_main_rationale_${line}`, 'rationale_for']);
    }
    nodes.push({ id: 'api_main_serve', label: 'serve()', file: 'api/main.py', line: 5 });
    nodes.push({ id: 'api_main_boot', label: 'boot()', file: 'api/main.py', line: 7 });
    links.push(['api_main', 'api_main_serve', 'contains'], ['api_main', 'api_main_boot', 'contains']);

    const dir = makeRun('rat-base', { sha: 'c1'.repeat(20), nodes, links });
    const out = run('mutate', dir, '--seed', '5', '--renames', '3', '--moves', '0',
      '--drop', '0', '--add', '0', '--no-cascade', '--json');
    assert.equal(out.status, 0, out.stderr);
    const r = JSON.parse(out.stdout);
    assert.equal(r.scale.ground_truth_pairs, 3,
      `every requested rename must yield a real pair, got ${r.scale.ground_truth_pairs}`);
    assert.equal(r.scale.ground_truth_kinds.rationale, 0,
      'the harness must not invent a move for a content-keyed node');
    assert.equal(r.scale.ground_truth_kinds.structural, 3);
  });
  check('census reports the anonymous ceiling and says that is what it is', () => {
    const c = run('census', base, '--json');
    assert.equal(c.status, 0, c.stderr);
    const r = JSON.parse(c.stdout);
    assert.match(r.note, /anonymous/i);
    assert.equal(r.rounds.length, 4);
  });
}

// ── 7. the hints contract, enforced on the source ──────────────────────────
{
  const base = makeRun('c-base', { sha: '6'.repeat(40), ...app('api_main_serve') });
  const head = makeRun('c-head', { sha: '7'.repeat(40), ...app('api_main_handle') });
  const { json } = pairOf(base, head);
  const src = fs.readFileSync(TOOL, 'utf8');
  const diffSrc = fs.readFileSync(DIFF, 'utf8');

  check('the output carries no diff facts, only hints', () => {
    for (const forbidden of ['kernel', 'communities', 'files']) {
      assert.ok(!(forbidden in json), `${forbidden} must not appear in a hints document`);
    }
    assert.ok(json.hints.contract.includes('advisory'));
  });
  check('every candidate names both sides, so a reader can check it', () => {
    for (const c of candidates(json)) {
      assert.ok(c.from.key && c.to.key && c.round >= 1);
    }
  });
  check('diff-graphs has not grown a moved field behind our back', () => {
    assert.doesNotMatch(diffSrc, /\bmoved\b\s*[:=]/);
  });
  check('no LLM or network call hides in the fingerprint', () => {
    assert.doesNotMatch(src, /fetch\(|https?:\/\/[^\s)"']*\/v1\//);
  });
  check('the matcher has no tuned threshold', () => {
    // Evidence is reported; it must not be weighted into the decision. A float
    // literal compared against a score is the shape that would mean it was.
    assert.doesNotMatch(src, /(score|overlap|confidence)\s*[><]=?\s*0\.\d/);
  });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`wl-fingerprint: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);
