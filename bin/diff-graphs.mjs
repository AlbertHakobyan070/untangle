#!/usr/bin/env node
/**
 * diff-graphs — what actually changed between two commits, mechanically.
 *
 *   node bin/diff-graphs.mjs <base> <head> [-o graph-diff.json]
 *
 * <base> and <head> are run directories or recon.json paths (§4 step 2 of
 * HANDOFF-NEXT). Produce them with:
 *
 *   bash bin/repo-recon.sh <owner/repo> --ref <base-sha> --out <dir>/base
 *   bash bin/repo-recon.sh <owner/repo> --ref <head-sha> --out <dir>/head
 *
 * This is pure set arithmetic over the two graphs. No LLM, no judgement, no
 * prose. The curated map stays authored once; the diff is computed, and
 * project-diff.mjs (step 3) is what folds it onto components.
 *
 * ── Three things the naive version gets wrong ───────────────────────────────
 *
 * 1. GRAPH NODES ARE NOT IN recon.json. The `graph` block holds counts and a
 *    `graph_json_path` pointing into the opensrc cache. The nodes and edges
 *    live in that external file, which can be evicted or rebuilt at another
 *    commit — so when recon recorded a `graph_json_sha256` we verify it, and a
 *    mismatch is fatal. Diffing a graph that is not the one recon described
 *    produces a confident, wrong answer.
 *
 * 2. SOME NODE IDS EMBED THE LINE NUMBER. graphify's docstring/comment nodes
 *    are keyed `<stem>_rationale_<line>`. Measured: 2553 of 7803 nodes on aiq
 *    (32.7%) and 355 of 1116 on Advanced-Obsidian-RAG (31.8%). Adding a single
 *    import at the top of a file shifts every one of them below it, so keying
 *    on the raw id reports a third of the graph as removed+added for a
 *    whitespace change. Those nodes are re-keyed by (file, content digest),
 *    which is stable under line shifts and correctly reports a real docstring
 *    edit as a change. Detection is by MEASUREMENT, not by name: an id is
 *    line-keyed when its trailing number equals its own `source_location`.
 *    That generalises to any future family and cannot misfire on a symbol
 *    genuinely called `test_returns_404` sitting on line 282.
 *
 * 3. PATHS ARE ABSOLUTE IN SOME RUNS. `via=opensrc` recons write the full
 *    checkout path into every `source_file`; `via=git-ref` and `via=git-clone`
 *    write repo-relative paths. Since `--ref` runs deliberately land in
 *    SHA-specific directories so two revisions cannot overwrite each other, two
 *    absolute-path recons of one repo share no prefix at all. Paths are
 *    normalised to repo-relative against the recorded checkout root, matched on
 *    its trailing segments so the Windows cache junction (C:/Users/…/.opensrc
 *    -> A:/opensrc-cache) does not defeat it. A path that cannot be normalised
 *    is fatal rather than silently passed through.
 *
 * A move or rename is a NEW identity by design (§4, "The trap"). It is reported
 * as removed+added; the churn projection in step 3 is what shows the two touch
 * the same files. GitHub's separate file-level `renamed` classification and
 * previous path are preserved as advisory evidence, but never repair symbol
 * identity. Do not "fix" that here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isValidCompareFile, normaliseCompareFiles } from './_compare-files.mjs';

// ── CLI ─────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
if (args.length < 2 || args.includes('-h') || args.includes('--help')) {
  console.error(`usage: node diff-graphs.mjs <base-run> <head-run> [options]

  <base-run> <head-run>   run directories, or paths to recon.json

  -o <file>               write the diff here (default: <cwd>/graph-diff.json)
  --graph-base <file>     override the base graph.json location
  --graph-head <file>     override the head graph.json location
  --offline               do not call gh; files.changed stays unresolved
  --require-compare       fail if the gh compare cannot be fetched
  --require-same-engine   fail if the two runs used different analyser versions
  --json                  print the diff to stdout as well
`);
  process.exit(2);
}
const flag = (f) => args.includes(f);
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const OFFLINE = flag('--offline');
const REQUIRE_COMPARE = flag('--require-compare');
const REQUIRE_SAME_ENGINE = flag('--require-same-engine');
const JSON_OUT = flag('--json');
const consumed = new Set([val('-o'), val('--graph-base'), val('--graph-head')].filter(Boolean));
const positional = args.filter((a) => !a.startsWith('-') && !consumed.has(a));
if (positional.length < 2) fatal('need two runs to compare: <base-run> <head-run>');

function fatal(message) {
  console.error(`diff-graphs: ${message}`);
  process.exit(1);
}
const slash = (p) => String(p).replace(/\\/g, '/');
const sha1 = (s) => createHash('sha1').update(s, 'utf8').digest('hex');

// ── loading a side ──────────────────────────────────────────────────────────
function readJson(file, what) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { fatal(`cannot read ${what} at ${slash(file)}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { fatal(`${what} at ${slash(file)} is not valid JSON: ${error.message}`); }
}

function resolveRecon(spec) {
  const p = path.resolve(spec);
  let stat;
  try { stat = fs.statSync(p); }
  catch { fatal(`no such run or recon.json: ${slash(spec)}`); }
  const file = stat.isDirectory() ? path.join(p, 'recon.json') : p;
  if (!fs.existsSync(file)) fatal(`no recon.json in ${slash(p)} — pass a run directory or a recon.json`);
  return file;
}

/**
 * The checkout root recorded by recon, and the graph's own idea of it, differ
 * whenever the Windows cache junction is in play. Match on trailing segments so
 * neither drive letter matters, and require at least two segments of agreement
 * so a coincidental one-segment match cannot strip the wrong prefix.
 */
