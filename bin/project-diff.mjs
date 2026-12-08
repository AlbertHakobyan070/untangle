#!/usr/bin/env node
/**
 * project-diff — fold a graph delta onto the curated components.
 *
 *   node bin/project-diff.mjs <architecture.json> <graph-diff.json> [-o out.json]
 *
 * §4 step 3. This is the piece that makes the diff readable: without it a user
 * looking at "what changed" sees 2,876 graph nodes instead of 32 components.
 * The curated map is authored once and never diffed as prose; the graph delta is
 * mechanical; this joins them on the one thing they share, repo-relative paths.
 *
 * ── What a component is credited with ───────────────────────────────────────
 *
 * Three independent facts arrive per file and they are NOT interchangeable:
 *
 *   added    the graph gained nodes in this file   (new symbols)
 *   removed  the graph lost nodes in this file     (deleted symbols)
 *   changed  the forge reports the file as edited  (gh compare)
 *
 * A file can be `changed` with no structural delta at all — a rewritten function
 * body — and it can gain symbols without the forge listing it if the compare was
 * unavailable. `churn` is the size of their union, which is §4's definition.
 *
 * The forge may also classify one changed-file row as a FILE rename and name
 * its previous path. That old -> new pair is preserved and each endpoint is
 * attributed to the current map independently. It is evidence about files,
 * never proof that any removed symbol corresponds to an added symbol. It does
 * not alter churn, component identity, or the graph's remove-plus-add facts.
 *
 * ── Attribution, and why "unattributed" is a feature ────────────────────────
 *
 * Components cite files explicitly, but a curated map is an editorial
 * compression: aiq cites 117 files of 818. So a changed file is attributed
 *
 *   cited    it matches a files[] entry, or sits under one that is a directory
 *   within   it sits under the component's primary_path but was never cited
 *
 * and anything matching neither is reported as UNATTRIBUTED rather than
 * silently dropped. The one explicit exception is an unmatched historical path
 * that GitHub names as a file rename source; that goes in
 * `file_evidence.historical_sources`, because a head map is not expected to
 * claim an old path. These lanes keep "map blind spot" distinct from history.
 *
 * A symbol move or rename is a new identity by design (§4). It arrives here as
 * a removal and an addition. GitHub's file-level pair is carried beside that
 * semantic; it never repairs or merges it.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args.length < 2 || args.includes('-h') || args.includes('--help')) {
  console.error(`usage: node project-diff.mjs <architecture.json> <graph-diff.json> [-o out.json] [--json]

  Writes architecture.diff.json beside the architecture by default.
`);
  process.exit(2);
}
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const JSON_OUT = args.includes('--json');
const consumed = new Set([val('-o')].filter(Boolean));
const positional = args.filter((a) => !a.startsWith('-') && !consumed.has(a));

const slash = (p) => String(p).replace(/\\/g, '/');
function fatal(message) { console.error(`project-diff: ${message}`); process.exit(1); }
function readJson(file, what) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { fatal(`cannot read ${what} at ${slash(file)}: ${error.message}`); }
  try { return JSON.parse(text); }
  catch (error) { fatal(`${what} at ${slash(file)} is not valid JSON: ${error.message}`); }
}

const archPath = path.resolve(positional[0]);
const diffPath = path.resolve(positional[1]);
const arch = readJson(archPath, 'architecture.json');
const gd = readJson(diffPath, 'graph-diff.json');

if (gd.tool !== 'diff-graphs') {
  fatal(`${slash(diffPath)} is not a diff-graphs output (tool = ${JSON.stringify(gd.tool)}). Run bin/diff-graphs.mjs first.`);
}
if (!Array.isArray(arch.nodes)) fatal(`${slash(archPath)} has no nodes[] — that is not an architecture map`);

// A map curated for one repo and a diff computed for another is a mistake worth
// catching here rather than rendering as a map where nothing ever changed.
const archRepo = arch.repo && arch.repo.owner && arch.repo.name ? `${arch.repo.owner}/${arch.repo.name}` : null;
if (archRepo && gd.repo && archRepo !== gd.repo) {
  fatal(`the map is for ${archRepo} but the diff is for ${gd.repo}`);
}

// ── the three change sets, by repo-relative path ────────────────────────────
const pathsOf = (list) => {
  const set = new Set();
  for (const n of list || []) if (n && n.path) set.add(n.path);
  return set;
};
const addedFiles = pathsOf(gd.nodes && gd.nodes.added);
const removedFiles = pathsOf(gd.nodes && gd.nodes.removed);
const changedFiles = new Set((gd.files && gd.files.changed || []).map((f) => f.path).filter(Boolean));
const touched = new Set([...addedFiles, ...removedFiles, ...changedFiles]);
const rawRenames = Array.isArray(gd.files?.renamed) ? gd.files.renamed : [];
const renameSourceFiles = new Set(rawRenames.map((rename) => rename?.from).filter(Boolean));

// Per-file symbol counts drive the heat channel the renderer already has: §4
// step 4 points the weight colour mode's heat branch at this payload.
const symbolDelta = new Map();
const bump = (list, key) => {
  for (const n of list || []) {
    if (!n || !n.path) continue;
    const row = symbolDelta.get(n.path) || { added: 0, removed: 0 };
    row[key]++;
    symbolDelta.set(n.path, row);
  }
};
bump(gd.nodes && gd.nodes.added, 'added');
bump(gd.nodes && gd.nodes.removed, 'removed');

const statusOf = new Map((gd.files && gd.files.changed || []).map((f) => [f.path, f.status]));

/** Does a cited entry cover this path? Entries may be files or directories. */
function covers(entry, file) {
  if (!entry) return false;
  const e = slash(entry);
  if (e === file) return true;
  const dir = e.endsWith('/') ? e : `${e}/`;
  return file.startsWith(dir);
}

