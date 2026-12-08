#!/usr/bin/env node
/**
 * wl-fingerprint — SPIKE. Can a Weisfeiler-Lehman neighbourhood fingerprint
 * tell that a removed node and an added node are the same symbol, moved?
 *
 *   node bin/wl-fingerprint.mjs census <run|graph.json> [--rounds 3]
 *   node bin/wl-fingerprint.mjs mutate <run|graph.json> [--seed 7] [...]
 *   node bin/wl-fingerprint.mjs pair   <base-run> <head-run> [-o hints.json]
 *
 * ── Why this exists, and what it is NOT ─────────────────────────────────────
 *
 * §13e rejected "graph kernel intersection", and three of its four objections
 * were aimed at random-walk and shortest-path kernels rather than at WL label
 * refinement. WL does not build a product graph (it is O(V+E) per round), and
 * it only becomes a scalar if you pool the label histogram at the end. Stop one
 * step earlier and what you have is a `node -> hash` map: a join key, which is
 * the identity-preserving object a diff can actually use.
 *
 * The fourth objection stands and is not negotiable here. §4 rules that a
 * rename is a NEW IDENTITY. So this tool writes a `hints` block and nothing
 * else. It never edits `kernel`, `nodes.added` or `nodes.removed`, and deleting
 * its output must leave step 3's attribution byte-identical. A hint is an
 * annotation over the diff, never an edit to it.
 *
 * ── The idea that makes it work: anchor on the kernel ───────────────────────
 *
 * Plain WL over anonymous labels is hopeless here, and `census` measures
 * exactly how hopeless. A graph of 21k nodes contains thousands of `.__init__()`
 * methods that are `contains`-ed by one class and call two things, and they are
 * structurally indistinguishable from each other by construction.
 *
 * But we are not comparing two unrelated graphs. We are comparing two commits
 * that share a large kernel, and every node in that kernel already HAS a stable
 * identity. So pre-colour those: h0(v) = its own stable key when v is kept, and
 * a name-independent placeholder when it is not. A changed node's round-1
 * fingerprint then reads "the thing that is contained by <this exact surviving
 * class> and calls <these two exact surviving functions>", which is specific in
 * a way an anonymous degree profile never is.
 *
 * Anchors are pre-coloured identically on both sides by construction, so h0 of
 * an anchor cannot differ between base and head. Round 1 inherits that
 * stability. Round 2 does not: it reaches neighbours-of-neighbours whose own
 * h1 shifts if their neighbourhood churned, which buys specificity at the cost
 * of robustness. Both are reported; neither is blessed.
 *
 * ── The matching rule has no thresholds ────────────────────────────────────
 *
 * Bucket removed keys by h_k, bucket added keys by h_k, and emit a pair only
 * where a bucket holds exactly one of each. That is it. No weights, no tuned
 * cutoff, no learned anything, so §4's "fully testable offline" rule survives:
 * pin the hash and the round count and the output is a pure function of the
 * two graphs. Path agreement and label similarity are REPORTED as evidence on
 * each pair, deliberately not fed back into the rule.
 *
 * ── Provenance ─────────────────────────────────────────────────────────────
 *
 * `normalisePaths`, `stableKeys` and the edge keying below are copied from
 * bin/diff-graphs.mjs so that this spike cannot perturb a tool with 60
 * assertions pinning it. They must stay in step: Trap 28's re-keying is load
 * bearing here too, since neighbourhoods built out of ids that embed their own
 * line number would shift a third of the fingerprints when an import is added
 * at the top of a file. tests/wl-fingerprint.test.mjs pins the two copies to
 * the same answer. If this graduates, extract one module and re-run both suites
 * rather than letting the copies drift.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// ── CLI ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const MODES = new Set(['census', 'mutate', 'pair']);
if (!argv.length || argv.includes('-h') || argv.includes('--help') || !MODES.has(argv[0])) {
  console.error(`usage: node wl-fingerprint.mjs <mode> [args]

  census <run|graph.json>          how many nodes are structurally
                                   indistinguishable with no anchors at all.
                                   This is the ceiling on anonymous WL, and the
                                   reason anchoring exists.

  mutate <run|graph.json>          synthesise a head with known ground truth and
                                   measure precision/recall of the pairing.
      --seed <n>       default 7          deterministic mutation choice
      --renames <n>    default 40         id changes, path unchanged
      --moves <n>      default 20         id and path both change
      --drop <n>       default 40         background deletions
      --add <n>        default 40         background additions
      --no-cascade                        rename only the node, not its
                                          descendants. Real graphify ids are
                                          prefix-structured, so a class rename
                                          takes its methods with it; cascade on
                                          is the realistic case and the default.

  pair <base-run> <head-run>       emit hints for a real two-commit diff
      -o <file>        default wl-hints.json
      --graph-base <f> / --graph-head <f>  override an evicted graph.json

  --rounds <n>         default 3          WL iterations to compute
  --json                                  print the report to stdout
`);
  process.exit(2);
}
const MODE = argv[0];
const args = argv.slice(1);
const flag = (f) => args.includes(f);
const val = (f, d = null) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const num = (f, d) => { const v = val(f); return v == null ? d : Number(v); };
const ROUNDS = num('--rounds', 3);
const JSON_OUT = flag('--json');
const CASCADE = !flag('--no-cascade');
const consumed = new Set(['-o', '--graph-base', '--graph-head', '--rounds', '--seed',
  '--renames', '--moves', '--drop', '--add'].map((f) => val(f)).filter(Boolean));
const positional = args.filter((a) => !a.startsWith('-') && !consumed.has(a));

function fatal(message) {
  console.error(`wl-fingerprint: ${message}`);
  process.exit(1);
}
const slash = (p) => String(p).replace(/\\/g, '/');
const sha1 = (s) => createHash('sha1').update(s, 'utf8').digest('hex');

// ── loading (copied from diff-graphs.mjs; see Provenance above) ─────────────
function readJson(file, what) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { fatal(`cannot read ${what} at ${slash(file)}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { fatal(`${what} at ${slash(file)} is not valid JSON: ${error.message}`); }
}

function commonDirPrefix(paths) {
  const split = paths.map((p) => p.split('/'));
  const first = split[0];
  let n = first.length - 1;
  for (const segs of split) {
    let i = 0;
    while (i < n && i < segs.length - 1 && segs[i] === first[i]) i++;
    n = i;
  }
  return first.slice(0, n).join('/');
}

function normalisePaths(nodes, rootPath, side) {
  const isAbs = (p) => /^[A-Za-z]:\//.test(p) || p.startsWith('/');
  const withPath = nodes.filter((n) => n.source_file);
  const abs = withPath.filter((n) => isAbs(slash(n.source_file)));
  if (!abs.length) return null;
  if (!rootPath) {
    fatal(`${side}: the graph uses absolute source_file paths but no checkout root is known.\n`
      + `  Pass a run directory (or recon.json) rather than a bare graph.json, so source.path is available.`);
  }
  const common = commonDirPrefix(abs.map((n) => slash(n.source_file)));
  if (!common) fatal(`${side}: absolute source_file paths share no common directory`);
  const rootSegs = slash(rootPath).split('/').filter(Boolean);
  const commonSegs = common.split('/');
  const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
  let cut = -1;
  for (let k = Math.min(rootSegs.length, commonSegs.length); k >= 2 && cut < 0; k--) {
    const tail = rootSegs.slice(-k);
    for (let i = 0; i + k <= commonSegs.length; i++) {
      if (tail.every((seg, j) => eq(seg, commonSegs[i + j]))) { cut = i + k; break; }
    }
  }
  if (cut < 0) fatal(`${side}: cannot align the graph's paths with the recorded checkout root ${slash(rootPath)}`);
  return commonSegs.slice(0, cut).join('/') + '/';
}

function relPathOf(node, prefix, side) {
  if (!node.source_file) return null;
  const p = slash(node.source_file);
  if (!prefix) return p;
  if (p.toLowerCase().startsWith(prefix.toLowerCase())) return p.slice(prefix.length);
  if (!/^[A-Za-z]:\//.test(p) && !p.startsWith('/')) return p;
  fatal(`${side}: source_file "${p}" does not sit under the checkout root "${prefix}"`);
}

function stableKeys(nodes, prefix, side) {
  const keys = new Map();
  const meta = new Map();
  const seen = new Map();
  let lineKeyed = 0;
  for (const node of nodes) {
    const rel = relPathOf(node, prefix, side);
    const line = Number(String(node.source_location ?? '').replace(/^L/i, ''));
    const suffix = /_(\d+)$/.exec(String(node.id));
    const isLineKeyed = Boolean(suffix) && Number.isFinite(line) && Number(suffix[1]) === line;
    let key;
    if (isLineKeyed) {
      lineKeyed++;
      const base = `rationale:${rel ?? ''}#${sha1(String(node.label ?? '')).slice(0, 12)}`;
      const nth = (seen.get(base) ?? 0) + 1;
      seen.set(base, nth);
      key = nth === 1 ? base : `${base}~${nth}`;
    } else {
      key = `node:${node.id}`;
    }
    keys.set(node.id, key);
    meta.set(key, {
      key,
      id: node.id,
      label: node.label ?? null,
      path: rel,
      file_type: node.file_type ?? null,
      line: Number.isFinite(line) ? line : null,
      kind: isLineKeyed ? 'rationale' : 'structural',
    });
  }
  return { keys, meta, lineKeyed };
}

/**
 * Adjacency in stable-key space, deduped on (from, to, relation) exactly as
 * diff-graphs keys its edge set, and carrying direction so that `contains` read
 * downward and `contains` read upward cannot collide in a fingerprint.
 */