function commonDirPrefix(paths) {
  const split = paths.map((p) => p.split('/'));
  const first = split[0];
  let n = first.length - 1; // never include the basename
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
  const report = {
    mode: abs.length ? 'absolute' : 'relative',
    stripped_prefix: null,
    nodes_with_path: withPath.length,
    nodes_without_path: nodes.length - withPath.length,
  };
  if (!abs.length) return { report, prefix: null };

  const common = commonDirPrefix(abs.map((n) => slash(n.source_file)));
  if (!common) fatal(`${side}: absolute source_file paths share no common directory; cannot locate the checkout root`);
  if (!rootPath) fatal(`${side}: graph uses absolute paths but recon records no source.path to strip`);

  // Find the longest tail of the recorded checkout root that occurs in the
  // common prefix, and cut immediately after it.
  const rootSegs = slash(rootPath).split('/').filter(Boolean);
  const commonSegs = common.split('/');
  const eq = (a, b) => a.toLowerCase() === b.toLowerCase(); // the root, not the repo path
  let cut = -1;
  for (let k = Math.min(rootSegs.length, commonSegs.length); k >= 2 && cut < 0; k--) {
    const tail = rootSegs.slice(-k);
    for (let i = 0; i + k <= commonSegs.length; i++) {
      if (tail.every((seg, j) => eq(seg, commonSegs[i + j]))) { cut = i + k; break; }
    }
  }
  if (cut < 0) {
    fatal(`${side}: cannot align the graph's paths with the recorded checkout root.\n`
      + `  checkout root : ${slash(rootPath)}\n`
      + `  graph paths   : ${common}/…\n`
      + `  Pass --graph-${side} to point at the graph.json for this checkout.`);
  }
  const prefix = commonSegs.slice(0, cut).join('/') + '/';
  report.stripped_prefix = prefix;
  return { report, prefix };
}