const coverage = arch.nodes.map((node) => ({
  node,
  cited: (node.files || []).map(slash),
  primary: node.primary_path ? slash(node.primary_path) : null,
}));

function endpointComponents(file) {
  if (!file) return [];
  const hits = [];
  for (const c of coverage) {
    if (c.cited.some((entry) => covers(entry, file))) hits.push({ id: c.node.id, via: 'cited' });
    else if (c.primary && covers(c.primary, file)) hits.push({ id: c.node.id, via: 'within' });
  }
  return hits;
}

// ── project onto components ─────────────────────────────────────────────────
const attributed = new Set();
const components = [];
const touchedList = [...touched];

for (const { node, cited, primary } of coverage) {

  const hit = { cited: [], within: [] };
  for (const file of touched) {
    if (cited.some((entry) => covers(entry, file))) { hit.cited.push(file); attributed.add(file); }
    else if (primary && covers(primary, file)) { hit.within.push(file); attributed.add(file); }
  }
  const mine = [...hit.cited, ...hit.within].sort();

  const added = mine.filter((f) => addedFiles.has(f));
  const removed = mine.filter((f) => removedFiles.has(f));
  const changed = mine.filter((f) => changedFiles.has(f));

  let symbols_added = 0, symbols_removed = 0;
  for (const f of mine) {
    const row = symbolDelta.get(f);
    if (row) { symbols_added += row.added; symbols_removed += row.removed; }
  }

  // The renderer wants one word per box. Derive it from the files, and only
  // claim a component is gone when every file it cites actually went.
  const citedTouched = cited.filter((entry) => touchedList.some((f) => covers(entry, f)));
  const fileStatuses = new Set(mine.map((f) => statusOf.get(f)).filter(Boolean));
  let status = 'unchanged';
  if (mine.length) {
    const everyCitedGone = cited.length > 0
      && citedTouched.length === cited.length
      && mine.every((f) => statusOf.get(f) === 'removed' || (removedFiles.has(f) && !addedFiles.has(f) && !changedFiles.has(f)));
    const everyCitedNew = cited.length > 0
      && citedTouched.length === cited.length
      && mine.every((f) => statusOf.get(f) === 'added');
    status = everyCitedGone ? 'gone' : everyCitedNew ? 'new' : 'changed';
  }

  components.push({
    id: node.id,
    label: node.label ?? null,
    lane: node.lane ?? null,
    kind: node.kind ?? null,
    primary_path: primary,
    files_cited: cited.length,
    status,
    churn: mine.length,
    added, removed, changed,
    within_primary_path: hit.within.sort(),
    symbols_added, symbols_removed,
    file_statuses: [...fileStatuses].sort(),
  });
}

// Rename metadata does not add historical endpoints to `touched`. Structural
// removals can put an old path there independently; if the head map does not
// claim such a known rename source, classify it as historical rather than as a
// current-map blind spot. Rename attribution has its own explicit lane.
const fileRenames = rawRenames.map((rename) => {
  // These came from GitHub and are Git paths, not host filesystem paths. A
  // literal backslash is a legal filename character and must not become `/`.
  const from = typeof rename?.from === 'string' ? rename.from : null;
  const to = typeof rename?.to === 'string' ? rename.to : null;
  return {
    from,
    to,
    status: rename?.status ?? 'renamed',
    additions: rename?.additions ?? null,
    deletions: rename?.deletions ?? null,
    changes: rename?.changes ?? null,
    from_components: endpointComponents(from),
    to_components: endpointComponents(to),
  };
});

// ── flow rollups ────────────────────────────────────────────────────────────
const byId = new Map(components.map((c) => [c.id, c]));
const filesOf = new Map(components.map((c) => [c.id, new Set([...c.added, ...c.removed, ...c.changed])]));
const flows = (arch.flows || []).map((flow) => {
  const touchedComponents = new Set();
  const steps = [];
  for (const step of flow.steps || []) {
    const stepFiles = (step.files || []).map(slash);
    const stepTouched = stepFiles.filter((f) => touched.has(f));
    const ends = [step.from, step.to].filter(Boolean);
    for (const end of ends) {
      const c = byId.get(end);
      if (c && c.churn) touchedComponents.add(end);
    }
    if (stepTouched.length) steps.push({ n: step.n ?? null, title: step.title ?? null, files: stepTouched });
  }
  // The UNION of the files its components touch, not the sum of their churn.
  // Summing counts one shared backend file once per flow that reaches it, so a
  // busy component inflates every flow it appears in and the ranking stops
  // meaning anything.
  const union = new Set();
  for (const id of touchedComponents) for (const f of filesOf.get(id) || []) union.add(f);
  return {
    id: flow.id ?? null,
    title: flow.title ?? null,
    components_changed: [...touchedComponents].sort(),
    steps_touched: steps,
    churn: union.size,
    changed: touchedComponents.size > 0 || steps.length > 0,
  };
});

