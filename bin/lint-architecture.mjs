#!/usr/bin/env node
/**
 * lint-architecture — score a curated map's QUALITY, not just its shape.
 *
 * `render-lego` enforces the schema: it will refuse a flow with no title or a
 * step with no `n`. That is a floor, and a map can clear it while still being
 * near-useless — three flows of two steps each, no file chips, half the repo
 * unrepresented, evidence paths that resolve to nothing.
 *
 * That gap does not matter much when a person reads every map before it ships.
 * It matters completely for anything hosted, where the authoring step is an LLM
 * agent running unattended on a repo nobody has seen: without a gate, the
 * support load per job is unbounded and the failure mode is a confident,
 * detailed, wrong artifact.
 *
 *   node bin/lint-architecture.mjs <architecture.json> [--recon recon.json]
 *                                  [--min 70] [--json]
 *
 * Exits non-zero below `--min` (default 70), so a pipeline can gate on it.
 * Every check reports WHY, because a score with no reason is not actionable.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) {
  console.error('usage: node lint-architecture.mjs <architecture.json> [--recon recon.json] [--min N] [--json]');
  process.exit(2);
}
const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const JSON_OUT = args.includes('--json');
const MIN = Number(val('--min') || 70);
const consumed = new Set([val('--recon'), val('--min')].filter(Boolean));
const inPath = args.find((a) => !a.startsWith('-') && !consumed.has(a));
const A = JSON.parse(fs.readFileSync(inPath, 'utf8'));

let reconPath = val('--recon');
if (!reconPath) {
  const sibling = path.join(path.dirname(path.resolve(inPath)), 'recon.json');
  if (fs.existsSync(sibling)) reconPath = sibling;
}
const R = reconPath && fs.existsSync(reconPath) ? JSON.parse(fs.readFileSync(reconPath, 'utf8')) : null;

const nodes = A.nodes || [], edges = A.edges || [], flows = A.flows || [];
const steps = flows.flatMap((f) => f.steps || []);
const findings = [];
let score = 0, possible = 0;

/**
 * One check. `weight` is how much of the score it carries; `got` in 0..1 is how
 * well it did. A check that cannot be evaluated (no recon, say) is skipped
 * rather than scored zero — punishing a missing input is not a quality signal.
 */
function check(weight, name, got, why) {
  if (got == null) { findings.push({ level: 'skip', name, why }); return; }
  possible += weight;
  score += weight * Math.max(0, Math.min(1, got));
  findings.push({
    level: got >= 0.999 ? 'ok' : got >= 0.6 ? 'warn' : 'fail',
    name, why, pct: Math.round(got * 100),
  });
}

// ── is the repo actually represented? ───────────────────────────────────────
// The scaffolder derives units from the graph; a curated map that dropped most
// of them is describing a different, smaller system than the one on disk.
if (R && R.graph && R.graph.nodes) {
  const graphNodes = Number(R.graph.nodes) || 0;
  // A FLOOR, not a ratio. Components are an editorial compression — "one box per
  // component a person would name" — so they scale with the logarithm of the
  // graph, not with it. Three real curated maps sit at 13 components for a
  // 406-node graph, 25 for 6969 and 32 for 7803; a rule proportional to graph
  // size demanded 28 boxes for the three-package repo, which would be a worse
  // map, not a better one. This only catches the badly under-decomposed.
  const want = Math.max(6, Math.min(22, Math.round(4 * Math.log10(Math.max(10, graphNodes)))));
  check(15, 'component coverage', Math.min(1, nodes.length / want),
    `${nodes.length} components for a ${graphNodes}-node graph (floor is ${want})`);
} else {
  check(15, 'component coverage', null, 'no recon.json alongside — run with --recon to score this');
}

/** Strip the `#L10-L40` suffix a citation may carry. */
const bare = (p) => String(p).split('#')[0];
/**
 * Everything we have any evidence exists. None of these lists is exhaustive —
 * `code_files` is source only, `file_tree_sample` is a sample — so absence from
 * the union is a suspicion, not a verdict.
 */
const known = new Set([
  ...(R && R.code_files || []),
  ...(R && R.file_tree_sample || []),
  ...(R && R.manifests || []).map((m) => m.file),
  ...(R && R.entry_points || []).map((e) => e.file),
  ...Object.keys(A.snippets || {}),
].filter(Boolean));

// ── do the citations point at anything real? ────────────────────────────────
{
  const cited = [...new Set([
    ...nodes.flatMap((n) => n.files || []),
    ...steps.flatMap((s) => s.files || []),
  ].map(bare))];
  // extract-snippets resolved every cited path against the actual checkout, so
  // where it reports a miss that IS a broken citation. Scoring the union
  // instead flagged package.json and Dockerfile — real files that simply are
  // not source code — as missing.
  const definite = (A.snippets_meta && A.snippets_meta.missing_paths || []).map(bare);
  if (!cited.length) check(15, 'evidence resolves', 0, 'nothing cites a file at all');
  else if (A.snippets_meta) {
    const bad = [...new Set(definite)];
    check(15, 'evidence resolves', 1 - Math.min(1, bad.length / cited.length),
      bad.length ? `${bad.length}/${cited.length} cited paths did not exist in the checkout: ${bad.slice(0, 3).join(', ')}`
                 : `all ${cited.length} cited paths resolved against the checkout`);
  } else if (known.size) {
    const suspect = cited.filter((p) => !known.has(p));
    check(15, 'evidence resolves', 1 - Math.min(1, suspect.length / cited.length),
      suspect.length ? `${suspect.length}/${cited.length} cited paths are in no recon listing (those listings are partial — verify before acting): ${suspect.slice(0, 3).join(', ')}`
                     : `all ${cited.length} cited paths appear in the recon listings`);
  } else {
    check(15, 'evidence resolves', null, 'no snippets_meta and no recon listings — nothing to resolve paths against');
  }
}