function relPathOf(node, prefix, side) {
  if (!node.source_file) return null;
  const p = slash(node.source_file);
  if (!prefix) return p;
  if (p.toLowerCase().startsWith(prefix.toLowerCase())) return p.slice(prefix.length);
  if (!/^[A-Za-z]:\//.test(p) && !p.startsWith('/')) return p; // already relative
  fatal(`${side}: source_file "${p}" does not sit under the checkout root "${prefix}"`);
}

/**
 * A stable identity for a graph node.
 *
 * graphify's own id is derived from the path and the symbol chain and is unique
 * within a graph (verified 406/406 and 7803/7803 on two real graphs), so it is
 * the right key — EXCEPT for the families that append their line number. Those
 * are detected by measurement: the trailing number equals source_location.
 */
function stableKeys(nodes, prefix, side) {
  const keys = new Map();   // node.id -> stable key
  const meta = new Map();   // stable key -> entry
  const seen = new Map();   // collision counter for re-keyed nodes
  let lineKeyed = 0;

  for (const node of nodes) {
    const rel = relPathOf(node, prefix, side);
    const line = Number(String(node.source_location ?? '').replace(/^L/i, ''));
    const suffix = /_(\d+)$/.exec(String(node.id));
    const isLineKeyed = Boolean(suffix) && Number.isFinite(line) && Number(suffix[1]) === line;

    let key;
    if (isLineKeyed) {
      lineKeyed++;
      // Re-key by what the node actually IS: its file and its content. Stable
      // when unrelated lines move; correctly different when the text is edited.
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
      line: Number.isFinite(line) ? line : null,
      community: node.community_name ?? null,
      kind: isLineKeyed ? 'rationale' : 'structural',
    });
  }
  return { keys, meta, lineKeyed };
}

function loadSide(spec, graphOverride, side) {
  const reconFile = resolveRecon(spec);
  const recon = readJson(reconFile, `${side} recon.json`);
  const graphBlock = recon.graph || {};
  const graphFile = graphOverride
    ? path.resolve(graphOverride)
    : (graphBlock.graph_json_path ? path.resolve(graphBlock.graph_json_path) : null);
  if (!graphFile) fatal(`${side}: recon.json records no graph.graph_json_path — pass --graph-${side}`);
  if (!fs.existsSync(graphFile)) {
    fatal(`${side}: the graph this run described is no longer on disk.\n`
      + `  expected: ${slash(graphFile)}\n`
      + `  The opensrc cache was cleared or the checkout evicted. Re-run repo-recon for this ref,\n`
      + `  or pass --graph-${side} <graph.json>.`);
  }

  // The recorded digest is what ties this file to THIS commit. A rebuilt cache
  // directory keeps the same path while holding another revision entirely.
  const bytes = fs.readFileSync(graphFile);
  const integrity = { sha256_recorded: graphBlock.graph_json_sha256 ?? null, verified: false };
  if (graphBlock.graph_json_sha256) {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== graphBlock.graph_json_sha256) {
      fatal(`${side}: graph.json does not match the digest recon recorded — it has been rebuilt at another commit.\n`
        + `  file     : ${slash(graphFile)}\n`
        + `  recorded : ${graphBlock.graph_json_sha256}\n`
        + `  actual   : ${actual}\n`
        + `  Re-run repo-recon for this ref rather than diffing a graph that is not the one described.`);
    }
    integrity.verified = true;
  }

  let graph;
  try { graph = JSON.parse(bytes.toString('utf8')); }
  catch (error) { fatal(`${side}: graph.json is not valid JSON: ${error.message}`); }
  const nodes = graph.nodes || [];
  const links = graph.links || graph.edges || [];
  if (!nodes.length) fatal(`${side}: graph.json has no nodes`);

  const source = recon.source || {};
  const spec_ = recon.spec || {};
  const repo = recon.repo || {};
  const { report: paths, prefix } = normalisePaths(nodes, source.path, side);
  const { keys, meta, lineKeyed } = stableKeys(nodes, prefix, side);

  return {
    side,
    recon_path: slash(reconFile),
    graph_path: slash(graphFile),
    // Which analyser produced this. graphify itself is deterministic — two runs
    // over one tree are byte-identical, communities included — so the variance
    // that actually threatens a diff is a VERSION change between the two runs,
    // not run-to-run randomness. Recons on this machine already span engine
    // 1.0.0 (no adapter recorded) and 1.1.0 (graphify-git/1).
    engine: {
      schema_version: recon.schema_version ?? null,
      engine_version: recon.engine_version ?? null,
      adapter_version: (graph.graph && graph.graph.provenance && graph.graph.provenance.adapter_version) ?? null,
    },
    repo: repo.owner && repo.name ? `${repo.owner}/${repo.name}` : (spec_.resolved || null),
    sha: spec_.resolved_sha || source.sha || repo.sha || null,
    requested_ref: spec_.requested_ref ?? source.requested_ref ?? repo.requested_ref ?? null,
    via: source.via || null,
    integrity,
    paths,
    line_keyed_nodes: lineKeyed,
    nodes,
    links,
    keys,
    meta,
    communities: (graphBlock.communities || []),
  };
}