const historicalRenameSources = [...touched]
  .filter((f) => !attributed.has(f) && renameSourceFiles.has(f)).sort();
const historicalSet = new Set(historicalRenameSources);
const unattributed = [...touched]
  .filter((f) => !attributed.has(f) && !historicalSet.has(f)).sort();

const compareTruncated = (gd.files && gd.files.truncated) ?? null;
const compareComplete = gd.files && Object.prototype.hasOwnProperty.call(gd.files, 'complete')
  ? gd.files.complete === true
  : compareTruncated === false;

const out = {
  tool: 'project-diff',
  generated_at: new Date().toISOString(),
  repo: gd.repo ?? archRepo ?? null,
  architecture: slash(archPath),
  graph_diff: slash(diffPath),
  base: gd.base ? { sha: gd.base.sha, requested_ref: gd.base.requested_ref } : null,
  head: gd.head ? { sha: gd.head.sha, requested_ref: gd.head.requested_ref } : null,

  summary: {
    components: components.length,
    components_changed: components.filter((c) => c.churn > 0).length,
    components_gone: components.filter((c) => c.status === 'gone').length,
    components_new: components.filter((c) => c.status === 'new').length,
    flows: flows.length,
    flows_changed: flows.filter((f) => f.changed).length,
    files_touched: touched.size,
    files_renamed: fileRenames.length,
    files_historical_rename_sources: historicalRenameSources.length,
    files_unattributed: unattributed.length,
    symbols_added: (gd.nodes && gd.nodes.added || []).length,
    symbols_removed: (gd.nodes && gd.nodes.removed || []).length,
    commits_between: (gd.files && gd.files.commits_between) ?? null,
  },

  components,
  flows,

  file_evidence: {
    renamed: fileRenames,
    historical_sources: historicalRenameSources,
    commits_between: (gd.files && gd.files.commits_between) ?? null,
    truncated: compareTruncated,
    complete: compareComplete,
    source: (gd.files && gd.files.source) ?? null,
    note: 'file-level forge evidence; it does not establish symbol correspondence',
  },

  // Not a leftover: work that happened where no component claims it. An empty
  // list means the map covered the change; a long one means it did not.
  unattributed: {
    files: unattributed,
    note: (gd.files && gd.files.source && String(gd.files.source).startsWith('unavailable'))
      || (gd.files && gd.files.source === 'skipped (--offline)')
      ? 'the forge compare was not available, so in-place edits are missing from this projection'
      : null,
  },
  files_source: (gd.files && gd.files.source) ?? null,
};

const outPath = path.resolve(val('-o') || path.join(path.dirname(archPath), 'architecture.diff.json'));
fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');
if (JSON_OUT) console.log(JSON.stringify(out, null, 2));

// ── human summary ───────────────────────────────────────────────────────────
const s = out.summary;
console.error(`  ${out.repo || 'repo'}  ${(out.base?.sha || '?').slice(0, 10)} -> ${(out.head?.sha || '?').slice(0, 10)}`);
console.error(`  ${s.components_changed} of ${s.components} components changed · ${s.flows_changed} of ${s.flows} flows · ${s.files_touched} files touched`);
if (s.files_renamed) console.error(`  ${s.files_renamed} file rename(s) classified by GitHub (not symbol correspondence)`);
const movers = components.filter((c) => c.churn > 0).sort((a, b) => b.churn - a.churn);
for (const c of movers.slice(0, 12)) {
  const bits = [];
  if (c.added.length) bits.push(`+${c.added.length} gained symbols`);
  if (c.removed.length) bits.push(`-${c.removed.length} lost symbols`);
  if (c.changed.length) bits.push(`${c.changed.length} edited`);
  console.error(`    ${String(c.churn).padStart(3)}  ${String(c.label || c.id).padEnd(30)} ${bits.join(' · ')}${c.status !== 'changed' ? `  [${c.status}]` : ''}`);
}
if (movers.length > 12) console.error(`    … and ${movers.length - 12} more`);
if (unattributed.length) {
  console.error(`  ${unattributed.length} changed file(s) match no component — the map does not cover them:`);
  for (const f of unattributed.slice(0, 8)) console.error(`      ${f}`);
  if (unattributed.length > 8) console.error(`      … and ${unattributed.length - 8} more`);
}
if (out.unattributed.note) console.error(`  note: ${out.unattributed.note}`);
console.error(`\n  written to ${slash(outPath)}`);