// ── are the flows worth reading? ────────────────────────────────────────────
check(15, 'flow count', flows.length ? Math.min(1, flows.length / 4) : 0,
  `${flows.length} flows (the skill asks for 4–8)`);

{
  const deep = flows.filter((f) => (f.steps || []).length >= 3).length;
  check(12, 'flow depth', flows.length ? deep / flows.length : 0,
    `${deep}/${flows.length} flows have 3+ steps — a two-step flow is an edge, not a journey`);
}

{
  // A flow is presented as a journey: numbered steps, drawn as a path, read as
  // "1 then 2 then 3". Nothing enforced that it IS one. The contract checks that
  // each step's endpoints exist and that a step does not loop on itself, but not
  // that step n starts where step n-1 finished, so a curator could emit a set of
  // related-but-disconnected edges and the renderer would number them like a
  // sequence. Measured on two real maps when this was written: 12 of 13 flows had
  // at least one break, and one had 5 numbered steps over 3 components with a
  // break at every single one.
  //
  // Scored rather than fatal, because a genuine fan-out is not a mistake: a step
  // may legitimately start from a component an earlier step reached but the
  // immediately preceding one did not. The number is what matters. A flow that
  // breaks everywhere is a list of edges wearing a journey's clothes.
  let links = 0, joined = 0;
  const worst = [];
  for (const f of flows) {
    const seq = (f.steps || []).slice().sort((a, b) => (a.n || 0) - (b.n || 0));
    let breaks = 0;
    for (let i = 1; i < seq.length; i++) {
      links++;
      // Continuous if it resumes from the previous step's destination, or from
      // anywhere the flow has already been - a fan-out from an earlier branch.
      const reached = new Set(seq.slice(0, i).flatMap((s) => [s.from, s.to]));
      if (seq[i].from === seq[i - 1].to || reached.has(seq[i].from)) joined++;
      else breaks++;
    }
    if (breaks) worst.push(`${f.id} (${breaks})`);
  }
  check(12, 'flows are connected', links ? joined / links : null,
    `${joined}/${links} step transitions continue from somewhere the flow had already reached`
    + (worst.length ? ` — jumps in: ${worst.slice(0, 4).join(', ')}${worst.length > 4 ? ', ...' : ''}` : ''));
}

{
  const withFiles = steps.filter((s) => (s.files || []).length).length;
  check(12, 'steps cite files', steps.length ? withFiles / steps.length : 0,
    `${withFiles}/${steps.length} steps name a file — the file chips are the drill-down`);
}

{
  const titled = steps.filter((s) => s.title && String(s.title).trim()).length;
  check(8, 'steps are titled', steps.length ? titled / steps.length : 0,
    `${titled}/${steps.length} steps have a title`);
}

{
  const detailed = steps.filter((s) => String(s.detail || '').trim().length >= 40).length;
  check(8, 'step detail is substantive', steps.length ? detailed / steps.length : 0,
    `${detailed}/${steps.length} steps explain what passes in 40+ characters`);
}

// ── is the map connected? ───────────────────────────────────────────────────
{
  const touched = new Set();
  for (const e of edges) { touched.add(e.from); touched.add(e.to); }
  for (const s of steps) { touched.add(s.from); touched.add(s.to); }
  const orphans = nodes.filter((n) => !touched.has(n.id));
  check(10, 'no orphan components', nodes.length ? 1 - orphans.length / nodes.length : 0,
    orphans.length ? `${orphans.length} components are in no edge and no flow: ${orphans.slice(0, 4).map((n) => n.label || n.id).join(', ')}`
                   : 'every component is connected');
}

// ── the judgement the next agent cannot re-derive ───────────────────────────
check(8, 'actors present', nodes.some((n) => n.kind === 'actor') ? 1 : 0,
  nodes.some((n) => n.kind === 'actor') ? 'flows start with someone' : 'no actor component — flows begin from nowhere');
check(4, 'risks recorded', Math.min(1, (A.risks || []).length / 3),
  `${(A.risks || []).length} risks (3+ is a real pass over the sharp edges)`);
check(3, 'alternatives recorded', Math.min(1, (A.rejected_alternatives || []).length / 2),
  `${(A.rejected_alternatives || []).length} rejected alternatives — the cheapest thing to write, the most expensive to reconstruct`);

const pct = possible ? Math.round((score / possible) * 100) : 0;
// A weighted average lets a map trade a whole missing dimension against things
// it happens to do well. The map that shipped broken scored 77 with NO step
// titles and NO file chips at all — every step rendering as a bare "from → to"
// with nothing to click. Being mediocre everywhere is recoverable; being
// entirely absent in one respect is not, so a zero disqualifies on its own.
const zeroed = findings.filter((f) => f.pct === 0);
const pass = pct >= MIN && !zeroed.length;

if (JSON_OUT) {
  console.log(JSON.stringify({ file: inPath, score: pct, min: MIN, pass,
    disqualified: zeroed.map((f) => f.name), findings }, null, 2));
} else {
  const mark = { ok: ' ok ', warn: 'warn', fail: 'FAIL', skip: 'skip' };
  for (const f of findings) {
    console.error(`  [${mark[f.level]}] ${f.name}${f.pct == null ? '' : ` ${String(f.pct).padStart(3)}%`} — ${f.why}`);
  }
  console.error(`\n  score ${pct}/100 (need ${MIN}) — ${pass ? 'PASS' : 'FAIL'}`);
  if (zeroed.length) console.error(`  disqualified regardless of score: ${zeroed.map((f) => f.name).join(', ')} scored zero`);
}
process.exit(pass ? 0 : 1);