// ── set arithmetic ──────────────────────────────────────────────────────────
const diffSets = (a, b) => ({
  added: [...b].filter((k) => !a.has(k)),
  removed: [...a].filter((k) => !b.has(k)),
  kept: [...a].filter((k) => b.has(k)),
});

function edgeSet(sideData) {
  const set = new Map();
  for (const link of sideData.links) {
    const from = sideData.keys.get(link.source);
    const to = sideData.keys.get(link.target);
    // graphify has never emitted a dangling endpoint in any graph on disk, but
    // an edge we cannot key is a hole in the arithmetic, not a rounding error.
    if (!from || !to) continue;
    const relation = link.relation ?? link.kind ?? 'related';
    const key = `${from}\u0000${to}\u0000${relation}`;
    if (!set.has(key)) set.set(key, { key, from, to, relation, weight: link.weight ?? null });
  }
  return set;
}

/**
 * Communities are re-clustered from scratch on every run, so their integer ids
 * carry no meaning across commits and their labels are generated. The only
 * durable thing about a community is the set of files in it, so matching is by
 * file-set overlap, taken greedily best-first for determinism.
 */
function diffCommunities(base, head) {
  const memberSet = (c) => new Set((c.files && c.files.length ? c.files : (c.members || [])).map(String));
  const jaccard = (a, b) => {
    if (!a.size && !b.size) return 0;
    let shared = 0;
    for (const x of a) if (b.has(x)) shared++;
    return shared / (a.size + b.size - shared);
  };
  const B = base.map((c) => ({ c, set: memberSet(c) }));
  const H = head.map((c) => ({ c, set: memberSet(c) }));

  const pairs = [];
  for (let i = 0; i < B.length; i++) {
    for (let j = 0; j < H.length; j++) {
      const score = jaccard(B[i].set, H[j].set);
      if (score >= 0.5) pairs.push({ i, j, score });
    }
  }
  pairs.sort((x, y) => y.score - x.score || x.i - y.i || x.j - y.j);

  const usedB = new Set(), usedH = new Set(), matched = [];
  for (const p of pairs) {
    if (usedB.has(p.i) || usedH.has(p.j)) continue;
    usedB.add(p.i); usedH.add(p.j);
    matched.push(p);
  }
  const generated = (label) => /^Community \d+$/.test(String(label ?? ''));
  const renamed = [];
  for (const p of matched) {
    const from = B[p.i].c.label, to = H[p.j].c.label;
    if (from !== to && !generated(from) && !generated(to)) {
      renamed.push({ from, to, overlap: +p.score.toFixed(3), size: { base: B[p.i].c.size ?? null, head: H[p.j].c.size ?? null } });
    }
  }
  return {
    added: H.filter((_, j) => !usedH.has(j)).map(({ c }) => ({ label: c.label, size: c.size ?? null, files: (c.files || []).length })),
    removed: B.filter((_, i) => !usedB.has(i)).map(({ c }) => ({ label: c.label, size: c.size ?? null, files: (c.files || []).length })),
    renamed,
    kept: matched.length - renamed.length,
    matched: matched.length,
  };
}