function adjacencyOf(links, keys) {
  const adj = new Map();
  const seen = new Set();
  const push = (from, entry) => {
    let list = adj.get(from);
    if (!list) adj.set(from, (list = []));
    list.push(entry);
  };
  for (const link of links) {
    const from = keys.get(link.source);
    const to = keys.get(link.target);
    if (!from || !to) continue;
    const relation = link.relation ?? link.kind ?? 'related';
    const key = `${from}\u0000${to}\u0000${relation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    push(from, { dir: '>', relation, other: to });
    push(to, { dir: '<', relation, other: from });
  }
  return adj;
}

function buildSide(graph, rootPath, side) {
  const nodes = graph.nodes || [];
  const links = graph.links || graph.edges || [];
  if (!nodes.length) fatal(`${side}: graph has no nodes`);
  const prefix = normalisePaths(nodes, rootPath, side);
  const { keys, meta, lineKeyed } = stableKeys(nodes, prefix, side);
  return { side, meta, keys, adj: adjacencyOf(links, keys), links, nodes, lineKeyed };
}

function loadSpec(spec, graphOverride, side) {
  const p = path.resolve(spec);
  let stat;
  try { stat = fs.statSync(p); } catch { fatal(`no such run, recon.json or graph.json: ${slash(spec)}`); }

  // A bare graph.json is allowed for census/mutate, where there is no commit to
  // tie it to. pair mode should be given run directories so the digest check
  // and the checkout root come with them.
  if (!stat.isDirectory() && /graph\.json$/i.test(p)) {
    return { graph: readJson(p, `${side} graph.json`), root: null, recon: null, graphFile: slash(p), sha: null, repo: null };
  }
  const reconFile = stat.isDirectory() ? path.join(p, 'recon.json') : p;
  if (!fs.existsSync(reconFile)) fatal(`no recon.json in ${slash(p)}`);
  const recon = readJson(reconFile, `${side} recon.json`);
  const block = recon.graph || {};
  const graphFile = graphOverride ? path.resolve(graphOverride)
    : (block.graph_json_path ? path.resolve(block.graph_json_path) : null);
  if (!graphFile) fatal(`${side}: recon.json records no graph.graph_json_path — pass --graph-${side}`);
  if (!fs.existsSync(graphFile)) {
    fatal(`${side}: the graph this run described is no longer on disk.\n`
      + `  expected: ${slash(graphFile)}\n  Pass --graph-${side} <graph.json>, or re-run repo-recon for this ref.`);
  }
  const bytes = fs.readFileSync(graphFile);
  if (block.graph_json_sha256) {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== block.graph_json_sha256) {
      fatal(`${side}: graph.json does not match the digest recon recorded — it was rebuilt at another commit.`);
    }
  }
  let graph;
  try { graph = JSON.parse(bytes.toString('utf8')); }
  catch (error) { fatal(`${side}: graph.json is not valid JSON: ${error.message}`); }
  return {
    graph, root: (recon.source || {}).path || null, recon: slash(reconFile), graphFile: slash(graphFile),
    sha: (recon.spec || {}).resolved_sha || (recon.source || {}).sha || null,
    repo: recon.repo && recon.repo.owner ? `${recon.repo.owner}/${recon.repo.name}` : null,
  };
}

// ── Weisfeiler-Lehman ───────────────────────────────────────────────────────
/**
 * h0(v) = the node's own stable key when it is anchored, otherwise a
 * name-independent placeholder. The placeholder is deliberately weak: anything
 * derived from the label would make a rename change the fingerprint, which is
 * the one thing this must not do.
 *
 * h(k+1)(v) = H( hk(v) || sorted multiset of (direction, relation, hk(u)) )
 *
 * Sorting is what makes it a multiset rather than an ordered tuple, so the
 * result does not depend on the order graphify happened to emit its links in.
 */
function wlRounds(meta, adj, anchors, rounds) {
  let labels = new Map();
  for (const [key, m] of meta) {
    labels.set(key, anchors && anchors.has(key) ? `A\u0001${key}` : `T\u0001${m.file_type ?? '?'}\u0001${m.kind}`);
  }
  const history = [labels];
  for (let r = 0; r < rounds; r++) {
    const next = new Map();
    for (const key of meta.keys()) {
      const parts = [];
      for (const e of adj.get(key) || []) parts.push(`${e.dir}${e.relation}\u0001${labels.get(e.other)}`);
      parts.sort();
      next.set(key, sha1(`${labels.get(key)}\u0002${parts.join('\u0003')}`).slice(0, 16));
    }
    labels = next;
    history.push(labels);
  }
  return history; // history[k] holds the WL-k labels
}

const bucketize = (keys, labels) => {
  const buckets = new Map();
  for (const k of keys) {
    const h = labels.get(k);
    let list = buckets.get(h);
    if (!list) buckets.set(h, (list = []));
    list.push(k);
  }
  return buckets;
};

/**
 * The whole matching rule: a bucket holding exactly one removed key and exactly
 * one added key is a pair. Anything else is ambiguous and is counted, not
 * guessed at.
 */
function pairAt(removed, added, labels) {
  const R = bucketize(removed, labels);
  const A = bucketize(added, labels);
  const pairs = [];
  let ambiguous = 0;
  for (const [h, rs] of R) {
    const as = A.get(h);
    if (!as) continue;
    if (rs.length === 1 && as.length === 1) pairs.push({ from: rs[0], to: as[0], hash: h });
    else ambiguous += Math.min(rs.length, as.length);
  }
  pairs.sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0));
  return { pairs, ambiguous };
}

/**
 * Cascade high round to low: the most specific fingerprint that can still find
 * a unique partner wins, and a key already paired is not offered again.
 *
 * Worth knowing before anyone "optimises" this into a single pass: the order
 * cannot change WHICH pairs come out, only the round they are labelled with.
 * WL is a refinement, so h(k+1) determines h(k), and two nodes sharing a
 * round-2 hash necessarily share their round-1 hash. A key that pairs uniquely
 * at round 2 therefore had that same partner inside its round-1 bucket, and if
 * a second candidate had joined that bucket the round-1 pass would have called
 * it ambiguous rather than pairing it differently. High-first is chosen because
 * the recorded round is then the deepest round at which the match was unique,
 * which is the useful thing to show a reader.
 */
function cascade(removed, added, history, maxRound) {
  const pairs = [];
  const usedR = new Set(), usedA = new Set();
  const perRound = [];
  for (let k = maxRound; k >= 1; k--) {
    const r = removed.filter((x) => !usedR.has(x));
    const a = added.filter((x) => !usedA.has(x));
    const { pairs: found, ambiguous } = pairAt(r, a, history[k]);
    for (const p of found) {
      if (usedR.has(p.from) || usedA.has(p.to)) continue;
      usedR.add(p.from); usedA.add(p.to);
      pairs.push({ ...p, round: k });
    }
    perRound.push({ round: k, emitted: found.length, ambiguous });
  }
  return { pairs, perRound };
}

// ── evidence carried on a pair, reported but never fed back into the rule ────
const tokens = (s) => new Set(String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
function labelOverlap(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size && !B.size) return null;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared++;
  return +(shared / (A.size + B.size - shared || 1)).toFixed(3);
}

const decorate = (pairs, baseMeta, headMeta) => pairs.map((p) => {
  const from = baseMeta.get(p.from), to = headMeta.get(p.to);
  return {
    round: p.round ?? null,
    from: { key: p.from, label: from.label, path: from.path, line: from.line },
    to: { key: p.to, label: to.label, path: to.path, line: to.line },
    evidence: {
      same_path: from.path === to.path,
      same_kind: from.kind === to.kind,
      label_overlap: labelOverlap(from.label, to.label),
    },
  };
});

// ── mode: census ────────────────────────────────────────────────────────────
/**
 * No anchors, no diff: just "how many nodes share a structural fingerprint with
 * some other node". This is the ceiling on what anonymous WL could ever do, and
 * it is the number that justifies anchoring rather than an argument.
 */
function runCensus() {
  if (!positional.length) fatal('census needs a run directory or a graph.json');
  const loaded = loadSpec(positional[0], null, 'graph');
  const side = buildSide(loaded.graph, loaded.root, 'graph');
  const keys = [...side.meta.keys()];
  const history = wlRounds(side.meta, side.adj, null, ROUNDS);

  const rounds = [];
  for (let k = 0; k <= ROUNDS; k++) {
    const buckets = bucketize(keys, history[k]);
    let unique = 0, biggest = 0, collided = 0;
    for (const list of buckets.values()) {
      if (list.length === 1) unique++;
      else { collided += list.length; biggest = Math.max(biggest, list.length); }
    }
    rounds.push({
      round: k,
      distinct_fingerprints: buckets.size,
      uniquely_identified: unique,
      share_unique: +(unique / keys.length).toFixed(4),
      nodes_in_collision: collided,
      largest_bucket: biggest,
    });
  }
  const report = {
    tool: 'wl-fingerprint', mode: 'census',
    graph: loaded.graphFile, nodes: keys.length, edges: side.links.length,
    line_keyed_nodes: side.lineKeyed,
    note: 'anonymous WL, no kernel anchoring. This is the floor, not the proposal.',
    rounds,
  };
  console.error(`  ${loaded.repo || path.basename(path.dirname(loaded.graphFile))}  ${keys.length} nodes · ${side.links.length} links`);
  console.error(`  round   distinct   unique      share   largest bucket`);
  for (const r of rounds) {
    console.error(`  WL-${r.round}    ${String(r.distinct_fingerprints).padStart(7)}   ${String(r.uniquely_identified).padStart(6)}   ${String(r.share_unique).padStart(8)}   ${r.largest_bucket}`);
  }
  return report;
}

// ── mode: mutate ────────────────────────────────────────────────────────────
const mulberry32 = (seed) => () => {
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * A real two-commit diff carries no ground truth: nobody labelled which removal
 * is which addition. So precision and recall can only be measured against a
 * synthesised head, which is what this does. The mutations are chosen to be
 * hostile rather than convenient:
 *
 *   - renames CASCADE by default. graphify ids are prefix-structured, so
 *     renaming a class takes every method with it and produces a cluster of
 *     removed+added rather than one tidy pair.
 *   - background churn is added on purpose. Without deletions and additions
 *     that have no partner, precision is trivially 1 and the number means
 *     nothing.
 */
function runMutate() {
  if (!positional.length) fatal('mutate needs a run directory or a graph.json');
  const seed = num('--seed', 7);
  const nRenames = num('--renames', 40);
  const nMoves = num('--moves', 20);
  const nDrop = num('--drop', 40);
  const nAdd = num('--add', 40);

  const loaded = loadSpec(positional[0], null, 'base');
  const base = buildSide(loaded.graph, loaded.root, 'base');
  const rand = mulberry32(seed);

  const nodes = loaded.graph.nodes;
  const links = loaded.graph.links || loaded.graph.edges || [];
  const byId = new Map(nodes.map((n) => [n.id, n]));

  // Only structural, non-line-keyed nodes are eligible to be renamed: a
  // rationale node is keyed by (file, content digest), so changing its id
  // changes nothing and would be a fake win.
  const eligible = nodes.filter((n) => base.meta.get(base.keys.get(n.id))?.kind === 'structural');
  const pick = (pool, n) => {
    const chosen = [];
    const taken = new Set();
    for (let guard = 0; chosen.length < n && guard < pool.length * 20; guard++) {
      const i = Math.floor(rand() * pool.length);
      if (taken.has(i)) continue;
      taken.add(i); chosen.push(pool[i]);
    }
    return chosen;
  };

  const renameTargets = pick(eligible, nRenames);
  const remaining = eligible.filter((n) => !renameTargets.includes(n));
  const moveTargets = pick(remaining, nMoves);
  const dropTargets = pick(remaining.filter((n) => !moveTargets.includes(n)), nDrop);
  const dropped = new Set(dropTargets.map((n) => n.id));

  const idMap = new Map();      // old id -> new id
  const pathMap = new Map();    // old id -> new source_file
  const allPaths = [...new Set(nodes.map((n) => n.source_file).filter(Boolean))];

  const claim = (node, tag, newPath) => {
    const fresh = `${node.id}__${tag}`;
    idMap.set(node.id, fresh);
    if (newPath) pathMap.set(node.id, newPath);
    if (!CASCADE) return;
    const prefix = `${node.id}_`;
    for (const other of nodes) {
      if (other.id === node.id || !other.id.startsWith(prefix) || idMap.has(other.id)) continue;
      idMap.set(other.id, `${node.id}__${tag}${other.id.slice(node.id.length)}`);
      if (newPath) pathMap.set(other.id, newPath);
    }
  };
  for (const n of renameTargets) claim(n, `r${seed}`, null);
  for (const n of moveTargets) {
    let dest = allPaths[Math.floor(rand() * allPaths.length)];
    if (dest === n.source_file) dest = `moved/${path.basename(String(n.source_file || 'x'))}`;
    claim(n, `m${seed}`, dest);
  }

  const headNodes = [];
  for (const n of nodes) {
    if (dropped.has(n.id)) continue;
    const copy = { ...n };
    if (idMap.has(n.id)) copy.id = idMap.get(n.id);
    if (pathMap.has(n.id)) copy.source_file = pathMap.get(n.id);
    headNodes.push(copy);
  }
  // Background additions, each attached to a surviving node so they are not
  // isolated (an isolated node has a trivially unique fingerprint and would
  // flatter the result).
  const survivors = headNodes.slice();
  const extraLinks = [];
  for (let i = 0; i < nAdd; i++) {
    const host = survivors[Math.floor(rand() * survivors.length)];
    const fresh = { ...host, id: `__added_${seed}_${i}`, label: `added_${i}` };
    headNodes.push(fresh);
    extraLinks.push({ source: host.id, target: fresh.id, relation: 'contains', weight: 1 });
  }
  const headLinks = links
    .filter((l) => !dropped.has(l.source) && !dropped.has(l.target))
    .map((l) => ({ ...l, source: idMap.get(l.source) ?? l.source, target: idMap.get(l.target) ?? l.target }))
    .concat(extraLinks);

  const head = buildSide({ ...loaded.graph, nodes: headNodes, links: headLinks }, loaded.root, 'head');

  // Ground truth in stable-key space, which is the only space the matcher sees.
  const truth = new Map();
  for (const [oldId, newId] of idMap) {
    const from = base.keys.get(oldId), to = head.keys.get(newId);
    if (from && to && from !== to) truth.set(from, to);
  }

  const result = matchSides(base, head);
  const { pairs, perRound, removed, added, anchors } = result;

  const score = (list) => {
    let tp = 0;
    for (const p of list) if (truth.get(p.from) === p.to) tp++;
    return {
      emitted: list.length, correct: tp, wrong: list.length - tp,
      precision: list.length ? +(tp / list.length).toFixed(4) : null,
      recall: truth.size ? +(tp / truth.size).toFixed(4) : null,
    };
  };
  const anon = matchSides(base, head, { anchored: false });

  const report = {
    tool: 'wl-fingerprint', mode: 'mutate',
    graph: loaded.graphFile,
    settings: { seed, renames: nRenames, moves: nMoves, drop: nDrop, add: nAdd, cascade: CASCADE, rounds: ROUNDS },
    // Which mutations were actually applied, as one value. Two runs quoting the
    // same digest measured the same synthetic commit; a changed digest under an
    // unchanged seed means the harness itself moved, and the numbers below are
    // not comparable with anything recorded earlier.
    //
    // Deliberately hashed over the CHOICES — which nodes were touched, and
    // where the moved ones went — and not over the generated ids. The new ids
    // carry the seed in their suffix, so hashing them would make the digest
    // differ across seeds even for a harness that had stopped consulting the
    // seed at all, which is precisely the failure this value exists to expose.
    mutation_digest: sha1([
      ...[...idMap.keys()].map((id) => (pathMap.has(id) ? `M:${id}>${pathMap.get(id)}` : `R:${id}`)),
      ...[...dropped].map((id) => `D:${id}`),
    ].sort().join('|')).slice(0, 16),
    scale: {
      base_nodes: base.meta.size, head_nodes: head.meta.size,
      anchors, removed: removed.length, added: added.length,
      ground_truth_pairs: truth.size,
      // What the harness actually exercised. A rationale node is keyed by
      // (file, content digest), so a realistic mutation cannot move it and any
      // rationale pair appearing here means the harness invented a change the
      // real pipeline would never see, and the numbers below are measuring the
      // wrong thing.
      ground_truth_kinds: [...truth.keys()].reduce((acc, key) => {
        const kind = base.meta.get(key).kind;
        acc[kind] = (acc[kind] ?? 0) + 1;
        return acc;
      }, { structural: 0, rationale: 0 }),
    },
    anchored: { ...score(pairs), per_round: perRound },
    anonymous: { ...score(anon.pairs), per_round: anon.perRound },
    same_path_share: pairs.length
      ? +(decorate(pairs, base.meta, head.meta).filter((p) => p.evidence.same_path).length / pairs.length).toFixed(3)
      : null,
    misses: decorate(pairs.filter((p) => truth.get(p.from) !== p.to), base.meta, head.meta).slice(0, 20),
  };

  console.error(`  ${loaded.repo || path.basename(loaded.graphFile)}  seed ${seed} · cascade ${CASCADE ? 'on' : 'off'}`);
  console.error(`  base ${base.meta.size} nodes -> head ${head.meta.size}; ${removed.length} removed, ${added.length} added, ${anchors} anchors`);
  console.error(`  ground truth: ${truth.size} moved symbols`);
  const line = (name, s) => console.error(`  ${name.padEnd(10)} emitted ${String(s.emitted).padStart(4)} · correct ${String(s.correct).padStart(4)} · precision ${String(s.precision ?? '—').padStart(6)} · recall ${String(s.recall ?? '—').padStart(6)}`);
  line('anchored', report.anchored);
  line('anonymous', report.anonymous);
  return report;
}

// ── shared matcher ──────────────────────────────────────────────────────────
function matchSides(base, head, { anchored = true } = {}) {
  const baseKeys = new Set(base.meta.keys());
  const headKeys = new Set(head.meta.keys());
  const kept = new Set([...baseKeys].filter((k) => headKeys.has(k)));
  const removed = [...baseKeys].filter((k) => !headKeys.has(k));
  const added = [...headKeys].filter((k) => !baseKeys.has(k));
  const anchorSet = anchored ? kept : null;
  const hb = wlRounds(base.meta, base.adj, anchorSet, ROUNDS);
  const hh = wlRounds(head.meta, head.adj, anchorSet, ROUNDS);
  // One history per side, joined by hash value; cascade needs both, so merge
  // the two label maps into the shape cascade expects.
  const merged = [];
  for (let k = 0; k <= ROUNDS; k++) {
    const m = new Map(hb[k]);
    for (const [key, v] of hh[k]) m.set(key, v);
    merged.push(m);
  }
  const { pairs, perRound } = cascade(removed, added, merged, ROUNDS);
  return { pairs, perRound, removed, added, kept, anchors: kept.size };
}

// ── mode: pair ──────────────────────────────────────────────────────────────
function runPair() {
  if (positional.length < 2) fatal('pair needs two runs: <base-run> <head-run>');
  const b = loadSpec(positional[0], val('--graph-base'), 'base');
  const h = loadSpec(positional[1], val('--graph-head'), 'head');
  if (b.repo && h.repo && b.repo !== h.repo) fatal(`different repositories (${b.repo} vs ${h.repo})`);
  const base = buildSide(b.graph, b.root, 'base');
  const head = buildSide(h.graph, h.root, 'head');
  const { pairs, perRound, removed, added, anchors } = matchSides(base, head);
  const decorated = decorate(pairs, base.meta, head.meta);

  const report = {
    tool: 'wl-fingerprint', mode: 'pair', generated_at: new Date().toISOString(),
    repo: h.repo || b.repo || null,
    base: { sha: b.sha, graph: b.graphFile, nodes: base.meta.size },
    head: { sha: h.sha, graph: h.graphFile, nodes: head.meta.size },
    // Named `hints` on purpose. This is presentation metadata over the diff.
    // §4 still rules that a rename is a new identity, so nothing here may be
    // folded back into nodes.added / nodes.removed / kernel.
    hints: {
      contract: 'advisory only; deleting this block must not change any diff fact',
      rule: 'a WL bucket holding exactly one removed and exactly one added key, highest round first',
      rounds: ROUNDS,
      anchors,
      removed: removed.length,
      added: added.length,
      per_round: perRound,
      moved_candidates: decorated,
    },
  };
  const outPath = path.resolve(val('-o') || 'wl-hints.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.error(`  ${report.repo || 'repo'}  ${(b.sha || '?').slice(0, 10)} -> ${(h.sha || '?').slice(0, 10)}`);
  console.error(`  removed ${removed.length} · added ${added.length} · anchors ${anchors}`);
  console.error(`  candidates ${decorated.length}  (${decorated.filter((p) => p.evidence.same_path).length} in the same file)`);
  for (const r of perRound) console.error(`    WL-${r.round}  emitted ${r.emitted}  ambiguous ${r.ambiguous}`);
  console.error(`\n  written to ${slash(outPath)}`);
  return report;
}

const report = MODE === 'census' ? runCensus() : MODE === 'mutate' ? runMutate() : runPair();
if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