/**
 * Locate gh without a shell.
 *
 * `shell: true` would find gh.cmd on Windows, but it concatenates arguments
 * instead of escaping them — and the repo name reaching this function comes
 * from recon.json, i.e. ultimately from whatever spec the caller passed. That
 * is a command-injection seam, and a hosted worker analysing arbitrary repos is
 * exactly where it would be found. Resolve the real executable and execFile it.
 */
function findExecutable(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* not here */ }
    }
  }
  return null;
}

/**
 * The authoritative changed-file list. The graph tells us what appeared and
 * disappeared structurally; only the forge knows what was edited in place.
 */
function ghCompare(repo, baseSha, headSha) {
  const unavailable = (source) => ({
    changed: [], renamed: [], commits_between: null,
    truncated: null, complete: false, source,
  });
  if (OFFLINE) return unavailable('skipped (--offline)');
  if (!repo || !baseSha || !headSha) {
    return unavailable('unavailable: repo or commit sha missing from recon');
  }
  const gh = findExecutable('gh');
  if (!gh) {
    const why = 'unavailable: gh is not installed or not on PATH';
    if (REQUIRE_COMPARE) fatal(`${why} — remove --require-compare to continue without it`);
    return unavailable(why);
  }
  // Node >=20 refuses to execFile a .cmd, so a Windows box with only the shim
  // must say so rather than fall back to a shell (see above).
  if (/\.(cmd|bat)$/i.test(gh)) {
    const why = `unavailable: only a shell shim for gh was found (${slash(gh)}); Node cannot exec it directly`;
    if (REQUIRE_COMPARE) fatal(why);
    return unavailable(why);
  }
  const result = spawnSync(gh, ['api', `repos/${repo}/compare/${baseSha}...${headSha}`],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    const why = `unavailable: gh api compare failed — ${(result.stderr || '').trim().split('\n')[0] || `exit ${result.status}`}`;
    if (REQUIRE_COMPARE) fatal(why);
    return unavailable(why);
  }
  let payload;
  try { payload = JSON.parse(result.stdout); }
  catch (error) {
    const why = `unavailable: gh api compare returned unparseable JSON — ${error.message}`;
    if (REQUIRE_COMPARE) fatal(why);
    return unavailable(why);
  }
  const compareFiles = payload?.files;
  if (!Array.isArray(compareFiles) || !compareFiles.every(isValidCompareFile)) {
    const why = 'unavailable: gh api compare returned an invalid files array';
    if (REQUIRE_COMPARE) fatal(why);
    return unavailable(why);
  }
  const evidence = normaliseCompareFiles(compareFiles);
  return {
    ...evidence,
    commits_between: payload.total_commits ?? null,
    source: `gh api repos/${repo}/compare/${baseSha.slice(0, 10)}...${headSha.slice(0, 10)}`,
  };
}

// ── run ─────────────────────────────────────────────────────────────────────
const base = loadSide(positional[0], val('--graph-base'), 'base');
const head = loadSide(positional[1], val('--graph-head'), 'head');

if (base.repo && head.repo && base.repo !== head.repo) {
  fatal(`these runs are of different repositories (${base.repo} vs ${head.repo}); a diff between them has no meaning`);
}
if (base.sha && head.sha && base.sha === head.sha) {
  console.error(`diff-graphs: note — both runs are at ${base.sha.slice(0, 10)}; expect an empty diff.`);
}

/**
 * graphify is deterministic: two independent runs over one tree produce
 * byte-identical graph.json, community integers, names and array order included
 * (verified on a 406-node TypeScript repo and a 1,116-node/85-community Python
 * one). So identical input really does give identical output, and a non-empty
 * diff means the code moved.
 *
 * What does NOT hold is comparability across ANALYSER versions. Two recons of
 * one repo built by different engines differ for reasons that have nothing to
 * do with the repo, and that difference is indistinguishable from churn once it
 * reaches the map. Report it rather than let it read as code change.
 */
const engineMatch = base.engine.engine_version === head.engine.engine_version
  && base.engine.adapter_version === head.engine.adapter_version
  && base.engine.schema_version === head.engine.schema_version;
const engineNote = engineMatch ? null
  : 'the two runs were produced by different analyser versions; some of this diff may be the analyser changing rather than the repo';
if (!engineMatch) {
  const show = (e) => `schema ${e.schema_version ?? '—'} · engine ${e.engine_version ?? '—'} · adapter ${e.adapter_version ?? '—'}`;
  if (REQUIRE_SAME_ENGINE) {
    fatal(`the two runs were built by different analyser versions.\n`
      + `  base: ${show(base.engine)}\n  head: ${show(head.engine)}\n`
      + `  Re-run repo-recon for both refs with the current engine, or drop --require-same-engine.`);
  }
  console.error(`diff-graphs: WARNING — ${engineNote}.`);
  console.error(`  base: ${show(base.engine)}`);
  console.error(`  head: ${show(head.engine)}`);
  console.error(`  Re-run repo-recon for both refs with one engine to remove the doubt.`);
}

const nodeDiff = diffSets(new Set(base.meta.keys()), new Set(head.meta.keys()));
const baseEdges = edgeSet(base);
const headEdges = edgeSet(head);
const edgeDiff = diffSets(new Set(baseEdges.keys()), new Set(headEdges.keys()));

const keptNodes = new Set(nodeDiff.kept);
const entry = (side, key) => side.meta.get(key);
const byKind = (keys, side, kind) => keys.filter((k) => entry(side, k).kind === kind);

// An edge can vanish because the call went away or because one end did. Step 3
// wants to tell "they stopped talking" from "the callee is gone".
const edgeEntry = (set, side, key) => {
  const e = set.get(key);
  const bothKept = keptNodes.has(e.from) && keptNodes.has(e.to);
  return {
    from: e.from, to: e.to, relation: e.relation,
    from_path: entry(side, e.from)?.path ?? null,
    to_path: entry(side, e.to)?.path ?? null,
    reason: bothKept ? 'relation changed' : 'endpoint changed',
  };
};

const files = ghCompare(head.repo || base.repo, base.sha, head.sha);

const nodeUnion = base.meta.size + head.meta.size - keptNodes.size;
const edgeUnion = baseEdges.size + headEdges.size - edgeDiff.kept.length;
const pathsOf = (keys, side) => new Set(keys.map((k) => entry(side, k).path).filter(Boolean));

const diff = {
  tool: 'diff-graphs',
  generated_at: new Date().toISOString(),
  repo: head.repo || base.repo || null,

  base: {
    sha: base.sha, requested_ref: base.requested_ref, via: base.via,
    recon: base.recon_path, graph: base.graph_path,
    nodes: base.meta.size, edges: baseEdges.size,
    graph_verified: base.integrity.verified,
  },
  head: {
    sha: head.sha, requested_ref: head.requested_ref, via: head.via,
    recon: head.recon_path, graph: head.graph_path,
    nodes: head.meta.size, edges: headEdges.size,
    graph_verified: head.integrity.verified,
  },

  // How identity was established. Anyone reading a surprising diff should be
  // able to see whether the keys were sound before doubting the result.
  identity: {
    scheme: 'graphify node id, except line-keyed nodes re-keyed by (file, content digest)',
    line_keyed_nodes: { base: base.line_keyed_nodes, head: head.line_keyed_nodes },
    paths: { base: base.paths, head: head.paths },
    engine: { base: base.engine, head: head.engine, match: engineMatch, note: engineNote },
  },

  nodes: {
    added: nodeDiff.added.map((k) => entry(head, k)),
    removed: nodeDiff.removed.map((k) => entry(base, k)),
    kept: keptNodes.size,
    by_kind: {
      structural: {
        added: byKind(nodeDiff.added, head, 'structural').length,
        removed: byKind(nodeDiff.removed, base, 'structural').length,
        kept: byKind(nodeDiff.kept, base, 'structural').length,
      },
      rationale: {
        added: byKind(nodeDiff.added, head, 'rationale').length,
        removed: byKind(nodeDiff.removed, base, 'rationale').length,
        kept: byKind(nodeDiff.kept, base, 'rationale').length,
      },
    },
  },

  edges: {
    added: edgeDiff.added.map((k) => edgeEntry(headEdges, head, k)),
    removed: edgeDiff.removed.map((k) => edgeEntry(baseEdges, base, k)),
    kept: edgeDiff.kept.length,
  },

  // The invariant core: what both commits agree the architecture is. Reported
  // as an object rather than a bare count because it is the thing that did not
  // move, and its share of each side is the honest similarity number — computed
  // exactly, which is what makes an approximate graph similarity unnecessary.
  kernel: {
    nodes: keptNodes.size,
    edges: edgeDiff.kept.length,
    files: pathsOf(nodeDiff.kept, base).size,
    node_jaccard: nodeUnion ? +(keptNodes.size / nodeUnion).toFixed(4) : 1,
    edge_jaccard: edgeUnion ? +(edgeDiff.kept.length / edgeUnion).toFixed(4) : 1,
    share_of_base: base.meta.size ? +(keptNodes.size / base.meta.size).toFixed(4) : 1,
    share_of_head: head.meta.size ? +(keptNodes.size / head.meta.size).toFixed(4) : 1,
  },

  communities: diffCommunities(base.communities, head.communities),
  files,
};

const outPath = path.resolve(val('-o') || 'graph-diff.json');
fs.writeFileSync(outPath, JSON.stringify(diff, null, 2) + '\n');

if (JSON_OUT) console.log(JSON.stringify(diff, null, 2));

// ── human summary ───────────────────────────────────────────────────────────
const n = diff.nodes, s = n.by_kind.structural, r = n.by_kind.rationale;
console.error(`  ${diff.repo || 'repo'}  ${(base.sha || '?').slice(0, 10)} -> ${(head.sha || '?').slice(0, 10)}`);
console.error(`  nodes         +${n.added.length} / -${n.removed.length}   (${n.kept} kept)`);
console.error(`    structural  +${s.added} / -${s.removed}   (${s.kept} kept)`);
console.error(`    rationale   +${r.added} / -${r.removed}   (${r.kept} kept)`);
console.error(`  edges         +${diff.edges.added.length} / -${diff.edges.removed.length}   (${diff.edges.kept} kept)`);
console.error(`  kernel        ${diff.kernel.nodes} nodes · ${diff.kernel.edges} edges · node Jaccard ${diff.kernel.node_jaccard}`);
console.error(`  communities   +${diff.communities.added.length} / -${diff.communities.removed.length} · ${diff.communities.renamed.length} renamed · ${diff.communities.kept} kept`);
console.error(`  files changed ${files.changed.length}${files.truncated ? '+ (compare truncated at 300)' : ''}   commits between: ${files.commits_between ?? '—'}`);
if (files.renamed.length) console.error(`  file renames  ${files.renamed.length}   (GitHub file evidence; not symbol correspondence)`);
if (!files.changed.length && files.source.startsWith('unavailable')) console.error(`                ${files.source}`);
if (!base.integrity.verified || !head.integrity.verified) {
  console.error(`  note          a graph digest was not recorded by recon, so the graph could not be verified against its commit`);
}
console.error(`\n  written to ${slash(outPath)}`);
